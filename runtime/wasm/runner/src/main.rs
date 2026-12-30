//! The Wasm runner: runs app modules for previews, each app database's in a
//! process of its own, and builds them from source.
//!
//!   GET  /health        200 (a request without a pass); 503 until an app process has started
//!   POST /_homeroom/v1/f/<name>  with an `fn` pass: a new-framework app's function call (functions.rs)
//!   POST /_wasm/build   bearer WASM_RUNNER_TOKEN, a gzip tar: the module, or 422 with the reason
//!   POST /_wasm/setup   bearer + a `setup` pass: the module's top-level code once, queries allowed
//!   POST /_wasm/check   bearer, {mod, env}: the module made for this runtime if need be, and its start tried once with no database
//!   anything else       with x-usernode-pass: the app's request
//!
//! This process never runs an app's code. It checks passes, fetches and
//! compiles modules, answers the apps' host calls (queries, outside calls,
//! files, tokens) and keeps every secret. Each app database's requests run
//! in its own process (`wasm-runner --worker`, worker.rs), locked down
//! (lockdown.rs) and started by workers.rs. A request runs in a warm
//! instance of its app (warm.rs), or in a fresh one when its app's warm
//! instances are all busy or with WASM_WARM=0.
//!
//! See ../README.md for the contract and configuration.

mod bundle;
mod calls;
mod config;
mod cpus;
mod data;
mod engine;
mod fetch;
mod functions;
mod identity;
mod ipc;
mod lane;
mod lockdown;
mod modules;
mod requests;
mod rooms;
mod state;
mod streams;
mod stylesheet;
mod warm;
mod worker;
mod workers;
mod wrap;

use anyhow::{Context, Result};
use config::Side;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Map, Value};
use streams::Body;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::Arc;
use std::time::{Duration, Instant};
use wasm_common::pass::{now_s, Pass, PassKey, Scope};
use wasm_common::{is_production_db, is_twin_db, log};

const MAX_REQUEST_BODY: usize = 10 << 20;
const MAX_SOURCE: usize = 20 << 20;

struct State {
    cfg: config::Config,
    /// The passes of this runner's side (`cfg.side`): the previews' key or
    /// production's, never both (README.md, "Production").
    passes: PassKey,
    engine_id: String,
    /// This runner's runtime id (bundle.rs `runtime_id`).
    runtime: String,
    modules: modules::Store,
    builder: Arc<bundle::Builder>,
    /// Makes the stylesheet of a build sent without one (stylesheet.rs).
    stylesheet: Option<stylesheet::Maker>,
    workers: Arc<workers::Pool>,
    data: Arc<data::DataClient>,
    fetcher: Arc<fetch::Fetcher>,
    identity: Arc<identity::Identity>,
    /// Request numbers at the data service.
    rid: AtomicU64,
    /// Run numbers between this process and the apps' processes.
    runs: AtomicU64,
    warm: warm::Pool<WarmHandle>,
    requests: requests::RequestLog,
    /// Live updates: the event streams the runner keeps open (streams.rs).
    streams: Arc<streams::Streams>,
    /// App state between requests (state.rs, `homeroom/state`).
    store: Arc<state::Store>,
    /// New-framework apps' declarations, by hash (functions.rs).
    decls: Option<wasm_tables::fetch::DeclStore>,
    /// New-framework apps' open rooms (rooms.rs).
    rooms: rooms::Rooms,
}

/// A warm instance: the app's process that holds it, and its number there.
#[derive(Clone)]
struct WarmHandle {
    worker: Arc<workers::Worker>,
    inst: u64,
}
impl WarmHandle {
    fn retire(&self) {
        self.worker.retire(self.inst);
    }
}

type Res = Response<Body>;

/// A whole answer's body.
fn full(body: impl Into<Bytes>) -> Body {
    Full::new(body.into()).boxed_unsync()
}

fn reply(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> Res {
    Response::builder().status(status).header("content-type", content_type).body(full(body)).unwrap()
}
fn json_reply(status: StatusCode, v: Value) -> Res {
    reply(status, "application/json; charset=utf-8", v.to_string())
}
fn refuse(status: StatusCode, why: &str) -> Res {
    json_reply(status, json!({ "error": why }))
}
/// Why the app's process could not take a request: the answer's status and its words.
fn refusal(r: &workers::Refused) -> (StatusCode, String) {
    match r {
        workers::Refused::Full => (StatusCode::SERVICE_UNAVAILABLE, "the runner has no room for another app right now".to_string()),
        workers::Refused::Busy => (StatusCode::SERVICE_UNAVAILABLE, "the app has too many requests in progress on this runner".to_string()),
        workers::Refused::Failed(why) => (StatusCode::BAD_GATEWAY, why.clone()),
    }
}

/// The answer when the request's app has no process for it now.
fn refused(r: workers::Refused) -> Res {
    let (status, why) = refusal(&r);
    let mut res = refuse(status, &why);
    if status == StatusCode::SERVICE_UNAVAILABLE {
        res.headers_mut().insert("retry-after", HeaderValue::from_static("1"));
    }
    res
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--worker") {
        worker::main(args.get(2).map(String::as_str).unwrap_or("{}"));
    }
    lockdown::front();
    let cfg = config::Config::from_env()?;
    // The runner's own lines (a line per request among them) in batches; app processes write at once.
    if !cfg.log_every.is_zero() {
        log::batch(cfg.log_every);
    }
    // Before any thread or app process exists: they all inherit it (cpus.rs).
    let cpus = cpus::limit(cfg.cpus);
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(cfg.workers).enable_all().build()?;
    rt.block_on(serve(cfg, cpus))
}

/// The two engines (README: "Intl"), compiled once for this runner, in files
/// every app process maps (their code and memory images shared between
/// them).
struct Engines {
    base: std::path::PathBuf,
    intl: std::path::PathBuf,
    /// One id for the pair, which a module records beside the runtime id
    /// for runners from before module version 2.
    id: String,
    /// The runtime id (bundle.rs `runtime_id`): the engines, esbuild, the
    /// guest and how a module is made, in one name.
    runtime: String,
    /// Their import namespaces (each engine's `import_namespace` section):
    /// the one every app gets, the one with `Intl`.
    namespaces: (String, String),
    /// The larger of their memory images.
    image: usize,
}

/// An engine's import namespace: its `import_namespace` custom section, as
/// `javy init-plugin` writes it.
fn namespace_of(plugin: &[u8], name: &str) -> Result<String> {
    let sections = modules::custom_sections(&Bytes::copy_from_slice(plugin)).with_context(|| format!("reading the plugin {name}"))?;
    let ns = sections.get("import_namespace").with_context(|| format!("the plugin {name} has no import_namespace section"))?;
    Ok(std::str::from_utf8(ns).with_context(|| format!("the plugin {name}'s import_namespace"))?.to_string())
}

fn compile_engines(engine: &wasmtime::Engine, cfg: &config::Config) -> Result<Engines> {
    let t = Instant::now();
    let read = |p: &std::path::Path| std::fs::read(p).with_context(|| format!("reading the plugin {}", p.display()));
    let (base, intl) = (read(&cfg.plugin)?, read(&cfg.plugin_intl)?);
    let id = wasm_common::sha256_hex(format!("{}\n{}", wasm_common::sha256_hex(&base), wasm_common::sha256_hex(&intl)).as_bytes())[..16].to_string();
    let namespaces = (namespace_of(&base, "plugin.wasm")?, namespace_of(&intl, "plugin-intl.wasm")?);
    if namespaces.1 != engine::INTL_NAMESPACE || namespaces.0 == namespaces.1 {
        anyhow::bail!("the engines' namespaces are {namespaces:?}: the one with Intl must be {}, and the other another", engine::INTL_NAMESPACE);
    }
    let esbuild = std::fs::read(&cfg.esbuild).with_context(|| format!("reading esbuild at {}", cfg.esbuild.display()))?;
    let runtime = bundle::runtime_id(&base, &intl, &esbuild, &bundle::guest_files(&cfg.guest_dir)?);
    drop(esbuild);
    let dir = cfg.build_dir.join("wasm-engine");
    std::fs::create_dir_all(&dir)?;
    let compile = |bytes: &[u8], name: &str| -> Result<(std::path::PathBuf, usize, usize)> {
        let compiled = engine.precompile_module(bytes).map_err(|e| anyhow::anyhow!("compiling the plugin {name}: {e:?}"))?;
        let path = dir.join(format!("{name}-{id}.cwasm"));
        let tmp = tempfile::NamedTempFile::new_in(&dir)?;
        std::fs::write(tmp.path(), &compiled)?;
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o444))?;
        }
        tmp.persist(&path)?;
        let len = compiled.len();
        drop(compiled);
        // SAFETY: compiled just now, by this engine. Mapped from the file
        // rather than copied: the engine with Intl is 46 MB.
        let image = engine::memory_image(&unsafe { wasmtime::Module::deserialize_file(engine, &path) }.map_err(|e| anyhow::anyhow!("{e:?}"))?);
        Ok((path, image, len))
    };
    let (base_path, base_image, base_bytes) = compile(&base, "plugin")?;
    let (intl_path, intl_image, intl_bytes) = compile(&intl, "plugin-intl")?;
    drop((base, intl));
    // What compiling them used goes back to the system: the runner would
    // otherwise keep about 12 MiB of free heap from it (measured, 7 Dec 2026).
    // SAFETY: malloc_trim only releases free memory.
    unsafe { libc::malloc_trim(0) };
    log::info(
        "plugins compiled",
        json!({ "engine": id, "runtime": runtime, "make_version": bundle::MAKE_VERSION, "ms": t.elapsed().as_secs_f64() * 1e3, "bytes": base_bytes, "intl_bytes": intl_bytes, "image_mb": base_image as f64 / 1048576.0, "intl_image_mb": intl_image as f64 / 1048576.0 }),
    );
    Ok(Engines { base: base_path, intl: intl_path, id, runtime, namespaces, image: base_image.max(intl_image) })
}

async fn serve(cfg: config::Config, cpus: Option<Vec<usize>>) -> Result<()> {
    let passes = PassKey::from_base64(&cfg.pass_pubkey)?;
    let side = cfg.side;
    let engine = engine::compiler()?;
    let engines = compile_engines(&engine, &cfg)?;
    let engine_id = engines.id.clone();
    let runtime = engines.runtime.clone();
    let stylesheet_guest = match &cfg.stylesheet {
        Some(p) => Some(stylesheet::compile(p, &engine)?),
        None => None,
    };
    if cfg.jwt_public_key.is_none() {
        log::warn("USERNODE_JWT_PUBLIC_KEY is not set: every request reaches the app signed out", json!({}));
    }
    if !lockdown::ENFORCED {
        log::warn("this system has no lockdown for app processes (Linux only): for development only", json!({}));
    }
    let identity = Arc::new(identity::Identity::new(cfg.jwt_public_key.clone(), cfg.guest_jwt_public_key.clone())?);
    let fetcher = fetch::Fetcher::new(cfg.fetch_allow_private, cfg.fetch_timeout, cfg.fetch_extra_ca.as_deref(), cfg.platform_url.as_deref())?;
    if cfg.fetch_extra_ca.is_some() {
        log::warn("WASM_FETCH_EXTRA_CA is set: apps' outside calls trust an extra certificate authority (tests only)", json!({}));
    }
    let data = Arc::new(data::DataClient::new(cfg.data_addr.clone()));
    // Request numbers start at random, so two runners never share one at the data service.
    let rid0 = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos() as u64) ^ ((std::process::id() as u64) << 40);
    // An app's process holds its requests and its warm instances.
    let slots = (cfg.app_max_requests + 8) as u32;
    let namespaces = engines.namespaces.clone();
    let workers = workers::Pool::new(workers::Config {
        exe: std::env::current_exe().context("this program's path")?,
        args: worker::Args {
            plugin: engines.base,
            plugin_intl: engines.intl,
            image: engines.image,
            epoch_ms: cfg.epoch.as_millis() as u64,
            memory: cfg.memory_bytes,
            slots,
            slow_after_ms: cfg.slow_after.as_millis() as u64,
            cpu_share: cfg.app_cpu_share,
            parent: std::process::id(),
            trap: cfg.seccomp_trap,
            hooks: hooks_on(cfg.test_hooks, side),
        },
        max: cfg.apps_max,
        idle: cfg.app_idle,
        spares: cfg.spares,
        max_requests: cfg.app_max_requests,
        modules_each: 4,
        start_timeout: Duration::from_secs(10),
    });
    // Makes modules (a build, or one made for another runtime made again) with the app processes' engines.
    let builder = Arc::new(bundle::Builder::new(
        cfg.guest_dir.clone(),
        cfg.esbuild.clone(),
        cfg.build_dir.clone(),
        cfg.build_timeout,
        runtime.clone(),
        engine_id.clone(),
        namespaces,
        workers.clone(),
        cfg.build_concurrency,
    )?);
    let maker: Arc<dyn modules::Remake> = builder.clone();
    let modules = modules::Store::new(engine, runtime.clone(), cfg.module_url.clone(), cfg.runner_token.clone(), cfg.module_cache_bytes, Some(maker))?;
    let stylesheet = stylesheet_guest.map(|m| stylesheet::Maker::new(m, workers.clone(), cfg.stylesheet_cpu_limit, cfg.memory_bytes));
    let listener = tokio::net::TcpListener::bind((cfg.bind.as_str(), cfg.port)).await.with_context(|| format!("listening on {}", cfg.port))?;
    let started = json!({
        "stylesheet": stylesheet.as_ref().map(|m| short(m.sha()).to_string()),
        "port": listener.local_addr()?.port(), "engine": engine_id, "runtime": runtime, "workers": cfg.workers, "test_hooks": hooks_on(cfg.test_hooks, side), "module_url": cfg.module_url.is_some(), "production": side == Side::Production,
        "warm": cfg.warm, "warm_budget_mb": cfg.warm_budget_bytes >> 20, "state_budget_mb": cfg.state_budget_bytes >> 20, "apps_max": cfg.apps_max, "spares": cfg.spares, "locked_down": lockdown::ENFORCED, "cpus": cpus,
    });
    let warm = warm::Pool::new(warm::Config { recycle_after: cfg.warm.max(1), idle: cfg.warm_idle, max: cfg.warm_max, per_module: cfg.warm_per_module, budget: cfg.warm_budget_bytes, two_instances: cfg.warm_two_instances });
    let requests = requests::RequestLog::new(cfg.log_requests, cfg.log_slow_ms, cfg.log_summary);
    let streams = streams::Streams::new(streams::Config {
        max: cfg.streams_max,
        per_app: cfg.streams_per_app,
        heartbeat: cfg.stream_heartbeat,
        max_age: cfg.stream_max_age,
        // As live-updates.js batches: writes close together are one event.
        batch: Duration::from_millis(100),
    });
    let store = Arc::new(state::Store::new(state::Config {
        app_bytes: cfg.state_app_bytes,
        app_keys: cfg.state_app_keys,
        budget: cfg.state_budget_bytes,
        idle_clear: cfg.state_idle_clear,
    }));
    let decls = cfg.declarations_url.as_deref().map(|u| wasm_tables::fetch::DeclStore::new(u, Some(cfg.runner_token.clone())));
    let state = Arc::new(State {
        cfg, passes, engine_id, runtime, modules, builder, stylesheet, workers, data, fetcher, identity, rid: AtomicU64::new(rid0), runs: AtomicU64::new(0), warm, requests, streams, store, decls, rooms: rooms::Rooms::new(),
    });
    {
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                st.store.sweep(Instant::now());
            }
        });
    }
    {
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(st.requests.every).await;
                st.requests.flush();
            }
        });
    }
    if state.cfg.warm > 0 {
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                for h in st.warm.reap(Instant::now()) {
                    h.retire();
                }
            }
        });
    }

    {
        // Asked to go: rooms are saved and their screens sent on, and what is running ends first.
        let st = state.clone();
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::spawn(async move {
            term.recv().await;
            let t0 = Instant::now();
            let _ = tokio::time::timeout(Duration::from_secs(10), st.rooms.stop()).await;
            while st.workers.counts().2 > 0 && t0.elapsed() < Duration::from_secs(15) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            std::process::exit(0);
        });
    }
    log::info("runner listening", started);
    loop {
        let (sock, peer) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                log::warn("accept failed", json!({ "error": e.to_string() }));
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = sock.set_nodelay(true);
        let state = state.clone();
        tokio::spawn(async move {
            let svc = hyper::service::service_fn(move |req| {
                let state = state.clone();
                async move { Ok::<_, std::convert::Infallible>(route(state, req, peer).await) }
            });
            let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(sock), svc).with_upgrades().await;
        });
    }
}

async fn route(state: Arc<State>, req: Request<hyper::body::Incoming>, peer: SocketAddr) -> Res {
    let path = req.uri().path();
    let has_pass = req.headers().contains_key("x-usernode-pass");
    match (req.method(), path) {
        (&Method::GET, "/health") if !has_pass => {
            let (n, bytes) = state.modules.stats();
            let (warm, busy, warm_bytes) = state.warm.counts();
            let (apps, spares, requests) = state.workers.counts();
            let ok = state.workers.healthy();
            json_reply(
                if ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE },
                json!({
                    "ok": ok, "engine": state.engine_id, "runtime": state.runtime, "modules": n, "failures": state.modules.failures(), "module_bytes": bytes, "warm": warm, "warm_busy": busy, "warm_mb": warm_bytes >> 20, "streams": state.streams.count(),
                    "apps": apps, "spares": spares, "requests": requests, "rooms": state.rooms.count(), "locked_down": lockdown::ENFORCED, "production": state.cfg.side == Side::Production,
                }),
            )
        }
        (&Method::POST, "/_wasm/build") => build(state, req).await,
        (&Method::POST, "/_wasm/setup") => setup(state, req).await,
        (&Method::POST, "/_wasm/check") => check(state, req).await,
        (_, p) if p.starts_with("/_wasm/") => refuse(StatusCode::NOT_FOUND, "no such runner endpoint"),
        (_, p) if p.starts_with("/_homeroom/v1/f/") => functions::answer(state, req).await,
        (_, p) if p.starts_with("/_homeroom/v1/r/") => rooms::answer(state, req).await,
        _ => app_request(state, req, peer).await,
    }
}

fn bearer_ok(state: &State, req: &Request<hyper::body::Incoming>) -> bool {
    let got = req.headers().get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
    // Compared as digests, so the time taken says nothing about the token.
    let a = ring::digest::digest(&ring::digest::SHA256, got.as_bytes());
    let b = ring::digest::digest(&ring::digest::SHA256, state.cfg.runner_token.as_bytes());
    a.as_ref().iter().zip(b.as_ref()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn body_of(req: Request<hyper::body::Incoming>, limit: usize) -> Result<Bytes, Res> {
    match Limited::new(req.into_body(), limit).collect().await {
        Ok(b) => Ok(b.to_bytes()),
        Err(e) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => Err(refuse(StatusCode::PAYLOAD_TOO_LARGE, "the body is too large")),
        Err(_) => Err(refuse(StatusCode::BAD_REQUEST, "the body could not be read")),
    }
}

/// The most a stylesheet sent beside the source may be (as one made here).
const MAX_STYLESHEET: usize = stylesheet::MAX_CSS;

/// `x-wasm-stylesheet-length`, if sent: 1 to 2 MiB.
fn stylesheet_length(headers: &hyper::HeaderMap) -> Result<Option<usize>, String> {
    let Some(v) = headers.get("x-wasm-stylesheet-length") else { return Ok(None) };
    let n: usize = v.to_str().ok().and_then(|s| s.trim().parse().ok()).ok_or("x-wasm-stylesheet-length is not a number")?;
    if n == 0 || n > MAX_STYLESHEET {
        return Err(format!("x-wasm-stylesheet-length must be 1 to {MAX_STYLESHEET} bytes"));
    }
    Ok(Some(n))
}

/// `x-wasm-stylesheet`: the word, then `; ` and the reason for none or failed
/// (on one line, in visible ASCII, at most 300 characters).
fn stylesheet_header(o: &stylesheet::Outcome) -> HeaderValue {
    let text = match o.reason() {
        Some(why) => {
            let why: String = why.chars().map(|c| if c.is_ascii_graphic() || c == ' ' { c } else { ' ' }).collect();
            let why = why.split_whitespace().collect::<Vec<_>>().join(" ");
            format!("{}; {}", o.word(), why.chars().take(300).collect::<String>())
        }
        None => o.word().to_string(),
    };
    HeaderValue::from_str(&text).unwrap_or(HeaderValue::from_static("failed"))
}

fn round(ms: f64) -> f64 {
    (ms * 10.0).round() / 10.0
}
fn short(sha: &str) -> &str {
    &sha[..sha.len().min(12)]
}

// ---------------------------------------------------------------- build

async fn build(state: Arc<State>, req: Request<hyper::body::Incoming>) -> Res {
    if !bearer_ok(&state, &req) {
        return refuse(StatusCode::UNAUTHORIZED, "the runner token is required");
    }
    // `x-wasm-framework: 2`: a new-framework app's functions (bundle.rs), which have no stylesheet.
    let functions = match req.headers().get("x-wasm-framework").map(|v| v.as_bytes()) {
        None => false,
        Some(b"2") => true,
        Some(_) => return refuse(StatusCode::BAD_REQUEST, "x-wasm-framework is 2, or absent for an old app"),
    };
    // `x-wasm-stylesheet-length: N`: the body is N bytes of the built
    // stylesheet, then the gzip tar. The runner puts it at public/tailwind.css.
    // Without one, the runner makes it if it can; `x-wasm-stylesheet` says
    // how the module got one: sent, built, or none or failed with the reason.
    let css_len = match stylesheet_length(req.headers()) {
        Ok(n) => n,
        Err(why) => return refuse(StatusCode::UNPROCESSABLE_ENTITY, &why),
    };
    let headers = req.headers().clone();
    let mut body = match body_of(req, MAX_SOURCE + css_len.unwrap_or(0)).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let stylesheet = match css_len {
        Some(n) if body.len() <= n => return refuse(StatusCode::UNPROCESSABLE_ENTITY, "the body is shorter than x-wasm-stylesheet-length and a source"),
        Some(n) => Some(body.split_to(n)),
        None => None,
    };
    let source_bytes = body.len();
    // The test hook `bundle` (WASM_TEST_HOOKS=1, previews only): the answer is the bundle esbuild made, not the module.
    let want_bundle = test_hook(&headers, hooks_on(state.cfg.test_hooks, state.cfg.side)) == Some("bundle");
    let built = if functions {
        state.builder.build_functions(body, &state.modules, want_bundle).await
    } else {
        state.builder.build(body, stylesheet, state.stylesheet.as_ref(), &state.modules, want_bundle).await
    };
    match built {
        Ok(b) => {
            let (css_ms, css_bytes) = match &b.stylesheet {
                stylesheet::Outcome::Built { bytes, ms } => (Some(round(*ms)), Some(*bytes)),
                _ => (None, None),
            };
            let m = &b.made;
            log::info(
                "built",
                json!({
                    "mod": b.sha, "functions": functions, "runtime": state.runtime, "ms": round(b.ms), "bytes": b.wasm.len(), "bundle_bytes": m.bundle_bytes, "files_bytes": m.files_bytes, "inputs": m.inputs,
                    "source_bytes": source_bytes, "intl": m.intl, "bundle_ms": round(m.times.bundle), "compile_ms": round(m.times.compile), "wrap_ms": round(m.times.wrap), "check_ms": round(b.check_ms),
                    "stylesheet": b.stylesheet.word(), "stylesheet_reason": b.stylesheet.reason(), "stylesheet_ms": css_ms, "stylesheet_bytes": css_bytes,
                }),
            );
            let answer_bundle = want_bundle && b.made.bundle.is_some();
            let mut r = Response::builder()
                .status(StatusCode::OK)
                .header("content-type", if answer_bundle { "text/javascript; charset=utf-8" } else { "application/wasm" })
                .header("x-module-sha256", &b.sha)
                .header("x-wasm-runtime", &state.runtime)
                .header("x-build-ms", format!("{:.0}", b.ms))
                .header("x-bundle-bytes", m.bundle_bytes.to_string())
                .header("x-files-bytes", m.files_bytes.to_string())
                .header("x-wasm-engine", if m.intl { "intl" } else { "base" })
                .header("x-wasm-stylesheet", stylesheet_header(&b.stylesheet));
            if let Some(ms) = css_ms {
                r = r.header("x-wasm-stylesheet-ms", format!("{ms:.0}"));
            }
            if let (true, Some(js)) = (answer_bundle, b.made.bundle) {
                return r.body(full(js)).unwrap();
            }
            r.body(full(b.wasm)).unwrap()
        }
        Err(bundle::BuildError::Refused(why)) => {
            log::info("build refused", json!({ "reason": why, "source_bytes": source_bytes }));
            refuse(StatusCode::UNPROCESSABLE_ENTITY, &why)
        }
        Err(bundle::BuildError::Failed(why)) => {
            log::error("build failed", json!({ "error": why }));
            refuse(StatusCode::INTERNAL_SERVER_ERROR, &why)
        }
    }
}

// ---------------------------------------------------------------- the app's environment

/// What the app finds in process.env: the platform's names, as a container
/// gets them. A production pass's app is in production, whatever it says.
fn app_env(state: &State, pass: &Pass, side: Side) -> Map<String, Value> {
    let extra = pass.env.iter().flat_map(|e| e.iter()).map(|(k, v)| (k.as_str(), v.as_str()));
    env_of(state, extra, side, Some(pass.app.to_string()), &pass.db)
}

/// An app's process.env: `extra` (names in capitals, digits and `_`, at
/// most 64 characters, values at most 4,096), then the platform's own names.
fn env_of<'a>(state: &State, extra: impl Iterator<Item = (&'a str, &'a str)>, side: Side, app: Option<String>, db: &str) -> Map<String, Value> {
    let mut env = Map::new();
    for (k, v) in extra {
        let ok = !k.is_empty() && k.len() <= 64 && k.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') && v.len() <= 4096;
        if ok {
            env.insert(k.to_string(), Value::String(v.to_string()));
        }
    }
    if side == Side::Production {
        env.insert("USERNODE_ENV".into(), Value::String("production".into()));
    }
    env.entry("USERNODE_ENV").or_insert_with(|| Value::String(state.cfg.app_env.clone()));
    if let Some(app) = app {
        env.insert("USERNODE_APP_ID".into(), Value::String(app));
    }
    env.insert("PORT".into(), Value::String("3000".into()));
    env.insert("DATABASE_URL".into(), Value::String(format!("postgres://data-service/{db}")));
    if let Some(p) = &state.identity.user_pem {
        env.insert("USERNODE_JWT_PUBLIC_KEY".into(), Value::String(p.clone()));
    }
    if let Some(p) = &state.identity.guest_pem {
        env.insert("USERNODE_GUEST_JWT_PUBLIC_KEY".into(), Value::String(p.clone()));
    }
    env
}

fn pass_of(state: &State, req: &Request<hyper::body::Incoming>, scope: Scope) -> Result<(Pass, String, Side), String> {
    let raw = req.headers().get("x-usernode-pass").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let side = state.cfg.side;
    let pass = check_pass(&state.passes, side, &raw, now_s())?;
    if pass.scope != scope {
        return Err(format!("pass refused: its scope is not {}", scope.name()));
    }
    Ok((pass, raw, side))
}

/// A pass, checked with this runner's one key. Each side's passes name only
/// its own kind of database: a twin for the previews', an app's production
/// database for production's. The two never overlap (`production_db_rule`),
/// and the data service this runner's calls go to checks the same again
/// with its own key. A pass of the other side does not check at all: this
/// runner has no key for it.
fn check_pass(key: &PassKey, side: Side, raw: &str, now: u64) -> Result<Pass, String> {
    let pass = key.verify(raw, now).map_err(|e| e.to_string())?;
    match side {
        Side::Preview if !is_twin_db(&pass.db) => Err("pass refused: a preview pass names a twin database".into()),
        Side::Production if !is_production_db(&pass.db) => Err("pass refused: a production pass names an app's production database".into()),
        _ => Ok(pass),
    }
}

/// A 'Q' frame payload: 'Q' + JSON head + "\n" + the body.
fn request_frame(head: &Value, body: &[u8]) -> Vec<u8> {
    let h = head.to_string();
    let mut f = Vec::with_capacity(2 + h.len() + body.len());
    f.push(b'Q');
    f.extend_from_slice(h.as_bytes());
    f.push(b'\n');
    f.extend_from_slice(body);
    f
}

fn tenant_of(pass: &Pass) -> workers::Tenant {
    workers::Tenant { app: pass.app, db: pass.db.clone() }
}

// ---------------------------------------------------------------- setup

async fn setup(state: Arc<State>, req: Request<hyper::body::Incoming>) -> Res {
    if !bearer_ok(&state, &req) {
        return refuse(StatusCode::UNAUTHORIZED, "the runner token is required");
    }
    let (pass, raw, side) = match pass_of(&state, &req, Scope::Setup) {
        Ok(p) => p,
        Err(e) => return refuse(StatusCode::BAD_GATEWAY, &e),
    };
    let module = match state.modules.get(&pass.module).await {
        Ok(m) => m,
        Err(e) => return refuse(StatusCode::BAD_GATEWAY, &e.to_string()),
    };
    let worker = match state.workers.for_tenant(&tenant_of(&pass)).await {
        Ok(w) => w,
        Err(r) => return refused(r),
    };
    worker.ensure(&module);
    let t0 = Instant::now();
    let head = json!({ "m": "SETUP", "u": "/", "h": [], "env": app_env(&state, &pass, side), "setup": true });
    let calls = Box::new(calls::Calls::new(
        raw,
        pass.db.clone(),
        state.rid.fetch_add(1, Relaxed),
        None,
        state.data.clone(),
        state.fetcher.clone(),
        state.identity.clone(),
        module.files.clone(),
        t0 + state.cfg.setup_timeout,
    ));
    let id = state.runs.fetch_add(1, Relaxed) + 1;
    let run = json!({ "mod": module.sha, "cpu_ms": state.cfg.setup_cpu_limit.as_millis() as u64, "memory": state.cfg.memory_bytes });
    let (mut reply_rx, done_rx) = worker.start(id, &run, &request_frame(&head, &[]), Some(calls), module.files.clone());
    let done = match tokio::time::timeout(state.cfg.setup_timeout, done_rx).await {
        Ok(Ok(d)) => d,
        Ok(Err(_)) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, "the setup run failed"),
        Err(_) => {
            worker.cancel(id);
            return json_reply(StatusCode::OK, json!({ "ok": false, "statements": null, "ms": round(t0.elapsed().as_secs_f64() * 1e3), "error": "the setup run took too long" }));
        }
    };
    let ms = round(t0.elapsed().as_secs_f64() * 1e3);
    // The answer, when there is one, came before the end.
    let said: Option<Value> = reply_rx.try_recv().ok().and_then(|r| serde_json::from_slice(&r.body).ok());
    let error = done.ended.error.clone().or_else(|| said.as_ref().and_then(|v| v.get("error")).and_then(|e| e.as_str()).map(str::to_string));
    let ok = error.is_none() && said.as_ref().and_then(|v| v.get("ok")).and_then(Value::as_bool).unwrap_or(false);
    let statements = done.calls.as_ref().map(|c| c.queries).unwrap_or(0);
    let console: String = done.ended.stderr.chars().take(4000).collect();
    log::info(
        "setup",
        json!({ "app": pass.app, "ses": pass.ses, "production": side == Side::Production, "mod": short(&pass.module), "worker": worker.seq, "ok": ok, "statements": statements, "ms": ms, "error": error, "console": console }),
    );
    let mut v = json!({ "ok": ok, "statements": statements, "ms": ms });
    if let Some(e) = error {
        v["error"] = Value::String(e);
    }
    if !console.is_empty() {
        v["log"] = Value::String(console);
    }
    json_reply(StatusCode::OK, v)
}

// ---------------------------------------------------------------- check

#[derive(serde::Deserialize)]
struct CheckBody {
    #[serde(rename = "mod")]
    module: String,
    #[serde(default)]
    env: std::collections::BTreeMap<String, String>,
    /// The app's id, for USERNODE_APP_ID (else the env's own, if it has one).
    #[serde(default)]
    app: Option<u64>,
}

/// `POST /_wasm/check`: the module named (`mod`), made for this runtime if
/// it was made for another, and its start tried once in a process of its
/// own: the app's top-level code with `env` and no database, as a request's
/// start runs it (its plain reads answered with no rows, its writes
/// skipped). 200 with the module that serves this runtime; 422 with the
/// reason when it cannot be made or does not start; 503 for a failure that
/// may pass. The data address is never used.
async fn check(state: Arc<State>, req: Request<hyper::body::Incoming>) -> Res {
    if !bearer_ok(&state, &req) {
        return refuse(StatusCode::UNAUTHORIZED, "the runner token is required");
    }
    let body = match body_of(req, 1 << 20).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let b: CheckBody = match serde_json::from_slice(&body) {
        Ok(b) => b,
        Err(e) => return refuse(StatusCode::BAD_REQUEST, &format!("the body is not a check: {e}")),
    };
    if !modules::is_sha(&b.module) {
        return refuse(StatusCode::BAD_REQUEST, "mod is not a module's SHA-256");
    }
    let t0 = Instant::now();
    let failed = |status: StatusCode, why: String, log: Option<String>| {
        log::info("check", json!({ "mod": short(&b.module), "ok": false, "status": status.as_u16(), "reason": why, "ms": round(t0.elapsed().as_secs_f64() * 1e3) }));
        let mut v = json!({ "reason": why });
        if let Some(l) = log.filter(|l| !l.is_empty()) {
            v["log"] = Value::String(l);
        }
        let mut res = json_reply(status, v);
        if status == StatusCode::SERVICE_UNAVAILABLE {
            res.headers_mut().insert("retry-after", HeaderValue::from_static("1"));
        }
        res
    };
    let module = match state.modules.get(&b.module).await {
        Ok(m) => m,
        Err(modules::Miss::Unavailable(why)) => return failed(StatusCode::SERVICE_UNAVAILABLE, why, None),
        Err(modules::Miss::Refused(why) | modules::Miss::Unknown(why)) => return failed(StatusCode::UNPROCESSABLE_ENTITY, why, None),
    };
    let worker = match state.workers.one_off().await {
        Ok(w) => w,
        Err(r) => return failed(StatusCode::SERVICE_UNAVAILABLE, refusal(&r).1, None),
    };
    worker.ensure(&module);
    let app = b.app.map(|a| a.to_string()).or_else(|| b.env.get("USERNODE_APP_ID").cloned());
    let extra = b.env.iter().filter(|(k, _)| k.as_str() != "USERNODE_APP_ID").map(|(k, v)| (k.as_str(), v.as_str()));
    let env = env_of(&state, extra, state.cfg.side, app, "check");
    let head = json!({ "m": "GET", "u": "/", "h": [], "ip": "127.0.0.1", "env": env, "check": true });
    // The start's own time, from now: getting and making the module took what it took.
    let started = Instant::now();
    let mut calls = Box::new(calls::Calls::new(
        String::new(),
        String::new(),
        state.rid.fetch_add(1, Relaxed),
        None,
        state.data.clone(),
        state.fetcher.clone(),
        state.identity.clone(),
        module.files.clone(),
        started + state.cfg.request_timeout,
    ));
    calls.no_database = true;
    let run = json!({ "mod": module.sha, "cpu_ms": state.cfg.cpu_limit.as_millis() as u64, "memory": state.cfg.memory_bytes });
    let (mut reply_rx, done_rx) = worker.start(1, &run, &request_frame(&head, &[]), Some(calls), module.files.clone());
    let done = tokio::time::timeout(state.cfg.request_timeout, done_rx).await;
    worker.let_go();
    let done = match done {
        Ok(Ok(d)) => d,
        Ok(Err(_)) => return failed(StatusCode::SERVICE_UNAVAILABLE, "the check's process stopped".into(), None),
        Err(_) => return failed(StatusCode::SERVICE_UNAVAILABLE, "the start did not finish in time".into(), None),
    };
    let said: Option<Value> = reply_rx.try_recv().ok().and_then(|r| serde_json::from_slice(&r.body).ok());
    let log_text = said.as_ref().and_then(|v| v.get("log")).and_then(Value::as_str).map(str::to_string);
    let console: String = log_text.unwrap_or_else(|| done.ended.stderr.clone()).chars().take(4000).collect();
    // The reads the start sent, each answered empty because a check has no
    // database (the guest skips a start's writes before they reach here).
    let unanswered = done.calls.as_ref().map_or(0, |c| c.queries);
    // (status, why, whether the app's own code ended it: it threw, or called process.exit).
    let failure = if let Some(e) = done.ended.error.clone() {
        // Its process died, or the runner stopped it: that may pass. Its own trap or time limit does not.
        let passing = e.starts_with("the app's process stopped") || e == "stopped by the runner";
        let status = if passing { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::UNPROCESSABLE_ENTITY };
        Some((status, format!("the app did not start: {e}"), false))
    } else {
        let get = |k: &str| said.as_ref().and_then(|v| v.get(k));
        match (get("ok").and_then(Value::as_bool), get("error").and_then(Value::as_str)) {
            (Some(true), _) => None,
            (_, Some(e)) => {
                let by_app = matches!(get("ended").and_then(Value::as_str), Some("threw" | "exited"));
                Some((StatusCode::UNPROCESSABLE_ENTITY, format!("the app did not start: {e}"), by_app))
            }
            _ => Some((StatusCode::UNPROCESSABLE_ENTITY, "the app did not start: its start gave no answer".into(), false)),
        }
    };
    // An app whose code threw or exited after one of its reads got no rows
    // cannot be judged here: with its database it may well start (a start
    // that reads a row it expects). The module was made and linked, and the
    // runtime started, before the app's code read. Anything else (a trap,
    // the time limit, no app made, no answer) fails the check whatever the
    // start read: those are what the check is for.
    let inconclusive = match failure {
        Some((status, why, true)) if status == StatusCode::UNPROCESSABLE_ENTITY && unanswered > 0 => Some(why),
        Some((status, why, _)) => return failed(status, why, Some(console)),
        None => None,
    };
    log::info(
        "check",
        json!({
            "mod": short(&b.module), "ok": true, "check": if inconclusive.is_some() { "inconclusive" } else { "started" }, "reason": inconclusive,
            "unanswered": unanswered, "made": module.made().then(|| module.own.clone()), "ms": round(t0.elapsed().as_secs_f64() * 1e3),
        }),
    );
    let mut r = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/wasm")
        .header("x-module-sha256", &module.own)
        .header("x-wasm-runtime", &state.runtime)
        .header("x-made-from", &b.module)
        .header("x-wasm-check", if inconclusive.is_some() { "inconclusive" } else { "started" });
    if let Some(why) = &inconclusive {
        r = r.header("x-wasm-check-reason", header_text(why, CHECK_REASON_MAX));
    }
    r.body(full(module.wasm.clone())).unwrap()
}

/// `x-wasm-check-reason` is cut to this many characters.
const CHECK_REASON_MAX: usize = 300;

/// `s` as a header's value: printable ASCII only (anything else a `?`, any
/// run of white space one space), at most `max` characters, ending in
/// `...` when cut.
fn header_text(s: &str, max: usize) -> String {
    let mut out = String::with_capacity(s.len().min(max));
    for c in s.chars() {
        if c.is_whitespace() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
        } else if c.is_ascii_graphic() {
            out.push(c);
        } else {
            out.push('?');
        }
    }
    let out = out.trim_end().to_string();
    if out.len() <= max {
        return out;
    }
    format!("{}...", &out[..max.saturating_sub(3)])
}

// ---------------------------------------------------------------- the app's requests

fn query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (k == name).then(|| percent_decode(&v.replace('+', " ")))
    })
}
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn valid_op(op: &str) -> bool {
    !op.is_empty() && op.len() <= 128 && op.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

const HOP_BY_HOP: &[&str] = &["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length"];
const RUNNER_ONLY: &[&str] = &["x-usernode-pass", "x-usernode-op", "x-usernode-test", "x-usernode-resend"];

/// The test hook a request carries, when hooks are on (WASM_TEST_HOOKS=1)
/// and it is not the gate's resend (`x-usernode-resend`): the runner that
/// takes over a request after another died never kills itself too.
fn test_hook(headers: &hyper::HeaderMap, hooks: bool) -> Option<&str> {
    if !hooks || headers.contains_key("x-usernode-resend") {
        return None;
    }
    headers.get("x-usernode-test").and_then(|v| v.to_str().ok())
}

/// Whether a request's test hooks may run: hooks on (WASM_TEST_HOOKS=1), and
/// never on production's runners. The gate passes `x-usernode-test` through,
/// as twins' test runs send it, so any visitor of a switched app could send it.
fn hooks_on(hooks: bool, side: Side) -> bool {
    hooks && side == Side::Preview
}

/// The kill-after-commit hook: the runner exits once a write has committed.
fn kill_after_commit(headers: &hyper::HeaderMap, hooks: bool) -> bool {
    test_hook(headers, hooks) == Some("kill-after-commit")
}

/// The hooks an app's process answers (worker.rs): to end, or to try what its lockdown refuses.
const PROCESS_HOOKS: &[&str] = &["exit-process", "forbidden-open", "forbidden-read-runner", "forbidden-socket", "forbidden-ptrace"];

async fn app_request(state: Arc<State>, req: Request<hyper::body::Incoming>, peer: SocketAddr) -> Res {
    let t0 = Instant::now();
    let (pass, raw, side) = match pass_of(&state, &req, Scope::Req) {
        Ok(p) => p,
        Err(e) => {
            log::warn("request refused", json!({ "reason": e, "path": req.uri().path() }));
            return refuse(StatusCode::BAD_GATEWAY, &e);
        }
    };
    let module = match state.modules.get(&pass.module).await {
        Ok(m) => m,
        Err(e) => {
            log::warn("request refused", json!({ "app": pass.app, "ses": pass.ses, "reason": e.to_string() }));
            return refuse(StatusCode::BAD_GATEWAY, &e.to_string());
        }
    };
    let worker = match state.workers.for_tenant(&tenant_of(&pass)).await {
        Ok(w) => w,
        Err(r) => {
            // Its own reason: a busy app is not one whose process failed.
            log::warn("request refused", json!({ "app": pass.app, "ses": pass.ses, "reason": refusal(&r).1 }));
            return refused(r);
        }
    };
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    let url = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let headers = req.headers();

    // Who is asking: the token the app itself would read (?token= first, then the header).
    let token = query_param(&query, "token").filter(|t| !t.is_empty()).or_else(|| headers.get("x-usernode-token").and_then(|v| v.to_str().ok()).map(str::to_string));
    let claims = token.as_deref().and_then(|t| state.identity.check_request(t, pass.app));
    let user_id = claims.as_ref().and_then(|c| c.get("id")).cloned();
    let op = headers.get("x-usernode-op").and_then(|v| v.to_str().ok()).filter(|o| valid_op(o)).map(str::to_string);
    let hooks = hooks_on(state.cfg.test_hooks, side);
    let kill = kill_after_commit(headers, hooks);
    let process_hook = test_hook(headers, hooks).filter(|h| PROCESS_HOOKS.contains(h)).map(str::to_string);
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| peer.ip().to_string());
    let hs: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| !RUNNER_ONLY.contains(&k.as_str()))
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();
    let body = match body_of(req, MAX_REQUEST_BODY).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    worker.ensure(&module);

    // A warm instance of this app, or a fresh one (all busy, or WASM_WARM=0).
    let warm_id = take_warm(&state, &worker, &warm::Key::new(&pass.module, pass.app, &pass.db, &pass.env));

    let mut head = json!({ "m": method.as_str(), "u": url, "h": hs, "ip": ip, "env": app_env(&state, &pass, side), "warm": warm_id.is_some() });
    if let (Some(t), Some(c)) = (&token, &claims) {
        head["tok"] = Value::String(t.clone());
        head["claims"] = c.clone();
        head["alg"] = Value::String("RS256".into());
    }
    let mut calls = Box::new(calls::Calls::new(
        raw,
        pass.db.clone(),
        state.rid.fetch_add(1, Relaxed),
        op,
        state.data.clone(),
        state.fetcher.clone(),
        state.identity.clone(),
        module.files.clone(),
        t0 + state.cfg.request_timeout,
    ));
    calls.kill_after_commit = kill;
    // App state: this app database's as this module sees it, and who is
    // asking from the verified token alone. A setup run gets none.
    let space = state::Space { tenant: (pass.app, pass.db.clone()), module: Arc::from(pass.module.as_str()) };
    state.store.touch(&space, Instant::now());
    let user = user_id.as_ref().filter(|v| !v.is_null()).map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()));
    calls.state = Some(calls::StateCtx { store: state.store.clone(), space, user });
    let log_base = json!({
        "app": pass.app, "ses": pass.ses, "mod": short(&pass.module), "m": method.as_str(), "path": path, "user": user_id, "worker": worker.seq,
    });
    let id = state.runs.fetch_add(1, Relaxed) + 1;
    let run = json!({ "mod": module.sha, "cpu_ms": state.cfg.cpu_limit.as_millis() as u64, "memory": state.cfg.memory_bytes, "warm": warm_id, "test": process_hook });
    let (reply_rx, done_rx) = worker.start(id, &run, &request_frame(&head, &body), Some(calls), module.files.clone());

    let r = match tokio::time::timeout(state.cfg.request_timeout, reply_rx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => {
            // The run ended without an answer: say why.
            let done = match tokio::time::timeout(Duration::from_secs(5), done_rx).await {
                Ok(Ok(d)) => Some(d),
                _ => None,
            };
            let why = done.as_ref().and_then(|d| d.ended.error.clone()).unwrap_or_else(|| "the app finished without answering".into());
            if let Some(d) = &done {
                state.requests.record(log_base, t0.elapsed().as_secs_f64() * 1e3, None, d, warm_id);
            }
            finish_warm(&state, warm_id, done.as_ref());
            return refuse(StatusCode::INTERNAL_SERVER_ERROR, &why);
        }
        Err(_) => {
            worker.cancel(id);
            if let Some(id) = warm_id {
                if let Some(gone) = state.warm.remove(id) {
                    gone.retire();
                }
            }
            log::warn("request timed out", json!({ "app": pass.app, "ses": pass.ses, "path": path, "worker": worker.seq }));
            return refuse(StatusCode::GATEWAY_TIMEOUT, "the app did not answer in time");
        }
    };
    // The run goes on after its answer (work after the response): its end is logged then.
    {
        let state = state.clone();
        let worker = worker.clone();
        let status = r.status;
        tokio::spawn(async move {
            let done = match tokio::time::timeout(state.cfg.request_timeout, done_rx).await {
                Ok(Ok(d)) => Some(d),
                Ok(Err(_)) => None,
                Err(_) => {
                    worker.cancel(id);
                    None
                }
            };
            if let Some(d) = &done {
                state.requests.record(log_base, t0.elapsed().as_secs_f64() * 1e3, Some(status), d, warm_id);
            }
            finish_warm(&state, warm_id, done.as_ref());
        });
    }
    let status = StatusCode::from_u16(r.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut res = Response::builder().status(status);
    for (k, v) in &r.headers {
        let lk = k.to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lk.as_str()) {
            continue;
        }
        if let (Ok(n), Ok(v)) = (HeaderName::from_bytes(lk.as_bytes()), HeaderValue::from_str(v)) {
            res = res.header(n, v);
        }
    }
    // Live updates (streams.rs): a write announces itself to the app
    // database's open streams, and an event stream is kept open.
    let db = (pass.app, pass.db.clone());
    // Any answered write clears the app's `cached` entries made with onWrite 'clear' (state.rs).
    if state::is_write(method.as_str(), r.status) {
        state.store.written(&db);
    }
    if streams::is_announced_write(&method, &path, r.status) {
        state.streams.changed(&db);
    }
    if streams::is_event_stream(&method, r.status, &r.headers) {
        if let Some(body) = state.streams.open(db, r.body.clone()) {
            return res.body(body).unwrap_or_else(|_| refuse(StatusCode::INTERNAL_SERVER_ERROR, "the app's answer was not valid HTTP"));
        }
    }
    let body = if method == Method::HEAD || status == StatusCode::NO_CONTENT || status == StatusCode::NOT_MODIFIED { Bytes::new() } else { r.body };
    res.body(full(body)).unwrap_or_else(|_| refuse(StatusCode::INTERNAL_SERVER_ERROR, "the app's answer was not valid HTTP"))
}

/// A warm instance for a run of `key` in `worker`: one that is free, or a
/// new one. None: the run gets a fresh instance.
fn take_warm(state: &State, worker: &Arc<workers::Worker>, key: &warm::Key) -> Option<u64> {
    if state.cfg.warm == 0 {
        return None;
    }
    match state.warm.take(key, Instant::now()) {
        warm::Take::Warm(id, h) if Arc::ptr_eq(&h.worker, worker) && !h.worker.is_gone() => Some(id),
        warm::Take::Warm(id, h) => {
            // Its process is gone: this run is fresh.
            state.warm.remove(id);
            h.retire();
            None
        }
        warm::Take::New(id, evicted) => {
            for h in evicted {
                h.retire();
            }
            state.warm.attach(id, WarmHandle { worker: worker.clone(), inst: id });
            Some(id)
        }
        warm::Take::Fresh => None,
    }
}

/// A warm request is over: its instance is free again if it is sound and
/// under its line (it is never collected, only let go), else let go; and
/// the least recently used go while the warm instances are over budget.
fn finish_warm(state: &State, warm_id: Option<u64>, done: Option<&workers::Done>) {
    let Some(id) = warm_id else { return };
    let sound = done.is_some_and(|d| d.ended.error.is_none() && !d.ended.discard && d.ended.memory < state.cfg.warm_memory_bytes);
    let memory = done.map_or(0, |d| d.ended.memory);
    for gone in state.warm.give_back(id, sound, memory, Instant::now()) {
        gone.retire();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stylesheet_header_is_one_clean_line() {
        use stylesheet::Outcome;
        assert_eq!(stylesheet_header(&Outcome::Sent), "sent");
        assert_eq!(stylesheet_header(&Outcome::Built { bytes: 10, ms: 1.0 }), "built");
        let h = stylesheet_header(&Outcome::Failed(format!("tailwind.config.js did not bundle:\n  \u{2715} {}", "x".repeat(400))));
        let h = h.to_str().unwrap();
        assert!(h.starts_with("failed; tailwind.config.js did not bundle: x"), "{h}");
        assert_eq!(h.len(), "failed; ".len() + 300);
        assert_eq!(stylesheet_header(&Outcome::None("no build script".into())), "none; no build script");
    }

    #[test]
    fn test_hooks_never_on_a_resend() {
        let mut h = hyper::HeaderMap::new();
        h.insert("x-usernode-test", "kill-after-commit".parse().unwrap());
        assert!(kill_after_commit(&h, true));
        assert!(!kill_after_commit(&h, false), "only with WASM_TEST_HOOKS=1");
        h.insert("x-usernode-resend", "1".parse().unwrap());
        assert!(!kill_after_commit(&h, true), "never on the gate's resend");
        let mut other = hyper::HeaderMap::new();
        other.insert("x-usernode-test", "something-else".parse().unwrap());
        assert!(!kill_after_commit(&other, true));
        assert!(RUNNER_ONLY.contains(&"x-usernode-resend"), "the app never sees it");
        let mut p = hyper::HeaderMap::new();
        p.insert("x-usernode-test", "forbidden-open".parse().unwrap());
        assert_eq!(test_hook(&p, true), Some("forbidden-open"));
        assert_eq!(test_hook(&p, false), None);
        // Never on a production pass, even with WASM_TEST_HOOKS=1: any
        // visitor of a switched app could send the header.
        assert!(hooks_on(true, Side::Preview));
        assert!(!hooks_on(true, Side::Production));
        assert!(!hooks_on(false, Side::Preview));
        assert_eq!(test_hook(&p, hooks_on(true, Side::Production)), None);
        assert!(!kill_after_commit(&h_kill(), hooks_on(true, Side::Production)));
    }

    fn h_kill() -> hyper::HeaderMap {
        let mut h = hyper::HeaderMap::new();
        h.insert("x-usernode-test", "kill-after-commit".parse().unwrap());
        h
    }

    #[test]
    fn a_reason_fits_a_header() {
        let t = header_text("TypeError: cannot read\n    at <anonymous> (function.mjs:1:2)\té", 300);
        assert_eq!(t, "TypeError: cannot read at <anonymous> (function.mjs:1:2) ?");
        assert!(HeaderValue::from_str(&t).is_ok());
        let long = header_text(&"x".repeat(1000), 300);
        assert_eq!(long.len(), 300);
        assert!(long.ends_with("..."));
        assert_eq!(header_text("short", 300), "short");
    }

    #[test]
    fn stylesheet_lengths() {
        let mut h = hyper::HeaderMap::new();
        assert_eq!(stylesheet_length(&h), Ok(None));
        h.insert("x-wasm-stylesheet-length", "15389".parse().unwrap());
        assert_eq!(stylesheet_length(&h), Ok(Some(15389)));
        for bad in ["0", "-1", "abc", "2097153"] {
            h.insert("x-wasm-stylesheet-length", bad.parse().unwrap());
            assert!(stylesheet_length(&h).is_err(), "{bad}");
        }
        h.insert("x-wasm-stylesheet-length", "2097152".parse().unwrap());
        assert_eq!(stylesheet_length(&h), Ok(Some(2 << 20)));
    }

    /// A runner takes only its own side's passes, and each side's passes
    /// name only their own kind of database.
    #[test]
    fn passes_by_side() {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        use wasm_common::pass::{generate, sign};
        let (preview_pk8, preview_pub) = generate().unwrap();
        let (prod_pk8, prod_pub) = generate().unwrap();
        let (other_pk8, _) = generate().unwrap();
        let previews = PassKey::from_base64(&STANDARD.encode(&preview_pub)).unwrap();
        let prod = PassKey::from_base64(&STANDARD.encode(&prod_pub)).unwrap();
        let now = 1_800_000_000;
        let pass = |db: &str| Pass { v: 1, app: 7, ses: 0, module: "a".repeat(64), db: db.into(), user: None, username: None, role: None, decl: None, scope: Scope::Req, exp: now + 60, env: None, ..Default::default() };
        let twin = "app_grocery_staging_s1_abcdef_w";

        let p = check_pass(&previews, Side::Preview, &sign(&preview_pk8, &pass(twin)).unwrap(), now).unwrap();
        assert_eq!(p.db, twin);
        let p = check_pass(&prod, Side::Production, &sign(&prod_pk8, &pass("app_grocery")).unwrap(), now).unwrap();
        assert_eq!(p.db, "app_grocery");

        // The other side's passes do not check: a previews' runner has no
        // production key, and production's runner no previews' key.
        assert_eq!(check_pass(&previews, Side::Preview, &sign(&prod_pk8, &pass("app_grocery")).unwrap(), now), Err("bad pass signature".into()));
        assert_eq!(check_pass(&prod, Side::Production, &sign(&preview_pk8, &pass(twin)).unwrap(), now), Err("bad pass signature".into()));
        // A pass of the right key naming the other kind of database.
        let e = check_pass(&previews, Side::Preview, &sign(&preview_pk8, &pass("app_grocery")).unwrap(), now).unwrap_err();
        assert!(e.contains("a preview pass names a twin database"), "{e}");
        let e = check_pass(&prod, Side::Production, &sign(&prod_pk8, &pass(twin)).unwrap(), now).unwrap_err();
        assert!(e.contains("a production pass names"), "{e}");
        // Any other key: refused by both.
        assert_eq!(check_pass(&prod, Side::Production, &sign(&other_pk8, &pass("app_grocery")).unwrap(), now), Err("bad pass signature".into()));
        // An expired production pass says so.
        let mut old = pass("app_grocery");
        old.exp = now - 1;
        assert_eq!(check_pass(&prod, Side::Production, &sign(&prod_pk8, &old).unwrap(), now), Err("pass expired".into()));
    }

    #[test]
    fn query_and_ops() {
        assert_eq!(query_param("a=1&token=x%2By&b=2", "token").as_deref(), Some("x+y"));
        assert_eq!(query_param("token=a+b", "token").as_deref(), Some("a b"));
        assert_eq!(query_param("a=1", "token"), None);
        assert_eq!(percent_decode("%zz%41"), "%zzA");
        assert!(valid_op("op_123-abc.def:1"));
        assert!(!valid_op(""));
        assert!(!valid_op("a b"));
        assert!(!valid_op(&"x".repeat(129)));
    }
}
