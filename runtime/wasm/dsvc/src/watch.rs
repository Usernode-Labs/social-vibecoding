//! The watch port (`DSVC_WATCH_PORT`, 3001): which new-framework databases
//! committed a change to an app table's rows (B7). Table-service replicas
//! (and runners holding `homeroom/state` entries) subscribe on every
//! data-service replica to the databases they hold streams for; each
//! replica signals only the commits it made.
//!
//! Frames as on the main port (`u32 LE length` + JSON):
//!
//! - `{pass, sub: "<db>"}`: subscribes this connection to `<db>`'s signals,
//!   with a pass of scope `watch` (the table service's, 30 minutes) or `fn`
//!   or `room` (the runner's, while it serves the app's calls or holds one of
//!   its rooms), naming that database.
//!   Answered `{sub, exp}`; sent again with a newer pass, it lasts to that
//!   pass's expiry. A refusal is `{sub, e, code: "pass"}`.
//! - `{unsub: "<db>"}`: ends it; answered `{unsub}`.
//! - Sent by the service: `{db: "<db>"}` after each commit that changed an
//!   app table's rows (at most one per commit; several commits before the
//!   frame is written make one), and `{unsub, e, code: "pass"}` when a
//!   subscription's pass expires: subscribe again with a newer one.
//!
//! A signal says only that the database changed, never what.

use crate::service::{check_pass, Mode};
use serde::Deserialize;
use serde_json::json;
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;
use wasm_common::frame;
use wasm_common::pass::{now_s, PassKey, Scope};

/// One watch connection's frames still to write.
#[derive(Default)]
struct Outbox {
    /// Databases with a change not yet written.
    changed: Mutex<BTreeSet<String>>,
    /// Answers and notices, in order.
    notes: Mutex<Vec<String>>,
    wake: Notify,
}

impl Outbox {
    fn note(&self, s: String) {
        self.notes.lock().unwrap().push(s);
        self.wake.notify_one();
    }
}

/// Every subscription of this replica: database → connection → (its pass's expiry, its outbox).
#[derive(Default)]
pub struct Hub {
    subs: Mutex<HashMap<String, HashMap<u64, (u64, Arc<Outbox>)>>>,
    next: AtomicU64,
    pub connections: AtomicU64,
}

impl Hub {
    /// A commit of `db` changed an app table's rows.
    pub fn signal(&self, db: &str) {
        let now = now_s();
        let g = self.subs.lock().unwrap();
        if let Some(subs) = g.get(db) {
            for (exp, out) in subs.values() {
                if *exp >= now {
                    out.changed.lock().unwrap().insert(db.to_string());
                    out.wake.notify_one();
                }
            }
        }
    }

    fn subscribe(&self, db: &str, conn: u64, exp: u64, out: &Arc<Outbox>) {
        let mut g = self.subs.lock().unwrap();
        let e = g.entry(db.to_string()).or_default().entry(conn).or_insert((exp, out.clone()));
        e.0 = e.0.max(exp);
    }

    fn unsubscribe(&self, db: &str, conn: u64) {
        let mut g = self.subs.lock().unwrap();
        if let Some(m) = g.get_mut(db) {
            m.remove(&conn);
            if m.is_empty() {
                g.remove(db);
            }
        }
    }

    fn drop_connection(&self, conn: u64) {
        let mut g = self.subs.lock().unwrap();
        g.retain(|_, m| {
            m.remove(&conn);
            !m.is_empty()
        });
    }

    /// Ends the subscriptions whose pass has expired, telling their connections.
    pub fn expire(&self, now: u64) {
        let mut g = self.subs.lock().unwrap();
        g.retain(|db, m| {
            m.retain(|_, (exp, out)| {
                if *exp >= now {
                    return true;
                }
                out.note(json!({ "unsub": db, "e": "pass expired", "code": "pass" }).to_string());
                false
            });
            !m.is_empty()
        });
    }

    pub fn subscriptions(&self) -> usize {
        self.subs.lock().unwrap().values().map(HashMap::len).sum()
    }
}

#[derive(Deserialize)]
struct WatchFrame {
    #[serde(default)]
    pass: Option<String>,
    #[serde(default)]
    sub: Option<String>,
    #[serde(default)]
    unsub: Option<String>,
}

/// What a subscribe frame is answered: the pass's expiry, or why not.
pub fn admit(key: &PassKey, mode: Mode, pass: &str, db: &str, now: u64) -> Result<u64, String> {
    let p = check_pass(key, mode, pass, now)?;
    if !matches!(p.scope, Scope::Watch | Scope::Fn | Scope::Room) {
        return Err(format!("pass refused: a {} pass does not subscribe", p.scope.name()));
    }
    if p.db != db {
        return Err("pass refused: it names another database".into());
    }
    Ok(p.exp)
}

/// Serves one watch connection until it closes.
pub async fn serve(hub: Arc<Hub>, key: PassKey, mode: Mode, sock: tokio::net::TcpStream) {
    let id = hub.next.fetch_add(1, Relaxed);
    hub.connections.fetch_add(1, Relaxed);
    let (mut rd, mut wr) = sock.into_split();
    let out = Arc::new(Outbox::default());
    let writer = {
        let out = out.clone();
        tokio::spawn(async move {
            loop {
                out.wake.notified().await;
                loop {
                    let notes: Vec<String> = std::mem::take(&mut *out.notes.lock().unwrap());
                    let changed: Vec<String> = std::mem::take(&mut *out.changed.lock().unwrap()).into_iter().collect();
                    if notes.is_empty() && changed.is_empty() {
                        break;
                    }
                    let mut buf = Vec::new();
                    for n in notes {
                        buf.extend(frame::encode(n.as_bytes()));
                    }
                    for db in changed {
                        buf.extend(frame::encode(json!({ "db": db }).to_string().as_bytes()));
                    }
                    if wr.write_all(&buf).await.is_err() {
                        return;
                    }
                }
            }
        })
    };
    while let Ok(b) = frame::read(&mut rd).await {
        let f: WatchFrame = match serde_json::from_slice(&b) {
            Ok(f) => f,
            Err(e) => {
                out.note(json!({ "e": format!("bad frame: {e}") }).to_string());
                continue;
            }
        };
        if let Some(db) = f.unsub {
            hub.unsubscribe(&db, id);
            out.note(json!({ "unsub": db }).to_string());
        } else if let Some(db) = f.sub {
            match admit(&key, mode, f.pass.as_deref().unwrap_or(""), &db, now_s()) {
                Ok(exp) => {
                    hub.subscribe(&db, id, exp, &out);
                    out.note(json!({ "sub": db, "exp": exp }).to_string());
                }
                Err(e) => out.note(json!({ "sub": db, "e": e, "code": "pass" }).to_string()),
            }
        } else {
            out.note(json!({ "e": "a watch frame is sub or unsub" }).to_string());
        }
    }
    hub.drop_connection(id);
    hub.connections.fetch_sub(1, Relaxed);
    writer.abort();
}

/// Listens on the watch port, and ends expired subscriptions every second.
pub async fn listen(hub: Arc<Hub>, key: PassKey, mode: Mode, host: &str, port: u16) -> anyhow::Result<u16> {
    let listener = tokio::net::TcpListener::bind((host, port)).await.map_err(|e| anyhow::anyhow!("listening on {port}: {e}"))?;
    let port = listener.local_addr()?.port();
    let h2 = hub.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            h2.expire(now_s());
        }
    });
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((sock, _)) => {
                    let _ = sock.set_nodelay(true);
                    tokio::spawn(serve(hub.clone(), key.clone(), mode, sock));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    });
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use wasm_common::pass::{generate, sign, Pass, Role};

    fn pass(scope: Scope, db: &str, exp: u64) -> Pass {
        let module = if scope == Scope::Fn { "a".repeat(64) } else { String::new() };
        let decl = matches!(scope, Scope::Fn | Scope::Tables).then(|| "b".repeat(64));
        Pass { v: 1, app: 7, db: db.into(), user: Some(1), role: Some(Role::Member), scope, exp, module, decl, ..Default::default() }
    }

    #[test]
    fn who_may_subscribe() {
        let (pk8, public) = generate().unwrap();
        let key = PassKey::from_base64(&STANDARD.encode(&public)).unwrap();
        let now = 1_800_000_000;
        let db = "app_x";
        let ok = |p: &Pass| admit(&key, Mode::Production, &sign(&pk8, p).unwrap(), db, now);
        assert_eq!(ok(&pass(Scope::Watch, db, now + 1800)), Ok(now + 1800));
        assert_eq!(ok(&pass(Scope::Fn, db, now + 300)), Ok(now + 300));
        assert!(ok(&pass(Scope::Tables, db, now + 60)).unwrap_err().contains("does not subscribe"));
        assert!(ok(&pass(Scope::Watch, "app_y", now + 60)).unwrap_err().contains("another database"));
        assert!(ok(&pass(Scope::Watch, db, now - 1)).unwrap_err().contains("expired"));
        // A preview service refuses a production database's name, as on the main port.
        assert!(admit(&key, Mode::Preview, &sign(&pk8, &pass(Scope::Watch, db, now + 60)).unwrap(), db, now).unwrap_err().contains("twin"));
    }

    async fn next(rd: &mut tokio::net::tcp::OwnedReadHalf) -> serde_json::Value {
        let b = tokio::time::timeout(Duration::from_secs(5), frame::read(rd)).await.expect("a frame in time").unwrap();
        serde_json::from_slice(&b).unwrap()
    }

    #[tokio::test]
    async fn signals_reach_subscribers_only_while_their_pass_lasts() {
        let (pk8, public) = generate().unwrap();
        let key = PassKey::from_base64(&STANDARD.encode(&public)).unwrap();
        let hub = Arc::new(Hub::default());
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (h2, k2) = (hub.clone(), key.clone());
        tokio::spawn(async move {
            loop {
                let (s, _) = listener.accept().await.unwrap();
                tokio::spawn(serve(h2.clone(), k2.clone(), Mode::Production, s));
            }
        });
        let now = now_s();
        let (mut rd, mut wr) = tokio::net::TcpStream::connect(addr).await.unwrap().into_split();
        let send = |v: serde_json::Value| frame::encode(v.to_string().as_bytes());

        // A tables pass is refused; a watch pass subscribes.
        wr.write_all(&send(json!({ "pass": sign(&pk8, &pass(Scope::Tables, "app_x", now + 60)).unwrap(), "sub": "app_x" }))).await.unwrap();
        assert_eq!(next(&mut rd).await["code"], "pass");
        wr.write_all(&send(json!({ "pass": sign(&pk8, &pass(Scope::Watch, "app_x", now + 1800)).unwrap(), "sub": "app_x" }))).await.unwrap();
        assert_eq!(next(&mut rd).await, json!({ "sub": "app_x", "exp": now + 1800 }));
        assert_eq!(hub.subscriptions(), 1);

        // Its database's commits, not another's; several before a write make one frame.
        hub.signal("app_y");
        hub.signal("app_x");
        assert_eq!(next(&mut rd).await, json!({ "db": "app_x" }));
        for _ in 0..3 {
            hub.signal("app_x");
        }
        assert_eq!(next(&mut rd).await, json!({ "db": "app_x" }));

        // Unsubscribed: nothing more.
        wr.write_all(&send(json!({ "unsub": "app_x" }))).await.unwrap();
        assert_eq!(next(&mut rd).await, json!({ "unsub": "app_x" }));
        hub.signal("app_x");
        assert_eq!(hub.subscriptions(), 0);

        // A pass that expires ends its subscription, and says so.
        wr.write_all(&send(json!({ "pass": sign(&pk8, &pass(Scope::Fn, "app_x", now + 300)).unwrap(), "sub": "app_x" }))).await.unwrap();
        assert_eq!(next(&mut rd).await["sub"], "app_x");
        hub.expire(now + 301);
        assert_eq!(next(&mut rd).await, json!({ "unsub": "app_x", "e": "pass expired", "code": "pass" }));
        hub.signal("app_x");
        assert_eq!(hub.subscriptions(), 0);

        // A connection that goes takes its subscriptions with it.
        wr.write_all(&send(json!({ "pass": sign(&pk8, &pass(Scope::Watch, "app_x", now + 1800)).unwrap(), "sub": "app_x" }))).await.unwrap();
        assert_eq!(next(&mut rd).await["exp"], now + 1800);
        drop(wr);
        drop(rd);
        for _ in 0..50 {
            if hub.subscriptions() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(hub.subscriptions(), 0);
    }
}
