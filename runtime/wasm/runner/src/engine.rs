//! Running a module, inside an app's own process (worker.rs): a fresh
//! instance per request, linked to a fresh instance of the shared QuickJS
//! plugin, talking to the host through stdin/stdout frames (the guest's
//! runtime.js), with a time limit.
//!
//! The plugin imports a handful of WASI functions, implemented here and
//! nothing more: stdin is the frames the host has for the guest, stdout is
//! the frames the guest has for the host, stderr is the app's console (kept
//! for the log), there is no environment, no file system, the clocks are
//! the host's to the millisecond (no precise timers: what JavaScript sees
//! through `Date.now()` anyway), and randomness is the host's. When the
//! guest reads stdin with nothing left to read and a call frame waiting,
//! the call frame goes to the runner, which runs the calls (queries,
//! fetches, files) and answers; the instance waits without holding a thread.
//! The answer ('R') goes to the runner as the guest writes it.
//!
//! A warm instance (`run_warm`, WASM_WARM) is the same, kept: after each
//! request the guest writes a 'D' frame and reads again, and that read waits
//! for the next job. Each job brings its own request frame, port to the
//! runner, time limit and lane.
//!
//! The runner compiles modules (`compiler`); this process only loads what it
//! compiled (`Runtime::load`), with the same settings (`config`). A process
//! started for one making (bundle.rs) turns a bundle into the engine's
//! bytecode instead (`Runtime::compile`).
//!
//! There are two engines (README: "Intl"): the one every app gets, and the
//! one with `Intl` for apps whose code uses it. A module's imports name the
//! one it was built against (`INTL_NAMESPACE`), and it is linked to that one.
//! Each starts from its own memory image, mapped from the shared file; an
//! instance's memory is counted above it (its limit, and what the runner's
//! warm line and budget read).

use crate::ipc;
use crate::lane::LaneState;
use anyhow::{anyhow, Result};
use ring::rand::SecureRandom;
use serde::Deserialize;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use wasmtime::{
    Caller, Config, Engine, Extern, InstanceAllocationStrategy, InstancePre, Linker, Module, PoolingAllocationConfig, Store, StoreLimits,
    StoreLimitsBuilder, UpdateDeadline,
};

/// The app's console kept per request, for the log.
const STDERR_MAX: usize = 16 << 10;
/// The clocks the guest reads: to the millisecond.
const CLOCK_STEP_NS: u64 = 1_000_000;

/// How a run (or one request of a warm instance) ended.
#[derive(Default)]
pub struct Outcome {
    pub error: Option<String>,
    pub stderr: String,
    /// The guest wrote its answer.
    pub replied: bool,
    /// A warm instance's guest says it is not sound any more (an uncaught
    /// error, process.exit, a request it did not answer).
    pub discard: bool,
    /// The instance's memory (the QuickJS heap's linear memory) when it
    /// ended, above its engine's image.
    pub memory: usize,
}

/// What compiling a bundle gave (`Runtime::compile`).
pub enum Compiled {
    Bytecode(Vec<u8>),
    /// The engine refused the code (a syntax error): its words.
    Refused(String),
}

/// Where a run's frames go: to the runner, under the run's number. Host
/// calls wait on `answers` for the runner's 'A' frame.
pub struct Port {
    pub id: u64,
    pub out: mpsc::UnboundedSender<Vec<u8>>,
    pub answers: mpsc::UnboundedReceiver<Vec<u8>>,
}

impl Port {
    fn send(&self, kind: u8, payload: &[u8]) {
        let _ = self.out.send(ipc::encode(kind, self.id, payload));
    }
}

/// One request for a warm instance.
pub struct Job {
    /// The 'Q' frame payload.
    pub input: Vec<u8>,
    pub port: Port,
    pub cpu: Duration,
    pub done: oneshot::Sender<Outcome>,
}

pub struct Ctx {
    limits: StoreLimits,
    inbox: Vec<u8>,
    inpos: usize,
    outbox: Vec<u8>,
    pending: Option<Vec<u8>>,
    port: Option<Port>,
    replied: bool,
    stderr: Vec<u8>,
    ticks: u64,
    max_ticks: u64,
    epoch_ms: u64,
    lane: Arc<LaneState>,
    /// Counts the instance as running (the epoch clock ticks only then).
    running: Option<Running>,
    active: Arc<Active>,
    /// Warm only: where the next request comes from, and where the current one reports its end.
    jobs: Option<mpsc::Receiver<Job>>,
    done: Option<oneshot::Sender<Outcome>>,
    /// The guest's memory as last seen (it only grows), above its engine's image.
    memory: usize,
    /// Its engine's memory image (`Plugin::image`).
    image: usize,
}

#[derive(Deserialize)]
struct DoneHead {
    #[serde(default)]
    discard: bool,
}

/// The compile settings the runner and its app processes share: a module
/// the runner compiled loads only into an engine made with the same.
pub fn config() -> Config {
    let mut c = Config::new();
    c.epoch_interruption(true);
    c.memory_init_cow(true);
    c
}

/// The runner's engine: compiles, never runs.
pub fn compiler() -> Result<Engine> {
    Engine::new(&config()).map_err(werr)
}

/// How many instances are running, so the epoch clock sleeps when none is.
pub struct Active {
    n: Mutex<usize>,
    cv: Condvar,
}

/// Held while an instance runs a request.
pub struct Running(Arc<Active>);
impl Running {
    fn new(a: &Arc<Active>) -> Self {
        *a.n.lock().unwrap() += 1;
        a.cv.notify_one();
        Running(a.clone())
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        *self.0.n.lock().unwrap() -= 1;
    }
}

/// The import namespace of the engine with `Intl` (plugin/src/lib.rs).
pub const INTL_NAMESPACE: &str = "usernode-intl-plugin-v1";

/// One of the two engines, ready to instantiate.
struct Plugin {
    pre: InstancePre<Ctx>,
    /// Its linear memory as its snapshot left it, which every instance starts
    /// from: 1.4 MiB for the engine every app gets, 41 MiB with `Intl`.
    image: usize,
}

/// A plugin's memory image: its memory's initial size.
pub fn memory_image(module: &Module) -> usize {
    module
        .exports()
        .find(|e| e.name() == "memory")
        .and_then(|e| e.ty().memory().map(|m| (m.minimum() * m.page_size()) as usize))
        .unwrap_or(0)
}

pub struct Runtime {
    pub engine: Engine,
    base: Plugin,
    intl: Plugin,
    epoch: Duration,
    active: Arc<Active>,
}

fn werr(e: wasmtime::Error) -> anyhow::Error {
    anyhow!("{e:?}")
}

impl Runtime {
    /// The engine of an app's process: `plugin` and `plugin_intl` are the
    /// shared QuickJS engines as the runner compiled them (mapped from their
    /// files, so their code and memory images are shared between the
    /// processes), at most `slots` instances at once, each with
    /// `memory_bytes` above its engine's image (`image`: the larger of the two).
    pub fn new(plugin: &std::path::Path, plugin_intl: &std::path::Path, image: usize, slots: u32, memory_bytes: usize, epoch: Duration) -> Result<Self> {
        let mut c = config();
        let mut p = PoolingAllocationConfig::default();
        p.total_core_instances(slots * 2);
        p.total_memories(slots);
        p.total_tables(slots * 2);
        p.total_stacks(slots);
        p.max_memory_size(memory_bytes + image);
        p.table_elements(20_000);
        p.max_unused_warm_slots(8.min(slots));
        c.allocation_strategy(InstanceAllocationStrategy::Pooling(p));
        let engine = Engine::new(&c).map_err(werr)?;
        let mut linker = Linker::new(&engine);
        wasi(&mut linker).map_err(werr)?;
        let load = |path: &std::path::Path| -> Result<Plugin> {
            // SAFETY: the runner compiled this file from the image's plugin with `config()`.
            let module = unsafe { Module::deserialize_file(&engine, path) }.map_err(|e| anyhow!("loading the plugin {}: {e:?}", path.display()))?;
            Ok(Plugin { image: memory_image(&module), pre: linker.instantiate_pre(&module).map_err(werr)? })
        };
        let (base, intl) = (load(plugin)?, load(plugin_intl)?);

        // The clock that interrupts a guest: one tick every EPOCH_MS while
        // an instance runs, none while the app is idle.
        let active = Arc::new(Active { n: Mutex::new(0), cv: Condvar::new() });
        let (e2, a2) = (engine.clone(), active.clone());
        // Started for real before this returns: a thread's own start-up makes
        // system calls the lockdown refuses, so it must be done before the
        // process seals itself (worker.rs), whatever the scheduler does.
        let (started, up) = std::sync::mpsc::channel();
        std::thread::Builder::new().name("epoch".into()).spawn(move || {
            let _ = started.send(());
            loop {
                {
                    let mut n = a2.n.lock().unwrap();
                    while *n == 0 {
                        n = a2.cv.wait(n).unwrap();
                    }
                }
                std::thread::sleep(epoch);
                e2.increment_epoch();
            }
        })?;
        up.recv().map_err(|_| anyhow!("the epoch thread did not start"))?;
        Ok(Runtime { engine, base, intl, epoch, active })
    }

    /// The engine `module` was built against.
    fn plugin_for(&self, module: &Module) -> &Plugin {
        if module.imports().any(|i| i.module() == INTL_NAMESPACE) { &self.intl } else { &self.base }
    }

    /// A module the runner compiled.
    pub fn load(&self, compiled: &[u8]) -> Result<Module> {
        // SAFETY: only the runner sends modules (worker.rs reads them from its socket), compiled with `config()`.
        unsafe { Module::deserialize(&self.engine, compiled) }.map_err(werr)
    }

    /// Runs `module` with `input` (a 'Q' frame payload) on stdin. The reply
    /// goes to the runner as soon as the guest writes it; the run goes on to
    /// its end (work after the answer) and reports how it ended.
    pub async fn run(&self, module: &Module, input: &[u8], port: Port, cpu: Duration, memory: usize, lane: Arc<LaneState>) -> Outcome {
        let plugin = self.plugin_for(module);
        let mut ctx = self.ctx(memory, plugin.image, lane);
        ctx.inbox.extend_from_slice(&(input.len() as u32).to_le_bytes());
        ctx.inbox.extend_from_slice(input);
        ctx.port = Some(port);
        ctx.max_ticks = ticks_for(cpu, ctx.epoch_ms);
        ctx.running = Some(Running::new(&self.active));
        let mut store = self.store(ctx);
        let error = match self.start(&mut store, module, plugin).await {
            Ok(()) => None,
            Err(e) => Some(describe(&e)),
        };
        let ctx = store.into_data();
        Outcome { error, stderr: String::from_utf8_lossy(&ctx.stderr).into_owned(), replied: ctx.replied, discard: false, memory: ctx.memory }
    }

    /// A warm instance: serves the jobs that come on `jobs` until the guest
    /// stops (a trap, the time limit, it let itself go) or the channel
    /// closes. A request in progress when it stops gets its outcome, with the error.
    pub async fn run_warm(&self, module: &Module, cpu: Duration, memory: usize, jobs: mpsc::Receiver<Job>, lane: Arc<LaneState>) {
        let plugin = self.plugin_for(module);
        let mut ctx = self.ctx(memory, plugin.image, lane);
        ctx.jobs = Some(jobs);
        // What runs before the first request is read (the guest runtime's own
        // top level) gets a request's time, as it does in a fresh instance.
        ctx.max_ticks = ticks_for(cpu, ctx.epoch_ms);
        ctx.running = Some(Running::new(&self.active));
        let mut store = self.store(ctx);
        let r = self.start(&mut store, module, plugin).await;
        let mut ctx = store.into_data();
        if let Some(done) = ctx.done.take() {
            let error = match r {
                Err(e) => describe(&e),
                Ok(()) => "the app's instance stopped".into(),
            };
            let _ = done.send(Outcome { error: Some(error), stderr: String::from_utf8_lossy(&ctx.stderr).into_owned(), replied: ctx.replied, discard: true, memory: ctx.memory });
        }
    }

    /// `memory` above the engine's `image`.
    fn ctx(&self, memory: usize, image: usize, lane: Arc<LaneState>) -> Ctx {
        Ctx {
            limits: StoreLimitsBuilder::new().memory_size(memory + image).instances(4).build(),
            inbox: vec![],
            inpos: 0,
            outbox: vec![],
            pending: None,
            port: None,
            replied: false,
            stderr: vec![],
            ticks: 0,
            max_ticks: 1,
            epoch_ms: self.epoch.as_millis().max(1) as u64,
            lane,
            running: None,
            active: self.active.clone(),
            jobs: None,
            done: None,
            memory: 0,
            image,
        }
    }

    fn store(&self, ctx: Ctx) -> Store<Ctx> {
        let mut store = Store::new(&self.engine, ctx);
        store.limiter(|c| &mut c.limits);
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(|mut s| {
            let d = s.data_mut();
            d.ticks += 1;
            if d.ticks > d.max_ticks {
                Err(wasmtime::Error::msg("time limit"))
            } else {
                // Yield at each tick: other requests of this app get the
                // thread, and the lane may move this one (lane.rs).
                Ok(UpdateDeadline::Yield(1))
            }
        });
        store
    }

    /// Compiles `src` (a bundle's JavaScript) to the engine's bytecode, in a
    /// fresh instance of the engine (`intl`: the one with `Intl`), as
    /// `javy build` does (javy-plugin-api 7.1.0): the engine's `cabi_realloc`
    /// makes room for the source, and its `compile-src` answers a pointer to
    /// three words (0 or 1, then where and how long the bytecode, or the
    /// error's text, is). An instance compiles once: the engine keeps what it
    /// compiled. Err: the instance trapped (its time limit, its memory).
    pub async fn compile(&self, intl: bool, src: &[u8], cpu: Duration, memory: usize, lane: Arc<LaneState>) -> Result<Compiled> {
        let plugin = if intl { &self.intl } else { &self.base };
        let mut ctx = self.ctx(memory, plugin.image, lane);
        ctx.max_ticks = ticks_for(cpu, ctx.epoch_ms);
        ctx.running = Some(Running::new(&self.active));
        let mut store = self.store(ctx);
        let inst = plugin.pre.instantiate_async(&mut store).await.map_err(werr)?;
        let mem = inst.get_memory(&mut store, "memory").ok_or_else(|| anyhow!("the engine has no memory"))?;
        let realloc = inst.get_typed_func::<(i32, i32, i32, i32), i32>(&mut store, "cabi_realloc").map_err(werr)?;
        let compile = inst.get_typed_func::<(i32, i32), i32>(&mut store, "compile-src").map_err(werr)?;
        let len = i32::try_from(src.len()).map_err(|_| anyhow!("the bundle is too large to compile"))?;
        let at = realloc.call_async(&mut store, (0, 0, 1, len)).await.map_err(werr)?;
        mem.write(&mut store, at as u32 as usize, src).map_err(|e| anyhow!("writing the source: {e}"))?;
        let ret = compile.call_async(&mut store, (at, len)).await.map_err(werr)? as u32 as usize;
        let mut words = [0u8; 12];
        mem.read(&store, ret, &mut words).map_err(|e| anyhow!("reading the answer: {e}"))?;
        let word = |i: usize| u32::from_le_bytes(words[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
        let mut out = vec![0u8; word(2)];
        mem.read(&store, word(1), &mut out).map_err(|e| anyhow!("reading the bytecode: {e}"))?;
        Ok(if word(0) == 0 { Compiled::Bytecode(out) } else { Compiled::Refused(String::from_utf8_lossy(&out).into_owned()) })
    }

    async fn start(&self, store: &mut Store<Ctx>, module: &Module, plugin: &Plugin) -> Result<()> {
        let plugin = plugin.pre.instantiate_async(&mut *store).await.map_err(werr)?;
        let mut imports: Vec<Extern> = vec![];
        for i in module.imports() {
            imports.push(plugin.get_export(&mut *store, i.name()).ok_or_else(|| anyhow!("the plugin has no export {}: module built for another engine", i.name()))?);
        }
        let inst = wasmtime::Instance::new_async(&mut *store, module, &imports).await.map_err(werr)?;
        let f = inst.get_typed_func::<(), ()>(&mut *store, "_start").map_err(werr)?;
        f.call_async(&mut *store, ()).await.map_err(werr)
    }
}

fn ticks_for(cpu: Duration, epoch_ms: u64) -> u64 {
    (cpu.as_millis() as u64 / epoch_ms).max(1)
}

pub fn describe(e: &anyhow::Error) -> String {
    let s = format!("{e}");
    if s.contains("time limit") {
        "time limit: the app ran too long".into()
    } else if let Some(i) = s.find("exit ") {
        format!("the app exited ({})", s[i..].lines().next().unwrap_or("").trim())
    } else {
        s.lines().next().unwrap_or("").to_string()
    }
}

/// A clock reading, to the millisecond.
fn coarse(ns: u64) -> u64 {
    ns - ns % CLOCK_STEP_NS
}

// ---------------------------------------------------------------- WASI, the little the plugin uses

fn mem<'a>(c: &'a mut Caller<'_, Ctx>) -> wasmtime::Result<(&'a mut [u8], &'a mut Ctx)> {
    let m = c.get_export("memory").and_then(|e| e.into_memory()).ok_or_else(|| wasmtime::Error::msg("no memory"))?;
    Ok(m.data_and_store_mut(c))
}
fn rd32(d: &[u8], p: usize) -> wasmtime::Result<usize> {
    Ok(u32::from_le_bytes(d.get(p..p + 4).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?.try_into().unwrap()) as usize)
}
fn wr32(d: &mut [u8], p: usize, v: u32) -> wasmtime::Result<()> {
    d.get_mut(p..p + 4).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?.copy_from_slice(&v.to_le_bytes());
    Ok(())
}

const EBADF: i32 = 8;
const ESPIPE: i32 = 70;
const EINVAL: i32 = 28;

/// Frames the guest wrote on stdout: a call frame waits for the next read;
/// the reply frame goes to the runner at once.
fn take_frames(ctx: &mut Ctx) -> wasmtime::Result<()> {
    while ctx.outbox.len() >= 4 {
        let n = u32::from_le_bytes(ctx.outbox[0..4].try_into().unwrap()) as usize;
        if ctx.outbox.len() < 4 + n {
            break;
        }
        let payload: Vec<u8> = ctx.outbox[4..4 + n].to_vec();
        ctx.outbox.drain(..4 + n);
        match payload.first() {
            Some(b'C') => {
                if ctx.pending.is_some() {
                    return Err(wasmtime::Error::msg("guest sent two call frames without reading"));
                }
                ctx.pending = Some(payload);
            }
            Some(b'R') => {
                // The first answer is the request's; the runner reads it.
                if !ctx.replied {
                    if let Some(port) = &ctx.port {
                        port.send(ipc::REPLY, &payload);
                        ctx.replied = true;
                    }
                }
            }
            Some(b'D') => {
                // A warm request is done: its outcome goes back now; the
                // instance waits for the next request at its next read.
                let nl = payload.iter().position(|&b| b == b'\n');
                let head: DoneHead = serde_json::from_slice(&payload[1..nl.unwrap_or(payload.len())]).unwrap_or(DoneHead { discard: true });
                if let Some(done) = ctx.done.take() {
                    ctx.port = None;
                    ctx.running = None;
                    let stderr = std::mem::take(&mut ctx.stderr);
                    let replied = std::mem::replace(&mut ctx.replied, false);
                    let _ = done.send(Outcome { error: None, stderr: String::from_utf8_lossy(&stderr).into_owned(), replied, discard: head.discard, memory: ctx.memory });
                }
            }
            _ => return Err(wasmtime::Error::msg("guest wrote an unknown frame")),
        }
    }
    Ok(())
}

fn wasi(l: &mut Linker<Ctx>) -> wasmtime::Result<()> {
    let m = "wasi_snapshot_preview1";
    l.func_wrap(m, "fd_write", |mut c: Caller<'_, Ctx>, fd: i32, iovs: i32, n: i32, nw: i32| -> wasmtime::Result<i32> {
        if fd != 1 && fd != 2 {
            return Ok(EBADF);
        }
        let (d, ctx) = mem(&mut c)?;
        ctx.memory = d.len().saturating_sub(ctx.image);
        let mut total = 0usize;
        for i in 0..n.max(0) as usize {
            let p = rd32(d, iovs as usize + i * 8)?;
            let len = rd32(d, iovs as usize + i * 8 + 4)?;
            let bytes = d.get(p..p + len).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?;
            if fd == 1 {
                ctx.outbox.extend_from_slice(bytes);
            } else if ctx.stderr.len() < STDERR_MAX {
                let room = STDERR_MAX - ctx.stderr.len();
                ctx.stderr.extend_from_slice(&bytes[..len.min(room)]);
            }
            total += len;
        }
        wr32(d, nw as usize, total as u32)?;
        if fd == 1 {
            take_frames(ctx)?;
        }
        Ok(0)
    })?;
    l.func_wrap_async(m, "fd_read", |mut c: Caller<'_, Ctx>, (fd, iovs, n, nr): (i32, i32, i32, i32)| {
        Box::new(async move {
            if fd != 0 {
                return Ok(EBADF);
            }
            if c.data().inpos >= c.data().inbox.len() {
                if let Some(call) = c.data_mut().pending.take() {
                    // The runner runs the calls; the instance waits for its answer.
                    let mut port = c.data_mut().port.take().ok_or_else(|| wasmtime::Error::msg("a call outside a request"))?;
                    port.send(ipc::CALL, &call);
                    let answer = port.answers.recv().await;
                    let ctx = c.data_mut();
                    ctx.port = Some(port);
                    let answer = answer.ok_or_else(|| wasmtime::Error::msg("the runner stopped the request"))?;
                    ctx.inbox.clear();
                    ctx.inpos = 0;
                    ctx.inbox.extend_from_slice(&(answer.len() as u32).to_le_bytes());
                    ctx.inbox.extend_from_slice(&answer);
                } else if c.data().jobs.is_some() && c.data().done.is_none() {
                    // A warm instance between requests: wait for the next one
                    // (none: the runner let it go, and the guest reads its end).
                    let mut jobs = c.data_mut().jobs.take().expect("jobs");
                    c.data_mut().running = None;
                    let job = jobs.recv().await;
                    let ctx = c.data_mut();
                    ctx.jobs = Some(jobs);
                    if let Some(job) = job {
                        ctx.inbox.clear();
                        ctx.inpos = 0;
                        ctx.inbox.extend_from_slice(&(job.input.len() as u32).to_le_bytes());
                        ctx.inbox.extend_from_slice(&job.input);
                        ctx.port = Some(job.port);
                        ctx.replied = false;
                        ctx.done = Some(job.done);
                        ctx.stderr.clear();
                        ctx.ticks = 0;
                        ctx.max_ticks = ticks_for(job.cpu, ctx.epoch_ms);
                        ctx.lane.new_job();
                        ctx.running = Some(Running::new(&ctx.active));
                    }
                }
            }
            let (d, ctx) = mem(&mut c)?;
            let mut total = 0usize;
            for i in 0..n.max(0) as usize {
                let p = rd32(d, iovs as usize + i * 8)?;
                let len = rd32(d, iovs as usize + i * 8 + 4)?;
                let k = len.min(ctx.inbox.len() - ctx.inpos);
                d.get_mut(p..p + k).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?.copy_from_slice(&ctx.inbox[ctx.inpos..ctx.inpos + k]);
                ctx.inpos += k;
                total += k;
                if k < len {
                    break;
                }
            }
            wr32(d, nr as usize, total as u32)?;
            Ok::<i32, wasmtime::Error>(0)
        })
    })?;
    l.func_wrap(m, "environ_sizes_get", |mut c: Caller<'_, Ctx>, a: i32, b: i32| -> wasmtime::Result<i32> {
        let (d, _) = mem(&mut c)?;
        wr32(d, a as usize, 0)?;
        wr32(d, b as usize, 0)?;
        Ok(0)
    })?;
    l.func_wrap(m, "environ_get", |_: i32, _: i32| 0i32)?;
    l.func_wrap(m, "args_sizes_get", |mut c: Caller<'_, Ctx>, a: i32, b: i32| -> wasmtime::Result<i32> {
        let (d, _) = mem(&mut c)?;
        wr32(d, a as usize, 0)?;
        wr32(d, b as usize, 0)?;
        Ok(0)
    })?;
    l.func_wrap(m, "args_get", |_: i32, _: i32| 0i32)?;
    l.func_wrap(m, "fd_close", |_: i32| 0i32)?;
    l.func_wrap(m, "fd_seek", |_: i32, _: i64, _: i32, _: i32| ESPIPE)?;
    l.func_wrap(m, "fd_fdstat_get", |mut c: Caller<'_, Ctx>, fd: i32, p: i32| -> wasmtime::Result<i32> {
        if !(0..=2).contains(&fd) {
            return Ok(EBADF);
        }
        let (d, _) = mem(&mut c)?;
        let p = p as usize;
        let s = d.get_mut(p..p + 24).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?;
        s.fill(0);
        s[0] = 2; // a character device
        Ok(0)
    })?;
    l.func_wrap(m, "fd_prestat_get", |_: i32, _: i32| EBADF)?;
    l.func_wrap(m, "fd_prestat_dir_name", |_: i32, _: i32, _: i32| EBADF)?;
    l.func_wrap(m, "sched_yield", || 0i32)?;
    l.func_wrap(m, "proc_exit", |code: i32| -> wasmtime::Result<()> { Err(wasmtime::Error::msg(format!("exit {code}"))) })?;
    l.func_wrap(m, "clock_time_get", |mut c: Caller<'_, Ctx>, id: i32, _precision: i64, p: i32| -> wasmtime::Result<i32> {
        // To the millisecond whatever precision is asked: nothing to time another app's memory with.
        let ns: u64 = match id {
            0 => std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0),
            1..=3 => monotonic_ns(),
            _ => return Ok(EINVAL),
        };
        let (d, _) = mem(&mut c)?;
        d.get_mut(p as usize..p as usize + 8).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?.copy_from_slice(&coarse(ns).to_le_bytes());
        Ok(0)
    })?;
    l.func_wrap(m, "random_get", |mut c: Caller<'_, Ctx>, p: i32, n: i32| -> wasmtime::Result<i32> {
        let (d, _) = mem(&mut c)?;
        let s = d.get_mut(p as usize..(p as usize + n.max(0) as usize)).ok_or_else(|| wasmtime::Error::msg("out of bounds"))?;
        ring::rand::SystemRandom::new().fill(s).map_err(|_| wasmtime::Error::msg("no randomness"))?;
        Ok(0)
    })?;
    Ok(())
}

fn monotonic_ns() -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_nanos() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clocks_to_the_millisecond() {
        assert_eq!(coarse(1_234_567_890), 1_234_000_000);
        assert_eq!(coarse(999_999), 0);
        assert_eq!(coarse(5_000_000), 5_000_000);
    }
}
