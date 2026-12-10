//! Function state's signals (B7): `homeroom/state`'s `'clear'` entries of a
//! new-framework app are dropped when its database commits a change, which
//! may come from the table service, never through this runner.
//!
//! Each data-service replica has a watch port (`DSVC_WATCH_PORT`, 3001;
//! here `WASM_DATA_WATCH_PORT`) that takes `{pass, sub: "<db>"}` and
//! `{unsub: "<db>"}`, and sends `{db: "<db>"}` after each commit that
//! changed an app table's rows (contract, section 5). The runner holds no
//! `watch` pass: the watch port also takes a live `fn` pass naming the
//! database, which the runner has while it serves that app's function
//! calls. So a function call of an app that holds `'clear'` entries
//! (`Watcher::hold`) subscribes its database, on every replica, with the
//! newest pass of its calls; each later call brings a newer one.
//!
//! When the pass runs out (the app idle for its five minutes) the service
//! ends the subscription, and the app's `'clear'` entries are dropped rather
//! than subscribed again: nothing would tell this runner of a change
//! meanwhile (the fourth review). When a connection drops, or a replica
//! appears, every database is subscribed again and its `'clear'` entries
//! dropped, since a signal may have been missed in between.

use crate::state::{Store, Tenant};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::Notify;
use wasm_common::pass::now_s;
use wasm_common::{frame, log};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const RECONNECT_AFTER: Duration = Duration::from_secs(1);
const LOOKUP_EVERY: Duration = Duration::from_secs(10);

struct Sub {
    tenant: Tenant,
    /// The newest `fn` pass held for its database, and when it expires.
    pass: String,
    exp: u64,
}

pub struct Watcher {
    store: Arc<Store>,
    /// The data service's address (its replicas by DNS) and the watch port.
    addr: String,
    port: u16,
    /// The connections start with the first database watched.
    started: std::sync::Once,
    subs: Mutex<HashMap<String, Sub>>,
    /// One per replica's connection: told when the subscriptions change.
    pokes: Mutex<Vec<Arc<Notify>>>,
}

impl Watcher {
    pub fn new(store: Arc<Store>, addr: String, port: u16) -> Arc<Self> {
        Arc::new(Watcher { store, addr, port, started: std::sync::Once::new(), subs: Mutex::new(HashMap::new()), pokes: Mutex::new(vec![]) })
    }

    fn poke(&self) {
        for n in self.pokes.lock().unwrap().iter() {
            n.notify_one();
        }
    }

    /// A function call of `tenant` with `pass` (scope `fn`, expiring at
    /// `exp`): its database is watched while the app holds `'clear'`
    /// entries, with the newest pass.
    pub fn hold(self: &Arc<Self>, tenant: &Tenant, pass: &str, exp: u64) {
        let mut subs = self.subs.lock().unwrap();
        match subs.get_mut(&tenant.1) {
            Some(s) if s.exp >= exp => return,
            Some(s) => {
                s.pass = pass.to_string();
                s.exp = exp;
            }
            None => {
                if !self.store.holds_clear(tenant) {
                    return;
                }
                subs.insert(tenant.1.clone(), Sub { tenant: tenant.clone(), pass: pass.to_string(), exp });
            }
        }
        drop(subs);
        let w = self.clone();
        self.started.call_once(|| {
            tokio::spawn(w.run());
        });
        self.poke();
    }

    /// The databases to subscribe, each with its newest pass.
    fn wanted(&self) -> HashMap<String, (String, u64)> {
        self.subs.lock().unwrap().iter().map(|(db, s)| (db.clone(), (s.pass.clone(), s.exp))).collect()
    }

    pub fn count(&self) -> usize {
        self.subs.lock().unwrap().len()
    }

    /// `db` committed a change.
    fn changed(&self, db: &str) {
        let t = self.subs.lock().unwrap().get(db).map(|s| s.tenant.clone());
        if let Some(t) = t {
            self.store.written(&t);
        }
    }

    /// Every watched database may have changed unseen.
    fn changed_all(&self) {
        let ts: Vec<Tenant> = self.subs.lock().unwrap().values().map(|s| s.tenant.clone()).collect();
        for t in ts {
            self.store.written(&t);
        }
    }

    /// The service ended `db`'s subscription (its pass ran out, or it was
    /// refused): with no newer pass, the database is no longer watched and
    /// its `'clear'` entries go.
    fn ended(&self, db: &str, now: u64) {
        let gone = {
            let mut subs = self.subs.lock().unwrap();
            match subs.get(db) {
                Some(s) if s.exp <= now + 1 => subs.remove(db).map(|s| s.tenant),
                _ => None,
            }
        };
        if let Some(t) = gone {
            self.store.written(&t);
            self.poke();
        }
    }

    /// Subscriptions whose pass has run out: dropped, with their `'clear'` entries.
    pub fn sweep(&self, now: u64) {
        let gone: Vec<Tenant> = {
            let mut subs = self.subs.lock().unwrap();
            let dbs: Vec<String> = subs.iter().filter(|(_, s)| s.exp <= now).map(|(db, _)| db.clone()).collect();
            dbs.iter().filter_map(|db| subs.remove(db)).map(|s| s.tenant).collect()
        };
        if !gone.is_empty() {
            for t in &gone {
                self.store.written(t);
            }
            self.poke();
        }
    }

    /// Keeps a watch connection to every data-service replica the address
    /// names, on the watch port, looked up again every 10 s; and sweeps every
    /// second. Runs for the life of the runner, from the first database watched.
    async fn run(self: Arc<Self>) {
        let (addr, port) = (self.addr.clone(), self.port);
        {
            let w = self.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    w.sweep(now_s());
                }
            });
        }
        let mut tasks: HashMap<SocketAddr, (tokio::task::JoinHandle<()>, Arc<Notify>)> = HashMap::new();
        loop {
            match tokio::net::lookup_host(addr.as_str()).await {
                Ok(addrs) => {
                    let want: HashSet<SocketAddr> = addrs.map(|a| SocketAddr::new(a.ip(), port)).collect();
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
                    *self.pokes.lock().unwrap() = tasks.values().map(|(_, n)| n.clone()).collect();
                }
                Err(e) => log::warn("data service lookup failed (watch)", json!({ "reason": e.to_string() })),
            }
            tokio::time::sleep(LOOKUP_EVERY).await;
        }
    }
}

/// Sends what the subscriptions wanted differ by from those `sent`.
async fn sync(w: &Watcher, out: &mut tokio::net::tcp::OwnedWriteHalf, sent: &mut HashMap<String, u64>) -> std::io::Result<()> {
    let wanted = w.wanted();
    let mut buf = vec![];
    for (db, (pass, exp)) in &wanted {
        if sent.get(db).is_none_or(|e| e < exp) {
            buf.extend(frame::encode(json!({ "pass": pass, "sub": db }).to_string().as_bytes()));
            sent.insert(db.clone(), *exp);
        }
    }
    let gone: Vec<String> = sent.keys().filter(|db| !wanted.contains_key(*db)).cloned().collect();
    for db in gone {
        buf.extend(frame::encode(json!({ "unsub": db }).to_string().as_bytes()));
        sent.remove(&db);
    }
    if !buf.is_empty() {
        out.write_all(&buf).await?;
    }
    Ok(())
}

/// One replica's watch connection, kept for as long as the replica is listed.
async fn replica(w: Arc<Watcher>, addr: SocketAddr, poke: Arc<Notify>) {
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
        let (mut r, mut out) = s.into_split();
        let mut sent = HashMap::new();
        if sync(&w, &mut out, &mut sent).await.is_err() {
            tokio::time::sleep(RECONNECT_AFTER).await;
            continue;
        }
        if failures > 0 {
            log::info("watch connection back", json!({ "replica": addr.to_string() }));
        }
        // Subscribed again (or on a replica that appeared): what was missed meanwhile is dropped.
        w.changed_all();
        let w2 = w.clone();
        let mut reader = tokio::spawn(async move {
            while let Ok(b) = frame::read(&mut r).await {
                let Ok(v) = serde_json::from_slice::<Value>(&b) else { break };
                if let Some(db) = v.get("db").and_then(Value::as_str) {
                    w2.changed(db);
                } else if let Some(db) = v.get("unsub").and_then(Value::as_str) {
                    if v.get("e").is_some() {
                        w2.ended(db, now_s());
                    }
                } else if let Some(e) = v.get("e") {
                    log::warn("watch refused", json!({ "replica": addr.to_string(), "db": v.get("sub"), "reason": e }));
                    if let Some(db) = v.get("sub").and_then(Value::as_str) {
                        w2.ended(db, now_s());
                    }
                }
            }
        });
        loop {
            tokio::select! {
                _ = &mut reader => break,
                _ = poke.notified() => {
                    if sync(&w, &mut out, &mut sent).await.is_err() {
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
    use crate::state::{Config, Space};
    use std::time::Instant;

    fn store() -> Arc<Store> {
        Arc::new(Store::new(Config { app_bytes: 64 << 10, app_keys: 100, budget: 1 << 20, idle_clear: Duration::from_secs(30) }))
    }

    /// A `'clear'` entry, as a `cached` read makes one.
    async fn cached(s: &Store, t: &Tenant) {
        let sp = Space { tenant: t.clone(), module: Arc::from("m") };
        s.touch(&sp, Instant::now());
        let token = match s.cached_get(&sp, "p", "k", 1, Instant::now() + Duration::from_secs(1)).await {
            Ok(crate::state::Cached::Lead(t)) => t,
            other => panic!("a lead, not {other:?}"),
        };
        s.cached_put(&sp, "p", "k", token, Arc::from("1"), Duration::from_secs(60), true, Instant::now()).unwrap();
        s.request_ended(t, 1);
    }

    #[tokio::test]
    async fn only_an_app_with_clear_entries_is_watched_and_the_newest_pass_kept() {
        let s = store();
        let w = Watcher::new(s.clone(), "127.0.0.1:1".into(), 1);
        let t: Tenant = (1, "app_a".into());
        // Far ahead: the sweep that runs once a second never meets them.
        let b = now_s() + 10_000;
        w.hold(&t, "P1", b + 100);
        assert_eq!(w.count(), 0, "nothing to drop: not watched");
        cached(&s, &t).await;
        w.hold(&t, "P1", b + 100);
        w.hold(&t, "P0", b + 90);
        assert_eq!(w.wanted()["app_a"], ("P1".to_string(), b + 100), "an older pass changes nothing");
        w.hold(&t, "P2", b + 200);
        assert_eq!(w.wanted()["app_a"], ("P2".to_string(), b + 200));
        // A signal drops the entries.
        assert!(s.holds_clear(&t));
        w.changed("app_a");
        assert!(!s.holds_clear(&t));
        // The pass runs out: the subscription goes, and with it what it kept fresh.
        cached(&s, &t).await;
        w.ended("app_a", b + 150);
        assert_eq!(w.count(), 1, "a newer pass is held: still watched");
        w.ended("app_a", b + 200);
        assert_eq!(w.count(), 0);
        assert!(!s.holds_clear(&t));
        cached(&s, &t).await;
        w.hold(&t, "P3", b + 300);
        w.sweep(b + 301);
        assert_eq!(w.count(), 0);
        assert!(!s.holds_clear(&t), "swept with its entries");
    }

    #[tokio::test]
    async fn subscribes_on_a_replica_and_hears_its_signals() {
        let s = store();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let w = Watcher::new(s.clone(), format!("127.0.0.1:{port}"), port);
        let t: Tenant = (1, "app_a".into());
        cached(&s, &t).await;
        w.hold(&t, "PA", now_s() + 300);
        let (mut sock, _) = listener.accept().await.unwrap();
        let got: Value = serde_json::from_slice(&frame::read(&mut sock).await.unwrap()).unwrap();
        assert_eq!(got, json!({ "pass": "PA", "sub": "app_a" }));
        sock.write_all(&frame::encode(br#"{"db":"app_a"}"#)).await.unwrap();
        for _ in 0..100 {
            if !s.holds_clear(&t) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!s.holds_clear(&t), "a signal drops the app's 'clear' entries");
        // The pass ran out at the service (its expiry set to now, as if it
        // had): it unsubscribes, and nothing is subscribed again.
        cached(&s, &t).await;
        w.subs.lock().unwrap().get_mut("app_a").unwrap().exp = now_s();
        sock.write_all(&frame::encode(br#"{"unsub":"app_a","e":"pass expired","code":"pass"}"#)).await.unwrap();
        for _ in 0..100 {
            if w.count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(w.count(), 0);
        assert!(!s.holds_clear(&t));
        let got: Value = serde_json::from_slice(&frame::read(&mut sock).await.unwrap()).unwrap();
        assert_eq!(got, json!({ "unsub": "app_a" }));
    }
}
