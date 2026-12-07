//! Warm instances (the default; WASM_WARM=0 turns them off): an instance
//! kept after its request for the next requests of the same app, so the
//! app's globals (a cache, data it parsed) last as they do in its container,
//! and its start-up is not run again for every request. Off, every request
//! gets a fresh instance.
//!
//! Why they are the default: an app's start-up (the guest runtime, the
//! Express adapter, the app's own top level) was about two thirds of its CPU
//! per request in a fresh instance. Warm, a list read cost 1.80 to 1.91
//! times tuned Node's CPU on the cluster (Kata), fresh 2.18; a snapshot
//! taken after start-up saved nothing there (measured 30 Nov 2026,
//! app-reviews/wasm-bench/WALL-RESULTS.md).
//!
//! The rules this pool keeps:
//! - An instance is bound to one module, one app, one database and one
//!   environment (the pass's `env`), and only ever serves requests that
//!   name all four.
//! - It serves one request at a time. A request that finds every instance
//!   of its key busy, or the key at WASM_WARM_PER_MODULE, gets a fresh
//!   instance: nobody waits for a warm one.
//! - It is let go after N requests (recycled), after WASM_WARM_IDLE_MS
//!   unused, when the runner holds WASM_WARM_MAX and needs room (least
//!   recently used first), and at once after a request that went wrong (a
//!   trap, the time limit, memory, an uncaught error, process.exit).
//! - Its memory is kept between requests, so the pool holds a budget
//!   (WASM_WARM_BUDGET_MB, by default a quarter of the runner's memory
//!   limit): when the warm instances' memory passes it, the least recently
//!   used free ones go until they fit. An instance's memory is its linear
//!   memory as its last request left it.
//!
//! The pool holds handles of any type; letting go of one is the caller's
//! (it returns them), so the rules are tested here without Wasm.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// What an instance is bound to.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct Key {
    pub module: String,
    pub app: u64,
    pub db: String,
    /// A fingerprint of the pass's `env` (values the app may read at boot).
    pub env: u64,
}

impl Key {
    pub fn new(module: &str, app: u64, db: &str, env: &Option<std::collections::BTreeMap<String, String>>) -> Self {
        let mut h = DefaultHasher::new();
        env.hash(&mut h);
        Key { module: module.to_string(), app, db: db.to_string(), env: h.finish() }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// Requests an instance serves before it is let go.
    pub recycle_after: u32,
    pub idle: Duration,
    pub max: usize,
    pub per_module: usize,
    /// Bytes of memory the free and busy warm instances may hold together.
    pub budget: usize,
    /// Test only (WASM_TEST_TWO_INSTANCES): a key gets a second instance
    /// before its first serves again, so requests one at a time alternate
    /// between two (least recently used first, as always).
    pub two_instances: bool,
}

/// The budget when WASM_WARM_BUDGET_MB is not set: a quarter of the memory
/// limit (`memory.max`), or 512 MiB without one.
pub fn default_budget() -> usize {
    std::fs::read_to_string("/sys/fs/cgroup/memory.max").ok().and_then(|l| budget_from_memory_max(&l)).unwrap_or(512 << 20)
}

/// A quarter of a `memory.max` line, or None for "max".
pub fn budget_from_memory_max(line: &str) -> Option<usize> {
    line.trim().parse::<usize>().ok().map(|b| b / 4)
}

struct Entry<H> {
    key: Key,
    /// None while the instance is being made.
    handle: Option<H>,
    busy: bool,
    served: u32,
    last: Instant,
    /// Its memory as its last request left it.
    bytes: usize,
}

/// What a request gets.
pub enum Take<H> {
    /// A warm instance of its key, now busy with it.
    Warm(u64, H),
    /// No free instance, but room for one: make it and `attach` it. The
    /// handles are instances let go to make room.
    New(u64, Vec<H>),
    /// A fresh instance, as when warm instances are off.
    Fresh,
}

pub struct Pool<H> {
    cfg: Config,
    inner: Mutex<(HashMap<u64, Entry<H>>, u64)>,
}

impl<H: Clone> Pool<H> {
    pub fn new(cfg: Config) -> Self {
        Pool { cfg, inner: Mutex::new((HashMap::new(), 0)) }
    }

    pub fn take(&self, key: &Key, now: Instant) -> Take<H> {
        let mut g = self.inner.lock().unwrap();
        let (entries, next) = &mut *g;
        let free = entries.iter_mut().filter(|(_, e)| &e.key == key && !e.busy && e.handle.is_some()).min_by_key(|(_, e)| e.last).map(|(id, _)| *id);
        // Two instances asked for and only one of the key so far: make the second.
        let alone = self.cfg.two_instances && self.cfg.per_module >= 2 && entries.values().filter(|e| &e.key == key).count() < 2;
        if let Some(id) = free.filter(|_| !alone) {
            let e = entries.get_mut(&id).unwrap();
            e.busy = true;
            e.last = now;
            return Take::Warm(id, e.handle.clone().unwrap());
        }
        if entries.values().filter(|e| &e.key == key).count() >= self.cfg.per_module.max(1) {
            return Take::Fresh;
        }
        let mut evicted = vec![];
        while entries.len() >= self.cfg.max.max(1) {
            let lru = entries.iter().filter(|(_, e)| !e.busy).min_by_key(|(_, e)| e.last).map(|(id, _)| *id);
            match lru {
                Some(id) => {
                    if let Some(h) = entries.remove(&id).and_then(|e| e.handle) {
                        evicted.push(h);
                    }
                }
                None => return Take::Fresh,
            }
        }
        *next += 1;
        let id = *next;
        entries.insert(id, Entry { key: key.clone(), handle: None, busy: true, served: 0, last: now, bytes: 0 });
        Take::New(id, evicted)
    }

    /// The instance made for a `New`.
    pub fn attach(&self, id: u64, handle: H) {
        if let Some(e) = self.inner.lock().unwrap().0.get_mut(&id) {
            e.handle = Some(handle);
        }
    }

    /// A request is done and left its instance with `memory` bytes. A sound
    /// instance under its limit becomes free again; otherwise it is taken
    /// out. Then, while the warm instances hold more than the budget, the
    /// least recently used free ones are taken out. Returns the handles
    /// taken out, to be let go.
    pub fn give_back(&self, id: u64, sound: bool, memory: usize, now: Instant) -> Vec<H> {
        let mut g = self.inner.lock().unwrap();
        let entries = &mut g.0;
        let mut gone = vec![];
        let Some(e) = entries.get_mut(&id) else { return gone };
        e.served += 1;
        e.bytes = memory;
        if sound && e.served < self.cfg.recycle_after {
            e.busy = false;
            e.last = now;
        } else if let Some(h) = entries.remove(&id).and_then(|e| e.handle) {
            gone.push(h);
        }
        while entries.values().map(|e| e.bytes).sum::<usize>() > self.cfg.budget {
            let lru = entries.iter().filter(|(_, e)| !e.busy).min_by_key(|(_, e)| e.last).map(|(id, _)| *id);
            let Some(lru) = lru else { break };
            if let Some(h) = entries.remove(&lru).and_then(|e| e.handle) {
                gone.push(h);
            }
        }
        gone
    }

    pub fn remove(&self, id: u64) -> Option<H> {
        self.inner.lock().unwrap().0.remove(&id).and_then(|e| e.handle)
    }

    /// Free instances unused for longer than the idle time.
    pub fn reap(&self, now: Instant) -> Vec<H> {
        let mut g = self.inner.lock().unwrap();
        let idle: Vec<u64> = g.0.iter().filter(|(_, e)| !e.busy && now.duration_since(e.last) > self.cfg.idle).map(|(id, _)| *id).collect();
        idle.into_iter().filter_map(|id| g.0.remove(&id).and_then(|e| e.handle)).collect()
    }

    /// (instances, of which busy, bytes of memory they hold)
    pub fn counts(&self) -> (usize, usize, usize) {
        let g = self.inner.lock().unwrap();
        (g.0.len(), g.0.values().filter(|e| e.busy).count(), g.0.values().map(|e| e.bytes).sum())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(module: &str, app: u64, db: &str) -> Key {
        Key::new(module, app, db, &None)
    }
    fn pool(recycle_after: u32, max: usize, per_module: usize) -> Pool<&'static str> {
        Pool::new(Config { recycle_after, idle: Duration::from_secs(60), max, per_module, budget: usize::MAX, two_instances: false })
    }
    fn new_id(t: Take<&'static str>) -> u64 {
        match t {
            Take::New(id, _) => id,
            _ => panic!("expected a new instance"),
        }
    }

    #[test]
    fn bound_to_module_app_and_database() {
        let p = pool(100, 10, 1);
        let now = Instant::now();
        let a = key("m1", 1, "db1");
        let id = new_id(p.take(&a, now));
        p.attach(id, "A");
        assert!(p.give_back(id, true, 0, now).is_empty());
        // The same key gets it back; any other key never does.
        assert!(matches!(p.take(&a, now), Take::Warm(i, "A") if i == id));
        p.give_back(id, true, 0, now);
        for other in [key("m2", 1, "db1"), key("m1", 2, "db1"), key("m1", 1, "db2"), Key::new("m1", 1, "db1", &Some([("X".to_string(), "1".to_string())].into()))] {
            assert!(matches!(p.take(&other, now), Take::New(..)), "{other:?}");
        }
    }

    #[test]
    fn busy_means_fresh_not_waiting() {
        let p = pool(100, 10, 1);
        let now = Instant::now();
        let a = key("m", 1, "d");
        let id = new_id(p.take(&a, now));
        p.attach(id, "A");
        assert!(matches!(p.take(&a, now), Take::Fresh));
        // Two per module: a second instance is made while the first is busy.
        let p2 = pool(100, 10, 2);
        let i1 = new_id(p2.take(&a, now));
        p2.attach(i1, "A");
        let i2 = new_id(p2.take(&a, now));
        assert_ne!(i1, i2);
        assert!(matches!(p2.take(&a, now), Take::Fresh));
    }

    #[test]
    fn two_instances_alternate_one_request_at_a_time() {
        let a = key("m", 1, "d");
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        // Off: one request at a time always meets the one instance.
        let p = pool(100, 10, 4);
        let id = new_id(p.take(&a, at(0)));
        p.attach(id, "A");
        p.give_back(id, true, 0, at(1));
        assert!(matches!(p.take(&a, at(2)), Take::Warm(i, _) if i == id));
        // On: the second request makes a second instance, then they take turns.
        let p = Pool::new(Config { recycle_after: 100, idle: Duration::from_secs(60), max: 10, per_module: 4, budget: usize::MAX, two_instances: true });
        let first = new_id(p.take(&a, at(0)));
        p.attach(first, "A");
        p.give_back(first, true, 0, at(1));
        let second = new_id(p.take(&a, at(2)));
        assert_ne!(first, second);
        p.attach(second, "B");
        p.give_back(second, true, 0, at(3));
        let mut seen = vec![];
        for n in 0..4u64 {
            match p.take(&a, at(10 + n * 2)) {
                Take::Warm(i, h) => { seen.push(h); p.give_back(i, true, 0, at(11 + n * 2)); }
                _ => panic!("expected a warm instance"),
            }
        }
        assert_eq!(seen, ["A", "B", "A", "B"]);
        // Never more than two for requests one at a time.
        assert_eq!(p.counts().0, 2);
        // With one instance a key (WASM_WARM_PER_MODULE=1) there is no second.
        let p = Pool::new(Config { recycle_after: 100, idle: Duration::from_secs(60), max: 10, per_module: 1, budget: usize::MAX, two_instances: true });
        let id = new_id(p.take(&a, at(0)));
        p.attach(id, "A");
        p.give_back(id, true, 0, at(1));
        assert!(matches!(p.take(&a, at(2)), Take::Warm(..)));
    }

    #[test]
    fn recycled_after_n_requests() {
        let p = pool(3, 10, 1);
        let now = Instant::now();
        let a = key("m", 1, "d");
        let id = new_id(p.take(&a, now));
        p.attach(id, "A");
        assert!(p.give_back(id, true, 0, now).is_empty());
        assert!(matches!(p.take(&a, now), Take::Warm(..)));
        assert!(p.give_back(id, true, 0, now).is_empty());
        assert!(matches!(p.take(&a, now), Take::Warm(..)));
        assert_eq!(p.give_back(id, true, 0, now), vec!["A"], "the third request is its last");
        assert!(matches!(p.take(&a, now), Take::New(i, _) if i != id));
    }

    #[test]
    fn discarded_after_a_request_that_went_wrong() {
        let p = pool(100, 10, 1);
        let now = Instant::now();
        let a = key("m", 1, "d");
        let id = new_id(p.take(&a, now));
        p.attach(id, "A");
        assert_eq!(p.give_back(id, false, 0, now), vec!["A"]);
        assert_eq!(p.counts(), (0, 0, 0));
        // A timeout takes it out while busy.
        let id = new_id(p.take(&a, now));
        p.attach(id, "B");
        assert_eq!(p.remove(id), Some("B"));
        assert!(p.give_back(id, true, 0, now).is_empty(), "nothing to give back once removed");
    }

    #[test]
    fn least_recently_used_makes_room() {
        let p = pool(100, 2, 1);
        let t0 = Instant::now();
        let (a, b, c) = (key("m", 1, "d"), key("m", 2, "d"), key("m", 3, "d"));
        let ia = new_id(p.take(&a, t0));
        p.attach(ia, "A");
        p.give_back(ia, true, 0, t0);
        let ib = new_id(p.take(&b, t0 + Duration::from_secs(1)));
        p.attach(ib, "B");
        p.give_back(ib, true, 0, t0 + Duration::from_secs(1));
        // Full: c's instance takes the place of a's, used least recently.
        match p.take(&c, t0 + Duration::from_secs(2)) {
            Take::New(_, evicted) => assert_eq!(evicted, vec!["A"]),
            _ => panic!(),
        }
        assert!(matches!(p.take(&b, t0 + Duration::from_secs(3)), Take::Warm(_, "B")));
        // Every instance busy and no room: fresh.
        assert!(matches!(p.take(&key("m", 4, "d"), t0), Take::Fresh));
    }

    #[test]
    fn idle_instances_go() {
        let p = Pool::new(Config { recycle_after: 100, idle: Duration::from_millis(500), max: 10, per_module: 1, budget: usize::MAX, two_instances: false });
        let t0 = Instant::now();
        let a = key("m", 1, "d");
        let id = new_id(p.take(&a, t0));
        p.attach(id, "A");
        p.give_back(id, true, 0, t0);
        assert!(p.reap(t0 + Duration::from_millis(100)).is_empty());
        assert_eq!(p.reap(t0 + Duration::from_secs(1)), vec!["A"]);
        assert_eq!(p.counts(), (0, 0, 0));
    }

    #[test]
    fn memory_over_the_budget_lets_the_least_recently_used_go() {
        let p = Pool::new(Config { recycle_after: 100, idle: Duration::from_secs(60), max: 10, per_module: 1, budget: 10 << 20, two_instances: false });
        let t0 = Instant::now();
        let (a, b, c) = (key("m", 1, "d"), key("m", 2, "d"), key("m", 3, "d"));
        let ia = new_id(p.take(&a, t0));
        p.attach(ia, "A");
        assert!(p.give_back(ia, true, 4 << 20, t0).is_empty());
        let ib = new_id(p.take(&b, t0 + Duration::from_secs(1)));
        p.attach(ib, "B");
        assert!(p.give_back(ib, true, 4 << 20, t0 + Duration::from_secs(1)).is_empty());
        assert_eq!(p.counts(), (2, 0, 8 << 20));
        // c's first request leaves it at 4 MiB: 12 MiB in all, so a (least recently used) goes.
        let ic = new_id(p.take(&c, t0 + Duration::from_secs(2)));
        p.attach(ic, "C");
        assert_eq!(p.give_back(ic, true, 4 << 20, t0 + Duration::from_secs(2)), vec!["A"]);
        assert_eq!(p.counts(), (2, 0, 8 << 20));
        // A busy instance is never taken out for the budget, and one alone over it goes.
        assert!(matches!(p.take(&b, t0 + Duration::from_secs(3)), Take::Warm(_, "B")));
        assert_eq!(p.give_back(ic, true, 9 << 20, t0 + Duration::from_secs(3)), vec!["C"], "b is busy: c, though just used, is the one free");
        assert_eq!(p.give_back(ib, true, 11 << 20, t0 + Duration::from_secs(4)), vec!["B"]);
        assert_eq!(p.counts(), (0, 0, 0));
    }

    #[test]
    fn the_default_budget_is_a_quarter_of_the_memory_limit() {
        assert_eq!(budget_from_memory_max("2147483648\n"), Some(512 << 20));
        assert_eq!(budget_from_memory_max("max\n"), None);
    }
}
