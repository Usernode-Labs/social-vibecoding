//! Connections to the preview Postgres: a pool per twin database, under one
//! cap for the whole replica. In production mode, the same to the main
//! Postgres: a pool per app's production database.
//!
//! Each twin database has its own owner login (`<db>_owner`, password
//! `hex(HMAC-SHA256(WASM_DB_SECRET, db))`), and each production database its
//! own Wasm login (`<db>_wasm`, the same with the production secret), so a
//! connection belongs to one database and is never lent to another. When the cap is reached, an idle
//! connection of another database, picked at random, is closed to make room.
//! Not the least recently used one: busy apps come back at a steady pace, so
//! with more of them than the cap that is the one needed next, and a replica a
//! few apps over its cap logged in for every request (simulated: 1.0 logins a
//! request 4 apps over a cap of 100, 0.08 picking at random).
//! Idle connections close after IDLE_MS. The server's address is looked up
//! once and kept (a lookup per connection cost 36 ms across sites in the
//! validation run), and looked up again only after a connection fails.
//!
//! LOGINS. A new connection is a login: a new server process, the password
//! check, the database's catalog read again and every statement prepared
//! again, a few milliseconds of the server's CPU. At most LOGINS of them are
//! made at once by a replica; the rest wait their turn. With no bound, 200
//! busy apps (27 Nov validation run) had Postgres spend its CPU on logins,
//! each took 124 ms, and requests queued for minutes.
//!
//! WAITING. A caller that finds no idle connection of its database and no
//! room waits, in arrival order, up to 10 s. A connection handed back goes
//! first to a caller waiting for the same database, which needs no login;
//! room (a connection closed, or an idle one of another database) goes to
//! the first caller that can use it. The service never drops a `get` midway,
//! so a grant always reaches its caller or is taken back.

use anyhow::{anyhow, bail, Result};
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Semaphore};
use tokio_postgres::{Client, NoTls, Statement};
use wasm_common::log;

/// Prepared statements kept per connection; past this the cache starts over.
const STATEMENTS_PER_CONN: usize = 256;
/// How long a caller waits for a connection, its login included.
const WAIT: Duration = Duration::from_secs(10);

pub struct Conn {
    pub client: Client,
    statements: HashMap<String, Statement>,
    last: Instant,
    /// Whether a transaction is open on it (tracked from what ran).
    pub in_tx: bool,
}

impl Conn {
    pub async fn prepare(&mut self, sql: &str) -> Result<Statement, tokio_postgres::Error> {
        if let Some(s) = self.statements.get(sql) {
            return Ok(s.clone());
        }
        let s = self.client.prepare(sql).await?;
        if self.statements.len() >= STATEMENTS_PER_CONN {
            self.statements.clear();
        }
        self.statements.insert(sql.to_string(), s.clone());
        Ok(s)
    }
    pub fn forget(&mut self, sql: &str) {
        self.statements.remove(sql);
    }
}

#[derive(Default)]
struct DbPool {
    idle: Vec<Conn>,
    /// Its connections, idle or held, and room reserved for one being opened.
    open: usize,
    /// Its callers in the queue.
    waiting: usize,
}

/// What a waiting caller is given: a connection of its database, or room to open one.
enum Grant {
    Conn(Box<Conn>),
    Room,
}

struct Waiter {
    id: u64,
    db: String,
    tx: oneshot::Sender<Grant>,
}

#[derive(Default)]
struct Inner {
    dbs: HashMap<String, DbPool>,
    open: usize,
    peak: usize,
    queue: VecDeque<Waiter>,
    next_id: u64,
    /// The random pick's state (splitmix64).
    rng: u64,
}

#[derive(Default)]
pub struct Stats {
    pub opens: AtomicU64,
    pub open_failures: AtomicU64,
    pub open_us: AtomicU64,
    pub evictions: AtomicU64,
    pub idle_closed: AtomicU64,
    pub waits: AtomicU64,
    pub wait_us: AtomicU64,
    pub wait_us_max: AtomicU64,
    pub handed: AtomicU64,
    pub timeouts: AtomicU64,
    pub statements: AtomicU64,
    pub replays: AtomicU64,
    pub errors: AtomicU64,
    pub refused: AtomicU64,
}

pub struct PoolConfig {
    pub host: String,
    pub port: u16,
    pub secret: String,
    /// Production mode: log in as the database's `<db>_wasm` and become its
    /// `<db>_owner` (service.rs, "Modes"); else as its `<db>_owner`.
    pub production: bool,
    pub cap: usize,
    pub per_db: usize,
    pub logins: usize,
    pub idle: Duration,
    pub statement_timeout_ms: u64,
    pub idle_tx_timeout_ms: u64,
}

pub struct Pools {
    m: Mutex<Inner>,
    cfg: PoolConfig,
    logins: Semaphore,
    addr: Mutex<Option<IpAddr>>,
    pub stats: Stats,
}

/// A connection taken from the pool; back to it (or closed) when dropped.
pub struct Held {
    conn: Option<Conn>,
    db: String,
    pools: Arc<Pools>,
}

impl Held {
    pub fn conn(&mut self) -> &mut Conn {
        self.conn.as_mut().expect("a held connection")
    }
    pub fn db(&self) -> &str {
        &self.db
    }
    /// Closes it instead of handing it back (a transaction a runner left open).
    pub fn discard(mut self) {
        drop(self.conn.take());
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let conn = self.conn.take().filter(|c| !c.client.is_closed() && !c.in_tx);
        self.pools.give_back(&self.db, conn);
    }
}

/// The login a connection to `db` uses: the twin's owner, or the production
/// database's own Wasm login.
fn login(cfg: &PoolConfig, db: &str) -> String {
    if cfg.production {
        wasm_common::production_login(db)
    } else {
        wasm_common::owner_role(db)
    }
}

/// The settings every connection starts with: the time limits, and in
/// production mode the database's owner as the session's role. Set in the
/// startup packet, the role is also what `RESET ROLE` goes back to, so the
/// app's own SQL keeps acting as the owner (what it creates is the owner's,
/// as when its container made it). `RESET ALL` leaves the role as it is, and
/// `SET ROLE NONE` makes the session the Wasm login itself, which can read
/// nothing: the app can only stop its own requests. Postgres refuses the
/// connection if the login may not become that role. The names are
/// `[a-z0-9_]` only (`is_production_db`), so nothing needs quoting.
fn options(cfg: &PoolConfig, db: &str) -> String {
    let mut o = format!("-c statement_timeout={} -c idle_in_transaction_session_timeout={}", cfg.statement_timeout_ms, cfg.idle_tx_timeout_ms);
    if cfg.production {
        o.push_str(&format!(" -c role={}", wasm_common::owner_role(db)));
    }
    o
}

impl Inner {
    /// Room for one more connection of `db`: under its own limit, and under
    /// the cap or with an idle connection of another database to close (one
    /// picked at random is closed here).
    fn room(&mut self, db: &str, cfg: &PoolConfig, stats: &Stats) -> bool {
        if self.dbs.get(db).is_some_and(|p| p.open >= cfg.per_db) {
            return false;
        }
        if self.open < cfg.cap {
            return true;
        }
        let n: usize = self.dbs.iter().filter(|(k, _)| k.as_str() != db).map(|(_, p)| p.idle.len()).sum();
        if n == 0 {
            return false;
        }
        let mut i = (self.random() % n as u64) as usize;
        let v = self
            .dbs
            .iter()
            .filter(|(k, _)| k.as_str() != db)
            .find_map(|(k, p)| {
                if i < p.idle.len() {
                    Some(k.clone())
                } else {
                    i -= p.idle.len();
                    None
                }
            })
            .unwrap();
        let vp = self.dbs.get_mut(&v).unwrap();
        drop(vp.idle.swap_remove(i));
        vp.open -= 1;
        self.open -= 1;
        stats.evictions.fetch_add(1, Relaxed);
        true
    }

    fn random(&mut self) -> u64 {
        self.rng = self.rng.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.rng;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn reserve(&mut self, db: &str) {
        self.open += 1;
        self.peak = self.peak.max(self.open);
        self.dbs.entry(db.to_string()).or_default().open += 1;
    }

    fn unreserve(&mut self, db: &str) {
        self.open -= 1;
        if let Some(p) = self.dbs.get_mut(db) {
            p.open -= 1;
        }
    }

    fn take_waiter(&mut self, i: usize) -> Waiter {
        let w = self.queue.remove(i).expect("a waiter");
        if let Some(p) = self.dbs.get_mut(&w.db) {
            p.waiting -= 1;
        }
        w
    }

    /// A connection of `db` to the first caller waiting for it; back if none takes it.
    fn hand_over(&mut self, db: &str, mut c: Conn, stats: &Stats) -> Option<Conn> {
        while self.dbs.get(db).is_some_and(|p| p.waiting > 0) {
            let Some(i) = self.queue.iter().position(|w| w.db == db) else { break };
            let w = self.take_waiter(i);
            match w.tx.send(Grant::Conn(Box::new(c))) {
                Ok(()) => {
                    stats.handed.fetch_add(1, Relaxed);
                    return None;
                }
                // That caller has gone: the next one.
                Err(Grant::Conn(back)) => c = *back,
                Err(Grant::Room) => unreachable!("a connection was sent"),
            }
        }
        Some(c)
    }

    /// Room, while there is some, to the first callers that can use it. A
    /// caller at its own database's limit is passed over: its database's
    /// connections, handed back, are what it waits for.
    fn serve(&mut self, cfg: &PoolConfig, stats: &Stats) {
        let mut i = 0;
        while i < self.queue.len() {
            if self.queue[i].tx.is_closed() {
                self.take_waiter(i);
                continue;
            }
            let db = self.queue[i].db.clone();
            if !self.room(&db, cfg, stats) {
                if self.open >= cfg.cap && self.dbs.values().all(|p| p.idle.is_empty()) {
                    return; // no room for anybody
                }
                i += 1;
                continue;
            }
            self.reserve(&db);
            let w = self.take_waiter(i);
            if w.tx.send(Grant::Room).is_err() {
                self.unreserve(&db);
            }
        }
    }
}

impl Pools {
    pub fn new(cfg: PoolConfig) -> Arc<Self> {
        let logins = Semaphore::new(cfg.logins.max(1));
        // Seeded from the process's own random hash keys.
        let rng = std::hash::BuildHasher::hash_one(&std::collections::hash_map::RandomState::new(), 0u8);
        let m = Mutex::new(Inner { rng, ..Inner::default() });
        Arc::new(Pools { m, cfg, logins, addr: Mutex::new(None), stats: Stats::default() })
    }

    async fn address(&self) -> Result<IpAddr> {
        if let Some(a) = *self.addr.lock().unwrap() {
            return Ok(a);
        }
        let host = self.cfg.host.clone();
        let a = match host.parse::<IpAddr>() {
            Ok(ip) => ip,
            Err(_) => tokio::net::lookup_host((host.as_str(), self.cfg.port))
                .await?
                .next()
                .map(|s| s.ip())
                .ok_or_else(|| anyhow!("{host} has no address"))?,
        };
        *self.addr.lock().unwrap() = Some(a);
        Ok(a)
    }

    async fn connect(&self, db: &str) -> Result<Conn> {
        let addr = self.address().await?;
        let mut c = tokio_postgres::Config::new();
        c.host(&self.cfg.host)
            .hostaddr(addr)
            .port(self.cfg.port)
            .user(login(&self.cfg, db))
            .password(wasm_common::db_password(&self.cfg.secret, db))
            .dbname(db)
            .application_name("wasm-data")
            .connect_timeout(Duration::from_secs(5))
            .options(options(&self.cfg, db));
        let t0 = Instant::now();
        match c.connect(NoTls).await {
            Ok((client, connection)) => {
                tokio::spawn(async move {
                    let _ = connection.await;
                });
                self.stats.opens.fetch_add(1, Relaxed);
                self.stats.open_us.fetch_add(t0.elapsed().as_micros() as u64, Relaxed);
                Ok(Conn { client, statements: HashMap::new(), last: Instant::now(), in_tx: false })
            }
            Err(e) => {
                self.stats.open_failures.fetch_add(1, Relaxed);
                if e.as_db_error().is_none() {
                    // Not Postgres refusing: the address may have moved.
                    *self.addr.lock().unwrap() = None;
                }
                Err(anyhow!("connect to {db}: {}", crate::sql::error_text(&e)))
            }
        }
    }

    /// A connection back (None: closed, or room given up): to a caller
    /// waiting for its database, else idle; then room to whoever can use it.
    fn give_back(&self, db: &str, conn: Option<Conn>) {
        let mut g = self.m.lock().unwrap();
        match conn {
            Some(c) => {
                if let Some(mut c) = g.hand_over(db, c, &self.stats) {
                    c.last = Instant::now();
                    g.dbs.entry(db.to_string()).or_default().idle.push(c);
                }
            }
            None => g.unreserve(db),
        }
        g.serve(&self.cfg, &self.stats);
    }

    /// A connection to `db`: an idle one, a new one, or one freed by others.
    pub async fn get(self: &Arc<Self>, db: &str) -> Result<Held> {
        let t0 = Instant::now();
        let queued = {
            let mut g = self.m.lock().unwrap();
            let g = &mut *g;
            if let Some(p) = g.dbs.get_mut(db) {
                while let Some(c) = p.idle.pop() {
                    if c.client.is_closed() {
                        p.open -= 1;
                        g.open -= 1;
                        continue;
                    }
                    return Ok(self.held(db, c));
                }
            }
            // Room is handed out the moment it appears, so room found here is
            // room no caller ahead could use.
            if g.room(db, &self.cfg, &self.stats) {
                g.reserve(db);
                None
            } else {
                let (tx, rx) = oneshot::channel();
                g.next_id += 1;
                let id = g.next_id;
                g.queue.push_back(Waiter { id, db: db.to_string(), tx });
                g.dbs.entry(db.to_string()).or_default().waiting += 1;
                self.stats.waits.fetch_add(1, Relaxed);
                Some((id, rx))
            }
        };
        if let Some((id, mut rx)) = queued {
            let grant = match tokio::time::timeout(WAIT, &mut rx).await {
                Ok(Ok(grant)) => Some(grant),
                _ => {
                    // Out of the queue, unless a grant came first.
                    let mut g = self.m.lock().unwrap();
                    match g.queue.iter().position(|w| w.id == id) {
                        Some(i) => {
                            g.take_waiter(i);
                            None
                        }
                        None => rx.try_recv().ok(),
                    }
                }
            };
            let us = t0.elapsed().as_micros() as u64;
            self.stats.wait_us.fetch_add(us, Relaxed);
            self.stats.wait_us_max.fetch_max(us, Relaxed);
            match grant {
                Some(Grant::Conn(c)) => return Ok(self.held(db, *c)),
                Some(Grant::Room) => {}
                None => {
                    self.stats.timeouts.fetch_add(1, Relaxed);
                    bail!("no database connection free within {} s", WAIT.as_secs());
                }
            }
        }
        self.open(db, t0).await
    }

    /// A login into room already reserved for `db`, once a login slot is free.
    async fn open(self: &Arc<Self>, db: &str, t0: Instant) -> Result<Held> {
        let left = WAIT.saturating_sub(t0.elapsed());
        let permit = match tokio::time::timeout(left, self.logins.acquire()).await {
            Ok(Ok(p)) => p,
            _ => {
                self.give_back(db, None);
                self.stats.timeouts.fetch_add(1, Relaxed);
                bail!("no database connection free within {} s", WAIT.as_secs());
            }
        };
        let r = self.connect(db).await;
        drop(permit);
        match r {
            Ok(c) => Ok(self.held(db, c)),
            Err(e) => {
                self.give_back(db, None);
                Err(e)
            }
        }
    }

    fn held(self: &Arc<Self>, db: &str, c: Conn) -> Held {
        Held { conn: Some(c), db: db.to_string(), pools: self.clone() }
    }

    /// Closes idle connections past IDLE_MS.
    pub fn reap(&self) {
        let mut guard = self.m.lock().unwrap();
        let g = &mut *guard;
        let mut closed = 0;
        for p in g.dbs.values_mut() {
            let before = p.idle.len();
            p.idle.retain(|c| c.last.elapsed() < self.cfg.idle && !c.client.is_closed());
            let n = before - p.idle.len();
            p.open -= n;
            closed += n;
        }
        g.open -= closed;
        g.dbs.retain(|_, p| p.open > 0 || p.waiting > 0);
        if closed > 0 {
            self.stats.idle_closed.fetch_add(closed as u64, Relaxed);
            g.serve(&self.cfg, &self.stats);
        }
    }

    pub fn snapshot(&self) -> serde_json::Value {
        let g = self.m.lock().unwrap();
        let s = &self.stats;
        let ms = |us: u64| (us as f64 / 10.0).round() / 100.0;
        let avg = |us: u64, n: u64| us.checked_div(n).map_or(0.0, ms);
        let (opens, waits) = (s.opens.load(Relaxed), s.waits.load(Relaxed));
        serde_json::json!({
            "open": g.open, "peak": g.peak, "idle": g.dbs.values().map(|p| p.idle.len()).sum::<usize>(),
            "databases": g.dbs.len(), "waiting": g.queue.len(),
            "logins_now": self.cfg.logins.max(1) - self.logins.available_permits(),
            "cap": self.cfg.cap, "per_db": self.cfg.per_db, "logins": self.cfg.logins.max(1),
            "opens": opens, "open_failures": s.open_failures.load(Relaxed), "open_ms_avg": avg(s.open_us.load(Relaxed), opens),
            "evictions": s.evictions.load(Relaxed), "idle_closed": s.idle_closed.load(Relaxed),
            "waits": waits, "handed": s.handed.load(Relaxed), "timeouts": s.timeouts.load(Relaxed),
            "wait_ms_avg": avg(s.wait_us.load(Relaxed), waits), "wait_ms_max": ms(s.wait_us_max.load(Relaxed)),
            "statements": s.statements.load(Relaxed),
            "replays": s.replays.load(Relaxed), "errors": s.errors.load(Relaxed), "refused": s.refused.load(Relaxed),
        })
    }

    pub fn log_failure(&self, db: &str, e: &anyhow::Error) {
        log::warn("database connection failed", serde_json::json!({ "db": db, "error": e.to_string() }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(production: bool) -> PoolConfig {
        PoolConfig {
            host: "pg".into(), port: 5432, secret: "s".repeat(32), production,
            cap: 1, per_db: 1, logins: 1, idle: Duration::from_secs(5),
            statement_timeout_ms: 30_000, idle_tx_timeout_ms: 15_000,
        }
    }

    #[test]
    fn logins_and_roles() {
        let preview = cfg(false);
        assert_eq!(login(&preview, "app_x_staging_s1_abcdef_w"), "app_x_staging_s1_abcdef_w_owner");
        assert_eq!(options(&preview, "app_x_staging_s1_abcdef_w"), "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000");
        // Production: its own login, which becomes the owner; never the owner's login.
        let prod = cfg(true);
        assert_eq!(login(&prod, "app_grocery"), "app_grocery_wasm");
        assert_eq!(options(&prod, "app_grocery"), "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000 -c role=app_grocery_owner");
    }
}
