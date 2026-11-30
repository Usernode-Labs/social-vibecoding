//! Inside an app's process: the slow lane and the app's CPU budget.
//!
//! The process runs its app's requests on two threads: the fast one, at
//! normal priority, and the slow one, at nice 19, which the kernel runs only
//! when nothing else wants the core. A request starts on the fast thread;
//! once it has used WASM_SLOW_AFTER_MS of CPU it moves to the slow one at its
//! next yield (an instance yields at every epoch tick). An app that used more
//! than WASM_APP_CPU_SHARE of a CPU over the last ten seconds starts its new
//! requests there too, until its use falls back.
//!
//! Between apps, the kernel shares the CPU: each app is a process of its
//! own, so an app in a loop holds at most its one fast thread, which the
//! VM's kernel shares fairly with every other app's, and its long requests
//! wait behind everyone else's.

use crate::lockdown::thread_cpu_ns;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Instant;
use tokio::runtime::Handle;

pub const FAST: u8 = 0;
pub const SLOW: u8 = 1;

/// The window an app's CPU use is counted over.
const WINDOW_S: u64 = 10;

/// An app's CPU use over the last ten seconds, in one-second buckets.
pub struct Budget {
    limit_ns: u64,
    t0: Instant,
    buckets: Mutex<[(u64, u64); WINDOW_S as usize]>,
}

impl Budget {
    /// `share`: the part of one CPU the app may use over the window (0: no limit).
    pub fn new(share: f64) -> Arc<Self> {
        let limit_ns = if share > 0.0 { (share * WINDOW_S as f64 * 1e9) as u64 } else { u64::MAX };
        Arc::new(Budget { limit_ns, t0: Instant::now(), buckets: Mutex::new([(u64::MAX, 0); WINDOW_S as usize]) })
    }
    fn second(&self) -> u64 {
        self.t0.elapsed().as_secs()
    }
    fn add_at(&self, s: u64, ns: u64) {
        let mut b = self.buckets.lock().unwrap();
        let slot = &mut b[(s % WINDOW_S) as usize];
        if slot.0 != s {
            *slot = (s, 0);
        }
        slot.1 += ns;
    }
    fn used_at(&self, s: u64) -> u64 {
        self.buckets.lock().unwrap().iter().filter(|(at, _)| *at <= s && s - *at < WINDOW_S).map(|(_, ns)| ns).sum()
    }
    pub fn add(&self, ns: u64) {
        self.add_at(self.second(), ns)
    }
    /// CPU used over the window, in nanoseconds.
    pub fn used(&self) -> u64 {
        self.used_at(self.second())
    }
    pub fn over(&self) -> bool {
        self.used() > self.limit_ns
    }
}

/// One request's (or warm instance's current request's) lane and CPU.
pub struct LaneState {
    job_ns: AtomicU64,
    wanted: AtomicU8,
    went_slow: AtomicU8,
    slow_after_ns: u64,
    budget: Arc<Budget>,
}

impl LaneState {
    pub fn new(slow_after_ns: u64, budget: Arc<Budget>) -> Arc<Self> {
        let s = Arc::new(LaneState { job_ns: AtomicU64::new(0), wanted: AtomicU8::new(FAST), went_slow: AtomicU8::new(0), slow_after_ns, budget });
        s.new_job();
        s
    }
    /// A warm instance's next request: counted from zero, and fast unless the app is over its budget.
    pub fn new_job(&self) {
        self.job_ns.store(0, Relaxed);
        let lane = if self.budget.over() { SLOW } else { FAST };
        self.wanted.store(lane, Relaxed);
        self.went_slow.store(lane, Relaxed);
    }
    fn add(&self, ns: u64) {
        let used = self.job_ns.fetch_add(ns, Relaxed) + ns;
        self.budget.add(ns);
        if used >= self.slow_after_ns {
            self.wanted.store(SLOW, Relaxed);
            self.went_slow.store(1, Relaxed);
        }
    }
    pub fn wanted(&self) -> u8 {
        self.wanted.load(Relaxed)
    }
    /// CPU the current request has used, in microseconds.
    pub fn cpu_us(&self) -> u64 {
        self.job_ns.load(Relaxed) / 1000
    }
    /// Whether the current request ran in the slow lane at any point.
    pub fn went_slow(&self) -> bool {
        self.went_slow.load(Relaxed) != 0
    }
}

/// A run on one lane: polls it, counts the CPU each poll used, and hands the
/// run back (`Err`) when it should move to the other lane.
struct Lane<F> {
    fut: Option<Pin<Box<F>>>,
    st: Arc<LaneState>,
    on: u8,
}

impl<F: Future> Future for Lane<F> {
    type Output = Result<F::Output, Pin<Box<F>>>;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = &mut *self;
        let t0 = thread_cpu_ns();
        let r = this.fut.as_mut().expect("polled after it ended").as_mut().poll(cx);
        this.st.add(thread_cpu_ns().saturating_sub(t0));
        match r {
            Poll::Ready(v) => Poll::Ready(Ok(v)),
            Poll::Pending if this.st.wanted() != this.on => Poll::Ready(Err(this.fut.take().unwrap())),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// The slow lane's thread (the fast one is the process's main thread).
#[derive(Clone)]
pub struct Lanes {
    slow: Handle,
}

impl Lanes {
    /// Starts the slow lane's thread.
    pub fn start() -> std::io::Result<Self> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::Builder::new().name("slow-lane".into()).spawn(move || {
            crate::lockdown::lower_this_thread();
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("the slow lane's runtime");
            let handle = rt.handle().clone();
            // Sent from inside the runtime's loop: the thread's start-up is
            // done before the process seals itself (engine.rs says why).
            rt.block_on(async move {
                let _ = tx.send(handle);
                std::future::pending::<()>().await
            });
        })?;
        let slow = rx.recv().map_err(|_| std::io::Error::other("the slow lane did not start"))?;
        Ok(Lanes { slow })
    }

    /// Runs `fut` to its end, on the lane its state asks for, moving it
    /// between the two as that changes. Called on the fast thread, where a
    /// run's fast stretches are polled in place. None if its task failed.
    pub async fn drive<F>(&self, fut: F, st: Arc<LaneState>) -> Option<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let mut fut = Box::pin(fut);
        loop {
            let on = st.wanted();
            let lane = Lane { fut: Some(fut), st: st.clone(), on };
            let r = if on == SLOW { self.slow.spawn(lane).await } else { Ok(lane.await) };
            match r {
                Ok(Ok(v)) => return Some(v),
                Ok(Err(f)) => fut = f,
                Err(_) => return None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_budget_over_ten_seconds() {
        let b = Budget::new(0.5); // 5 s of CPU per 10 s
        b.add_at(100, 3_000_000_000);
        assert_eq!(b.used_at(100), 3_000_000_000);
        b.add_at(104, 2_500_000_000);
        assert!(b.used_at(105) > b.limit_ns, "5.5 s within the window");
        assert_eq!(b.used_at(110), 2_500_000_000, "the first second left the window");
        assert_eq!(b.used_at(120), 0);
        assert!(!Budget::new(0.0).over(), "0: no limit");
    }

    #[test]
    fn slow_after_its_share() {
        let st = LaneState::new(10_000_000, Budget::new(0.0));
        assert_eq!(st.wanted(), FAST);
        st.add(4_000_000);
        assert_eq!(st.wanted(), FAST);
        st.add(6_000_000);
        assert_eq!(st.wanted(), SLOW);
        assert!(st.went_slow());
        assert_eq!(st.cpu_us(), 10_000);
        st.new_job();
        assert_eq!((st.wanted(), st.cpu_us(), st.went_slow()), (FAST, 0, false));
        // Over the app's budget: new requests start slow.
        let busy = LaneState::new(10_000_000, Budget::new(0.001));
        busy.add(20_000_000);
        busy.new_job();
        assert_eq!(busy.wanted(), SLOW);
    }

    #[test]
    fn a_run_moves_to_the_slow_lane_and_finishes() {
        let fast = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let lanes = Lanes::start().unwrap();
        let st = LaneState::new(2_000_000, Budget::new(0.0));
        let threads = Arc::new(Mutex::new(vec![]));
        let t2 = threads.clone();
        let work = async move {
            // Burn CPU in slices, yielding between them, noting the thread.
            for _ in 0..10 {
                t2.lock().unwrap().push(std::thread::current().name().unwrap_or("main").to_string());
                let t = thread_cpu_ns();
                while thread_cpu_ns() - t < 1_000_000 {}
                tokio::task::yield_now().await;
            }
            42
        };
        let out = fast.block_on(lanes.drive(work, st.clone()));
        assert_eq!(out, Some(42));
        let seen = threads.lock().unwrap().clone();
        assert_ne!(seen.first().unwrap(), "slow-lane", "starts fast");
        assert_eq!(seen.last().unwrap(), "slow-lane", "ends slow: {seen:?}");
        assert!(st.went_slow());
    }
}
