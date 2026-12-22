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
//! THE NEW FRAMEWORK. A new-framework database (`apps.framework = 2`) is
//! reached through its own login, `<db>_wasm`, in previews and production
//! alike, with `-c role=<db>_fn` in the startup packet: the connection is
//! `<db>_fn` from its first statement and can become `<db>_tbl` for a table
//! call or `<db>_call` for a function's, never the owner (B3). Its pool is
//! apart from an old app's (a `Target` is the database and its framework),
//! so an old scope's pass is never handed a new database's connection or
//! the reverse; Postgres refuses the wrong login anyway (a new database's
//! owner cannot log in, and an old one has no `<db>_fn`), and once a
//! database's framework is known a pass of the other kind is refused before
//! any login (`framework_of`). Each new connection first checks that the
//! revokes of B3 hold for `<db>_tbl`, `<db>_fn`, `<db>_mig` and `<db>_call`
//! (`REVOKE_CHECK`), and is closed, and the request refused, if any is
//! still granted: the wall holds after a restore, a major upgrade or a hand
//! repair. A pinned client (a function's call) holds at most `PER_APP` − 2
//! of a new database's connections, so table reads always have two (B6).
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
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::task::AbortHandle;
use tokio_postgres::{CancelToken, Client, NoTls, Statement};
use wasm_common::log;

/// Prepared statements kept per connection; past this the cache starts over.
const STATEMENTS_PER_CONN: usize = 256;
/// How long a caller waits for a connection, its login included.
const WAIT: Duration = Duration::from_secs(10);

/// A database and which framework's login reaches it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Target {
    pub db: String,
    /// A new-framework database: `<db>_wasm` as `<db>_fn`.
    pub new: bool,
}

impl Target {
    pub fn old(db: &str) -> Target {
        Target { db: db.to_string(), new: false }
    }
    pub fn new(db: &str) -> Target {
        Target { db: db.to_string(), new: true }
    }
}

/// A connection's transaction clock: the data service's own limit on how
/// long a transaction may stay open (B3), which acts even when no frame
/// arrives. `gen` changes at every BEGIN and every end; a timer started at a
/// BEGIN that finds the same `gen` when it fires cuts the connection.
#[derive(Default)]
pub struct TxClock {
    gen: AtomicU64,
    /// Set when the clock cut the connection.
    pub cut: std::sync::atomic::AtomicBool,
}

pub struct Conn {
    pub client: Client,
    statements: HashMap<String, Statement>,
    last: Instant,
    /// Whether a transaction is open on it (tracked from what ran).
    pub in_tx: bool,
    /// Whether the open transaction changed an app table's rows (signalled at its commit).
    pub dirty: bool,
    /// The function call its open transaction is (new framework, fw.rs).
    pub call: Option<crate::fw::Call>,
    cancel: CancelToken,
    driver: AbortHandle,
    pub clock: Arc<TxClock>,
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

    pub fn cancel_token(&self) -> CancelToken {
        self.cancel.clone()
    }

    /// Starts the transaction clock: unless the transaction ends first, the
    /// connection is cut `limit` after now (its statement cancelled, its
    /// socket closed, so Postgres rolls the transaction back).
    pub fn start_clock(&mut self, limit: Duration) {
        let gen = self.clock.gen.fetch_add(1, Relaxed) + 1;
        let (clock, cancel, driver) = (self.clock.clone(), self.cancel.clone(), self.driver.clone());
        tokio::spawn(async move {
            tokio::time::sleep(limit).await;
            if clock.gen.load(Relaxed) == gen {
                clock.cut.store(true, Relaxed);
                cut(cancel, driver).await;
            }
        });
    }

    /// Stops the clock: the transaction ended.
    pub fn stop_clock(&mut self) {
        self.clock.gen.fetch_add(1, Relaxed);
    }

    /// Whether the clock cut this connection.
    pub fn was_cut(&self) -> bool {
        self.clock.cut.load(Relaxed)
    }
}

/// Ends a connection now: its running statement cancelled (a closed socket
/// alone is noticed only when the server next reads it), then the socket
/// closed.
async fn cut(cancel: CancelToken, driver: AbortHandle) {
    let _ = tokio::time::timeout(Duration::from_secs(2), cancel.cancel_query(NoTls)).await;
    driver.abort();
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
    db: Target,
    tx: oneshot::Sender<Grant>,
}

#[derive(Default)]
struct Inner {
    dbs: HashMap<Target, DbPool>,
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
    /// New-framework: statements the parser check refused, transactions cut
    /// by the clock, connections refused for a missing revoke, signals sent.
    pub checks_refused: AtomicU64,
    pub tx_cut: AtomicU64,
    pub revokes_missing: AtomicU64,
    pub signals: AtomicU64,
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
    /// Each database's framework, as its last connection found it.
    frameworks: Mutex<HashMap<String, bool>>,
    /// A new database's pinned clients' share of its connections.
    pinned: Mutex<HashMap<String, Arc<Semaphore>>>,
    pub stats: Stats,
}

/// A connection taken from the pool; back to it (or closed) when dropped.
pub struct Held {
    conn: Option<Conn>,
    target: Target,
    pools: Arc<Pools>,
    /// A pinned client's place in its database's share (new framework).
    permit: Option<OwnedSemaphorePermit>,
}

impl Held {
    pub fn conn(&mut self) -> &mut Conn {
        self.conn.as_mut().expect("a held connection")
    }
    pub fn db(&self) -> &str {
        &self.target.db
    }
    pub fn target(&self) -> &Target {
        &self.target
    }
    /// Closes it instead of handing it back (a transaction a runner left open).
    pub fn discard(mut self) {
        drop(self.conn.take());
    }
    pub fn set_permit(&mut self, p: OwnedSemaphorePermit) {
        self.permit = Some(p);
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let conn = self.conn.take().filter(|c| !c.client.is_closed() && !c.in_tx && !c.was_cut());
        self.pools.give_back(&self.target, conn);
        drop(self.permit.take());
    }
}

/// The login a connection to `db` uses: the twin's owner, or the production
/// database's own Wasm login; a new-framework database's `<db>_wasm` in
/// either mode.
fn login(cfg: &PoolConfig, t: &Target) -> String {
    if t.new {
        wasm_common::wasm_login(&t.db)
    } else if cfg.production {
        wasm_common::production_login(&t.db)
    } else {
        wasm_common::owner_role(&t.db)
    }
}

/// What a new-framework connection checks before it serves anything (B3):
/// none of these may be open to a role a request can run as. (`<db>_call`,
/// the fourth, is missing until a database's next release where it was made
/// before the role was.) `EXECUTE` on
/// `set_config` and `setseed`, on every overload of the session-level
/// advisory locks, on the large-object functions (`lo_*`, `loread`,
/// `lowrite`), and `UPDATE` on `pg_settings`. Only a superuser's revoke
/// takes (these belong to the bootstrap superuser), so a database whose
/// revokes were made by anyone else, or lost in a restore or an upgrade,
/// shows here. The platform's list of revokes must cover this one.
pub const REVOKE_CHECK: &str = "SELECT r.role::text, p.oid::regprocedure::text
  FROM (VALUES ($1::text), ($2::text), ($3::text) UNION ALL SELECT rolname::text FROM pg_catalog.pg_roles WHERE rolname = $4::text) AS r(role)
  CROSS JOIN pg_catalog.pg_proc p
 WHERE p.pronamespace = 'pg_catalog'::regnamespace
   AND (p.proname IN ('set_config', 'setseed', 'loread', 'lowrite',
                      'pg_advisory_lock', 'pg_advisory_lock_shared',
                      'pg_try_advisory_lock', 'pg_try_advisory_lock_shared')
        OR p.proname LIKE 'lo\\_%')
   AND pg_catalog.has_function_privilege(r.role::name, p.oid, 'EXECUTE')
UNION ALL
SELECT r.role::text, 'UPDATE ON pg_catalog.pg_settings'
  FROM (VALUES ($1::text), ($2::text), ($3::text) UNION ALL SELECT rolname::text FROM pg_catalog.pg_roles WHERE rolname = $4::text) AS r(role)
 WHERE pg_catalog.has_table_privilege(r.role::name, 'pg_catalog.pg_settings', 'UPDATE')";

/// The settings every connection starts with: the time limits, and in
/// production mode the database's owner as the session's role. Set in the
/// startup packet, the role is also what `RESET ROLE` goes back to, so the
/// app's own SQL keeps acting as the owner (what it creates is the owner's,
/// as when its container made it). `RESET ALL` leaves the role as it is, and
/// `SET ROLE NONE` makes the session the Wasm login itself, which can read
/// nothing: the app can only stop its own requests. Postgres refuses the
/// connection if the login may not become that role. The names are
/// `[a-z0-9_]` only (`is_production_db`), so nothing needs quoting.
///
/// A new-framework connection starts as `<db>_fn` in either mode, and
/// checks for a closed socket every second while a statement runs, so a
/// connection the data service cut stops its statement at once.
fn options(cfg: &PoolConfig, t: &Target) -> String {
    let mut o = format!("-c statement_timeout={} -c idle_in_transaction_session_timeout={}", cfg.statement_timeout_ms, cfg.idle_tx_timeout_ms);
    if t.new {
        o.push_str(&format!(" -c role={} -c client_connection_check_interval=1000", wasm_common::fn_role(&t.db)));
    } else if cfg.production {
        o.push_str(&format!(" -c role={}", wasm_common::owner_role(&t.db)));
    }
    o
}

impl Inner {
    /// Room for one more connection of `db`: under its own limit, and under
    /// the cap or with an idle connection of another database to close (one
    /// picked at random is closed here).
    fn room(&mut self, db: &Target, cfg: &PoolConfig, stats: &Stats) -> bool {
        if self.dbs.get(db).is_some_and(|p| p.open >= cfg.per_db) {
            return false;
        }
        if self.open < cfg.cap {
            return true;
        }
        let n: usize = self.dbs.iter().filter(|(k, _)| *k != db).map(|(_, p)| p.idle.len()).sum();
        if n == 0 {
            return false;
        }
        let mut i = (self.random() % n as u64) as usize;
        let v = self
            .dbs
            .iter()
            .filter(|(k, _)| *k != db)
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

    fn reserve(&mut self, db: &Target) {
        self.open += 1;
        self.peak = self.peak.max(self.open);
        self.dbs.entry(db.clone()).or_default().open += 1;
    }

    fn unreserve(&mut self, db: &Target) {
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
    fn hand_over(&mut self, db: &Target, mut c: Conn, stats: &Stats) -> Option<Conn> {
        while self.dbs.get(db).is_some_and(|p| p.waiting > 0) {
            let Some(i) = self.queue.iter().position(|w| w.db == *db) else { break };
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
        Arc::new(Pools { m, cfg, logins, addr: Mutex::new(None), frameworks: Mutex::new(HashMap::new()), pinned: Mutex::new(HashMap::new()), stats: Stats::default() })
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

    async fn connect(&self, t: &Target) -> Result<Conn> {
        let db = t.db.as_str();
        let addr = self.address().await?;
        let mut c = tokio_postgres::Config::new();
        c.host(&self.cfg.host)
            .hostaddr(addr)
            .port(self.cfg.port)
            .user(login(&self.cfg, t))
            .password(wasm_common::db_password(&self.cfg.secret, db))
            .dbname(db)
            .application_name("wasm-data")
            .connect_timeout(Duration::from_secs(5))
            .options(options(&self.cfg, t));
        let t0 = Instant::now();
        match c.connect(NoTls).await {
            Ok((client, connection)) => {
                let driver = tokio::spawn(async move {
                    let _ = connection.await;
                })
                .abort_handle();
                self.stats.opens.fetch_add(1, Relaxed);
                self.stats.open_us.fetch_add(t0.elapsed().as_micros() as u64, Relaxed);
                let cancel = client.cancel_token();
                let conn = Conn { client, statements: HashMap::new(), last: Instant::now(), in_tx: false, dirty: false, call: None, cancel, driver, clock: Arc::new(TxClock::default()) };
                if t.new {
                    if let Err(e) = revokes_hold(&conn, db).await {
                        self.stats.revokes_missing.fetch_add(1, Relaxed);
                        conn.driver.abort();
                        return Err(e);
                    }
                }
                self.frameworks.lock().unwrap().insert(db.to_string(), t.new);
                Ok(conn)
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
    fn give_back(&self, db: &Target, conn: Option<Conn>) {
        let mut g = self.m.lock().unwrap();
        match conn {
            Some(c) => {
                if let Some(mut c) = g.hand_over(db, c, &self.stats) {
                    c.last = Instant::now();
                    c.dirty = false;
                    g.dbs.entry(db.clone()).or_default().idle.push(c);
                }
            }
            None => g.unreserve(db),
        }
        g.serve(&self.cfg, &self.stats);
    }

    /// A connection to `db`: an idle one, a new one, or one freed by others.
    pub async fn get(self: &Arc<Self>, db: &Target) -> Result<Held> {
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
                g.queue.push_back(Waiter { id, db: db.clone(), tx });
                g.dbs.entry(db.clone()).or_default().waiting += 1;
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
    async fn open(self: &Arc<Self>, db: &Target, t0: Instant) -> Result<Held> {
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

    fn held(self: &Arc<Self>, db: &Target, c: Conn) -> Held {
        Held { conn: Some(c), target: db.clone(), pools: self.clone(), permit: None }
    }

    /// Whether a database was last reached as a new-framework one (None: not yet reached).
    pub fn framework_of(&self, db: &str) -> Option<bool> {
        self.frameworks.lock().unwrap().get(db).copied()
    }

    /// A place among a new database's pinned clients: at most `PER_APP` − 2
    /// of its connections (at least one), waited for up to 10 s.
    pub async fn pin_permit(&self, db: &str) -> Result<OwnedSemaphorePermit> {
        let sem = self.pinned.lock().unwrap().entry(db.to_string()).or_insert_with(|| Arc::new(Semaphore::new(self.cfg.per_db.saturating_sub(2).max(1)))).clone();
        match tokio::time::timeout(WAIT, sem.acquire_owned()).await {
            Ok(Ok(p)) => Ok(p),
            _ => bail!("no room for another open transaction of this database within {} s", WAIT.as_secs()),
        }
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
        let share = self.cfg.per_db.saturating_sub(2).max(1);
        self.pinned.lock().unwrap().retain(|_, s| s.available_permits() < share);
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
            "checks_refused": s.checks_refused.load(Relaxed), "tx_cut": s.tx_cut.load(Relaxed),
            "revokes_missing": s.revokes_missing.load(Relaxed), "signals": s.signals.load(Relaxed),
        })
    }

    pub fn log_failure(&self, db: &str, e: &anyhow::Error) {
        log::warn("database connection failed", serde_json::json!({ "db": db, "error": e.to_string() }));
    }
}

/// B3's revokes, checked for `<db>_tbl`, `<db>_fn`, `<db>_mig` and `<db>_call`
/// on a new connection. One of the first three that does not exist fails the
/// check too.
async fn revokes_hold(conn: &Conn, db: &str) -> Result<()> {
    let (tbl, f, mig, call) = (wasm_common::tbl_role(db), wasm_common::fn_role(db), wasm_common::mig_role(db), wasm_common::call_role(db));
    let rows = conn.client.query(REVOKE_CHECK, &[&tbl, &f, &mig, &call]).await.map_err(|e| anyhow!("checking {db}'s revokes: {}", crate::sql::error_text(&e)))?;
    if rows.is_empty() {
        return Ok(());
    }
    let open: Vec<String> = rows.iter().map(|r| format!("{} to {}", r.get::<_, String>(1), r.get::<_, String>(0))).collect();
    log::warn("database refused: a revoke is missing", serde_json::json!({ "db": db, "open": open }));
    bail!("{db} is not served: {} still granted ({})", open.len(), open.join(", "))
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
        let twin = Target::old("app_x_staging_s1_abcdef_w");
        assert_eq!(login(&preview, &twin), "app_x_staging_s1_abcdef_w_owner");
        assert_eq!(options(&preview, &twin), "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000");
        // Production: its own login, which becomes the owner; never the owner's login.
        let prod = cfg(true);
        assert_eq!(login(&prod, &Target::old("app_grocery")), "app_grocery_wasm");
        assert_eq!(options(&prod, &Target::old("app_grocery")), "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000 -c role=app_grocery_owner");
    }

    /// A new-framework database: `<db>_wasm` as `<db>_fn` in both modes,
    /// never the owner; its pool apart from an old one of the same name.
    #[test]
    fn new_framework_logins_and_roles() {
        let new_twin = Target::new("app_x_staging_s1_abcdef_w");
        let preview = cfg(false);
        assert_eq!(login(&preview, &new_twin), "app_x_staging_s1_abcdef_w_wasm");
        assert_eq!(
            options(&preview, &new_twin),
            "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000 -c role=app_x_staging_s1_abcdef_w_fn -c client_connection_check_interval=1000"
        );
        let prod = cfg(true);
        let new_prod = Target::new("app_grocery");
        assert_eq!(login(&prod, &new_prod), "app_grocery_wasm");
        assert_eq!(options(&prod, &new_prod), "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=15000 -c role=app_grocery_fn -c client_connection_check_interval=1000");
        assert_ne!(Target::new("app_grocery"), Target::old("app_grocery"));
    }

    #[test]
    fn the_revoke_check_names_b3s_list() {
        for f in ["set_config", "setseed", "loread", "lowrite", "pg_advisory_lock", "pg_advisory_lock_shared", "pg_try_advisory_lock", "pg_try_advisory_lock_shared", "lo\\_%", "pg_settings"] {
            assert!(REVOKE_CHECK.contains(f), "{f}");
        }
        assert!(!REVOKE_CHECK.contains("pg_advisory_xact_lock"), "the transaction-level lock stays open");
    }
}
