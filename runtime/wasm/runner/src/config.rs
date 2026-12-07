//! The runner's configuration, all from the environment.

use anyhow::{bail, Context, Result};
use std::path::PathBuf;
use std::time::Duration;

pub struct Config {
    pub port: u16,
    pub pass_pubkey: String,
    pub runner_token: String,
    /// Where modules are fetched by hash (`GET {url}/<sha256>`); None: only modules built here.
    pub module_url: Option<String>,
    pub data_addr: String,
    /// Production (README.md, "Production"): passes signed with the
    /// production key, which only the production data service at
    /// `prod_data_addr` serves. Both or neither: None, this runner refuses
    /// production passes (they do not check against the previews' key).
    pub prod_pass_pubkey: Option<String>,
    pub prod_data_addr: Option<String>,
    pub jwt_public_key: Option<String>,
    pub guest_jwt_public_key: Option<String>,
    pub workers: usize,
    pub epoch: Duration,
    pub test_hooks: bool,
    /// Running time a request may use (Wasm executing, not waiting on I/O).
    pub cpu_limit: Duration,
    pub setup_cpu_limit: Duration,
    /// Wall-clock limit for a request, and for a setup run.
    pub request_timeout: Duration,
    pub setup_timeout: Duration,
    pub memory_bytes: usize,
    pub module_cache_bytes: usize,
    /// App processes at once (one per active app database).
    pub apps_max: usize,
    /// An app's process idle this long is let go.
    pub app_idle: Duration,
    /// Processes started ahead of any app's first request.
    pub spares: usize,
    /// Requests of one app in this runner at once; more are refused (503).
    pub app_max_requests: usize,
    /// CPU a request uses before it moves to its process's slow lane.
    pub slow_after: Duration,
    /// The part of one CPU an app may use over ten seconds before its new
    /// requests start in the slow lane (0: no limit).
    pub app_cpu_share: f64,
    /// A refused system call in an app's process names itself (developing only).
    pub seccomp_trap: bool,
    /// CPUs the runner and its app processes keep to: None for as many as the
    /// container's quota covers, Some(0) for no limit (cpus.rs).
    pub cpus: Option<usize>,
    /// The runner's log lines are written in batches this often (0: each at once).
    pub log_every: Duration,
    /// A line for every request, or only for those worth reading (requests.rs).
    pub log_requests: crate::requests::Mode,
    pub log_slow_ms: f64,
    pub log_summary: Duration,
    pub guest_dir: PathBuf,
    pub plugin: PathBuf,
    pub javy: PathBuf,
    pub esbuild: PathBuf,
    pub build_dir: PathBuf,
    pub build_concurrency: usize,
    pub build_timeout: Duration,
    /// The stylesheet guest (stylesheet.rs): a build sent without a
    /// stylesheet has it made with this. None: such a build has none.
    pub stylesheet: Option<PathBuf>,
    /// Running time the stylesheet guest may use for one stylesheet.
    pub stylesheet_cpu_limit: Duration,
    pub fetch_allow_private: bool,
    pub fetch_timeout: Duration,
    /// A PEM bundle an app's outside calls trust besides the usual roots (tests only).
    pub fetch_extra_ca: Option<PathBuf>,
    /// USERNODE_ENV as the app sees it.
    pub app_env: String,
    /// Warm instances, the default (0: a fresh instance per request): each
    /// recycled after this many requests.
    pub warm: u32,
    pub warm_idle: Duration,
    pub warm_max: usize,
    pub warm_per_module: usize,
    /// A warm instance whose memory has grown past this is let go after its
    /// request (the plugin's QuickJS collects no cycles, so a heap only grows).
    pub warm_memory_bytes: usize,
    /// The memory all warm instances may hold together (warm.rs).
    pub warm_budget_bytes: usize,
    /// Live updates (streams.rs): event streams kept open, at most this many
    /// on the runner and for one app database, a heartbeat every
    /// `stream_heartbeat`, each closed after `stream_max_age`.
    pub streams_max: usize,
    pub streams_per_app: usize,
    pub stream_heartbeat: Duration,
    pub stream_max_age: Duration,
}

fn var(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}
fn num<T: std::str::FromStr>(k: &str, d: T) -> Result<T> {
    match var(k) {
        None => Ok(d),
        Some(v) => v.parse().ok().with_context(|| format!("{k} must be a number, got {v:?}")),
    }
}
/// A PEM from the environment, with `\n` written as two characters accepted too.
fn pem(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.replace("\\n", "\n")).filter(|v| v.contains("-----BEGIN"))
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let epoch_ms: u64 = num("EPOCH_MS", 10)?;
        if epoch_ms == 0 {
            bail!("EPOCH_MS must be at least 1");
        }
        if var("WASM_PROD_PASS_PUBKEY").is_some() != var("WASM_PROD_DATA_ADDR").is_some() {
            bail!("WASM_PROD_PASS_PUBKEY and WASM_PROD_DATA_ADDR are set together, or neither");
        }
        Ok(Config {
            port: num("PORT", 3000)?,
            pass_pubkey: var("WASM_PASS_PUBKEY").context("WASM_PASS_PUBKEY is not set")?,
            runner_token: var("WASM_RUNNER_TOKEN").context("WASM_RUNNER_TOKEN is not set")?,
            module_url: var("WASM_MODULE_URL").map(|u| u.trim_end_matches('/').to_string()),
            data_addr: var("WASM_DATA_ADDR").context("WASM_DATA_ADDR is not set")?,
            prod_pass_pubkey: var("WASM_PROD_PASS_PUBKEY"),
            prod_data_addr: var("WASM_PROD_DATA_ADDR"),
            jwt_public_key: pem("USERNODE_JWT_PUBLIC_KEY"),
            guest_jwt_public_key: pem("USERNODE_GUEST_JWT_PUBLIC_KEY"),
            workers: num("WORKERS", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2))?.max(1),
            epoch: Duration::from_millis(epoch_ms),
            test_hooks: var("WASM_TEST_HOOKS").as_deref() == Some("1"),
            cpu_limit: Duration::from_millis(num("WASM_CPU_MS", 2_000)?),
            setup_cpu_limit: Duration::from_millis(num("WASM_SETUP_CPU_MS", 60_000)?),
            request_timeout: Duration::from_millis(num("WASM_REQUEST_TIMEOUT_MS", 30_000)?),
            setup_timeout: Duration::from_millis(num("WASM_SETUP_TIMEOUT_MS", 240_000)?),
            memory_bytes: num::<usize>("WASM_MEMORY_MB", 64)? << 20,
            module_cache_bytes: num::<usize>("WASM_MODULE_CACHE_MB", 512)? << 20,
            apps_max: num("WASM_APPS_MAX", 200)?.max(1),
            app_idle: Duration::from_millis(num("WASM_APP_IDLE_MS", 60_000)?),
            spares: num("WASM_SPARES", 2)?,
            app_max_requests: num("WASM_APP_MAX_REQUESTS", 32)?.max(1),
            slow_after: Duration::from_millis(num("WASM_SLOW_AFTER_MS", 10)?),
            app_cpu_share: num("WASM_APP_CPU_SHARE", 0.5)?,
            seccomp_trap: var("WASM_SECCOMP_TRAP").as_deref() == Some("1"),
            log_every: Duration::from_millis(num("WASM_LOG_BATCH_MS", 100)?),
            log_requests: match var("WASM_LOG_REQUESTS").as_deref() {
                None | Some("notable") => crate::requests::Mode::Notable,
                Some("all") => crate::requests::Mode::All,
                Some(other) => bail!("WASM_LOG_REQUESTS must be notable or all, got {other:?}"),
            },
            log_slow_ms: num("WASM_LOG_SLOW_MS", 1000.0)?,
            log_summary: Duration::from_secs(num("WASM_LOG_SUMMARY_S", 60u64)?.max(1)),
            cpus: match var("WASM_CPUS") {
                Some(_) => Some(num("WASM_CPUS", 0usize)?),
                None => None,
            },
            guest_dir: var("WASM_GUEST_DIR").unwrap_or_else(|| "/opt/wasm/guest".into()).into(),
            plugin: var("WASM_PLUGIN").unwrap_or_else(|| "/opt/wasm/plugin.wasm".into()).into(),
            javy: var("WASM_JAVY").unwrap_or_else(|| "/usr/local/bin/javy".into()).into(),
            esbuild: var("WASM_ESBUILD").unwrap_or_else(|| "/usr/local/bin/esbuild".into()).into(),
            build_dir: var("WASM_BUILD_DIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir),
            build_concurrency: num("WASM_BUILD_CONCURRENCY", 2)?.max(1),
            build_timeout: Duration::from_millis(num("WASM_BUILD_TIMEOUT_MS", 120_000)?),
            stylesheet: var("WASM_STYLESHEET").filter(|p| !p.is_empty()).map(PathBuf::from),
            stylesheet_cpu_limit: Duration::from_millis(num("WASM_STYLESHEET_CPU_MS", 30_000)?),
            fetch_allow_private: var("WASM_FETCH_ALLOW_PRIVATE").as_deref() == Some("1"),
            fetch_timeout: Duration::from_millis(num("WASM_FETCH_TIMEOUT_MS", 30_000)?),
            fetch_extra_ca: var("WASM_FETCH_EXTRA_CA").map(PathBuf::from),
            app_env: var("WASM_APP_ENV").unwrap_or_else(|| "staging".into()),
            warm: num("WASM_WARM", 200)?,
            warm_idle: Duration::from_millis(num("WASM_WARM_IDLE_MS", 60_000)?),
            warm_max: num("WASM_WARM_MAX", 200)?,
            warm_per_module: num("WASM_WARM_PER_MODULE", 4)?,
            warm_memory_bytes: match var("WASM_WARM_MEMORY_MB") {
                Some(_) => num::<usize>("WASM_WARM_MEMORY_MB", 32)? << 20,
                None => (num::<usize>("WASM_MEMORY_MB", 64)? << 20) / 2,
            },
            warm_budget_bytes: match var("WASM_WARM_BUDGET_MB") {
                Some(_) => num::<usize>("WASM_WARM_BUDGET_MB", 512)? << 20,
                None => crate::warm::default_budget(),
            },
            streams_max: num("WASM_STREAMS_MAX", 2000)?,
            streams_per_app: num("WASM_STREAMS_PER_APP", 200)?,
            stream_heartbeat: Duration::from_secs(num("WASM_STREAM_HEARTBEAT_S", 15)?.max(1)),
            stream_max_age: Duration::from_secs(num("WASM_STREAM_MAX_S", 1800)?.max(1)),
        })
    }
}
