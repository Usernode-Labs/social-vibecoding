//! App state between requests (`homeroom/state`, guest/adapters/state.js):
//! values an app keeps for its next requests, held here in the runner
//! process, never in an app's process (which exits when idle) nor in a warm
//! instance (each instance would hold its own copy: notes-9206f8's cache).
//!
//! The rules this store keeps (app-reviews/wasm-bench/STATE-PLAN.md):
//! - Entries belong to an app database, the pass's `(app, db)`: the guest
//!   never names a tenant, and a preview twin never shares production's.
//! - Values are JSON text, copied in and out.
//! - Every entry has a time to live, at most a day (`MAX_TTL`).
//! - A `cached` entry made with `onWrite: 'clear'` is dropped after every
//!   write the app answers (`written`, where live updates are announced). A
//!   miss notes the app database's write generation when it starts and its
//!   value is stored only if no write came in between, so a read that began
//!   before a write cannot put old rows back after it.
//! - Concurrent misses of one `cached` key wait for one computation (the
//!   first; its lease ends with its request).
//! - `incr` answered once for a request (its operation ID and the call's
//!   place in it) answers the same number when the gate resends that request.
//! - Caps: bytes and keys per app database (its own least recently used
//!   entries go first), and bytes for the whole runner (the app database
//!   holding the most loses its least recently used).
//! - Each module (a release of the app) has entries of its own: a new
//!   release starts empty, as a Node release does, and never reads values
//!   the old code shaped. While both are served (a release's setup, the
//!   gate's switch) neither clears the other. Writes and `del` reach every
//!   module's entries. A module's entries go once another module of the app
//!   has served requests and it has served none for `OLD_MODULE`.
//! - An app database's `'clear'` entries go when it had no request here for
//!   longer than `idle_clear`: another runner may have taken its writes
//!   meanwhile (a gate passes over a failed runner for 30 s).
//! - It survives app processes exiting and warm instances being let go; it
//!   ends with the runner.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// The longest time to live an entry may ask for.
pub const MAX_TTL: Duration = Duration::from_secs(24 * 3600);
/// The longest key.
pub const MAX_KEY: usize = 512;
/// The largest value (and never more than an app database's cap).
pub const MAX_VALUE: usize = 1 << 20;
/// What an entry costs beside its key and value (the maps' share).
const OVERHEAD: usize = 96;
/// How long an `incr`'s answer is kept for a resent request (the gate resends within seconds).
const OP_KEPT: Duration = Duration::from_secs(120);
/// Answers kept for resent requests, per app database.
const OPS_MAX: usize = 2_000;
/// A module that served no request for this long, while another module of
/// the same app database did, loses its entries.
pub const OLD_MODULE: Duration = Duration::from_secs(600);

#[derive(Clone, Debug)]
pub struct Config {
    /// Bytes one app database may hold.
    pub app_bytes: usize,
    /// Keys one app database may hold.
    pub app_keys: usize,
    /// Bytes the whole runner may hold.
    pub budget: usize,
    /// An app database with no request here for longer than this loses its
    /// `'clear'` entries at its next request.
    pub idle_clear: Duration,
}

/// The default runner-wide budget: an eighth of the runner's memory limit.
pub fn default_budget() -> usize {
    std::fs::read_to_string("/sys/fs/cgroup/memory.max").ok().and_then(|l| l.trim().parse::<usize>().ok()).map(|b| b / 8).unwrap_or(256 << 20)
}

/// An app database: the pass's `app` and `db`.
pub type Tenant = (u64, String);

/// Whose entries a call reaches: an app database, as one module (release) of the app sees them.
#[derive(Clone, Debug)]
pub struct Space {
    pub tenant: Tenant,
    pub module: Arc<str>,
}

/// Where an entry lives in its app database: the module it belongs to and a
/// plain key (`get`, `set`, `incr`, `setIfAbsent`, `list`), or a `cached`
/// key with its scope part (`p` everyone, `u:<id>` one person, `s` signed-in
/// people, `g` guests).
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
enum Slot {
    Kv(Arc<str>, String),
    Cached(Arc<str>, String, String),
}

impl Slot {
    fn kv(s: &Space, key: &str) -> Slot {
        Slot::Kv(s.module.clone(), key.to_string())
    }
    fn cached(s: &Space, scope: &str, key: &str) -> Slot {
        Slot::Cached(s.module.clone(), scope.to_string(), key.to_string())
    }
    fn module(&self) -> &Arc<str> {
        match self {
            Slot::Kv(m, _) | Slot::Cached(m, _, _) => m,
        }
    }
    /// The app's own key, whatever its module and scope.
    fn key(&self) -> &str {
        match self {
            Slot::Kv(_, k) | Slot::Cached(_, _, k) => k,
        }
    }
    fn size(&self) -> usize {
        match self {
            Slot::Kv(_, k) => k.len(),
            Slot::Cached(_, s, k) => s.len() + k.len(),
        }
    }
}

/// What became of a computed `cached` value.
#[derive(Debug, PartialEq)]
pub enum Put {
    Stored,
    /// Not stored, and why: a write came in while it was computed, it was
    /// deleted meanwhile, or it is larger than an entry may be. The value is
    /// still the request's answer.
    NotStored(&'static str),
}

struct Entry {
    value: Arc<str>,
    expires: Instant,
    /// Dropped by the app's writes (`cached` with `onWrite: 'clear'`).
    clear: bool,
    tick: u64,
    size: usize,
}

/// A `cached` miss being computed.
struct Fill {
    token: u64,
    /// The request computing it: its own second miss of the key does not wait for itself.
    rid: u64,
    /// The write generation when it began.
    gen: u64,
    /// When the others stop waiting for it.
    until: Instant,
    notify: Arc<Notify>,
}

#[derive(Default)]
struct App {
    /// When each module last served a request here.
    modules: HashMap<Arc<str>, Instant>,
    /// Raised by each write the app answers.
    gen: u64,
    last_request: Option<Instant>,
    entries: HashMap<Slot, Entry>,
    /// Least recently used first.
    order: BTreeMap<u64, Slot>,
    bytes: usize,
    fills: HashMap<Slot, Fill>,
    /// `incr` answers by (operation ID, its place in the request).
    ops: HashMap<(String, u32), (f64, Instant)>,
}

impl App {
    fn remove(&mut self, slot: &Slot) -> Option<Entry> {
        let e = self.entries.remove(slot)?;
        self.order.remove(&e.tick);
        self.bytes -= e.size;
        Some(e)
    }

    /// The entry's value if it is there and alive (it is then the most recently used).
    fn live(&mut self, slot: &Slot, now: Instant, tick: u64) -> Option<Arc<str>> {
        let e = self.entries.get_mut(slot)?;
        if e.expires <= now {
            self.remove(slot);
            return None;
        }
        self.order.remove(&e.tick);
        e.tick = tick;
        self.order.insert(tick, slot.clone());
        Some(e.value.clone())
    }

    fn evict_lru(&mut self) -> usize {
        let Some((_, slot)) = self.order.pop_first() else { return 0 };
        match self.entries.remove(&slot) {
            Some(e) => {
                self.bytes -= e.size;
                e.size
            }
            None => 0,
        }
    }

    fn drop_clear(&mut self) -> usize {
        let gone: Vec<Slot> = self.entries.iter().filter(|(_, e)| e.clear).map(|(s, _)| s.clone()).collect();
        gone.iter().filter_map(|s| self.remove(s)).map(|e| e.size).sum()
    }

    /// Removes every entry `gone` names, and ends their computations.
    fn drop_where(&mut self, gone: impl Fn(&Slot) -> bool) -> usize {
        let slots: Vec<Slot> = self.entries.keys().filter(|s| gone(s)).cloned().collect();
        let freed = slots.iter().filter_map(|s| self.remove(s)).map(|e| e.size).sum();
        self.fills.retain(|s, f| {
            let keep = !gone(s);
            if !keep {
                f.notify.notify_waiters();
            }
            keep
        });
        freed
    }

    fn release_fill(&mut self, slot: &Slot, token: u64) -> Option<Fill> {
        if self.fills.get(slot).is_some_and(|f| f.token == token) {
            let f = self.fills.remove(slot)?;
            f.notify.notify_waiters();
            return Some(f);
        }
        None
    }
}

struct Inner {
    apps: HashMap<Tenant, App>,
    bytes: usize,
    tick: u64,
}

pub struct Store {
    cfg: Config,
    inner: Mutex<Inner>,
    tokens: AtomicU64,
}

/// A `cached` lookup's outcome.
#[derive(Debug, PartialEq)]
pub enum Cached {
    /// The stored value.
    Hit(Arc<str>),
    /// Compute it and put it with this token.
    Lead(u64),
    /// Compute it and keep it to yourself (nothing will be stored).
    Alone,
}

/// One store call's arguments that every operation checks the same way.
fn check_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("a state key is a non-empty string".into());
    }
    if key.len() > MAX_KEY {
        return Err(format!("a state key is at most {MAX_KEY} bytes"));
    }
    Ok(())
}

/// The time to live an operation asked for, in milliseconds: required, at most a day.
pub fn ttl_of(ms: Option<f64>) -> Result<Duration, String> {
    match ms {
        Some(ms) if ms.is_finite() && ms >= 1.0 && ms <= MAX_TTL.as_millis() as f64 => Ok(Duration::from_millis(ms as u64)),
        Some(_) => Err(format!("ttlMs is a number of milliseconds from 1 to {} (a day)", MAX_TTL.as_millis())),
        None => Err("ttlMs is required: every state entry ends".into()),
    }
}

/// Whether an answer is to a write: a 2xx to POST, PUT, PATCH or DELETE,
/// whatever its path (live updates announce only those under `/api/`, but a
/// cache is only ever cleared too often, never too rarely).
pub fn is_write(method: &str, status: u16) -> bool {
    matches!(method, "POST" | "PUT" | "PATCH" | "DELETE") && (200..300).contains(&status)
}

/// A number as JSON text: whole numbers without a fraction.
pub fn number_text(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        format!("{}", n as i64)
    } else {
        serde_json::Number::from_f64(n).map(|x| x.to_string()).unwrap_or_else(|| "null".into())
    }
}

impl Store {
    pub fn new(cfg: Config) -> Self {
        Store { cfg, inner: Mutex::new(Inner { apps: HashMap::new(), bytes: 0, tick: 0 }), tokens: AtomicU64::new(0) }
    }

    /// A request of `s` arrived: after a quiet spell the app database's
    /// `'clear'` entries go (module docs).
    pub fn touch(&self, s: &Space, now: Instant) {
        let mut g = self.inner.lock().unwrap();
        let app = g.apps.entry(s.tenant.clone()).or_default();
        let mut freed = 0;
        if app.last_request.is_some_and(|l| now.saturating_duration_since(l) > self.cfg.idle_clear) {
            freed += app.drop_clear();
            app.gen += 1;
        }
        app.last_request = Some(now);
        app.modules.insert(s.module.clone(), now);
        g.bytes -= freed;
    }

    /// Whether the app database holds entries a write drops (`'clear'`):
    /// what a function call's app subscribes to the data service's signals
    /// for (watch.rs).
    pub fn holds_clear(&self, t: &Tenant) -> bool {
        self.inner.lock().unwrap().apps.get(t).is_some_and(|a| a.entries.values().any(|e| e.clear))
    }

    /// The app answered a write (`is_write`), or its database committed one (watch.rs).
    pub fn written(&self, t: &Tenant) {
        let mut g = self.inner.lock().unwrap();
        let Some(app) = g.apps.get_mut(t) else { return };
        app.gen += 1;
        let freed = app.drop_clear();
        g.bytes -= freed;
    }

    fn tick(g: &mut Inner) -> u64 {
        g.tick += 1;
        g.tick
    }

    /// Stores `value` in `slot`, making room by the caps.
    #[allow(clippy::too_many_arguments)]
    fn put(&self, g: &mut Inner, t: &Tenant, slot: Slot, value: Arc<str>, ttl: Duration, clear: bool, now: Instant) -> Result<(), String> {
        let size = slot.size() + value.len() + OVERHEAD;
        if !self.fits(&slot, &value) {
            return Err(format!("a state value is at most {} bytes", MAX_VALUE.min(self.cfg.app_bytes.saturating_sub(OVERHEAD + slot.size()))));
        }
        let tick = Self::tick(g);
        let app = g.apps.entry(t.clone()).or_default();
        let mut freed = app.remove(&slot).map_or(0, |e| e.size);
        while app.bytes + size > self.cfg.app_bytes || app.entries.len() + 1 > self.cfg.app_keys.max(1) {
            let f = app.evict_lru();
            if f == 0 && app.entries.is_empty() {
                break;
            }
            freed += f;
        }
        app.order.insert(tick, slot.clone());
        app.entries.insert(slot, Entry { value, expires: now + ttl, clear, tick, size });
        app.bytes += size;
        g.bytes = g.bytes + size - freed;
        // The runner's budget: the app database holding the most gives way.
        while g.bytes > self.cfg.budget {
            let Some(big) = g.apps.values_mut().filter(|a| !a.entries.is_empty()).max_by_key(|a| a.bytes) else { break };
            let f = big.evict_lru();
            if f == 0 {
                break;
            }
            g.bytes -= f;
        }
        Ok(())
    }

    fn live(&self, g: &mut Inner, t: &Tenant, slot: &Slot, now: Instant) -> Option<Arc<str>> {
        let tick = Self::tick(g);
        let app = g.apps.get_mut(t)?;
        let before = app.bytes;
        let v = app.live(slot, now, tick);
        let freed = before - app.bytes;
        g.bytes -= freed;
        v
    }

    pub fn get(&self, s: &Space, key: &str, now: Instant) -> Result<Option<Arc<str>>, String> {
        check_key(key)?;
        let mut g = self.inner.lock().unwrap();
        Ok(self.live(&mut g, &s.tenant, &Slot::kv(s, key), now))
    }

    pub fn set(&self, s: &Space, key: &str, value: Arc<str>, ttl: Duration, now: Instant) -> Result<(), String> {
        check_key(key)?;
        let mut g = self.inner.lock().unwrap();
        self.put(&mut g, &s.tenant, Slot::kv(s, key), value, ttl, false, now)
    }

    /// Whether it was set: only when the key holds nothing alive.
    pub fn set_if_absent(&self, s: &Space, key: &str, value: Arc<str>, ttl: Duration, now: Instant) -> Result<bool, String> {
        check_key(key)?;
        let slot = Slot::kv(s, key);
        let mut g = self.inner.lock().unwrap();
        if self.live(&mut g, &s.tenant, &slot, now).is_some() {
            return Ok(false);
        }
        self.put(&mut g, &s.tenant, slot, value, ttl, false, now)?;
        Ok(true)
    }

    /// Removes the key: the plain one and every `cached` one of that name,
    /// in every scope and module, and ends their computations (what they
    /// computed is answered, not stored).
    pub fn del(&self, s: &Space, key: &str) -> Result<(), String> {
        check_key(key)?;
        let mut g = self.inner.lock().unwrap();
        let freed = g.apps.get_mut(&s.tenant).map_or(0, |a| a.drop_where(|slot| slot.key() == key));
        g.bytes -= freed;
        Ok(())
    }

    /// The new number. The time to live counts from when the key was made
    /// (a fixed window); adding keeps it. `once` is the request's operation
    /// ID and the call's place: a resent request gets the first answer.
    pub fn incr(&self, s: &Space, key: &str, by: f64, ttl: Duration, once: Option<(String, u32)>, now: Instant) -> Result<f64, String> {
        check_key(key)?;
        if !by.is_finite() {
            return Err("incr adds a finite number".into());
        }
        let t = &s.tenant;
        let slot = Slot::kv(s, key);
        let mut g = self.inner.lock().unwrap();
        if let Some(k) = &once {
            if let Some((n, until)) = g.apps.get(t).and_then(|a| a.ops.get(k)) {
                if *until > now {
                    return Ok(*n);
                }
            }
        }
        let (old, expires) = match self.live(&mut g, t, &slot, now) {
            Some(v) => {
                let n: f64 = match serde_json::from_str::<serde_json::Value>(&v).ok().and_then(|x| x.as_f64()) {
                    Some(n) => n,
                    None => return Err(format!("incr: the value of {key:?} is not a number")),
                };
                let expires = g.apps.get(t).and_then(|a| a.entries.get(&slot)).map(|e| e.expires).unwrap_or(now + ttl);
                (n, expires)
            }
            None => (0.0, now + ttl),
        };
        let n = old + by;
        if !n.is_finite() {
            return Err(format!("incr: {key:?} would no longer be a finite number"));
        }
        let left = expires.saturating_duration_since(now).max(Duration::from_millis(1));
        self.put(&mut g, t, slot, Arc::from(number_text(n)), left, false, now)?;
        if let Some(k) = once {
            let app = g.apps.entry(t.clone()).or_default();
            if app.ops.len() >= OPS_MAX {
                app.ops.retain(|_, (_, until)| *until > now);
            }
            if app.ops.len() < OPS_MAX {
                app.ops.insert(k, (n, now + OP_KEPT));
            }
        }
        Ok(n)
    }

    /// Plain keys under `prefix`, in key order, at most `limit`.
    pub fn list(&self, s: &Space, prefix: &str, limit: usize, now: Instant) -> Vec<(String, Arc<str>)> {
        let g = self.inner.lock().unwrap();
        let Some(app) = g.apps.get(&s.tenant) else { return vec![] };
        let mut items: Vec<(&String, &Entry)> = app
            .entries
            .iter()
            .filter(|(_, e)| e.expires > now)
            .filter_map(|(slot, e)| match slot {
                Slot::Kv(m, k) if *m == s.module && k.starts_with(prefix) => Some((k, e)),
                _ => None,
            })
            .collect();
        items.sort_by(|a, b| a.0.cmp(b.0));
        items.into_iter().take(limit).map(|(k, e)| (k.clone(), e.value.clone())).collect()
    }

    /// A `cached` lookup by request `rid`: the value, or the lead to compute
    /// it, after waiting for another request's computation of the same key.
    /// Waits no longer than `deadline` (the request's own).
    pub async fn cached_get(&self, s: &Space, scope: &str, key: &str, rid: u64, deadline: Instant) -> Result<Cached, String> {
        check_key(key)?;
        let t = &s.tenant;
        let slot = Slot::cached(s, scope, key);
        loop {
            let now = Instant::now();
            let notify;
            let until;
            {
                let mut g = self.inner.lock().unwrap();
                if let Some(v) = self.live(&mut g, t, &slot, now) {
                    return Ok(Cached::Hit(v));
                }
                let app = g.apps.entry(t.clone()).or_default();
                match app.fills.get(&slot) {
                    Some(f) if f.rid == rid => return Ok(Cached::Alone),
                    Some(f) if f.until > now && now < deadline => {
                        notify = f.notify.clone();
                        until = f.until.min(deadline);
                    }
                    _ if now >= deadline => return Ok(Cached::Alone),
                    _ => {
                        let token = self.tokens.fetch_add(1, Relaxed) + 1;
                        let gen = app.gen;
                        app.fills.insert(slot, Fill { token, rid, gen, until: deadline, notify: Arc::new(Notify::new()) });
                        return Ok(Cached::Lead(token));
                    }
                }
            }
            // Waits for the computation's end (put, fail, or its request's end), or its lease.
            let woken = notify.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            // Ended between the lock and here: look again at once.
            let ended = {
                let g = self.inner.lock().unwrap();
                g.apps.get(t).and_then(|a| a.fills.get(&slot)).is_none_or(|f| !Arc::ptr_eq(&f.notify, &notify))
            };
            if !ended {
                let _ = tokio::time::timeout_at(until.into(), woken).await;
            }
        }
    }

    /// A computed value, from the lead `token`: stored when no write came in
    /// and no `del` reached it since the computation began, and when it fits.
    #[allow(clippy::too_many_arguments)]
    pub fn cached_put(&self, s: &Space, scope: &str, key: &str, token: u64, value: Arc<str>, ttl: Duration, clear: bool, now: Instant) -> Result<Put, String> {
        check_key(key)?;
        let t = &s.tenant;
        let slot = Slot::cached(s, scope, key);
        let mut g = self.inner.lock().unwrap();
        let Some(app) = g.apps.get_mut(t) else { return Ok(Put::NotStored("no longer computing")) };
        let gen = app.gen;
        let Some(fill) = app.release_fill(&slot, token) else { return Ok(Put::NotStored("deleted while it was computed")) };
        if clear && fill.gen != gen {
            return Ok(Put::NotStored("a write came in while it was computed"));
        }
        if !self.fits(&slot, &value) {
            return Ok(Put::NotStored("too large"));
        }
        self.put(&mut g, t, slot, value, ttl, clear, now)?;
        Ok(Put::Stored)
    }

    /// Whether a value may be stored at all (an entry's limit).
    fn fits(&self, slot: &Slot, value: &str) -> bool {
        value.len() <= MAX_VALUE && slot.size() + value.len() + OVERHEAD <= self.cfg.app_bytes
    }

    /// The computation of the lead `token` failed: the others stop waiting.
    pub fn cached_fail(&self, s: &Space, scope: &str, key: &str, token: u64) {
        let slot = Slot::cached(s, scope, key);
        let mut g = self.inner.lock().unwrap();
        if let Some(app) = g.apps.get_mut(&s.tenant) {
            app.release_fill(&slot, token);
        }
    }

    /// Request `rid` ended: its computations end with it.
    pub fn request_ended(&self, t: &Tenant, rid: u64) {
        let mut g = self.inner.lock().unwrap();
        if let Some(app) = g.apps.get_mut(t) {
            app.fills.retain(|_, f| {
                let keep = f.rid != rid;
                if !keep {
                    f.notify.notify_waiters();
                }
                keep
            });
        }
    }

    /// Ends what has expired and the entries of old modules, and forgets
    /// app databases holding nothing.
    pub fn sweep(&self, now: Instant) {
        let mut g = self.inner.lock().unwrap();
        let mut freed = 0;
        g.apps.retain(|_, app| {
            let gone: Vec<Slot> = app.entries.iter().filter(|(_, e)| e.expires <= now).map(|(s, _)| s.clone()).collect();
            for s in gone {
                freed += app.remove(&s).map_or(0, |e| e.size);
            }
            // A module replaced by another that serves while it does not.
            if let Some(latest) = app.modules.values().max().copied() {
                let old: Vec<Arc<str>> = app.modules.iter().filter(|(_, seen)| latest.saturating_duration_since(**seen) > OLD_MODULE).map(|(m, _)| m.clone()).collect();
                for m in old {
                    freed += app.drop_where(|slot| *slot.module() == m);
                    app.modules.remove(&m);
                }
            }
            app.ops.retain(|_, (_, until)| *until > now);
            app.fills.retain(|_, f| f.until > now);
            let quiet = app.last_request.is_none_or(|l| now.saturating_duration_since(l) > Duration::from_secs(3600));
            !(app.entries.is_empty() && app.fills.is_empty() && app.ops.is_empty() && quiet)
        });
        g.bytes -= freed;
    }

    /// Bytes held.
    #[cfg(test)]
    pub fn bytes(&self) -> usize {
        self.inner.lock().unwrap().bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store::new(Config { app_bytes: 64 << 10, app_keys: 100, budget: 1 << 20, idle_clear: Duration::from_secs(30) })
    }
    fn sp(app: u64, module: &str) -> Space {
        Space { tenant: (app, format!("db{app}")), module: Arc::from(module) }
    }
    fn t(app: u64) -> Space {
        sp(app, "m1")
    }
    fn v(s: &str) -> Arc<str> {
        Arc::from(s)
    }
    const MIN: Duration = Duration::from_secs(60);

    #[test]
    fn values_live_until_their_time() {
        let s = store();
        let now = Instant::now();
        s.set(&t(1), "a", v("{\"x\":1}"), MIN, now).unwrap();
        assert_eq!(s.get(&t(1), "a", now).unwrap().as_deref(), Some("{\"x\":1}"));
        assert_eq!(s.get(&t(1), "a", now + MIN).unwrap(), None);
        assert_eq!(s.bytes(), 0, "an expired entry read is gone");
    }

    #[test]
    fn app_databases_never_share() {
        let s = store();
        let now = Instant::now();
        s.set(&t(1), "a", v("1"), MIN, now).unwrap();
        assert_eq!(s.get(&t(2), "a", now).unwrap(), None);
        assert_eq!(s.get(&Space { tenant: (1, "twin".into()), module: Arc::from("m1") }, "a", now).unwrap(), None);
    }

    #[test]
    fn ttl_is_required_and_at_most_a_day() {
        assert!(ttl_of(None).unwrap_err().contains("required"));
        assert!(ttl_of(Some(0.0)).is_err());
        assert!(ttl_of(Some(86_400_001.0)).is_err());
        assert!(ttl_of(Some(f64::NAN)).is_err());
        assert_eq!(ttl_of(Some(5000.0)).unwrap(), Duration::from_secs(5));
    }

    #[test]
    fn set_if_absent_takes_once_until_it_ends() {
        let s = store();
        let now = Instant::now();
        assert!(s.set_if_absent(&t(1), "lock", v("true"), MIN, now).unwrap());
        assert!(!s.set_if_absent(&t(1), "lock", v("true"), MIN, now).unwrap());
        assert!(s.set_if_absent(&t(1), "lock", v("true"), MIN, now + MIN).unwrap());
    }

    #[test]
    fn incr_counts_in_a_fixed_window_and_once_per_resent_request() {
        let s = store();
        let now = Instant::now();
        assert_eq!(s.incr(&t(1), "n", 1.0, MIN, None, now).unwrap(), 1.0);
        assert_eq!(s.incr(&t(1), "n", 2.0, MIN, None, now + Duration::from_secs(30)).unwrap(), 3.0);
        // The window counts from the first: it ends at `now + MIN`.
        assert_eq!(s.incr(&t(1), "n", 1.0, MIN, None, now + MIN).unwrap(), 1.0);
        // The same request resent (same operation, same place): one count.
        let op = || Some(("op-1".to_string(), 1));
        assert_eq!(s.incr(&t(1), "r", 1.0, MIN, op(), now).unwrap(), 1.0);
        assert_eq!(s.incr(&t(1), "r", 1.0, MIN, op(), now).unwrap(), 1.0);
        assert_eq!(s.incr(&t(1), "r", 1.0, MIN, Some(("op-1".into(), 2)), now).unwrap(), 2.0);
        assert_eq!(s.get(&t(1), "r", now).unwrap().as_deref(), Some("2"));
        s.set(&t(1), "s", v("\"x\""), MIN, now).unwrap();
        assert!(s.incr(&t(1), "s", 1.0, MIN, None, now).unwrap_err().contains("not a number"));
        assert_eq!(s.incr(&t(1), "f", 0.5, MIN, None, now).unwrap(), 0.5);
        assert_eq!(s.get(&t(1), "f", now).unwrap().as_deref(), Some("0.5"));
    }

    #[test]
    fn list_gives_plain_keys_under_a_prefix_in_order() {
        let s = store();
        let now = Instant::now();
        s.set(&t(1), "online:b", v("2"), MIN, now).unwrap();
        s.set(&t(1), "online:a", v("1"), MIN, now).unwrap();
        s.set(&t(1), "online:c", v("3"), Duration::from_secs(1), now).unwrap();
        s.set(&t(1), "other", v("4"), MIN, now).unwrap();
        let l = s.list(&t(1), "online:", 10, now + Duration::from_secs(2));
        assert_eq!(l.iter().map(|(k, v)| (k.as_str(), &**v)).collect::<Vec<_>>(), vec![("online:a", "1"), ("online:b", "2")]);
        assert_eq!(s.list(&t(1), "online:", 1, now).len(), 1);
    }

    #[test]
    fn an_app_over_its_cap_loses_its_own_least_recently_used() {
        let s = Store::new(Config { app_bytes: 64 << 10, app_keys: 3, budget: 1 << 20, idle_clear: Duration::from_secs(30) });
        let now = Instant::now();
        s.set(&t(2), "other", v("1"), MIN, now).unwrap();
        for k in ["a", "b", "c"] {
            s.set(&t(1), k, v("1"), MIN, now).unwrap();
        }
        s.get(&t(1), "a", now).unwrap(); // a is used again: b is now the oldest
        s.set(&t(1), "d", v("1"), MIN, now).unwrap();
        assert!(s.get(&t(1), "b", now).unwrap().is_none());
        for k in ["a", "c", "d"] {
            assert!(s.get(&t(1), k, now).unwrap().is_some(), "{k}");
        }
        assert!(s.get(&t(2), "other", now).unwrap().is_some(), "never another app's");
    }

    #[test]
    fn the_runner_budget_takes_from_the_largest() {
        let s = Store::new(Config { app_bytes: 64 << 10, app_keys: 1000, budget: 4 << 10, idle_clear: Duration::from_secs(30) });
        let now = Instant::now();
        let big = v(&format!("\"{}\"", "x".repeat(900)));
        s.set(&t(2), "small", v("1"), MIN, now).unwrap();
        for i in 0..6 {
            s.set(&t(1), &format!("k{i}"), big.clone(), MIN, now).unwrap();
        }
        assert!(s.bytes() <= 4 << 10);
        assert!(s.get(&t(2), "small", now).unwrap().is_some());
        assert!(s.get(&t(1), "k0", now).unwrap().is_none());
        assert!(s.get(&t(1), "k5", now).unwrap().is_some());
    }

    #[test]
    fn too_large_or_bad_keys_are_refused() {
        let s = Store::new(Config { app_bytes: 1 << 10, app_keys: 10, budget: 1 << 20, idle_clear: Duration::from_secs(30) });
        let now = Instant::now();
        assert!(s.set(&t(1), "k", v(&"1".repeat(2000)), MIN, now).unwrap_err().contains("at most"));
        assert!(s.set(&t(1), "", v("1"), MIN, now).is_err());
        assert!(s.set(&t(1), &"k".repeat(MAX_KEY + 1), v("1"), MIN, now).is_err());
        assert_eq!(s.bytes(), 0);
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
    }

    #[test]
    fn writes_drop_clear_entries_and_keep_the_rest() {
        rt().block_on(async {
            let s = store();
            let far = Instant::now() + MIN;
            let now = Instant::now();
            let Cached::Lead(a) = s.cached_get(&t(1), "p", "board", 1, far).await.unwrap() else { panic!() };
            assert_eq!(s.cached_put(&t(1), "p", "board", a, v("[1]"), MIN, true, now).unwrap(), Put::Stored);
            let Cached::Lead(b) = s.cached_get(&t(1), "p", "weather", 1, far).await.unwrap() else { panic!() };
            assert_eq!(s.cached_put(&t(1), "p", "weather", b, v("\"sun\""), MIN, false, now).unwrap(), Put::Stored);
            s.set(&t(1), "plain", v("1"), MIN, now).unwrap();
            assert_eq!(s.cached_get(&t(1), "p", "board", 2, far).await.unwrap(), Cached::Hit(v("[1]")));
            s.written(&t(1).tenant);
            assert!(matches!(s.cached_get(&t(1), "p", "board", 3, far).await.unwrap(), Cached::Lead(_)));
            assert_eq!(s.cached_get(&t(1), "p", "weather", 3, far).await.unwrap(), Cached::Hit(v("\"sun\"")));
            assert!(s.get(&t(1), "plain", now).unwrap().is_some());
        });
    }

    #[test]
    fn a_miss_that_raced_a_write_is_not_stored() {
        rt().block_on(async {
            let s = store();
            let far = Instant::now() + MIN;
            let Cached::Lead(a) = s.cached_get(&t(1), "p", "board", 1, far).await.unwrap() else { panic!() };
            s.written(&t(1).tenant); // the write answered while the read computed
            assert_ne!(s.cached_put(&t(1), "p", "board", a, v("[\"old\"]"), MIN, true, Instant::now()).unwrap(), Put::Stored);
            assert!(matches!(s.cached_get(&t(1), "p", "board", 2, far).await.unwrap(), Cached::Lead(_)));
            // An outside answer ('keep') is not about the app's writes: stored.
            let Cached::Lead(b) = s.cached_get(&t(1), "p", "w", 1, far).await.unwrap() else { panic!() };
            s.written(&t(1).tenant);
            assert_eq!(s.cached_put(&t(1), "p", "w", b, v("1"), MIN, false, Instant::now()).unwrap(), Put::Stored);
        });
    }

    #[test]
    fn concurrent_misses_wait_for_one_computation() {
        rt().block_on(async {
            let s = Arc::new(store());
            let far = Instant::now() + MIN;
            let Cached::Lead(a) = s.cached_get(&t(1), "p", "k", 1, far).await.unwrap() else { panic!() };
            // Its own second miss does not wait for itself.
            assert_eq!(s.cached_get(&t(1), "p", "k", 1, far).await.unwrap(), Cached::Alone);
            let s2 = s.clone();
            let waiter = tokio::spawn(async move { s2.cached_get(&t(1), "p", "k", 2, far).await.unwrap() });
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert!(!waiter.is_finished(), "the second waits");
            assert_eq!(s.cached_put(&t(1), "p", "k", a, v("42"), MIN, true, Instant::now()).unwrap(), Put::Stored);
            assert_eq!(waiter.await.unwrap(), Cached::Hit(v("42")));
        });
    }

    #[test]
    fn a_failed_or_ended_computation_hands_the_lead_on() {
        rt().block_on(async {
            let s = Arc::new(store());
            let far = Instant::now() + MIN;
            let Cached::Lead(a) = s.cached_get(&t(1), "p", "k", 1, far).await.unwrap() else { panic!() };
            let s2 = s.clone();
            let waiter = tokio::spawn(async move { s2.cached_get(&t(1), "p", "k", 2, far).await.unwrap() });
            tokio::time::sleep(Duration::from_millis(20)).await;
            s.cached_fail(&t(1), "p", "k", a);
            assert!(matches!(waiter.await.unwrap(), Cached::Lead(_)));
            // The new lead's request ends without a put: the next one leads.
            s.request_ended(&t(1).tenant, 2);
            assert!(matches!(s.cached_get(&t(1), "p", "k", 3, far).await.unwrap(), Cached::Lead(_)));
            // A waiter stops at its own deadline and computes alone.
            let soon = Instant::now() + Duration::from_millis(30);
            assert_eq!(s.cached_get(&t(1), "p", "k", 4, soon).await.unwrap(), Cached::Alone);
        });
    }

    #[test]
    fn scopes_are_separate_entries() {
        rt().block_on(async {
            let s = store();
            let far = Instant::now() + MIN;
            let Cached::Lead(a) = s.cached_get(&t(1), "u:7", "me", 1, far).await.unwrap() else { panic!() };
            s.cached_put(&t(1), "u:7", "me", a, v("7"), MIN, true, Instant::now()).unwrap();
            assert!(matches!(s.cached_get(&t(1), "u:8", "me", 2, far).await.unwrap(), Cached::Lead(_)));
            assert!(matches!(s.cached_get(&t(1), "g", "me", 3, far).await.unwrap(), Cached::Lead(_)));
            assert_eq!(s.get(&t(1), "me", Instant::now()).unwrap(), None, "a cached key is not a plain key");
        });
    }

    #[test]
    fn a_quiet_spell_drops_clear_entries() {
        rt().block_on(async {
            let s = store();
            let far = Instant::now() + 10 * MIN;
            let now = Instant::now();
            s.touch(&t(1), now);
            s.set(&t(1), "plain", v("1"), 10 * MIN, now).unwrap();
            let Cached::Lead(a) = s.cached_get(&t(1), "p", "board", 1, far).await.unwrap() else { panic!() };
            s.cached_put(&t(1), "p", "board", a, v("1"), 10 * MIN, true, now).unwrap();
            // Requests closer than the quiet spell keep everything.
            s.touch(&t(1), now + Duration::from_secs(20));
            s.touch(&t(1), now + Duration::from_secs(40));
            assert!(matches!(s.cached_get(&t(1), "p", "board", 2, far).await.unwrap(), Cached::Hit(_)));
            // Over 30 s with no request here: another runner may have taken writes.
            s.touch(&t(1), now + Duration::from_secs(75));
            assert!(matches!(s.cached_get(&t(1), "p", "board", 3, far).await.unwrap(), Cached::Lead(_)));
            assert!(s.get(&t(1), "plain", now + Duration::from_secs(75)).unwrap().is_some());
        });
    }

    #[test]
    fn modules_keep_their_own_entries_and_an_old_one_goes() {
        rt().block_on(async {
            let s = store();
            let far = Instant::now() + 30 * MIN;
            let now = Instant::now();
            let (old, new) = (sp(1, "m1"), sp(1, "m2"));
            s.touch(&old, now);
            s.set(&old, "limit", v("3"), 30 * MIN, now).unwrap();
            // A release's new module: empty for it, and serving it clears nothing of the old one.
            s.touch(&new, now);
            assert_eq!(s.get(&new, "limit", now).unwrap(), None);
            s.set(&new, "limit", v("1"), 30 * MIN, now).unwrap();
            s.touch(&old, now);
            assert_eq!(s.get(&old, "limit", now).unwrap().as_deref(), Some("3"));
            assert_eq!(s.get(&new, "limit", now).unwrap().as_deref(), Some("1"));
            assert_eq!(s.list(&new, "", 10, now).len(), 1, "a list is its module's");
            // A write clears every module's 'clear' entries.
            let Cached::Lead(a) = s.cached_get(&old, "p", "board", 1, far).await.unwrap() else { panic!() };
            assert_eq!(s.cached_put(&old, "p", "board", a, v("1"), 30 * MIN, true, now).unwrap(), Put::Stored);
            s.written(&new.tenant);
            assert!(matches!(s.cached_get(&old, "p", "board", 2, far).await.unwrap(), Cached::Lead(_)));
            // The old module served nothing for OLD_MODULE while the new one did: its entries go.
            s.touch(&new, now + OLD_MODULE + Duration::from_secs(1));
            s.sweep(now + OLD_MODULE + Duration::from_secs(1));
            assert_eq!(s.get(&old, "limit", now + OLD_MODULE).unwrap(), None);
            assert!(s.get(&new, "limit", now + OLD_MODULE).unwrap().is_some());
        });
    }

    #[test]
    fn del_removes_every_entry_of_the_key_and_its_computations() {
        rt().block_on(async {
            let s = store();
            let far = Instant::now() + MIN;
            let now = Instant::now();
            s.set(&t(1), "k", v("1"), MIN, now).unwrap();
            for (scope, rid) in [("p", 1), ("u:7", 2)] {
                let Cached::Lead(a) = s.cached_get(&t(1), scope, "k", rid, far).await.unwrap() else { panic!() };
                s.cached_put(&t(1), scope, "k", a, v("2"), MIN, false, now).unwrap();
            }
            let Cached::Lead(other) = s.cached_get(&sp(1, "m2"), "p", "k", 3, far).await.unwrap() else { panic!() };
            s.cached_put(&sp(1, "m2"), "p", "k", other, v("2"), MIN, false, now).unwrap();
            // A computation in progress when the key is deleted is answered, not stored.
            let Cached::Lead(running) = s.cached_get(&t(1), "s", "k", 4, far).await.unwrap() else { panic!() };
            s.set(&t(1), "kept", v("1"), MIN, now).unwrap();
            s.del(&t(1), "k").unwrap();
            assert_eq!(s.get(&t(1), "k", now).unwrap(), None);
            assert!(matches!(s.cached_get(&t(1), "p", "k", 5, far).await.unwrap(), Cached::Lead(_)));
            assert!(matches!(s.cached_get(&t(1), "u:7", "k", 6, far).await.unwrap(), Cached::Lead(_)));
            assert!(matches!(s.cached_get(&sp(1, "m2"), "p", "k", 7, far).await.unwrap(), Cached::Lead(_)));
            assert_ne!(s.cached_put(&t(1), "s", "k", running, v("old"), MIN, false, now).unwrap(), Put::Stored);
            assert!(s.get(&t(1), "kept", now).unwrap().is_some());
        });
    }

    #[test]
    fn a_cached_value_too_large_is_answered_not_stored() {
        rt().block_on(async {
            let s = Store::new(Config { app_bytes: 1 << 10, app_keys: 10, budget: 1 << 20, idle_clear: Duration::from_secs(30) });
            let far = Instant::now() + MIN;
            let Cached::Lead(a) = s.cached_get(&t(1), "p", "big", 1, far).await.unwrap() else { panic!() };
            let big = v(&format!("\"{}\"", "x".repeat(2000)));
            assert_eq!(s.cached_put(&t(1), "p", "big", a, big, MIN, true, Instant::now()).unwrap(), Put::NotStored("too large"));
            // Its lead is released: the next miss leads at once.
            assert!(matches!(s.cached_get(&t(1), "p", "big", 2, far).await.unwrap(), Cached::Lead(_)));
            assert_eq!(s.bytes(), 0);
        });
    }

    #[test]
    fn incr_never_stores_a_number_that_is_not_finite() {
        let s = store();
        let now = Instant::now();
        s.set(&t(1), "n", v("1.7e308"), MIN, now).unwrap();
        assert!(s.incr(&t(1), "n", 1.7e308, MIN, None, now).unwrap_err().contains("finite"));
        assert_eq!(s.get(&t(1), "n", now).unwrap().as_deref(), Some("1.7e308"));
    }

    #[test]
    fn writes_are_every_answered_write_whatever_its_path() {
        assert!(is_write("POST", 201));
        assert!(is_write("DELETE", 204));
        assert!(is_write("PATCH", 200) && is_write("PUT", 200));
        assert!(!is_write("POST", 400));
        assert!(!is_write("GET", 200) && !is_write("HEAD", 200) && !is_write("OPTIONS", 204));
    }

    #[test]
    fn sweep_ends_expired_entries_and_forgets_empty_apps() {
        let s = store();
        let now = Instant::now();
        s.set(&t(1), "a", v("1"), Duration::from_secs(1), now).unwrap();
        s.incr(&t(1), "n", 1.0, MIN, Some(("op".into(), 1)), now).unwrap();
        s.sweep(now + Duration::from_secs(2));
        assert!(s.bytes() > 0);
        s.sweep(now + 2 * MIN + OP_KEPT);
        assert_eq!(s.bytes(), 0);
        assert!(s.inner.lock().unwrap().apps.is_empty());
    }
}
