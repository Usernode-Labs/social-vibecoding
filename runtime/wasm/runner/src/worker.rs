//! An app's process (`wasm-runner --worker <args>`): runs one app
//! database's requests (a twin's) and nothing else, locked down
//! (lockdown.rs). The runner starts it, hands it to one app on that app's
//! first request, and lets it go when the app is idle.
//!
//! Its stdin is a socket to the runner, which sends it compiled modules,
//! requests (each with its number) and the answers to their host calls; it
//! sends back each request's host calls ('C'), its answer ('R') and how it
//! ended ('D'). It never sees a pass, a key or an address: the runner keeps
//! them and runs the calls. When the runner goes, so does it.

use crate::engine::{Compiled, Job, Outcome, Port, Runtime};
use crate::ipc;
use crate::lane::{Budget, LaneState, Lanes};
use crate::lockdown;
use anyhow::{anyhow, Context, Result};
use futures::future::{AbortHandle, Abortable};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::os::fd::FromRawFd;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use wasm_common::log;
use wasmtime::Module;

/// What the runner tells a new process (its one argument, JSON).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Args {
    /// The two engines as the runner compiled them (README: "Intl").
    pub plugin: PathBuf,
    pub plugin_intl: PathBuf,
    /// The larger of their memory images.
    pub image: usize,
    pub epoch_ms: u64,
    /// Memory per instance, above its engine's image.
    pub memory: usize,
    /// Instances at once.
    pub slots: u32,
    pub slow_after_ms: u64,
    pub cpu_share: f64,
    /// The runner's process id: a process whose parent is another exits.
    pub parent: u32,
    /// A refused system call names itself before the process exits (developing only).
    #[serde(default)]
    pub trap: bool,
    /// WASM_TEST_HOOKS: the process-level test hooks answer.
    #[serde(default)]
    pub hooks: bool,
}

/// A run, as the runner asks for it.
#[derive(Serialize, Deserialize, Debug)]
pub struct RunHead {
    #[serde(rename = "mod")]
    pub module: String,
    pub cpu_ms: u64,
    pub memory: usize,
    /// The warm instance to run it in (made if it has none).
    #[serde(default)]
    pub warm: Option<u64>,
    /// A process-level test hook (only with WASM_TEST_HOOKS).
    #[serde(default)]
    pub test: Option<String>,
    /// Not an app's run: compile the input (a bundle's JavaScript) with this
    /// engine ("base" or "intl") and answer its bytecode (bundle.rs).
    #[serde(default)]
    pub compile: Option<String>,
}

/// How a run ended, as the runner reads it.
#[derive(Serialize, Deserialize, Default, Debug)]
pub struct Ended {
    pub error: Option<String>,
    #[serde(default)]
    pub stderr: String,
    #[serde(default)]
    pub replied: bool,
    #[serde(default)]
    pub discard: bool,
    #[serde(default)]
    pub memory: usize,
    /// CPU the request used in this process.
    #[serde(default)]
    pub cpu_us: u64,
    /// It ran in the slow lane at some point.
    #[serde(default)]
    pub slow: bool,
}

impl Ended {
    fn of(o: Outcome, lane: &LaneState) -> Self {
        Ended { error: o.error, stderr: o.stderr, replied: o.replied, discard: o.discard, memory: o.memory, cpu_us: lane.cpu_us(), slow: lane.went_slow() }
    }
}

/// The process's entry point; never returns.
pub fn main(args: &str) -> ! {
    let code = match start(args) {
        Ok(()) => 0,
        Err(e) => {
            log::error("app process failed", json!({ "error": format!("{e:#}") }));
            1
        }
    };
    end(code)
}

/// Ends the process at once: no exit handlers or destructors, whose system
/// calls the lockdown may refuse (a process let go was killed by its own
/// filter on the way out, measured on the cluster, 30 Nov 2026).
fn end(code: i32) -> ! {
    unsafe { libc::_exit(code) }
}

fn start(args: &str) -> Result<()> {
    let a: Args = serde_json::from_str(args).context("the process's arguments")?;
    lockdown::early(a.parent)?;
    let runtime = Arc::new(Runtime::new(&a.plugin, &a.plugin_intl, a.image, a.slots, a.memory, Duration::from_millis(a.epoch_ms))?);
    let fast = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let lanes = Lanes::start()?;
    // SAFETY: the runner gives this process its end of a socket pair as stdin.
    let sock = unsafe { std::os::unix::net::UnixStream::from_raw_fd(0) };
    sock.set_nonblocking(true)?;
    let sock = {
        let _in = fast.enter();
        tokio::net::UnixStream::from_std(sock)?
    };
    // Everything this process will ever open is open: from here on, the allowlist.
    lockdown::seal(a.trap)?;
    let r = fast.block_on(serve(a, runtime, lanes, sock));
    // Nothing is dropped after this: the runtimes' teardown is not needed.
    end(if r.is_ok() { 0 } else { 1 })
}

struct RunEntry {
    answers: mpsc::UnboundedSender<Vec<u8>>,
    abort: AbortHandle,
}

struct WarmEntry {
    jobs: mpsc::Sender<Job>,
    abort: AbortHandle,
    lane: Arc<LaneState>,
}

struct Shared {
    a: Args,
    runtime: Arc<Runtime>,
    lanes: Lanes,
    budget: Arc<Budget>,
    out: mpsc::UnboundedSender<Vec<u8>>,
    modules: Mutex<HashMap<String, Module>>,
    runs: Mutex<HashMap<u64, RunEntry>>,
    warm: Mutex<HashMap<u64, WarmEntry>>,
}

impl Shared {
    fn done(&self, id: u64, ended: &Ended) {
        self.runs.lock().unwrap().remove(&id);
        let _ = self.out.send(ipc::encode(ipc::DONE, id, &serde_json::to_vec(ended).unwrap_or_default()));
    }
}

async fn serve(a: Args, runtime: Arc<Runtime>, lanes: Lanes, sock: tokio::net::UnixStream) -> Result<()> {
    let (rd, wr) = sock.into_split();
    let mut rd = ipc::buffered(rd);
    let (out, out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    tokio::spawn(async move {
        ipc::write_queued(wr, out_rx).await;
        // The runner is gone.
        end(0);
    });
    let budget = Budget::new(a.cpu_share);
    let sh = Arc::new(Shared { a, runtime, lanes, budget, out, modules: Mutex::new(HashMap::new()), runs: Mutex::new(HashMap::new()), warm: Mutex::new(HashMap::new()) });
    let _ = sh.out.send(ipc::encode(ipc::READY, 0, json!({ "locked_down": lockdown::ENFORCED }).to_string().as_bytes()));
    loop {
        let Some(m) = ipc::read(&mut rd, ipc::MAX_TO_WORKER).await? else { return Ok(()) };
        match m.kind {
            ipc::LOAD => {
                if m.payload.len() < 64 {
                    return Err(anyhow!("a load frame without a module"));
                }
                let sha = String::from_utf8_lossy(&m.payload[..64]).into_owned();
                match sh.runtime.load(&m.payload[64..]) {
                    Ok(module) => {
                        sh.modules.lock().unwrap().insert(sha, module);
                    }
                    Err(e) => log::warn("module did not load", json!({ "mod": sha, "error": e.to_string() })),
                }
            }
            ipc::UNLOAD => {
                sh.modules.lock().unwrap().remove(String::from_utf8_lossy(&m.payload).as_ref());
            }
            ipc::RUN => start_run(&sh, m.id, &m.payload),
            ipc::ANSWER => {
                if let Some(r) = sh.runs.lock().unwrap().get(&m.id) {
                    let _ = r.answers.send(m.payload);
                }
            }
            ipc::CANCEL => {
                if let Some(r) = sh.runs.lock().unwrap().remove(&m.id) {
                    r.abort.abort();
                }
            }
            ipc::RETIRE => {
                // Its jobs channel closes: the instance reads its end and stops.
                if let Some(w) = sh.warm.lock().unwrap().remove(&m.id) {
                    drop(w.jobs);
                }
            }
            ipc::SHUTDOWN => return Ok(()),
            k => return Err(anyhow!("an unknown frame {k}")),
        }
    }
}

fn start_run(sh: &Arc<Shared>, id: u64, payload: &[u8]) {
    let nl = payload.iter().position(|&b| b == b'\n').unwrap_or(payload.len());
    let head: RunHead = match serde_json::from_slice(&payload[..nl]) {
        Ok(h) => h,
        Err(e) => return sh.done(id, &Ended { error: Some(format!("a bad run frame: {e}")), ..Default::default() }),
    };
    let input = payload.get(nl + 1..).unwrap_or(&[]).to_vec();
    if sh.a.hooks {
        if let Some(t) = &head.test {
            test_hook(t, sh.a.parent);
        }
    }
    if let Some(engine) = &head.compile {
        return start_compile(sh, id, engine == "intl", input, Duration::from_millis(head.cpu_ms), head.memory);
    }
    let Some(module) = sh.modules.lock().unwrap().get(&head.module).cloned() else {
        return sh.done(id, &Ended { error: Some(format!("module {} is not loaded", head.module)), ..Default::default() });
    };
    let (answers, answers_rx) = mpsc::unbounded_channel();
    let port = Port { id, out: sh.out.clone(), answers: answers_rx };
    let cpu = Duration::from_millis(head.cpu_ms);
    let memory = head.memory;
    let slow_after = sh.a.slow_after_ms * 1_000_000;

    match head.warm {
        None => {
            let lane = LaneState::new(slow_after, sh.budget.clone());
            let (abort, reg) = AbortHandle::new_pair();
            sh.runs.lock().unwrap().insert(id, RunEntry { answers, abort });
            let rt = sh.runtime.clone();
            let l2 = lane.clone();
            let run = Abortable::new(async move { rt.run(&module, &input, port, cpu, memory, l2).await }, reg);
            let sh = sh.clone();
            tokio::spawn(async move {
                let o = match sh.lanes.drive(run, lane.clone()).await {
                    Some(Ok(o)) => o,
                    Some(Err(_)) => Outcome { error: Some("stopped by the runner".into()), ..Default::default() },
                    None => Outcome { error: Some("the run failed".into()), ..Default::default() },
                };
                sh.done(id, &Ended::of(o, &lane));
            });
        }
        Some(inst) => {
            let (jobs, abort, lane) = warm_instance(sh, inst, module, cpu, memory, slow_after);
            sh.runs.lock().unwrap().insert(id, RunEntry { answers, abort });
            let (done, done_rx) = oneshot::channel();
            if jobs.try_send(Job { input, port, cpu, done }).is_err() {
                return sh.done(id, &Ended { error: Some("the app's instance was busy".into()), discard: true, ..Default::default() });
            }
            let sh = sh.clone();
            tokio::spawn(async move {
                let o = done_rx.await.unwrap_or_else(|_| Outcome { error: Some("the app's instance stopped".into()), discard: true, ..Default::default() });
                sh.done(id, &Ended::of(o, &lane));
            });
        }
    }
}

/// A compile (`RunHead::compile`): its answer is 'R' with status 200 and the
/// bytecode, or 422 and the engine's words; a trap (its time or memory
/// limit) ends it with the error and no answer. It is nobody's request: no
/// lane change, no app's budget.
fn start_compile(sh: &Arc<Shared>, id: u64, intl: bool, src: Vec<u8>, cpu: Duration, memory: usize) {
    let lane = LaneState::new(u64::MAX, Budget::new(0.0));
    let (abort, reg) = AbortHandle::new_pair();
    let (answers, _) = mpsc::unbounded_channel();
    sh.runs.lock().unwrap().insert(id, RunEntry { answers, abort });
    let rt = sh.runtime.clone();
    let l2 = lane.clone();
    let job = Abortable::new(async move { rt.compile(intl, &src, cpu, memory, l2).await }, reg);
    let sh = sh.clone();
    tokio::spawn(async move {
        let reply = |status: u16, body: &[u8]| {
            let mut f = format!("R{{\"s\":{status}}}\n").into_bytes();
            f.extend_from_slice(body);
            let _ = sh.out.send(ipc::encode(ipc::REPLY, id, &f));
        };
        let error = match sh.lanes.drive(job, lane.clone()).await {
            Some(Ok(Ok(Compiled::Bytecode(b)))) => {
                reply(200, &b);
                None
            }
            Some(Ok(Ok(Compiled::Refused(why)))) => {
                reply(422, why.as_bytes());
                None
            }
            Some(Ok(Err(e))) => Some(crate::engine::describe(&e)),
            Some(Err(_)) => Some("stopped by the runner".into()),
            None => Some("the compile failed".into()),
        };
        sh.done(id, &Ended { replied: error.is_none(), error, cpu_us: lane.cpu_us(), ..Default::default() });
    });
}

/// The warm instance `inst`, made if it has none (or its last one ended).
fn warm_instance(sh: &Arc<Shared>, inst: u64, module: Module, cpu: Duration, memory: usize, slow_after: u64) -> (mpsc::Sender<Job>, AbortHandle, Arc<LaneState>) {
    let mut warm = sh.warm.lock().unwrap();
    if let Some(w) = warm.get(&inst).filter(|w| !w.jobs.is_closed()) {
        return (w.jobs.clone(), w.abort.clone(), w.lane.clone());
    }
    let (jobs, jobs_rx) = mpsc::channel(1);
    let lane = LaneState::new(slow_after, sh.budget.clone());
    let (abort, reg) = AbortHandle::new_pair();
    warm.insert(inst, WarmEntry { jobs: jobs.clone(), abort: abort.clone(), lane: lane.clone() });
    let rt = sh.runtime.clone();
    let l2 = lane.clone();
    let instance = Abortable::new(async move { rt.run_warm(&module, cpu, memory, jobs_rx, l2).await }, reg);
    let (sh2, l3) = (sh.clone(), lane.clone());
    tokio::spawn(async move {
        let _ = sh2.lanes.drive(instance, l3).await;
        let mut warm = sh2.warm.lock().unwrap();
        if warm.get(&inst).is_some_and(|w| w.jobs.is_closed()) {
            warm.remove(&inst);
        }
    });
    (jobs, abort, lane)
}

/// What the end-to-end tests ask of a process (WASM_TEST_HOOKS=1 only): to
/// end, or to try what its lockdown refuses (which kills it).
fn test_hook(what: &str, parent: u32) {
    match what {
        "exit-process" => std::process::exit(134),
        "forbidden-open" => {
            let _ = std::fs::File::open("/etc/hostname");
        }
        "forbidden-read-runner" => {
            let _ = std::fs::File::open(format!("/proc/{parent}/mem"));
        }
        "forbidden-socket" => unsafe {
            libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0);
        },
        "forbidden-ptrace" => {
            #[cfg(target_os = "linux")]
            unsafe {
                libc::ptrace(libc::PTRACE_ATTACH, parent as libc::pid_t, 0, 0);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_say_what_they_carry() {
        let h: RunHead = serde_json::from_str(r#"{"mod":"ab","cpu_ms":2000,"memory":67108864}"#).unwrap();
        assert_eq!((h.module.as_str(), h.cpu_ms, h.warm, h.test, h.compile), ("ab", 2000, None, None, None));
        let c: RunHead = serde_json::from_str(r#"{"mod":"","cpu_ms":10000,"memory":536870912,"compile":"intl"}"#).unwrap();
        assert_eq!(c.compile.as_deref(), Some("intl"));
        let e: Ended = serde_json::from_str(r#"{"error":null}"#).unwrap();
        assert!(e.error.is_none() && !e.replied && e.cpu_us == 0);
        let a = Args { plugin: "/p".into(), plugin_intl: "/pi".into(), image: 0, epoch_ms: 10, memory: 1, slots: 2, slow_after_ms: 10, cpu_share: 0.5, parent: 1, trap: false, hooks: false };
        let back: Args = serde_json::from_str(&serde_json::to_string(&a).unwrap()).unwrap();
        assert_eq!(back.slots, 2);
    }
}
