//! Live updates (B7): the streams of `GET /_homeroom/v1/live`, held here,
//! and the data service's signals that feed them.
//!
//! A STREAM is `text/event-stream`: `retry: 3000` at once (so the head
//! goes out at once and the gate's wait for an answer ends), a comment
//! every 15 s for the proxies in front, `event: change` when the app's
//! database committed a change to its rows, at most once every 100 ms per
//! database (the first at once, the rest of a burst as one), and the end
//! after 30 minutes or when its `watch` pass expires, whichever is first;
//! the page reconnects (its SDK reads its live lists again whenever the
//! stream opens). It tells that the database changed, not what.
//!
//! SIGNALS. Each data-service replica has a watch port (`DSVC_WATCH_PORT`,
//! 3001) that takes `{pass, sub: "<db>"}` (a `watch` pass) and
//! `{unsub: "<db>"}`, and sends `{db: "<db>"}` after each commit that
//! changed an app table's rows (contract, section 5). This service keeps
//! one connection to every replica (`DSVC_URLS`, read again every 5 s), and
//! subscribes on each to every database it holds a stream for, with the
//! newest pass it holds for that database. When a connection drops, or a
//! replica appears, it subscribes again and sends every stream a `change`,
//! since a signal may have been missed in between.
//!
//! LIMITS: 10,000 streams on a replica of this service and 2,000 for one
//! app (B7); past either the stream is refused with 503, and the page
//! tries again later. People outside the project (visitors.rs) get at most
//! half of an app's, so a link that spreads leaves its members theirs.

use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Notify};
use wasm_common::{frame, log};

pub type Body = UnsyncBoxBody<Bytes, Infallible>;

pub const CHANGE: &[u8] = b"event: change\ndata: {}\n\n";
pub const HEARTBEAT: &[u8] = b": keep-alive\n\n";
/// Messages a slow page may have waiting before more are skipped.
const QUEUE: usize = 16;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const RECONNECT_AFTER: Duration = Duration::from_secs(1);

#[derive(Clone, Debug)]
pub struct Config {
    pub max: usize,
    pub per_app: usize,
    pub heartbeat: Duration,
    pub max_age: Duration,
    /// At most one `change` per database this often.
    pub every: Duration,
    pub retry_ms: u32,
}

impl Default for Config {
    fn default() -> Self {
        Config { max: 10_000, per_app: 2_000, heartbeat: Duration::from_secs(15), max_age: Duration::from_secs(30 * 60), every: Duration::from_millis(100), retry_ms: 3000 }
    }
}

struct Stream {
    id: u64,
    visitor: bool,
    to: mpsc::Sender<Bytes>,
}

/// An app's streams: all of them, and its visitors'.
#[derive(Default)]
struct Open {
    all: usize,
    visitors: usize,
}

struct Db {
    app: u64,
    streams: Vec<Stream>,
    /// The newest `watch` pass held for it, and when it expires.
    pass: String,
    exp: u64,
    last_sent: Option<Instant>,
    pending: bool,
}

#[derive(Default)]
struct Inner {
    dbs: HashMap<String, Db>,
    per_app: HashMap<u64, Open>,
    total: usize,
    next: u64,
}

pub struct Live {
    cfg: Config,
    inner: Mutex<Inner>,
    /// One per replica connection: woken when the subscriptions wanted change.
    watchers: Mutex<Vec<Arc<Notify>>>,
}

/// Why a stream was not opened.
#[derive(Debug, PartialEq, Eq)]
pub enum Full {
    Service,
    App,
}

impl Live {
    pub fn new(cfg: Config) -> Arc<Self> {
        Arc::new(Live { cfg, inner: Mutex::new(Inner::default()), watchers: Mutex::new(vec![]) })
    }

    pub fn count(&self) -> usize {
        self.inner.lock().unwrap().total
    }

    fn poke(&self) {
        for n in self.watchers.lock().unwrap().iter() {
            n.notify_one();
        }
    }

    /// The subscriptions wanted: every database with a stream, and its newest pass.
    pub fn wanted(&self) -> HashMap<String, (String, u64)> {
        self.inner.lock().unwrap().dbs.iter().map(|(db, d)| (db.clone(), (d.pass.clone(), d.exp))).collect()
    }

    /// A stream for `db`, held until its age is up, its pass expires
    /// (`exp`, seconds), or the page goes. `visitor`: for somebody outside
    /// the project.
    pub fn open(self: &Arc<Self>, app: u64, visitor: bool, db: &str, pass: &str, exp: u64, now_s: u64) -> Result<Body, Full> {
        let (tx, mut rx) = mpsc::channel::<Bytes>(QUEUE);
        let (id, poke) = {
            let mut g = self.inner.lock().unwrap();
            if g.total >= self.cfg.max {
                return Err(Full::Service);
            }
            if g.per_app.get(&app).is_some_and(|n| n.all >= self.cfg.per_app || (visitor && n.visitors >= self.cfg.per_app.div_ceil(2))) {
                return Err(Full::App);
            }
            g.next += 1;
            g.total += 1;
            let open = g.per_app.entry(app).or_default();
            open.all += 1;
            open.visitors += usize::from(visitor);
            let id = g.next;
            let mut poke = false;
            let d = g.dbs.entry(db.to_string()).or_insert_with(|| {
                poke = true;
                Db { app, streams: vec![], pass: pass.to_string(), exp, last_sent: None, pending: false }
            });
            if exp > d.exp {
                d.pass = pass.to_string();
                d.exp = exp;
                poke = true;
            }
            d.streams.push(Stream { id, visitor, to: tx.clone() });
            (id, poke)
        };
        if poke {
            self.poke();
        }
        let _ = tx.try_send(Bytes::from(format!("retry: {}\n\n", self.cfg.retry_ms)));
        let me = self.clone();
        let db = db.to_string();
        let beat = self.cfg.heartbeat;
        let age = self.cfg.max_age.min(Duration::from_secs(exp.saturating_sub(now_s)));
        tokio::spawn(async move {
            let until = tokio::time::Instant::now() + age;
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + beat, beat);
            loop {
                tokio::select! {
                    _ = ticks.tick() => {
                        if let Err(mpsc::error::TrySendError::Closed(_)) = tx.try_send(Bytes::from_static(HEARTBEAT)) {
                            break;
                        }
                    }
                    _ = tokio::time::sleep_until(until) => break,
                    _ = tx.closed() => break,
                }
            }
            me.remove(&db, id);
        });
        let body = StreamBody::new(futures::stream::poll_fn(move |cx| rx.poll_recv(cx).map(|b| b.map(|b| Ok::<_, Infallible>(Frame::data(b))))));
        Ok(body.boxed_unsync())
    }

    fn remove(&self, db: &str, id: u64) {
        let gone_db = {
            let mut g = self.inner.lock().unwrap();
            let Some(d) = g.dbs.get_mut(db) else { return };
            let Some(at) = d.streams.iter().position(|s| s.id == id) else { return };
            let gone = d.streams.remove(at);
            let (app, empty) = (d.app, d.streams.is_empty());
            if empty {
                g.dbs.remove(db);
            }
            g.total -= 1;
            if let Some(n) = g.per_app.get_mut(&app) {
                n.all -= 1;
                n.visitors -= usize::from(gone.visitor);
                if n.all == 0 {
                    g.per_app.remove(&app);
                }
            }
            empty
        };
        if gone_db {
            self.poke();
        }
    }

    fn send(d: &Db) {
        for s in &d.streams {
            // A page with a full queue has a change waiting already.
            let _ = s.to.try_send(Bytes::from_static(CHANGE));
        }
    }

    /// `db` committed a change: its streams hear it now, or once `every`
    /// has passed since the last time they did.
    pub fn changed(self: &Arc<Self>, db: &str) {
        let wait = {
            let mut g = self.inner.lock().unwrap();
            let Some(d) = g.dbs.get_mut(db) else { return };
            if d.pending {
                return;
            }
            let now = Instant::now();
            match d.last_sent.map(|t| now.duration_since(t)) {
                Some(since) if since < self.cfg.every => {
                    d.pending = true;
                    self.cfg.every - since
                }
                _ => {
                    d.last_sent = Some(now);
                    Self::send(d);
                    return;
                }
            }
        };
        let me = self.clone();
        let db = db.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let mut g = me.inner.lock().unwrap();
            if let Some(d) = g.dbs.get_mut(&db) {
                d.pending = false;
                d.last_sent = Some(Instant::now());
                Self::send(d);
            }
        });
    }

    /// Every stream hears a change (a watch connection dropped or a replica appeared).
    pub fn changed_all(self: &Arc<Self>) {
        let dbs: Vec<String> = self.inner.lock().unwrap().dbs.keys().cloned().collect();
        for db in dbs {
            self.changed(&db);
        }
    }

    /// Keeps a watch connection to every data-service replica `urls` name,
    /// on `port`; looked up again every 5 s. Runs for the life of the service.
    pub async fn watch(self: Arc<Self>, urls: Vec<String>, port: u16) {
        let mut tasks: HashMap<SocketAddr, (tokio::task::JoinHandle<()>, Arc<Notify>)> = HashMap::new();
        loop {
            match crate::data::lookup(&urls).await {
                Ok(addrs) => {
                    let want: HashSet<SocketAddr> = addrs.iter().map(|a| SocketAddr::new(a.ip(), port)).collect();
                    tasks.retain(|a, (h, _)| {
                        let keep = want.contains(a);
                        if !keep {
                            h.abort();
                        }
                        keep
                    });
                    for a in want {
                        tasks.entry(a).or_insert_with(|| {
                            let n = Arc::new(Notify::new());
                            (tokio::spawn(replica(self.clone(), a, n.clone())), n)
                        });
                    }
                    *self.watchers.lock().unwrap() = tasks.values().map(|(_, n)| n.clone()).collect();
                }
                Err(e) => log::warn("data service lookup failed", json!({ "reason": e.to_string() })),
            }
            tokio::time::sleep(crate::data::LOOKUP_EVERY).await;
        }
    }
}

/// Sends what the subscriptions wanted differ by from those `sent`.
async fn sync(live: &Live, w: &mut tokio::net::tcp::OwnedWriteHalf, sent: &mut HashMap<String, u64>) -> std::io::Result<()> {
    let wanted = live.wanted();
    let mut out = vec![];
    for (db, (pass, exp)) in &wanted {
        if sent.get(db).is_none_or(|e| e < exp) {
            out.extend(frame::encode(json!({ "pass": pass, "sub": db }).to_string().as_bytes()));
            sent.insert(db.clone(), *exp);
        }
    }
    let gone: Vec<String> = sent.keys().filter(|db| !wanted.contains_key(*db)).cloned().collect();
    for db in gone {
        out.extend(frame::encode(json!({ "unsub": db }).to_string().as_bytes()));
        sent.remove(&db);
    }
    if !out.is_empty() {
        w.write_all(&out).await?;
    }
    Ok(())
}

/// One replica's watch connection, kept for as long as the replica is listed.
async fn replica(live: Arc<Live>, addr: SocketAddr, notify: Arc<Notify>) {
    let mut failures = 0u32;
    loop {
        let s = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(s)) => s,
            other => {
                if failures == 0 {
                    let why = match other {
                        Ok(Err(e)) => e.to_string(),
                        _ => "timed out".into(),
                    };
                    log::warn("watch connection failed", json!({ "replica": addr.to_string(), "reason": why }));
                }
                failures += 1;
                tokio::time::sleep(RECONNECT_AFTER).await;
                continue;
            }
        };
        let _ = s.set_nodelay(true);
        let (mut r, mut w) = s.into_split();
        let mut sent = HashMap::new();
        if sync(&live, &mut w, &mut sent).await.is_err() {
            tokio::time::sleep(RECONNECT_AFTER).await;
            continue;
        }
        if failures > 0 {
            log::info("watch connection back", json!({ "replica": addr.to_string() }));
        }
        // Subscribed again (or for the first time on a replica that appeared):
        // what was missed meanwhile, every stream reads again.
        live.changed_all();
        let l2 = live.clone();
        let mut reader = tokio::spawn(async move {
            while let Ok(b) = frame::read(&mut r).await {
                match serde_json::from_slice::<Value>(&b) {
                    Ok(v) => {
                        if let Some(db) = v.get("db").and_then(Value::as_str) {
                            l2.changed(db);
                        } else if v.get("unsub").is_some() {
                            // An unsubscribe answered, or a pass that ran out:
                            // its streams end with it, and a newer one
                            // subscribes again when its stream opens.
                        } else if let Some(e) = v.get("e") {
                            log::warn("watch refused", json!({ "replica": addr.to_string(), "db": v.get("sub"), "reason": e }));
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        loop {
            tokio::select! {
                _ = &mut reader => break,
                _ = notify.notified() => {
                    if sync(&live, &mut w, &mut sent).await.is_err() {
                        reader.abort();
                        break;
                    }
                }
            }
        }
        log::warn("watch connection dropped", json!({ "replica": addr.to_string() }));
        failures = 1;
        tokio::time::sleep(RECONNECT_AFTER).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live(max: usize, per_app: usize) -> Arc<Live> {
        Live::new(Config { max, per_app, heartbeat: Duration::from_millis(80), max_age: Duration::from_millis(600), every: Duration::from_millis(50), retry_ms: 3000 })
    }
    async fn next(body: &mut Body) -> Option<Bytes> {
        match tokio::time::timeout(Duration::from_millis(300), body.frame()).await {
            Ok(Some(Ok(f))) => f.into_data().ok(),
            _ => None,
        }
    }
    /// The next frame that is not a heartbeat.
    async fn next_event(body: &mut Body) -> Option<Bytes> {
        loop {
            match next(body).await {
                Some(b) if b == HEARTBEAT => continue,
                other => return other,
            }
        }
    }
    const NOW: u64 = 1_800_000_000;

    #[tokio::test]
    async fn a_stream_opens_with_retry_and_hears_its_database_only() {
        let l = live(10, 10);
        let mut a = l.open(1, false, "app_a", "P1", NOW + 1800, NOW).unwrap();
        let mut b = l.open(2, false, "app_b", "P2", NOW + 1800, NOW).unwrap();
        assert_eq!(next(&mut a).await.as_deref(), Some(&b"retry: 3000\n\n"[..]));
        assert_eq!(next(&mut b).await.as_deref(), Some(&b"retry: 3000\n\n"[..]));
        l.changed("app_a");
        assert_eq!(next_event(&mut a).await.as_deref(), Some(CHANGE), "the first change goes at once");
        assert_eq!(next_event(&mut b).await, None, "the other database heard nothing");
        l.changed("app_nobody");
    }

    #[tokio::test]
    async fn a_burst_is_one_change_then_one_more() {
        let l = live(10, 10);
        let mut a = l.open(1, false, "app_a", "P", NOW + 1800, NOW).unwrap();
        next(&mut a).await;
        let t0 = Instant::now();
        for _ in 0..10 {
            l.changed("app_a");
        }
        assert_eq!(next_event(&mut a).await.as_deref(), Some(CHANGE));
        assert_eq!(next_event(&mut a).await.as_deref(), Some(CHANGE), "the rest of the burst, once");
        assert!(t0.elapsed() >= Duration::from_millis(45), "not before `every` has passed");
        assert_eq!(next_event(&mut a).await, None);
    }

    #[tokio::test]
    async fn heartbeats_then_the_end_at_its_age_or_its_pass() {
        let l = live(10, 10);
        let mut a = l.open(1, false, "app_a", "P", NOW + 1800, NOW).unwrap();
        next(&mut a).await;
        assert_eq!(next(&mut a).await.as_deref(), Some(HEARTBEAT));
        let t0 = Instant::now();
        while tokio::time::timeout(Duration::from_secs(2), a.frame()).await.ok().flatten().is_some() {}
        assert!(t0.elapsed() < Duration::from_millis(900), "ended at its age");
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(l.count(), 0);
        assert!(l.wanted().is_empty(), "nothing left to subscribe to");
        // A pass that expires sooner ends it sooner.
        let mut b = l.open(1, false, "app_a", "P", NOW, NOW).unwrap();
        next(&mut b).await;
        assert!(tokio::time::timeout(Duration::from_millis(200), b.frame()).await.ok().flatten().is_none());
    }

    #[tokio::test]
    async fn the_newest_pass_is_the_one_subscribed_with() {
        let l = live(10, 10);
        let _a = l.open(1, false, "app_a", "OLD", NOW + 100, NOW).unwrap();
        let _b = l.open(1, false, "app_a", "NEW", NOW + 200, NOW).unwrap();
        let _c = l.open(1, false, "app_a", "OLDER", NOW + 50, NOW).unwrap();
        assert_eq!(l.wanted()["app_a"], ("NEW".to_string(), NOW + 200));
    }

    #[tokio::test]
    async fn limits() {
        let l = live(3, 2);
        let _a1 = l.open(1, false, "app_a", "P", NOW + 1800, NOW).unwrap();
        let _a2 = l.open(1, false, "app_a2", "P", NOW + 1800, NOW).unwrap();
        assert_eq!(l.open(1, false, "app_a", "P", NOW + 1800, NOW).unwrap_err(), Full::App, "two for one app");
        let _b = l.open(2, false, "app_b", "P", NOW + 1800, NOW).unwrap();
        assert_eq!(l.open(3, false, "app_c", "P", NOW + 1800, NOW).unwrap_err(), Full::Service);
        drop(_a1);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(l.open(3, false, "app_c", "P", NOW + 1800, NOW).is_ok(), "room again once a page goes");
    }

    #[tokio::test]
    async fn visitors_leave_half_of_an_app_to_its_members() {
        let l = live(100, 4);
        let open = |visitor| l.open(1, visitor, "app_a", "P", NOW + 1800, NOW);
        let v1 = open(true).unwrap();
        let _v2 = open(true).unwrap();
        assert_eq!(open(true).unwrap_err(), Full::App, "half of four");
        let _m1 = open(false).unwrap();
        let _m2 = open(false).unwrap();
        assert_eq!(open(false).unwrap_err(), Full::App, "all four");
        drop(v1);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(open(true).is_ok(), "a visitor's place is free again");
    }

    /// A stand-in watch port: what was sent to it, and signals sent back.
    #[tokio::test]
    async fn subscribes_on_each_replica_and_hears_its_signals() {
        // Streams that outlive the reconnect (the other tests' end at 600 ms).
        let l = Live::new(Config { max_age: Duration::from_secs(60), ..Config::default() });
        async fn read(sock: &mut TcpStream) -> Value {
            let b = tokio::time::timeout(Duration::from_secs(3), frame::read(sock)).await.expect("a frame within 3 s").unwrap();
            serde_json::from_slice(&b).unwrap()
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut a = l.open(1, false, "app_a", "PA", NOW + 1800, NOW).unwrap();
        next(&mut a).await;
        let watcher = tokio::spawn(l.clone().watch(vec![format!("127.0.0.1:{port}")], port));
        let (mut sock, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await.unwrap().unwrap();
        assert_eq!(read(&mut sock).await, json!({ "pass": "PA", "sub": "app_a" }));
        // Connected: every stream reads again.
        assert_eq!(next_event(&mut a).await.as_deref(), Some(CHANGE));
        tokio::time::sleep(Duration::from_millis(120)).await;
        // A signal for its database reaches it.
        frame::write(&mut sock, br#"{"db":"app_a"}"#).await.unwrap();
        assert_eq!(next_event(&mut a).await.as_deref(), Some(CHANGE));
        // A second database's stream subscribes; its end unsubscribes.
        let b = l.open(2, false, "app_b", "PB", NOW + 1800, NOW).unwrap();
        assert_eq!(read(&mut sock).await, json!({ "pass": "PB", "sub": "app_b" }));
        drop(b);
        assert_eq!(read(&mut sock).await, json!({ "unsub": "app_b" }));
        // The connection drops: it comes back, subscribes again, and the streams read again.
        drop(sock);
        tokio::time::sleep(Duration::from_millis(60)).await;
        let (mut sock, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await.unwrap().unwrap();
        assert_eq!(read(&mut sock).await, json!({ "pass": "PA", "sub": "app_a" }));
        assert_eq!(next_event(&mut a).await.as_deref(), Some(CHANGE));
        watcher.abort();
    }
}
