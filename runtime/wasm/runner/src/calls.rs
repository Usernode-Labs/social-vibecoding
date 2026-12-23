//! The guest's host calls ('C' frames), answered as one 'A' frame.
//!
//! Waiting calls are run concurrently: the pool's queries as one batch to
//! the data service, each pinned client's statements in order on its own
//! connection, outside calls (fetch) at once. Calls that never wait (a file,
//! a token, random bytes, a digest) are answered on the spot. App state
//! calls (`st`, state.rs) run in the order the app made them, beside the
//! others: a `cached` miss may wait for another request's computation.

use crate::data::DataClient;
use crate::fetch::{FetchCall, Fetcher};
use crate::functions::FnCalls;
use crate::identity::Identity;
use crate::modules::Files;
use crate::state::{self, Cached, Put, Space, Store};
use bytes::Bytes;
use ring::{digest, hmac, rand::SecureRandom};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Instant;
use tokio::net::TcpStream;
use wasm_common::log;

/// What one request's host calls need, and what they counted.
pub struct Calls {
    pub pass_raw: String,
    /// The pass's database: its frames go to the data service replica that keeps its connections.
    pub db: String,
    pub rid: u64,
    pub op: Option<String>,
    seq: u32,
    pub data: Arc<DataClient>,
    pinned: HashMap<u32, TcpStream>,
    tx_open: HashSet<u32>,
    pub fetcher: Arc<Fetcher>,
    pub identity: Arc<Identity>,
    pub files: Arc<Files>,
    pub queries: u32,
    pub fetches: u32,
    pub kill_after_commit: bool,
    /// A check of the app's start (`/_wasm/check`): there is no database, and
    /// every statement is answered with that error at once.
    pub no_database: bool,
    pub deadline: Instant,
    /// App state (state.rs), when the request may use it.
    pub state: Option<StateCtx>,
    /// The `incr` calls made so far: a resent request's n-th answers as the first's did.
    incrs: u32,
    /// A new-framework app's function call: its statements run on its one
    /// connection, and it reaches nothing else (functions.rs).
    pub function: Option<FnCalls>,
}

/// What app state calls need: the store, the pass's app database and
/// module, and who is asking (a signed-in person's id; None for a guest or
/// nobody).
#[derive(Clone)]
pub struct StateCtx {
    pub store: Arc<Store>,
    pub space: Space,
    pub user: Option<String>,
}

impl Drop for Calls {
    /// The request's `cached` computations end with it: whoever waits on one takes the lead.
    fn drop(&mut self) {
        if let Some(s) = &self.state {
            s.store.request_ended(&s.space.tenant, self.rid);
        }
    }
}

impl Calls {
    #[allow(clippy::too_many_arguments)]
    pub fn new(pass_raw: String, db: String, rid: u64, op: Option<String>, data: Arc<DataClient>, fetcher: Arc<Fetcher>, identity: Arc<Identity>, files: Arc<Files>, deadline: Instant) -> Self {
        Calls {
            pass_raw,
            db,
            rid,
            op,
            seq: 0,
            data,
            pinned: HashMap::new(),
            tx_open: HashSet::new(),
            fetcher,
            identity,
            files,
            queries: 0,
            fetches: 0,
            kill_after_commit: false,
            no_database: false,
            deadline,
            state: None,
            incrs: 0,
            function: None,
        }
    }
}

#[derive(Deserialize)]
struct Head {
    calls: Vec<Value>,
}

/// The first SQL keyword, uppercased, after comments.
fn first_word(sql: &str) -> String {
    let mut s = sql.trim_start();
    loop {
        if let Some(r) = s.strip_prefix("--") {
            s = r.find('\n').map(|i| &r[i + 1..]).unwrap_or("").trim_start();
        } else if let Some(r) = s.strip_prefix("/*") {
            s = r.find("*/").map(|i| &r[i + 2..]).unwrap_or("").trim_start();
        } else {
            break;
        }
    }
    s.chars().take_while(|c| c.is_ascii_alphabetic()).collect::<String>().to_ascii_uppercase()
}
/// Whether a statement only reads (may run again, may run beside others).
pub fn is_read(sql: &str) -> bool {
    let w = first_word(sql);
    let u = sql.to_ascii_uppercase();
    matches!(w.as_str(), "SELECT" | "WITH" | "SHOW" | "VALUES" | "TABLE" | "EXPLAIN")
        && !["INSERT ", "UPDATE ", "DELETE ", "MERGE ", " FOR UPDATE", " FOR SHARE", " FOR NO KEY", "NEXTVAL(", "SETVAL(", "PG_ADVISORY"].iter().any(|x| u.contains(x))
}

pub fn kill_now(what: &str) -> ! {
    let what: String = what.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    log::warn("test hook: exiting after a commit", json!({ "after": what }));
    log::flush();
    std::process::exit(137)
}

fn error_json(e: impl std::fmt::Display) -> String {
    json!({ "e": format!("data service: {e}") }).to_string()
}

/// A pool query: its place in the frame, the statement, its values, its sequence number.
type PoolQuery = (usize, String, Vec<Option<String>>, Option<u32>);

enum ClientStep {
    Query { idx: usize, sql: String, params: Vec<Option<String>>, seq: Option<u32> },
    Release { idx: usize },
}

impl Calls {
    /// Answers one 'C' frame payload (kind byte included) with an 'A' frame payload.
    pub async fn execute(&mut self, payload: &[u8]) -> Vec<u8> {
        let nl = payload.iter().position(|&b| b == b'\n');
        let head_bytes = &payload[1..nl.unwrap_or(payload.len())];
        let mut body_in: &[u8] = nl.map(|i| &payload[i + 1..]).unwrap_or(&[]);
        let calls = match serde_json::from_slice::<Head>(head_bytes) {
            Ok(h) => h.calls,
            Err(e) => return answer(vec![json!({ "e": format!("bad call frame: {e}") }).to_string()], vec![]),
        };
        let n = calls.len();
        let mut rs: Vec<Option<String>> = vec![None; n];
        let mut bodies: Vec<Option<Bytes>> = vec![None; n];
        let mut pool_q: Vec<PoolQuery> = vec![];
        let mut clients: BTreeMap<u32, Vec<ClientStep>> = BTreeMap::new();
        let mut fetches: Vec<(usize, FetchCall, Option<Bytes>)> = vec![];
        let mut states: Vec<StateCall> = vec![];

        let mut function = self.function.take();
        for (idx, call) in calls.into_iter().enumerate() {
            let mut body: Option<&[u8]> = None;
            if let Some(bl) = call.get("bl").and_then(Value::as_u64) {
                let bl = (bl as usize).min(body_in.len());
                body = Some(&body_in[..bl]);
                body_in = &body_in[bl..];
            }
            let kind = call.get("k").and_then(Value::as_str).unwrap_or("");
            if let (Some(f), "q" | "rel" | "st" | "f") = (&mut function, kind) {
                rs[idx] = Some(if kind == "q" {
                    self.queries += 1;
                    let sql = call.get("s").and_then(Value::as_str).unwrap_or("");
                    let params = call.get("p").and_then(|p| serde_json::from_value(p.clone()).ok()).unwrap_or_default();
                    f.query(&self.data, &self.db, &self.pass_raw, self.rid, sql, params).await
                } else {
                    json!({ "e": "a server function reaches only its database" }).to_string()
                });
                continue;
            }
            match kind {
                "q" | "rel" if self.no_database => {
                    if kind == "q" {
                        self.queries += 1;
                    }
                    rs[idx] = Some(if kind == "q" { error_json("there is no database in a check of the app's start") } else { "{\"ok\":true}".into() });
                }
                "q" => {
                    let sql = call.get("s").and_then(Value::as_str).unwrap_or("").to_string();
                    let params: Vec<Option<String>> = call.get("p").and_then(|p| serde_json::from_value(p.clone()).ok()).unwrap_or_default();
                    let c = call.get("c").and_then(Value::as_u64).unwrap_or(0) as u32;
                    self.queries += 1;
                    let seq = self.op.as_ref().map(|_| {
                        self.seq += 1;
                        self.seq
                    });
                    if c == 0 {
                        pool_q.push((idx, sql, params, seq));
                    } else {
                        clients.entry(c).or_default().push(ClientStep::Query { idx, sql, params, seq });
                    }
                }
                "rel" => {
                    let c = call.get("c").and_then(Value::as_u64).unwrap_or(0) as u32;
                    clients.entry(c).or_default().push(ClientStep::Release { idx });
                }
                "st" => {
                    let n = if call.get("o").and_then(Value::as_str) == Some("i") {
                        self.incrs += 1;
                        self.incrs
                    } else {
                        0
                    };
                    states.push(StateCall { idx, call, body: body.map(<[u8]>::to_vec).unwrap_or_default(), n });
                }
                "f" => match serde_json::from_value::<FetchCall>(call.clone()) {
                    Ok(f) => {
                        self.fetches += 1;
                        fetches.push((idx, f, body.map(Bytes::copy_from_slice)));
                    }
                    Err(e) => rs[idx] = Some(json!({ "e": format!("bad fetch call: {e}") }).to_string()),
                },
                _ => {
                    let (r, b) = self.sync_call(kind, &call, body.unwrap_or(&[]));
                    rs[idx] = Some(r);
                    bodies[idx] = b;
                }
            }
        }

        self.function = function;

        // The waiting calls, all at once.
        let pass = self.pass_raw.clone();
        let rid = self.rid;
        let op = self.op.clone();
        let kill = self.kill_after_commit;
        let data = self.data.clone();
        let db = self.db.clone();
        let pool_fut = run_pool(data.clone(), db.clone(), pass.clone(), rid, op.clone(), pool_q, kill);
        let client_futs: Vec<_> = clients
            .into_iter()
            .map(|(c, steps)| {
                let stream = self.pinned.remove(&c);
                let open = self.tx_open.contains(&c);
                run_client(data.clone(), db.clone(), pass.clone(), rid, op.clone(), c, steps, stream, open, kill)
            })
            .collect();
        let left = self.deadline.saturating_duration_since(Instant::now());
        let fetch_futs: Vec<_> = fetches
            .into_iter()
            .map(|(idx, f, body)| {
                let fetcher = self.fetcher.clone();
                async move { (idx, fetcher.fetch(f, body, left).await) }
            })
            .collect();
        let state_fut = run_state(self.state.clone(), rid, op.clone(), self.deadline, states);
        let (pool_out, client_out, fetch_out, state_out) = futures::join!(pool_fut, futures::future::join_all(client_futs), futures::future::join_all(fetch_futs), state_fut);
        for (idx, r) in state_out {
            rs[idx] = Some(r);
        }

        for (idx, r) in pool_out {
            rs[idx] = Some(r);
        }
        for (c, out, stream, open) in client_out {
            for (idx, r) in out {
                rs[idx] = Some(r);
            }
            if let Some(s) = stream {
                self.pinned.insert(c, s);
            }
            if open {
                self.tx_open.insert(c);
            } else {
                self.tx_open.remove(&c);
            }
        }
        for (idx, r) in fetch_out {
            match r {
                Ok(f) => {
                    rs[idx] = Some(
                        json!({ "s": f.status, "st": f.status_text, "h": f.headers, "u": f.url, "rd": f.redirected, "bl": f.body.len() }).to_string(),
                    );
                    bodies[idx] = Some(f.body);
                }
                Err((e, timeout)) => rs[idx] = Some(json!({ "e": e, "timeout": timeout }).to_string()),
            }
        }
        answer(rs.into_iter().map(|r| r.unwrap_or_else(|| "{\"e\":\"no answer\"}".into())).collect(), bodies.into_iter().flatten().collect())
    }

    /// Calls that never wait.
    fn sync_call(&self, kind: &str, call: &Value, body: &[u8]) -> (String, Option<Bytes>) {
        let s = |k: &str| call.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        match kind {
            "jwt" => match self.identity.verify_signature(&s("t")) {
                Ok((payload, alg)) => (json!({ "payload": payload, "alg": alg }).to_string(), None),
                Err(e) => (json!({ "e": e }).to_string(), None),
            },
            "file" => match self.files.get(&s("p")) {
                Some(b) => (json!({ "bl": b.len() }).to_string(), Some(b)),
                None => (json!({ "e": "ENOENT", "code": "ENOENT" }).to_string(), None),
            },
            "stat" => match self.files.stat(&s("p")) {
                Some(("f", z)) => (json!({ "t": "f", "z": z }).to_string(), None),
                Some(_) => (json!({ "t": "d" }).to_string(), None),
                None => ("{}".into(), None),
            },
            "ls" => match self.files.list(&s("p")) {
                Some(names) => (json!({ "n": names }).to_string(), None),
                None => ("{}".into(), None),
            },
            "rand" => {
                let n = call.get("n").and_then(Value::as_u64).unwrap_or(0).min(1 << 20) as usize;
                let mut b = vec![0u8; n];
                let _ = ring::rand::SystemRandom::new().fill(&mut b);
                (json!({ "bl": n }).to_string(), Some(Bytes::from(b)))
            }
            "hash" => match digest_of(&s("a"), body) {
                Some(d) => (json!({ "bl": d.len() }).to_string(), Some(Bytes::from(d))),
                None => (json!({ "e": "Digest method not supported" }).to_string(), None),
            },
            "hmac" => {
                let kl = (call.get("kl").and_then(Value::as_u64).unwrap_or(0) as usize).min(body.len());
                match hmac_of(&s("a"), &body[..kl], &body[kl..]) {
                    Some(tag) => (json!({ "bl": tag.len() }).to_string(), Some(Bytes::from(tag))),
                    None => (json!({ "e": "Invalid digest" }).to_string(), None),
                }
            }
            other => (json!({ "e": format!("unknown host call {other:?}") }).to_string(), None),
        }
    }
}

/// A digest the guest's `crypto.createHash` asked for, or None for one the
/// runner does not compute. md5 is there for what apps use it for (a stable
/// pick from a seed, a cache key), never for security.
fn digest_of(alg: &str, data: &[u8]) -> Option<Vec<u8>> {
    let alg = match alg {
        "md5" => return Some(<md5::Md5 as md5::Digest>::digest(data).to_vec()),
        "sha1" => &digest::SHA1_FOR_LEGACY_USE_ONLY,
        "sha256" => &digest::SHA256,
        "sha384" => &digest::SHA384,
        "sha512" => &digest::SHA512,
        _ => return None,
    };
    Some(digest::digest(alg, data).as_ref().to_vec())
}

/// An HMAC the guest's `crypto.createHmac` asked for, as `digest_of`.
fn hmac_of(alg: &str, key: &[u8], data: &[u8]) -> Option<Vec<u8>> {
    let alg = match alg {
        "md5" => {
            use ::hmac::{KeyInit, Mac};
            let mut mac = ::hmac::Hmac::<md5::Md5>::new_from_slice(key).ok()?;
            mac.update(data);
            return Some(mac.finalize().into_bytes().to_vec());
        }
        "sha1" => hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
        "sha256" => hmac::HMAC_SHA256,
        "sha384" => hmac::HMAC_SHA384,
        "sha512" => hmac::HMAC_SHA512,
        _ => return None,
    };
    Some(hmac::sign(&hmac::Key::new(alg, key), data).as_ref().to_vec())
}

/// An app state call (`k: "st"`): its place in the frame, the call, its body
/// (a value, as JSON text), and for an `incr` its place among the request's.
struct StateCall {
    idx: usize,
    call: Value,
    body: Vec<u8>,
    n: u32,
}

/// The state calls of one frame, in the order the app made them.
async fn run_state(ctx: Option<StateCtx>, rid: u64, op: Option<String>, deadline: Instant, calls: Vec<StateCall>) -> Vec<(usize, String)> {
    let mut out = Vec::with_capacity(calls.len());
    for c in calls {
        let r = match &ctx {
            None => Err("app state is not available here".to_string()),
            Some(ctx) => state_call(ctx, rid, op.as_deref(), deadline, &c).await,
        };
        out.push((c.idx, r.unwrap_or_else(|e| json!({ "e": e }).to_string())));
    }
    out
}

/// The part of a `cached` key that says whose it is, from the verified token
/// alone: the app cannot name another person's entry. None: nothing is
/// stored (`'user'` with nobody signed in: guest tokens carry no id, and an
/// entry shared by every guest could hand one visitor's answer to another).
fn scope_tag(scope: &str, user: Option<&str>) -> Result<Option<String>, String> {
    match (scope, user) {
        ("public" | "", _) => Ok(Some("p".into())),
        ("user", Some(u)) => Ok(Some(format!("u:{u}"))),
        ("user", None) => Ok(None),
        ("signed-in", Some(_)) => Ok(Some("s".into())),
        ("signed-in", None) => Ok(Some("g".into())),
        (other, _) => Err(format!("scope is 'public', 'user' or 'signed-in', not {other:?}")),
    }
}

/// A value sent as JSON text.
fn json_value(body: &[u8]) -> Result<Arc<str>, String> {
    if serde_json::from_slice::<serde::de::IgnoredAny>(body).is_err() {
        return Err("a state value is JSON".into());
    }
    std::str::from_utf8(body).map(Arc::from).map_err(|_| "a state value is JSON".to_string())
}

async fn state_call(ctx: &StateCtx, rid: u64, op: Option<&str>, deadline: Instant, c: &StateCall) -> Result<String, String> {
    let s = |k: &str| c.call.get(k).and_then(Value::as_str).unwrap_or("");
    let key = s("key");
    let ttl = || state::ttl_of(c.call.get("ttl").and_then(Value::as_f64));
    let t = &ctx.space;
    let now = Instant::now();
    let with_value = |v: Option<Arc<str>>| match v {
        Some(v) => format!("{{\"v\":{v}}}"),
        None => "{}".to_string(),
    };
    Ok(match s("o") {
        "g" => with_value(ctx.store.get(t, key, now)?),
        "s" => {
            ctx.store.set(t, key, json_value(&c.body)?, ttl()?, now)?;
            "{}".into()
        }
        "d" => {
            ctx.store.del(t, key)?;
            "{}".into()
        }
        "i" => {
            let by = c.call.get("by").map_or(Some(1.0), Value::as_f64).ok_or("incr adds a number")?;
            let once = op.map(|o| (o.to_string(), c.n));
            format!("{{\"n\":{}}}", state::number_text(ctx.store.incr(t, key, by, ttl()?, once, now)?))
        }
        "a" => json!({ "set": ctx.store.set_if_absent(t, key, json_value(&c.body)?, ttl()?, now)? }).to_string(),
        "l" => {
            let limit = c.call.get("limit").and_then(Value::as_u64).unwrap_or(100).clamp(1, 1000) as usize;
            let items: Vec<String> = ctx.store.list(t, s("prefix"), limit, now).into_iter().map(|(k, v)| format!("[{},{v}]", Value::String(k))).collect();
            format!("{{\"items\":[{}]}}", items.join(","))
        }
        "cg" => match scope_tag(s("sc"), ctx.user.as_deref())? {
            None => "{}".into(),
            Some(scope) => match ctx.store.cached_get(t, &scope, key, rid, deadline).await? {
                Cached::Hit(v) => with_value(Some(v)),
                Cached::Lead(token) => json!({ "t": token }).to_string(),
                Cached::Alone => "{}".into(),
            },
        },
        "cp" => {
            let token = c.call.get("t").and_then(Value::as_u64).ok_or("cached: the lead's token is missing")?;
            let clear = match s("w") {
                "clear" | "" => true,
                "keep" => false,
                other => return Err(format!("onWrite is 'clear' or 'keep', not {other:?}")),
            };
            let Some(scope) = scope_tag(s("sc"), ctx.user.as_deref())? else { return Ok(json!({ "stored": false }).to_string()) };
            match ctx.store.cached_put(t, &scope, key, token, json_value(&c.body)?, ttl()?, clear, now)? {
                Put::Stored => json!({ "stored": true }).to_string(),
                Put::NotStored(why) => json!({ "stored": false, "why": why }).to_string(),
            }
        }
        "cf" => {
            if let (Some(token), Some(scope)) = (c.call.get("t").and_then(Value::as_u64), scope_tag(s("sc"), ctx.user.as_deref())?) {
                ctx.store.cached_fail(t, &scope, key, token);
            }
            "{}".into()
        }
        other => return Err(format!("unknown state operation {other:?}")),
    })
}

/// The pool's queries: one frame (a batch when several).
async fn run_pool(data: Arc<DataClient>, db: String, pass: String, rid: u64, op: Option<String>, qs: Vec<PoolQuery>, kill: bool) -> Vec<(usize, String)> {
    if qs.is_empty() {
        return vec![];
    }
    let all_read = qs.iter().all(|q| is_read(&q.1));
    let retry_ok = all_read || op.is_some();
    if qs.len() == 1 {
        let (idx, sql, params, seq) = &qs[0];
        let frame = json!({ "pass": pass, "r": rid, "c": 0, "s": sql, "p": params, "op": op, "seq": seq.unwrap_or(0) }).to_string();
        let r = match data.call(&db, frame.as_bytes(), retry_ok).await {
            Ok(s) => s,
            Err(e) => error_json(e),
        };
        if kill && !is_read(sql) && !r.starts_with("{\"e\"") {
            kill_now(sql);
        }
        return vec![(*idx, r)];
    }
    let items: Vec<Value> = qs.iter().map(|(_, s, p, seq)| json!({ "s": s, "p": p, "op": op, "seq": seq.unwrap_or(0) })).collect();
    let frame = json!({ "pass": pass, "r": rid, "c": 0, "b": items }).to_string();
    let answers: Vec<String> = match data.call(&db, frame.as_bytes(), retry_ok).await {
        Ok(s) => match serde_json::from_str::<BatchAnswer>(&s) {
            Ok(b) if b.rs.len() == qs.len() => b.rs.into_iter().map(|r| r.get().to_string()).collect(),
            // The service refused the whole frame (a bad pass): every query gets its answer.
            _ => vec![s; qs.len()],
        },
        Err(e) => vec![error_json(e); qs.len()],
    };
    if kill && !all_read && answers.iter().any(|r| !r.starts_with("{\"e\"")) {
        kill_now("a batch with a write");
    }
    qs.iter().map(|q| q.0).zip(answers).collect()
}

#[derive(Deserialize)]
struct BatchAnswer {
    rs: Vec<Box<RawValue>>,
}

/// One client's steps, in order, on its own connection.
#[allow(clippy::too_many_arguments)]
async fn run_client(
    data: Arc<DataClient>,
    db: String,
    pass: String,
    rid: u64,
    op: Option<String>,
    c: u32,
    steps: Vec<ClientStep>,
    mut stream: Option<TcpStream>,
    mut open: bool,
    kill: bool,
) -> (u32, Vec<(usize, String)>, Option<TcpStream>, bool) {
    let mut out = vec![];
    for step in steps {
        match step {
            ClientStep::Query { idx, sql, params, seq } => {
                let frame = json!({ "pass": pass, "r": rid, "c": c, "s": sql, "p": params, "op": op, "seq": seq.unwrap_or(0) }).to_string();
                let (r, s) = data.call_pinned(&db, stream.take(), frame.as_bytes()).await;
                stream = s;
                let r = match r {
                    Ok(r) => r,
                    Err(e) => error_json(e),
                };
                let ok = !r.starts_with("{\"e\"");
                let w = first_word(&sql);
                let committed = match w.as_str() {
                    "BEGIN" | "START" => {
                        open = ok || open;
                        false
                    }
                    "COMMIT" | "END" => {
                        let was = open;
                        open = false;
                        was && ok
                    }
                    "ROLLBACK" | "ABORT" if !sql.to_ascii_uppercase().contains(" TO ") => {
                        open = false;
                        false
                    }
                    _ => !open && ok && !is_read(&sql),
                };
                if kill && committed {
                    kill_now(&sql);
                }
                out.push((idx, r));
            }
            ClientStep::Release { idx } => {
                if let Some(s) = stream.take() {
                    let frame = json!({ "pass": pass, "r": rid, "c": c, "rel": true }).to_string();
                    let (r, s) = data.call_pinned(&db, Some(s), frame.as_bytes()).await;
                    if let (Ok(_), Some(s)) = (&r, s) {
                        data.put_back(s);
                    }
                }
                open = false;
                out.push((idx, "{\"ok\":true}".into()));
            }
        }
    }
    (c, out, stream, open)
}

/// An 'A' frame payload: `A{"rs":[…]}` then, when there are bodies, "\n" and them in order.
fn answer(rs: Vec<String>, bodies: Vec<Bytes>) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + rs.iter().map(String::len).sum::<usize>() + bodies.iter().map(Bytes::len).sum::<usize>());
    out.extend_from_slice(b"A{\"rs\":[");
    for (i, r) in rs.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend_from_slice(r.as_bytes());
    }
    out.extend_from_slice(b"]}");
    if !bodies.is_empty() {
        out.push(b'\n');
        for b in bodies {
            out.extend_from_slice(&b);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_and_words() {
        assert!(is_read("SELECT 1"));
        assert!(is_read("  /* x */ select * from t"));
        assert!(!is_read("INSERT INTO t VALUES (1)"));
        assert!(!is_read("SELECT * FROM t WHERE id = $1 FOR UPDATE OF t"));
        assert_eq!(first_word("-- c\nCOMMIT"), "COMMIT");
    }

    #[tokio::test]
    async fn a_check_has_no_database() {
        // The data address goes nowhere: nothing may be sent to it.
        let data = Arc::new(DataClient::new("127.0.0.1:1".into()));
        let fetcher = Fetcher::new(false, std::time::Duration::from_secs(1), None, None).unwrap();
        let identity = Arc::new(Identity::new(None, None).unwrap());
        let mut c = Calls::new(String::new(), String::new(), 1, None, data, fetcher, identity, Arc::new(Files::default()), Instant::now() + std::time::Duration::from_secs(5));
        c.no_database = true;
        let frame = br#"C{"calls":[{"k":"q","c":0,"s":"SELECT 1","p":[]},{"k":"q","c":3,"s":"INSERT INTO t VALUES (1)","p":[]},{"k":"rel","c":3}]}"#;
        let a = String::from_utf8(c.execute(frame).await).unwrap();
        let v: Value = serde_json::from_str(&a[1..]).unwrap();
        let rs = v["rs"].as_array().unwrap();
        assert!(rs[0]["e"].as_str().unwrap().contains("no database"), "{a}");
        assert!(rs[1]["e"].as_str().unwrap().contains("no database"), "{a}");
        assert_eq!(rs[2]["ok"], true);
        assert_eq!(c.queries, 2);
    }

    #[test]
    fn state_scopes_come_from_the_verified_token() {
        let tag = |sc, u| scope_tag(sc, u).unwrap();
        assert_eq!(tag("public", Some("7")).as_deref(), Some("p"));
        assert_eq!(tag("", None).as_deref(), Some("p"));
        assert_eq!(tag("user", Some("7")).as_deref(), Some("u:7"));
        assert_eq!(tag("user", None), None, "nobody signed in: computed, never stored");
        assert_eq!(tag("signed-in", Some("7")).as_deref(), Some("s"));
        assert_eq!(tag("signed-in", None).as_deref(), Some("g"));
        assert!(scope_tag("members", Some("7")).is_err());
        assert!(json_value(b"{\"a\":[1]}").is_ok());
        assert!(json_value(b"{bad").is_err());
        assert!(json_value(b"").is_err());
    }

    #[test]
    fn digests_as_node_computes_them() {
        let hex = |b: Vec<u8>| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        assert_eq!(hex(digest_of("md5", b"abc").unwrap()), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(hex(digest_of("md5", b"").unwrap()), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(digest_of("sha256", b"abc").unwrap()), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(digest_of("md4", b"abc").is_none());
        // RFC 2104's example.
        assert_eq!(hex(hmac_of("md5", b"Jefe", b"what do ya want for nothing?").unwrap()), "750c783e6ab0b503eaa86e310a5db738");
        assert_eq!(hex(hmac_of("sha256", b"Jefe", b"what do ya want for nothing?").unwrap()), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        assert!(hmac_of("sha224", b"k", b"v").is_none());
    }

    #[test]
    fn answer_frame() {
        let a = answer(vec!["{\"x\":1}".into(), "{\"bl\":2}".into()], vec![Bytes::from_static(b"hi")]);
        assert_eq!(a, b"A{\"rs\":[{\"x\":1},{\"bl\":2}]}\nhi".to_vec());
        assert_eq!(answer(vec![], vec![]), b"A{\"rs\":[]}".to_vec());
    }
}
