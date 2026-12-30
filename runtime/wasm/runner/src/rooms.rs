//! A new-framework app's rooms: `GET /_homeroom/v1/r/<room>/<id>` with a
//! `room` pass, a WebSocket. The declarations' side is
//! `wasm_tables::room`, the guest's guest/functions.js ("Rooms"), and what
//! is kept is the data service's (dsvc/src/room.rs).
//!
//! ONE TASK PER ROOM holds its connections and one instance of the app's
//! module, kept for as long as the room is open. Everything the room's code
//! does (a tick, an action, a view) is one run of that instance, one after
//! another, so the code never meets itself. The room counts as a request of
//! its app while it is open: its process is neither let go nor evicted.
//!
//! WHAT IS SAVED. An action's rows, the room's state after it and its
//! answer commit together, and the person is told after that. What ticks
//! change is saved about once a second, beside the ticks; a room taken up
//! again after a stop starts from the last save. Every save names the `gen`
//! this runner took the room with, and one that finds it raised closes the
//! room here: another runner has it.
//!
//! WHO. Each connection is checked for itself: its pass, and one read under
//! that person's own settings, which says whether they see the row and what
//! they are to it. The read is made again when the database's rows change
//! (the data service's signals) and with every pass the gate renews (POST to
//! the same path with `x-usernode-conn`); a connection whose pass runs out is
//! closed. An action makes the same read in its own transaction.
//!
//! FRAMES, as JSON text. To the screen: `hello` {me}, `players` [{key,
//! username}], `live` {v, gone}, `state` {s}, `ack` {id, ok, v}, `dropped`
//! {message} (live values that break their declaration), `ping`, and
//! `closed` {code, message, again}. From it: `live` {v}, `act` {id, name, v},
//! `pong`. A slow screen gets the newest state and no backlog of older ones.
//!
//! CLOSING. When anything is unsure (the code failed, a commit's outcome is
//! unknown, another runner has the room, a new release) the room closes and
//! its screens connect again: the next one opens it from what is saved, and
//! an action sent again under its id is answered with what it did.

use crate::calls::Calls;
use crate::functions::{self, DataError, FnCalls, Tx};
use crate::modules::Loaded;
use crate::workers::Hold;
use crate::{full, pass_of, refusal, request_frame, short, tenant_of, valid_op, Res, State};
use bytes::Bytes;
use futures::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::{Method, Request, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::{handshake::derive_accept_key, protocol::Role as Side, protocol::WebSocketConfig, Message, Utf8Bytes};
use wasm_common::log;
use wasm_common::pass::{now_s, Pass, Role, Scope};
use wasm_tables::decl::{Decls, Read, Room as Decl};
use wasm_tables::live::Live;
use wasm_tables::reply::ApiError;
use wasm_tables::room as rules;

/// How often a room whose state changed is saved, and one that did not asks
/// whether it is still this runner's.
const SAVE_EVERY: Duration = Duration::from_secs(1);
const CHECK_EVERY: Duration = Duration::from_secs(2);
/// Live values go out this often, or with each tick.
const LIVE_EVERY: Duration = Duration::from_millis(50);
/// A room nobody is in stays this long.
const EMPTY_FOR: Duration = Duration::from_secs(5);
/// One step of the room's code, and how long an action may be tried for.
const STEP_LIMIT: Duration = Duration::from_secs(10);
/// What a tick may use on average; one that uses more ticks less often.
const TICK_CPU_US: u64 = 2_000;
const TICK_WINDOW: Duration = Duration::from_secs(5);
/// People taking part, and connections, in one room.
const MAX_PLAYERS: usize = 50;
const MAX_CONNS: usize = 200;
/// Actions a second in one room.
const MAX_ACTS: f64 = 50.0;
/// Frames a second from one connection, before it is read more slowly.
const MAX_FRAMES: f64 = 60.0;
/// One frame from a screen.
const MAX_FRAME: usize = 64 << 10;
/// A screen answers a `ping`; one quiet for longer is gone.
const PING_EVERY: Duration = Duration::from_secs(10);
const QUIET_FOR: Duration = Duration::from_secs(35);
/// At most this often are a room's connections checked again after a change.
const RECHECK_EVERY: Duration = Duration::from_secs(1);
const RECHECKS_AT_ONCE: usize = 8;
/// Frames that wait for one slow screen; past them it is let go.
const QUEUE: usize = 128;
/// Room instances are numbered apart from the warm ones (warm.rs).
const FIRST_INSTANCE: u64 = 1 << 40;

pub struct Rooms {
    open: Mutex<HashMap<String, mpsc::Sender<Msg>>>,
    /// The data service's signals, connected to when the first room opens.
    live: OnceLock<Arc<Live>>,
    conns: AtomicU64,
    instances: AtomicU64,
    stopping: AtomicBool,
}

impl Rooms {
    pub fn new() -> Self {
        Rooms { open: Mutex::default(), live: OnceLock::new(), conns: AtomicU64::new(1), instances: AtomicU64::new(FIRST_INSTANCE), stopping: AtomicBool::new(false) }
    }

    pub fn count(&self) -> usize {
        self.open.lock().unwrap().len()
    }

    /// Every room saved and closed: the runner is going.
    pub async fn stop(&self) {
        self.stopping.store(true, Relaxed);
        let all: Vec<_> = self.open.lock().unwrap().values().cloned().collect();
        futures::future::join_all(all.into_iter().map(|r| async move {
            let _ = r.send(Msg::Stop).await;
            r.closed().await;
        }))
        .await;
    }

    fn signals(&self, state: &State) -> Arc<Live> {
        self.live
            .get_or_init(|| {
                let live = Live::new(wasm_tables::live::Config { max: usize::MAX, per_app: usize::MAX, ..Default::default() });
                tokio::spawn(live.clone().watch(vec![state.cfg.data_addr.clone()], state.cfg.data_watch_port));
                live
            })
            .clone()
    }
}

/// Why a room, or one connection, ends; `again`: connecting again may help.
#[derive(Clone, Debug)]
struct Close {
    code: String,
    message: String,
    again: bool,
}

impl Close {
    fn again(code: &str, message: impl Into<String>) -> Close {
        Close { code: code.into(), message: message.into(), again: true }
    }
    fn of(e: &ApiError) -> Close {
        Close { code: e.code.into(), message: e.message.clone(), again: e.status >= 500 }
    }
    fn frame(&self) -> Message {
        text(json!({ "t": "closed", "code": self.code, "message": self.message, "again": self.again }).to_string())
    }
}

/// What a person is to the room's row.
#[derive(Clone)]
struct Seat {
    /// Why they only watch; none for somebody who takes part.
    watches: Option<ApiError>,
    /// Their key in the room, when they take part.
    key: Option<String>,
    /// The row, as JSON.
    row: String,
}

enum Msg {
    Join(Box<Join>),
    Live { conn: u64, v: Map<String, Value> },
    Act { conn: u64, id: String, name: String, input: Box<RawValue> },
    Leave { conn: u64 },
    /// An app's own tests only: the clock moved by hand, and a stop without a save.
    Clock { conn: u64, id: String, seconds: f64 },
    Crash,
    /// The gate asked the platform again about one connection.
    Renew { id: String, pass: Box<Pass>, raw: String, known: oneshot::Sender<bool> },
    /// Checks of who is here, answered; none when the database did not say.
    Seen(Vec<(u64, Option<Result<Seat, ApiError>>)>),
    Stop,
}

struct Join {
    conn: u64,
    id: String,
    pass: Pass,
    raw: String,
    seat: Seat,
    out: mpsc::Sender<Message>,
    state: watch::Sender<Option<Utf8Bytes>>,
}

struct Conn {
    id: String,
    pass: Pass,
    raw: String,
    seat: Seat,
    out: mpsc::Sender<Message>,
    state: watch::Sender<Option<Utf8Bytes>>,
    /// The state it was sent last.
    shown: Bytes,
}

impl Conn {
    /// Somebody outside the project: they are not told who people are.
    fn outsider(&self) -> bool {
        !matches!(self.pass.role, Some(Role::Member | Role::Admin))
    }
    fn send(&self, m: Message) {
        // Too far behind: its socket ends, and it connects again.
        if self.out.try_send(m).is_err() {
            self.state.send_replace(None);
        }
    }
}

/// What every step needs of the release.
#[derive(Clone)]
struct Release {
    decls: Arc<Decls>,
    decl: Arc<Decl>,
    module: Arc<Loaded>,
    rel: u64,
}

#[derive(Deserialize)]
struct In {
    t: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    v: Option<Box<RawValue>>,
}

fn text(s: String) -> Message {
    Message::Text(Utf8Bytes::from(s))
}

pub async fn answer(state: Arc<State>, req: Request<hyper::body::Incoming>) -> Res {
    match handle(&state, req).await {
        Ok(r) => r,
        Err(e) => {
            let mut r = Response::builder()
                .status(StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
                .header("content-type", "application/json; charset=utf-8")
                .header("cache-control", "no-store");
            if let Some(s) = e.retry_after {
                r = r.header("retry-after", s.to_string());
            }
            r.body(full(e.body())).unwrap()
        }
    }
}

async fn handle(state: &Arc<State>, mut req: Request<hyper::body::Incoming>) -> Result<Res, ApiError> {
    let (pass, raw, _) = pass_of(state, &req, Scope::Room).map_err(ApiError::bad_gateway)?;
    let (name, row) = rules::name_of(req.uri().path()).map(|(n, r)| (n.to_string(), r)).ok_or_else(|| ApiError::not_found("no such room"))?;
    let key = format!("{}/{name}/{row}", pass.db);
    let header = |k: &str| req.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let id = header("x-usernode-conn").unwrap_or_default();
    let done = |status: StatusCode| Ok(Response::builder().status(status).header("content-type", "application/json; charset=utf-8").header("cache-control", "no-store").body(full("{}")).unwrap());

    if req.method() == Method::POST {
        let room = state.rooms.open.lock().unwrap().get(&key).cloned();
        let (known, answer) = oneshot::channel();
        let sent = match room {
            Some(r) if !id.is_empty() => r.send(Msg::Renew { id, pass: Box::new(pass), raw, known }).await.is_ok(),
            _ => false,
        };
        return if sent && answer.await.unwrap_or(false) { done(StatusCode::OK) } else { Err(ApiError::not_found("no such connection")) };
    }
    if req.method() != Method::GET {
        return Err(ApiError::method_not_allowed());
    }
    if state.rooms.stopping.load(Relaxed) {
        return Err(ApiError::unavailable("the room is moving"));
    }
    let (Some(decl), Some(rel), Some(module)) = (pass.decl.as_deref(), pass.rel, pass.module()) else {
        return Err(ApiError::bad_gateway("the pass names no module, declarations or release"));
    };
    let store = state.decls.as_ref().ok_or_else(|| ApiError::bad_gateway("this runner has nowhere to read declarations from"))?;
    let decls = store.get(decl).await?;
    let d = Arc::new(decls.rooms.get(&name).ok_or_else(|| ApiError::not_found("no such room"))?.clone());
    let seat = seat(state, &decls, &d, &pass, &raw, row, None).await?;

    let Some(accept) = header("sec-websocket-key").map(|k| derive_accept_key(k.as_bytes())) else {
        // Asked without a socket: may this person join? (A browser is not told why a socket was refused.)
        return done(StatusCode::OK);
    };
    let module = state.modules.get(module).await.map_err(|e| match e {
        crate::modules::Miss::Unavailable(why) => ApiError::unavailable(why),
        e => ApiError::bad_gateway(e.to_string()),
    })?;
    let release = Release { decls, decl: d, module, rel };
    let up = hyper::upgrade::on(&mut req);
    let state = state.clone();
    tokio::spawn(async move {
        if let Ok(up) = up.await {
            let mut cfg = WebSocketConfig::default();
            cfg.max_message_size = Some(MAX_FRAME);
            cfg.max_frame_size = Some(MAX_FRAME);
            let ws = tokio_tungstenite::WebSocketStream::from_raw_socket(hyper_util::rt::TokioIo::new(up), Side::Server, Some(cfg)).await;
            connection(state, ws, key, row, release, pass, raw, id, seat).await;
        }
    });
    Ok(Response::builder().status(101).header("connection", "upgrade").header("upgrade", "websocket").header("sec-websocket-accept", accept).body(full("")).unwrap())
}

/// One screen's socket, from its join to its end.
#[allow(clippy::too_many_arguments)]
async fn connection<S>(state: Arc<State>, ws: tokio_tungstenite::WebSocketStream<S>, key: String, row: i64, release: Release, pass: Pass, raw: String, id: String, seat: Seat)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut to, mut from) = ws.split();
    let (out, mut frames) = mpsc::channel::<Message>(QUEUE);
    let (state_tx, mut states) = watch::channel::<Option<Utf8Bytes>>(None);
    let mut writer = tokio::spawn(async move {
        loop {
            // The state before what is queued: an answered action finds its effect there.
            let m = tokio::select! {
                biased;
                Ok(()) = states.changed() => match states.borrow_and_update().clone() {
                    Some(s) => Message::Text(s),
                    // Too far behind.
                    None => break,
                },
                m = frames.recv() => match m { Some(m) => m, None => break },
            };
            if to.send(m).await.is_err() {
                break;
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), to.close()).await;
    });
    let conn = state.rooms.conns.fetch_add(1, Relaxed);
    let live = release.decl.clone();
    let room = {
        let mut open = state.rooms.open.lock().unwrap();
        match open.get(&key).filter(|r| !r.is_closed()) {
            Some(r) => r.clone(),
            None => {
                let (tx, rx) = mpsc::channel(256);
                open.insert(key.clone(), tx.clone());
                tokio::spawn(run(state.clone(), release.clone(), key, row, tx.downgrade(), rx));
                tx
            }
        }
    };
    let rel = release.rel;
    drop(release);
    let mut pass = pass;
    pass.rel = Some(rel);
    if room.send(Msg::Join(Box::new(Join { conn, id, pass, raw, seat, out: out.clone(), state: state_tx }))).await.is_err() {
        writer.abort();
        return;
    }
    let mut rate = Rate::new(MAX_FRAMES, MAX_FRAMES * 2.0);
    loop {
        let m = tokio::select! {
            _ = room.closed() => break,
            _ = &mut writer => break,
            m = tokio::time::timeout(QUIET_FOR, from.next()) => match m {
                Ok(Some(Ok(m))) => m,
                _ => break,
            },
        };
        let wait = rate.take(Instant::now());
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        let t = match m {
            Message::Text(t) => t,
            Message::Close(_) | Message::Binary(_) => break,
            _ => continue,
        };
        let Ok(i) = serde_json::from_str::<In>(&t) else { break };
        let sent = match (i.t.as_str(), i.v, i.id, i.name) {
            // One that breaks its declaration is dropped, and its author told.
            ("live", Some(v), _, _) => match rules::check_live(&live, v.get()) {
                Ok(v) => room.send(Msg::Live { conn, v }).await,
                Err(e) => {
                    let _ = out.try_send(text(json!({ "t": "dropped", "message": e.message }).to_string()));
                    Ok(())
                }
            },
            ("clock", Some(v), Some(id), _) if state.cfg.rooms_by_hand && valid_op(&id) => room.send(Msg::Clock { conn, id, seconds: v.get().parse().unwrap_or(0.0) }).await,
            ("restart", ..) if state.cfg.rooms_by_hand => room.send(Msg::Crash).await,
            ("act", v, Some(id), Some(name)) if valid_op(&id) => {
                let input = v.unwrap_or_else(|| RawValue::from_string("{}".into()).unwrap());
                room.send(Msg::Act { conn, id, name, input }).await
            }
            _ => Ok(()),
        };
        if sent.is_err() {
            break;
        }
    }
    let _ = room.send(Msg::Leave { conn }).await;
    // The room lets go of `out` at its end or this leave; what it said last goes first.
    drop(out);
    if tokio::time::timeout(Duration::from_secs(2), &mut writer).await.is_err() {
        writer.abort();
    }
}

/// A rate with a burst.
struct Rate {
    per_second: f64,
    burst: f64,
    left: f64,
    at: Instant,
}

impl Rate {
    fn new(per_second: f64, burst: f64) -> Rate {
        Rate { per_second, burst, left: burst, at: Instant::now() }
    }
    /// Takes one; how long until there was one to take.
    fn take(&mut self, now: Instant) -> Duration {
        self.left = (self.left + now.saturating_duration_since(self.at).as_secs_f64() * self.per_second).min(self.burst) - 1.0;
        self.at = now;
        Duration::from_secs_f64((-self.left / self.per_second).max(0.0))
    }
    /// Takes one if there is one.
    fn allows(&mut self, now: Instant) -> bool {
        if self.take(now).is_zero() {
            return true;
        }
        self.left += 1.0;
        false
    }
}

/// What the data service said to one of a room's own frames.
enum Asked {
    Said(Value),
    Moved,
    /// No answer, or not now.
    Unsure(String),
    Refused(String),
}

async fn ask(state: &State, db: &str, raw: &str, mut frame: Value) -> Asked {
    frame["pass"] = raw.into();
    frame["r"] = state.rid.fetch_add(1, Relaxed).into();
    // Each may be asked twice: a save names its `gen`, and to take a room twice is to take it.
    let v = match state.data.call(db, frame.to_string().as_bytes(), true).await {
        Ok(r) => serde_json::from_str::<Value>(&r).unwrap_or_else(|e| json!({ "e": e.to_string() })),
        Err(e) => return Asked::Unsure(e.to_string()),
    };
    match functions::data_error(&v) {
        None => Asked::Said(v),
        Some(DataError::Refused { code, .. }) if code == "moved" => Asked::Moved,
        Some(DataError::Again(why)) => Asked::Unsure(why),
        Some(DataError::Refused { code, why }) => Asked::Refused(format!("{code} {why}")),
    }
}

/// The room's row as this person sees it, and what they are to it.
async fn seat(state: &State, decls: &Decls, d: &Decl, pass: &Pass, raw: &str, row: i64, key: Option<String>) -> Result<Seat, ApiError> {
    let trouble = |what: &str, why: String| {
        log::warn("room check failed", json!({ "app": pass.app, "room": d.name, "row": row, "what": what, "reason": why }));
        ApiError::unavailable("this is busy right now; try again")
    };
    let read = json!({ "s": rules::sees_sql(d, decls), "p": [row.to_string(), pass.user.map(|u| u.to_string())], "ro": true, "visitor": pass.visitor });
    let v = match ask(state, &pass.db, raw, read).await {
        Asked::Said(v) => v,
        Asked::Moved => return Err(ApiError::internal()),
        Asked::Unsure(why) | Asked::Refused(why) => return Err(trouble("sees", why)),
    };
    let Some((json, watches)) = seen(&v, d, pass) else { return Err(unseen(d, decls, pass)) };
    let key = match (&watches, key) {
        (Some(_), _) => None,
        (None, Some(k)) => Some(k),
        (None, None) => match ask(state, &pass.db, raw, json!({ "room": { "do": "key", "name": d.name, "row": row } })).await {
            Asked::Said(v) => Some(v["key"].as_str().ok_or_else(ApiError::internal)?.to_string()),
            Asked::Moved => return Err(ApiError::internal()),
            Asked::Unsure(why) | Asked::Refused(why) => return Err(trouble("key", why)),
        },
    };
    Ok(Seat { watches, key, row: json })
}

/// What `sees_sql` answered: the row, and why this person only watches. None: no row for them.
fn seen(v: &Value, d: &Decl, pass: &Pass) -> Option<(String, Option<ApiError>)> {
    let row = v["rows"].get(0)?;
    let owns = matches!(row[1].as_str(), Some("true" | "t"));
    Some((row[0].as_str()?.to_string(), rules::may_act(d, pass, owns, row[2].as_str()).err()))
}

/// The answer to somebody who does not see the row: as a table's own.
fn unseen(d: &Decl, decls: &Decls, pass: &Pass) -> ApiError {
    let open = pass.visitor || decls.tables.get(&d.on).is_some_and(|t| t.read == Read::Anyone);
    match pass.role {
        None | Some(Role::Guest) if !open => ApiError::new(401, "account_required", "sign in to do this"),
        Some(Role::SignedIn) if !open => ApiError::new(403, "join_required", "join this community to do this"),
        _ => ApiError::not_found("this is gone, or not shared with you"),
    }
}

/// Whether what a person may see of this table depends on who they are, and
/// not only on whether they are of the project.
fn personal(d: &Decl, decls: &Decls) -> bool {
    !decls.tables.get(&d.on).is_some_and(|t| matches!(t.read, Read::Anyone | Read::Members | Read::Admin))
}

/// What a step of the room's code answered (guest/functions.js, "Rooms").
struct Out {
    kind: String,
    parts: Vec<Bytes>,
    calls: Option<FnCalls>,
}

impl Out {
    fn part(&self, i: usize) -> &str {
        self.parts.get(i).and_then(|b| std::str::from_utf8(b).ok()).unwrap_or("null")
    }
}

/// How a save or a check ended.
enum Saved {
    Yes,
    Moved,
    Failed(String),
}

struct Room {
    state: Arc<State>,
    release: Release,
    db: String,
    app: u64,
    key: String,
    row: i64,
    gen: i64,
    hold: Hold,
    inst: u64,
    conns: BTreeMap<u64, Conn>,
    /// The pass of a connection that lasts longest, for the room's own frames.
    newest: (String, u64),
    lives: BTreeMap<String, Map<String, Value>>,
    /// Whose live values changed since they were last sent, and since the code last heard.
    to_send: BTreeSet<String>,
    to_tell: BTreeSet<String>,
    gone: BTreeSet<String>,
    /// People the code has not heard of yet, and those it has not heard are gone.
    came: BTreeMap<String, Option<String>>,
    went: BTreeSet<String>,
    /// The state, as JSON, and whether it has been saved.
    now: Bytes,
    dirty: bool,
    saved_at: Instant,
    saving: Option<oneshot::Receiver<Saved>>,
    acts: Rate,
    /// How far a test has moved the clock.
    ahead: Duration,
    checking: bool,
    recheck: bool,
    me: mpsc::WeakSender<Msg>,
    pass_of_watch: watch::Sender<(String, u64)>,
    stats: Stats,
}

#[derive(Default)]
struct Stats {
    ticks: u64,
    acts: u64,
    saves: u64,
    clashes: u64,
    cpu_us: u64,
    memory: usize,
}

async fn run(state: Arc<State>, release: Release, key: String, row: i64, me: mpsc::WeakSender<Msg>, mut rx: mpsc::Receiver<Msg>) {
    let t0 = Instant::now();
    // It exists because somebody is on their way in.
    let join = loop {
        match rx.recv().await {
            Some(Msg::Join(j)) => break j,
            Some(_) => continue,
            None => return forget(&state, &key),
        }
    };
    let app = join.pass.app;
    let (out, pass) = (join.out.clone(), (join.raw.clone(), join.pass.exp));
    let name = release.decl.name.clone();
    let mut signals = Signals::start(state.rooms.signals(&state), app, join.pass.db.clone(), pass);
    let why = match Room::open(state.clone(), release, key.clone(), row, me, signals.pass.clone(), &join).await {
        Err(why) => {
            let _ = out.try_send(why.frame());
            why
        }
        Ok(mut r) => {
            log::info("room opened", json!({ "app": app, "room": name, "row": row, "gen": r.gen, "ms": t0.elapsed().as_secs_f64() * 1e3 }));
            let why = match r.join(*join).await {
                Ok(()) => r.serve(&mut rx, &mut signals.changed).await,
                Err(why) => why,
            };
            for c in r.conns.values() {
                c.send(why.frame());
            }
            r.hold.worker.retire(r.inst);
            why
        }
    };
    if why.code == "failed" {
        log::warn("room failed", json!({ "app": app, "room": name, "row": row, "reason": why.message }));
    }
    // Whoever is still in `rx` finds it closed, and connects again.
    rx.close();
    forget(&state, &key);
}

/// Takes a closed room off the list, unless another was opened under its key.
fn forget(state: &State, key: &str) {
    let mut open = state.rooms.open.lock().unwrap();
    if open.get(key).is_some_and(|r| r.is_closed()) {
        open.remove(key);
    }
}

/// The database's change signals, for as long as the room is open.
struct Signals {
    pass: watch::Sender<(String, u64)>,
    changed: mpsc::Receiver<()>,
    task: tokio::task::JoinHandle<()>,
}

impl Signals {
    fn start(live: Arc<Live>, app: u64, db: String, pass: (String, u64)) -> Signals {
        let (pass, passes) = watch::channel(pass);
        let (tell, changed) = mpsc::channel(1);
        let task = tokio::spawn(async move {
            loop {
                let (raw, exp) = passes.borrow().clone();
                match live.open(app, &db, &raw, exp, now_s()) {
                    // It ends when its pass does; what happened in between is asked for.
                    Ok(mut stream) => {
                        while let Some(Ok(f)) = stream.frame().await {
                            if f.data_ref().is_some_and(|b| b.as_ref() == wasm_tables::live::CHANGE) {
                                let _ = tell.try_send(());
                            }
                        }
                    }
                    Err(_) => log::warn("a room hears no changes", json!({ "app": app })),
                }
                if tell.is_closed() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
                let _ = tell.try_send(());
            }
        });
        Signals { pass, changed, task }
    }
}

impl Drop for Signals {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Room {
    async fn open(state: Arc<State>, release: Release, key: String, row: i64, me: mpsc::WeakSender<Msg>, pass_of_watch: watch::Sender<(String, u64)>, first: &Join) -> Result<Room, Close> {
        let hold = state.workers.hold(&tenant_of(&first.pass)).await.map_err(|r| Close::again("unavailable", refusal(&r).1))?;
        hold.worker.ensure(&release.module);
        let mut r = Room {
            inst: state.rooms.instances.fetch_add(1, Relaxed),
            db: first.pass.db.clone(),
            app: first.pass.app,
            newest: (first.raw.clone(), first.pass.exp),
            state,
            release,
            key,
            row,
            gen: 0,
            hold,
            conns: BTreeMap::new(),
            lives: BTreeMap::new(),
            to_send: BTreeSet::new(),
            to_tell: BTreeSet::new(),
            gone: BTreeSet::new(),
            came: BTreeMap::new(),
            went: BTreeSet::new(),
            now: Bytes::new(),
            dirty: false,
            saved_at: Instant::now(),
            saving: None,
            acts: Rate::new(MAX_ACTS, MAX_ACTS),
            ahead: Duration::ZERO,
            checking: false,
            recheck: false,
            me,
            pass_of_watch,
            stats: Stats::default(),
        };
        // From here on whoever held it can save nothing.
        let mut tries = 0;
        let took = loop {
            tries += 1;
            match ask(&r.state, &r.db, &r.newest.0, r.frame("take", None)).await {
                Asked::Said(v) => break v,
                Asked::Unsure(_) if tries < 5 => tokio::time::sleep(Duration::from_millis(100 * tries)).await,
                Asked::Moved => return Err(Close::again("unavailable", "the room is moving")),
                Asked::Unsure(why) | Asked::Refused(why) => {
                    log::warn("room not taken", json!({ "app": r.app, "room": r.release.decl.name, "row": row, "reason": why }));
                    return Err(Close::again("unavailable", "the room could not be opened"));
                }
            }
        };
        r.gen = took["gen"].as_i64().ok_or_else(|| Close::again("unavailable", "the room could not be opened"))?;
        let saved = took["state"].as_str().filter(|s| *s != "null");
        let version = took["version"].as_i64().unwrap_or(0);
        let body = format!("{{\"saved\":{},\"version\":{version},\"row\":{}}}", saved.unwrap_or("null"), first.seat.row);
        let out = r.step(json!({ "op": "open", "version": r.release.decl.version }), body.as_bytes(), None).await?;
        r.now = r.ok(&out)?;
        // What people are about to be shown is kept first.
        if saved.is_none() || version != i64::from(r.release.decl.version) {
            r.save();
            r.settle().await?;
        }
        Ok(r)
    }

    /// The room's own frame to the data service.
    fn frame(&self, what: &str, state: Option<&str>) -> Value {
        let mut room = json!({ "do": what, "name": self.release.decl.name, "row": self.row, "gen": self.gen, "version": self.release.decl.version });
        if let Some(s) = state {
            room["state"] = s.into();
        }
        json!({ "room": room })
    }

    /// One run of the room's instance.
    async fn step(&mut self, room: Value, body: &[u8], tx: Option<(FnCalls, u64, String)>) -> Result<Out, Close> {
        let deadline = Instant::now() + STEP_LIMIT;
        let failed = |why: &str| Close::again("failed", why);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| (d + self.ahead).as_millis() as u64).unwrap_or(0);
        let head = json!({ "m": "POST", "u": "/", "h": [], "ip": "", "env": {}, "warm": true, "fn": { "name": self.release.decl.name, "now": now }, "room": room });
        let (st, files) = (&self.state, self.release.module.files.clone());
        let (f, rid, raw) = match tx {
            Some((f, rid, raw)) => (Some(f), rid, raw),
            None => (None, 0, String::new()),
        };
        let mut calls = Box::new(Calls::new(raw, self.db.clone(), rid, None, st.data.clone(), st.fetcher.clone(), st.identity.clone(), files.clone(), deadline));
        calls.no_database = f.is_none();
        calls.function = f;
        let id = st.runs.fetch_add(1, Relaxed) + 1;
        let run = json!({ "mod": self.release.module.sha, "cpu_ms": st.cfg.cpu_limit.as_millis() as u64, "memory": st.cfg.memory_bytes, "warm": self.inst, "test": null });
        let (reply, done) = self.hold.worker.start(id, &run, &request_frame(&head, body), Some(calls), files);
        let Ok((reply, done)) = tokio::time::timeout_at(deadline.into(), async { (reply.await.ok(), done.await.ok()) }).await else {
            self.hold.worker.cancel(id);
            return Err(failed("its code took too long"));
        };
        let done = done.ok_or_else(|| failed("the app's process ended"))?;
        self.stats.cpu_us += done.ended.cpu_us;
        self.stats.memory = done.ended.memory;
        if !done.ended.stderr.is_empty() {
            log::info("room output", json!({ "app": self.app, "room": self.release.decl.name, "mod": short(&self.release.module.sha), "stderr": done.ended.stderr }));
        }
        if let Some(e) = &done.ended.error {
            return Err(failed(e));
        }
        let reply = reply.filter(|_| !done.ended.discard).ok_or_else(|| failed("its code gave no answer"))?;
        let header = |k: &str| reply.headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str()).unwrap_or("");
        Ok(Out { kind: header("x-homeroom-answer").to_string(), parts: parts(&reply.body, header("x-parts")), calls: done.calls.and_then(|mut c| c.function.take()) })
    }

    /// A step that has to have worked: its state.
    fn ok(&self, out: &Out) -> Result<Bytes, Close> {
        if out.kind != "ok" {
            let why = serde_json::from_str::<Value>(out.part(0)).ok().and_then(|v| v["message"].as_str().map(str::to_string));
            return Err(Close::again("failed", why.unwrap_or_else(|| "its code gave no answer".into())));
        }
        out.parts.first().cloned().ok_or_else(|| Close::again("failed", "its code gave no answer"))
    }

    // -------------------------------------------------------------- people

    /// Who takes part: each once, whatever the number of their screens.
    fn players(&self) -> BTreeMap<&str, Option<&str>> {
        self.conns.values().filter_map(|c| Some((c.seat.key.as_deref()?, c.pass.username.as_deref()))).collect()
    }

    fn here(&self, key: &str) -> bool {
        self.conns.values().any(|c| c.seat.key.as_deref() == Some(key))
    }

    /// A seat for one more: past the most who may take part, to watch.
    fn seated(&self, mut seat: Seat) -> Seat {
        if let Some(k) = &seat.key {
            if !self.here(k) && self.players().len() >= MAX_PLAYERS {
                seat.watches = Some(ApiError::new(409, "full", format!("at most {MAX_PLAYERS} people take part here at once")));
                seat.key = None;
            }
        }
        seat
    }

    async fn join(&mut self, j: Join) -> Result<(), Close> {
        let refuse = |why: Close| {
            let _ = j.out.try_send(why.frame());
        };
        let rel = j.pass.rel.unwrap_or(0);
        if rel > self.release.rel {
            refuse(Close::again("released", "a new version of the app is here"));
            return Err(self.leave(Close::again("released", "a new version of the app is here")).await);
        }
        if rel < self.release.rel {
            refuse(Close::again("released", "a new version of the app is here"));
            return Ok(());
        }
        if self.conns.len() >= MAX_CONNS {
            refuse(Close { code: "full".into(), message: format!("at most {MAX_CONNS} people are here at once"), again: false });
            return Ok(());
        }
        let seat = self.seated(j.seat);
        let c = Conn { id: j.id, pass: j.pass, raw: j.raw, seat, out: j.out, state: j.state, shown: Bytes::new() };
        self.keep_pass(&c.raw, c.pass.exp);
        self.conns.insert(j.conn, c);
        self.entered(j.conn);
        self.present();
        if !self.lives.is_empty() {
            self.conns[&j.conn].send(self.live_frame(self.lives.keys(), &BTreeSet::new()));
        }
        self.picture().await
    }

    fn keep_pass(&mut self, raw: &str, exp: u64) {
        if exp >= self.newest.1 {
            self.newest = (raw.to_string(), exp);
            self.pass_of_watch.send_replace(self.newest.clone());
        }
    }

    /// A connection's seat is new: it is told, and so is the code.
    fn entered(&mut self, conn: u64) {
        let c = &self.conns[&conn];
        c.send(text(json!({ "t": "hello", "me": c.seat.key }).to_string()));
        if let Some(k) = c.seat.key.clone() {
            if self.conns.values().filter(|c| c.seat.key.as_ref() == Some(&k)).count() == 1 {
                self.came.insert(k.clone(), c.pass.username.clone());
                self.gone.remove(&k);
            }
        }
    }

    /// Somebody's last screen is gone, or only watches now.
    fn left(&mut self, key: Option<String>) {
        let Some(k) = key.filter(|k| !self.here(k)) else { return };
        self.lives.remove(&k);
        self.to_send.remove(&k);
        self.to_tell.remove(&k);
        self.came.remove(&k);
        self.went.insert(k.clone());
        self.gone.insert(k);
    }

    fn part(&mut self, conn: u64, why: Option<&Close>) {
        if let Some(c) = self.conns.remove(&conn) {
            if let Some(why) = why {
                c.send(why.frame());
            }
            self.left(c.seat.key);
            self.present();
        }
    }

    /// Who is here, to everybody; outside the project, not by name.
    fn present(&self) {
        let players = self.players();
        let frame = |named: bool| {
            let v: Vec<Value> = players.iter().map(|(k, u)| json!({ "key": k, "username": if named { *u } else { Some("Member") } })).collect();
            text(json!({ "t": "players", "v": v }).to_string())
        };
        let (names, none) = (frame(true), frame(false));
        for c in self.conns.values() {
            c.send(if c.outsider() { none.clone() } else { names.clone() });
        }
    }

    fn live_frame<'a>(&self, who: impl Iterator<Item = &'a String>, gone: &BTreeSet<String>) -> Message {
        let v: BTreeMap<&String, &Map<String, Value>> = who.filter_map(|k| Some((k, self.lives.get(k)?))).collect();
        text(json!({ "t": "live", "v": v, "gone": gone }).to_string())
    }

    /// Live values go from person to person without the app's code.
    fn pass_lives(&mut self) {
        if self.to_send.is_empty() && self.gone.is_empty() {
            return;
        }
        let f = self.live_frame(self.to_send.iter(), &self.gone);
        self.to_send.clear();
        self.gone.clear();
        for c in self.conns.values() {
            c.send(f.clone());
        }
    }

    /// Asks again who sees the row: `only` one connection, or everybody.
    fn check_people(&mut self, only: Option<u64>) {
        let Some(me) = self.me.upgrade() else { return };
        let (d, decls) = (self.release.decl.clone(), self.release.decls.clone());
        let mine = personal(&d, &decls);
        // Where it does not depend on the person, one of each kind answers for all.
        let mut asks: Vec<(Vec<u64>, Pass, String, Option<String>)> = vec![];
        for (id, c) in self.conns.iter().filter(|(id, _)| only.is_none_or(|o| o == **id)) {
            let same = |p: &Pass| p.role == c.pass.role && p.visitor == c.pass.visitor && (p.user == c.pass.user || (!mine && only.is_none()));
            match asks.iter_mut().find(|(_, p, _, _)| same(p)) {
                Some((ids, ..)) => ids.push(*id),
                None => asks.push((vec![*id], c.pass.clone(), c.raw.clone(), c.seat.key.clone())),
            }
        }
        if only.is_none() {
            self.checking = true;
        }
        let (state, row) = (self.state.clone(), self.row);
        tokio::spawn(async move {
            let answers = futures::stream::iter(asks).map(|(ids, pass, raw, key)| {
                let (state, d, decls) = (state.clone(), d.clone(), decls.clone());
                async move {
                    let r = seat(&state, &decls, &d, &pass, &raw, row, key).await;
                    let r = match r {
                        Err(e) if e.status >= 500 => None,
                        r => Some(r),
                    };
                    ids.into_iter().map(|id| (id, r.clone())).collect::<Vec<_>>()
                }
            });
            let seen = answers.buffer_unordered(RECHECKS_AT_ONCE).collect::<Vec<_>>().await.concat();
            let _ = me.send(Msg::Seen(seen)).await;
        });
    }

    async fn seen(&mut self, seen: Vec<(u64, Option<Result<Seat, ApiError>>)>) -> Result<(), Close> {
        let mine = personal(&self.release.decl, &self.release.decls);
        let all = seen.len() > 1;
        if all || self.checking {
            self.checking = false;
        }
        let mut moved = false;
        for (id, r) in seen {
            let Some(c) = self.conns.get(&id) else { continue };
            let new = match r {
                None => {
                    self.recheck = true;
                    continue;
                }
                Some(Err(e)) => {
                    self.part(id, Some(&Close { again: false, ..Close::of(&e) }));
                    continue;
                }
                // Somebody else's answer: it says only that the row is there.
                Some(Ok(_)) if all && !mine => continue,
                Some(Ok(s)) => s,
            };
            if new.key == c.seat.key && new.watches.is_some() == c.seat.watches.is_some() {
                continue;
            }
            let old = c.seat.key.clone();
            if let Some(c) = self.conns.get_mut(&id) {
                c.seat = Seat { watches: None, key: None, row: String::new() };
            }
            let new = self.seated(new);
            if let Some(c) = self.conns.get_mut(&id) {
                c.seat = new;
                c.shown = Bytes::new();
            }
            self.left(old);
            self.entered(id);
            moved = true;
        }
        if moved {
            self.present();
            return self.picture().await;
        }
        Ok(())
    }

    // --------------------------------------------------------------- state

    /// What the code has not heard: who came and went, and new live values.
    fn news(&mut self) -> Value {
        let live: BTreeMap<&String, &Map<String, Value>> = self.to_tell.iter().filter_map(|k| Some((k, self.lives.get(k)?))).collect();
        let v = json!({
            "in": self.came.iter().map(|(key, username)| json!({ "key": key, "username": username })).collect::<Vec<_>>(),
            "out": self.went, "live": live,
        });
        self.to_tell.clear();
        self.came.clear();
        self.went.clear();
        v
    }

    /// The people a view is made for, each once.
    fn want(&self) -> Vec<Option<String>> {
        if !self.release.decl.view {
            return vec![];
        }
        self.conns.values().map(|c| c.seat.key.clone()).collect::<BTreeSet<_>>().into_iter().collect()
    }

    /// The state as it is, to those who have not been shown it.
    async fn picture(&mut self) -> Result<(), Close> {
        if !self.release.decl.view {
            self.show(&[], &[]);
            return Ok(());
        }
        let want = self.want();
        let body = self.news().to_string();
        let out = self.step(json!({ "op": "view", "want": want }), body.as_bytes(), None).await?;
        self.ok(&out)?;
        self.show(&want, &out.parts[1..]);
        Ok(())
    }

    /// Everybody's new picture: the state, or the view made for each of `want`.
    fn show(&mut self, want: &[Option<String>], views: &[Bytes]) {
        let mut made: HashMap<&[u8], Utf8Bytes> = HashMap::new();
        for c in self.conns.values_mut() {
            let b = match self.release.decl.view {
                false => &self.now,
                true => match want.iter().position(|w| *w == c.seat.key).and_then(|i| views.get(i)) {
                    Some(b) => b,
                    None => continue,
                },
            };
            if *b == c.shown {
                continue;
            }
            let f = made.entry(b).or_insert_with(|| Utf8Bytes::from(format!("{{\"t\":\"state\",\"s\":{}}}", std::str::from_utf8(b).unwrap_or("null"))));
            c.state.send_replace(Some(f.clone()));
            c.shown = b.clone();
        }
    }

    fn changed(&mut self, state: Bytes) {
        if state != self.now {
            self.now = state;
            self.dirty = true;
        }
    }

    /// A save beside the ticks, or a check that the room is still this
    /// runner's. One at a time, and never while an action runs.
    fn save(&mut self) {
        self.keep(true);
    }

    fn keep(&mut self, save: bool) {
        let frame = if save { self.frame("save", std::str::from_utf8(&self.now).ok()) } else { self.frame("check", None) };
        if save {
            self.dirty = false;
            self.stats.saves += 1;
        }
        self.saved_at = Instant::now();
        let (tx, rx) = oneshot::channel();
        self.saving = Some(rx);
        let (state, db, raw) = (self.state.clone(), self.db.clone(), self.newest.0.clone());
        tokio::spawn(async move {
            let mut last = String::new();
            for i in 0..10u64 {
                match ask(&state, &db, &raw, frame.clone()).await {
                    Asked::Said(_) => return tx.send(Saved::Yes),
                    Asked::Moved => return tx.send(Saved::Moved),
                    Asked::Refused(why) => return tx.send(Saved::Failed(why)),
                    Asked::Unsure(why) => last = why,
                }
                // Not knowing is not losing it: nothing can be saved here once it is another's.
                if !save {
                    return tx.send(Saved::Yes);
                }
                tokio::time::sleep(Duration::from_millis(50 * (i + 1))).await;
            }
            tx.send(Saved::Failed(last))
        });
    }

    /// Waits for the save in flight, if there is one.
    async fn settle(&mut self) -> Result<(), Close> {
        match self.saving.take() {
            Some(rx) => kept(rx.await.unwrap_or_else(|_| Saved::Failed("the save stopped".into()))),
            None => Ok(()),
        }
    }

    /// The room's end when nothing is wrong: saved, then `why`.
    async fn leave(&mut self, why: Close) -> Close {
        if let Err(e) = self.settle().await {
            return e;
        }
        if self.dirty {
            self.save();
            if let Err(e) = self.settle().await {
                return e;
            }
        }
        why
    }

    // ---------------------------------------------------------------- life

    async fn serve(&mut self, rx: &mut mpsc::Receiver<Msg>, signals: &mut mpsc::Receiver<()>) -> Close {
        let ticks = self.release.decl.ticks;
        let period = if ticks > 0 { Duration::from_secs(1) / ticks } else { LIVE_EVERY };
        let mut slower = 1u32;
        let mut timer = clock(period, self.inst);
        let (mut last, mut empty) = (Instant::now(), None::<Instant>);
        let (mut pinged, mut checked) = (Instant::now(), Instant::now() - RECHECK_EVERY);
        let (mut window, mut window_ticks, mut window_cpu) = (Instant::now(), 0u64, 0u64);
        loop {
            let r = tokio::select! {
                biased;
                // The clock first: a flood of messages cannot hold it.
                _ = timer.tick() => {
                    let now = Instant::now();
                    if let Some(rx) = self.saving.as_mut() {
                        match rx.try_recv() {
                            Err(oneshot::error::TryRecvError::Empty) => {}
                            r => {
                                self.saving = None;
                                if let Err(why) = kept(r.unwrap_or_else(|_| Saved::Failed("the save stopped".into()))) {
                                    return why;
                                }
                            }
                        }
                    }
                    if self.conns.is_empty() {
                        last = now;
                        if empty.get_or_insert(now).elapsed() > EMPTY_FOR {
                            return self.leave(Close::again("empty", "everybody left")).await;
                        }
                        continue;
                    }
                    empty = None;
                    if now.duration_since(pinged) >= PING_EVERY {
                        pinged = now;
                        self.beat();
                    }
                    if self.recheck && !self.checking && now.duration_since(checked) >= RECHECK_EVERY {
                        (self.recheck, checked) = (false, now);
                        self.check_people(None);
                    }
                    self.pass_lives();
                    if ticks > 0 && !self.state.cfg.rooms_by_hand {
                        // All the time since the last one, however late this one is.
                        let seconds = now.duration_since(last).as_secs_f64();
                        last = now;
                        let before = self.stats.cpu_us;
                        if let Err(why) = self.tick(seconds).await {
                            return why;
                        }
                        window_ticks += 1;
                        window_cpu += self.stats.cpu_us - before;
                        if window.elapsed() >= TICK_WINDOW {
                            let each = window_cpu / window_ticks.max(1);
                            let want = (each.div_ceil(TICK_CPU_US) as u32).clamp(1, ticks);
                            if want != slower {
                                log::info("room clock", json!({ "app": self.app, "room": self.release.decl.name, "row": self.row, "tick_us": each, "ticks_per_second": f64::from(ticks) / f64::from(want) }));
                                slower = want;
                                timer = clock(period * slower, self.inst);
                            }
                            (window, window_ticks, window_cpu) = (Instant::now(), 0, 0);
                        }
                    }
                    if self.saving.is_none() {
                        let since = self.saved_at.elapsed();
                        if self.dirty && since >= SAVE_EVERY {
                            self.save();
                        } else if since >= CHECK_EVERY {
                            self.keep(false);
                        }
                    }
                    Ok(())
                }
                Some(()) = signals.recv() => {
                    self.recheck = true;
                    if !self.checking && checked.elapsed() >= RECHECK_EVERY {
                        (self.recheck, checked) = (false, Instant::now());
                        self.check_people(None);
                    }
                    Ok(())
                }
                m = rx.recv() => match m {
                    None => return Close::again("empty", "everybody left"),
                    Some(Msg::Join(j)) => self.join(*j).await,
                    Some(Msg::Leave { conn }) => { self.part(conn, None); Ok(()) }
                    Some(Msg::Live { conn, v }) => { self.live(conn, v); Ok(()) }
                    Some(Msg::Seen(s)) => self.seen(s).await,
                    Some(Msg::Act { conn, id, name, input }) => self.act(conn, id, name, input).await,
                    Some(Msg::Clock { conn, id, seconds }) => self.advance(conn, &id, seconds).await,
                    Some(Msg::Crash) => return Close::again("moved", "a test stopped this room"),
                    Some(Msg::Stop) => return self.leave(Close::again("moved", "the room is moving")).await,
                    Some(Msg::Renew { id, pass, raw, known }) => {
                        let newer = pass.rel.unwrap_or(0) > self.release.rel;
                        let _ = known.send(self.renew(&id, *pass, raw));
                        if newer {
                            return self.leave(Close::again("released", "a new version of the app is here")).await;
                        }
                        Ok(())
                    }
                },
            };
            if let Err(why) = r {
                return why;
            }
        }
    }

    /// Whether this is a connection's here, and still the same person's.
    fn renew(&mut self, id: &str, pass: Pass, raw: String) -> bool {
        let Some((conn, c)) = self.conns.iter_mut().find(|(_, c)| c.id == id) else { return false };
        let conn = *conn;
        if c.pass.user != pass.user {
            self.part(conn, Some(&Close::again("changed", "somebody else is signed in")));
            return false;
        }
        let exp = pass.exp;
        (c.pass, c.raw) = (pass, raw.clone());
        self.keep_pass(&raw, exp);
        self.check_people(Some(conn));
        true
    }

    /// A `ping` to each, and an end to those whose pass ran out.
    fn beat(&mut self) {
        let now = now_s();
        let over: Vec<u64> = self.conns.iter().filter(|(_, c)| c.pass.exp < now).map(|(id, _)| *id).collect();
        for id in over {
            self.part(id, Some(&Close::again("expired", "the connection was not renewed")));
        }
        let f = text("{\"t\":\"ping\"}".into());
        for c in self.conns.values() {
            c.send(f.clone());
        }
    }

    fn live(&mut self, conn: u64, v: Map<String, Value>) {
        let Some(k) = self.conns.get(&conn).and_then(|c| c.seat.key.clone()) else { return };
        let mine = self.lives.entry(k.clone()).or_default();
        for (name, v) in v {
            if v.is_null() {
                mine.remove(&name);
            } else {
                mine.insert(name, v);
            }
        }
        self.to_send.insert(k.clone());
        self.to_tell.insert(k);
    }

    async fn tick(&mut self, seconds: f64) -> Result<(), Close> {
        let want = self.want();
        let body = self.news().to_string();
        let out = self.step(json!({ "op": "tick", "seconds": seconds, "want": want }), body.as_bytes(), None).await?;
        let state = self.ok(&out)?;
        self.stats.ticks += 1;
        self.changed(state);
        self.show(&want, &out.parts[1..]);
        Ok(())
    }

    /// A test's own time: every tick of it, one after another, and what a
    /// second or more of it did is saved, as it would have been.
    async fn advance(&mut self, conn: u64, id: &str, seconds: f64) -> Result<(), Close> {
        let ticks = self.release.decl.ticks;
        for _ in 0..(seconds.clamp(0.0, 3600.0) * f64::from(ticks)).round() as u64 {
            self.ahead += Duration::from_secs(1) / ticks;
            self.tick(1.0 / f64::from(ticks)).await?;
        }
        if seconds >= 1.0 && self.dirty {
            self.settle().await?;
            self.save();
            self.settle().await?;
        }
        if let Some(c) = self.conns.get(&conn) {
            c.send(text(json!({ "t": "ack", "id": id, "ok": true, "v": null }).to_string()));
        }
        Ok(())
    }

    /// An action, answered once it is saved.
    async fn act(&mut self, conn: u64, id: String, name: String, input: Box<RawValue>) -> Result<(), Close> {
        let Some(c) = self.conns.get(&conn) else { return Ok(()) };
        let (out, state_of, pass, raw, key) = (c.out.clone(), c.state.clone(), c.pass.clone(), c.raw.clone(), c.seat.key.clone());
        let ack = |ok: bool, v: &str| {
            if out.try_send(text(format!("{{\"t\":\"ack\",\"id\":{},\"ok\":{ok},\"v\":{v}}}", json!(id)))).is_err() {
                state_of.send_replace(None);
            }
        };
        let refuse = |e: &ApiError| ack(false, &serde_json::from_str::<Value>(&e.body()).map(|v| v["error"].to_string()).unwrap_or_else(|_| "null".into()));
        let decl = self.release.decl.clone();
        let checked = match (&c.seat.watches, decl.actions.get(&name), &key) {
            (Some(e), ..) => Err(e.clone()),
            (_, None, _) => Err(ApiError::not_found("no such action")),
            (_, _, None) => Err(ApiError::forbidden("you may only watch here")),
            (None, Some(a), Some(_)) => wasm_tables::call::check_input(a, input.get().as_bytes()),
        };
        let input = match checked {
            Ok(v) => v,
            Err(e) => {
                refuse(&e);
                return Ok(());
            }
        };
        if !self.acts.allows(Instant::now()) {
            refuse(&ApiError::new(429, "busy", "too much is happening here at once; try again"));
            return Ok(());
        }
        self.settle().await?;

        let called = format!("{}.{name}", decl.name);
        // Its name is this person's in this room: nobody's answer can be asked for by another.
        let op = wasm_common::sha256_hex(format!("{}\n{}\n{called}\n{id}", self.key, key.as_deref().unwrap_or("")).as_bytes());
        let t0 = Instant::now();
        let (state, db) = (self.state.clone(), self.db.clone());
        for tries in 0u64.. {
            if tries > 0 {
                self.stats.clashes += 1;
                tokio::time::sleep(Duration::from_millis(5 * tries.min(20))).await;
            }
            if t0.elapsed() > STEP_LIMIT {
                return Err(Close::again("unavailable", "the database is not answering"));
            }
            let rid = state.rid.fetch_add(1, Relaxed);
            let mut tx = Tx::new(&state.data, &db, &raw, rid);
            let trouble = |e: DataError| match e {
                DataError::Refused { code, why } => {
                    log::warn("room action refused", json!({ "app": pass.app, "room": decl.name, "action": name, "code": code, "error": why }));
                    Close::again("unavailable", "the action could not be saved")
                }
                DataError::Again(why) => Close::again("unavailable", why),
            };
            match tx.send(json!({ "tx": "begin", "fn": called, "op": op })).await {
                Ok(None) => {}
                Ok(Some(value)) => {
                    ack(true, &value);
                    // Sent again; or a commit of ours whose answer was lost, and
                    // then what is here is older than what is saved.
                    return if tries > 0 { Err(Close::again("moved", "the room is read again")) } else { Ok(()) };
                }
                Err(DataError::Again(_)) => continue,
                Err(e) => return Err(trouble(e)),
            }

            // Who they are to the row, once more, in the action's own transaction.
            let mut f = tx.lend();
            let sees = f.query(&state.data, &db, &raw, rid, &rules::sees_sql(&decl, &self.release.decls), vec![Some(self.row.to_string()), pass.user.map(|u| u.to_string())]).await;
            let sees: Value = serde_json::from_str(&sees).unwrap_or(Value::Null);
            if f.again().is_some() {
                tx.back(f);
                tx.undo().await;
                continue;
            }
            let row = match seen(&sees, &decl, &pass) {
                Some((row, None)) => row,
                other => {
                    refuse(&other.and_then(|(_, e)| e).unwrap_or_else(|| ApiError::not_found("this is gone, or not shared with you")));
                    tx.back(f);
                    tx.undo().await;
                    self.recheck = true;
                    return Ok(());
                }
            };

            let want = self.want();
            let mut body = self.news();
            body["input"] = input.clone();
            body["row"] = RawValue::from_string(row).ok().and_then(|r| serde_json::to_value(r).ok()).unwrap_or(Value::Null);
            let step = json!({ "op": "act", "action": name, "me": key, "user": { "id": pass.user, "username": pass.username }, "want": want });
            let o = match self.step(step, body.to_string().as_bytes(), Some((f, rid, raw.clone()))).await {
                Ok(o) => o,
                Err(why) => {
                    // Its transaction went with it: nothing of the action is kept.
                    refuse(&functions::failed_with(""));
                    return Err(why);
                }
            };
            let (kind, parts) = (o.kind.clone(), o.parts.clone());
            let part = |i: usize| parts.get(i).and_then(|b| std::str::from_utf8(b).ok()).unwrap_or("null").to_string();
            let Some(calls) = o.calls else {
                refuse(&functions::failed_with(""));
                return Err(Close::again("failed", "the action's transaction was lost"));
            };
            let clash = calls.again().is_some();
            tx.back(calls);
            if clash {
                tx.undo().await;
                self.undo().await?;
                continue;
            }
            if kind != "returned" {
                let why: Value = serde_json::from_str(&part(0)).unwrap_or(Value::Null);
                let (code, message) = (why["code"].as_str().unwrap_or("").to_string(), why["message"].as_str().unwrap_or("").to_string());
                refuse(&match kind.as_str() {
                    "failed" => functions::refused(&code, message),
                    _ => functions::failure(&state, &code, &message),
                });
                tx.undo().await;
                return Ok(());
            }
            let (value, new) = (part(0), part(1));
            let mut commit = self.frame("save", Some(&new));
            commit["tx"] = "commit".into();
            commit["a"] = value.clone().into();
            match tx.send(commit).await {
                Ok(None) => {
                    let gone = tx.gone;
                    tx.release();
                    self.stats.acts += 1;
                    self.now = parts[1].clone();
                    self.dirty = false;
                    self.saved_at = Instant::now();
                    self.show(&want, &parts[2..]);
                    ack(true, &value);
                    return if gone { Err(Close { code: "not_found".into(), message: "this is gone".into(), again: false }) } else { Ok(()) };
                }
                Ok(Some(value)) => {
                    ack(true, &value);
                    return Err(Close::again("moved", "the room is read again"));
                }
                Err(DataError::Again(_)) => self.undo().await?,
                Err(DataError::Refused { code, .. }) if code == "moved" => return Err(Close::again("moved", "the room is another runner's now")),
                Err(e) => {
                    let failed = match &e {
                        DataError::Refused { code, why } => functions::failure(&state, code, why),
                        DataError::Again(_) => functions::failed_with(""),
                    };
                    refuse(&failed);
                    let _ = trouble(e);
                    return self.undo().await;
                }
            }
        }
        Ok(())
    }

    /// The state as it was before the action.
    async fn undo(&mut self) -> Result<(), Close> {
        let out = self.step(json!({ "op": "undo" }), b"", None).await?;
        self.ok(&out).map(|_| ())
    }
}

impl Drop for Room {
    fn drop(&mut self) {
        let s = &self.stats;
        log::info(
            "room closed",
            json!({ "app": self.app, "room": self.release.decl.name, "row": self.row, "key": short(&self.key), "ticks": s.ticks, "acts": s.acts, "saves": s.saves, "clashes": s.clashes, "cpu_ms": s.cpu_us / 1000, "memory_mb": s.memory >> 20 }),
        );
    }
}

fn kept(s: Saved) -> Result<(), Close> {
    match s {
        Saved::Yes => Ok(()),
        Saved::Moved => Err(Close::again("moved", "the room is another runner's now")),
        Saved::Failed(why) => {
            log::warn("room not saved", json!({ "reason": why }));
            Err(Close::again("unavailable", "the room could not be saved"))
        }
    }
}

/// The rooms' clocks at different points of a tick, so they do not all run at once.
fn clock(every: Duration, inst: u64) -> tokio::time::Interval {
    static T0: OnceLock<tokio::time::Instant> = OnceLock::new();
    let (t0, p) = (*T0.get_or_init(tokio::time::Instant::now), every.as_secs_f64());
    let at = ((inst - FIRST_INSTANCE) as f64 * 0.618_034).fract() * p;
    let n = ((t0.elapsed().as_secs_f64() - at) / p).ceil().max(0.0);
    let mut timer = tokio::time::interval_at(t0 + Duration::from_secs_f64(n * p + at), every);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    timer
}

/// The pieces of an answer, by their lengths.
fn parts(body: &Bytes, lengths: &str) -> Vec<Bytes> {
    let mut at = 0usize;
    let mut out = vec![];
    for n in lengths.split(',').filter_map(|n| n.parse::<usize>().ok()) {
        let Some(end) = at.checked_add(n).filter(|e| *e <= body.len()) else { break };
        out.push(body.slice(at..end));
        at = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_comes_in_parts() {
        let b = Bytes::from_static(b"{\"a\":1}null[2]");
        assert_eq!(parts(&b, "7,4,3"), [&b"{\"a\":1}"[..], b"null", b"[2]"]);
        assert_eq!(parts(&b, "7,99").len(), 1, "one that says more than it sent is cut there");
        assert!(parts(&b, "").is_empty());
    }

    #[test]
    fn a_rate_has_a_burst_and_then_a_wait() {
        let mut r = Rate::new(10.0, 2.0);
        let t = r.at;
        assert!(r.allows(t) && r.allows(t));
        assert!(!r.allows(t) && !r.allows(t), "one refused is not counted");
        assert!(r.allows(t + Duration::from_millis(100)));
        assert_eq!(r.take(t + Duration::from_millis(100)).as_millis(), 100);
    }

    #[test]
    fn rooms_tick_apart() {
        let every = Duration::from_millis(50);
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        rt.block_on(async {
            for i in 0..20 {
                assert_eq!(clock(every, FIRST_INSTANCE + i).period(), every);
            }
        });
    }
}
