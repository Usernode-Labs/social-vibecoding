//! The runner's configuration, all from the environment.

use anyhow::{bail, Context, Result};
use std::path::PathBuf;
use std::time::Duration;

/// Which pool a runner is in, and so whose passes it takes and which data
/// service its database calls go to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// Twins of proposals: `WASM_PASS_PUBKEY` and `WASM_DATA_ADDR`.
    Preview,
    /// Switched apps: `WASM_PROD_PASS_PUBKEY` and `WASM_PROD_DATA_ADDR`.
    Production,
}

pub struct Config {
    pub port: u16,
    /// The address it listens on: every one, or the machine's own (the CLI's dev host).
    pub bind: String,
    /// Whose passes this runner serves (README.md, "Production"): the
    /// previews' pool or production's, never both. It holds that side's
    /// pass key and data service address and no other.
    pub side: Side,
    pub pass_pubkey: String,
    pub runner_token: String,
    /// Where modules are fetched by hash (`GET {url}/<sha256>`); None: only modules built here.
    pub module_url: Option<String>,
    pub data_addr: String,
    /// The data service's watch port (dsvc/src/watch.rs), which rooms listen to.
    pub data_watch_port: u16,
    pub jwt_public_key: Option<String>,
    pub guest_jwt_public_key: Option<String>,
    pub workers: usize,
    pub epoch: Duration,
    pub test_hooks: bool,
    /// An app's own tests (src/framework2/dev-host): rooms tick when a test moves
    /// the clock and stop dead when it says so. Set by nothing else.
    pub rooms_by_hand: bool,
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
    /// The engine with Intl (README: "Intl").
    pub plugin_intl: PathBuf,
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
    /// The platform's in-network base URL, whose addresses for apps an app
    /// may call (fetch.rs `PLATFORM_APP_PATHS`): production's runners only.
    pub platform_url: Option<String>,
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
    /// WASM_TEST_TWO_INSTANCES=1, a test setting for the side-by-side checker:
    /// an app gets a second warm instance before its first is used again, so
    /// requests one at a time alternate between two, and a value one request
    /// left in a module variable for the next shows as a different answer.
    /// Only with WASM_TEST_HOOKS=1, and never on production's runners.
    pub warm_two_instances: bool,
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
    /// App state (state.rs): bytes and keys one app database may hold, the
    /// bytes of the whole runner (by default an eighth of its memory limit),
    /// and the quiet spell after which an app database's `'clear'` entries go
    /// (the gate passes over a failed runner for 30 s).
    pub state_app_bytes: usize,
    pub state_app_keys: usize,
    pub state_budget_bytes: usize,
    pub state_idle_clear: Duration,
    /// The platform a function call's declarations are read from
    /// (`GET {url}/internal/declarations/<sha256>`, as modules are). None: no
    /// function is served.
    pub declarations_url: Option<String>,
    /// Whether a function's failure says why to whoever called it: a preview's
    /// does, production's only in its author's own dev host (WASM_ERROR_DETAILS=1).
    pub error_details: bool,
}

/// `PLATFORM_INTERNAL_URL`, else the platform `WASM_MODULE_URL` names
/// (`<platform>/internal/wasm/modules`), so the runners need no new setting.
fn declarations_base(platform: Option<String>, modules: Option<String>) -> Option<String> {
    platform.or_else(|| modules.and_then(|u| u.trim_end_matches('/').strip_suffix("/internal/wasm/modules").map(str::to_string)))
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

type Pair = (Option<String>, Option<String>);

/// The runner's side from the two pairs of settings: exactly one pair, whole.
/// A runner with both would hold the production key beside previews'
/// modules, which is what production's own pool is for (README.md,
/// "Production").
fn side_of(previews: Pair, production: Pair) -> Result<(Side, String, String)> {
    let some = |p: &Pair| p.0.is_some() || p.1.is_some();
    match (some(&previews), some(&production)) {
        (true, true) => bail!("a runner serves previews or production, never both: set WASM_PASS_PUBKEY and WASM_DATA_ADDR, or WASM_PROD_PASS_PUBKEY and WASM_PROD_DATA_ADDR"),
        (false, false) => bail!("WASM_PASS_PUBKEY is not set (or WASM_PROD_PASS_PUBKEY, for production's runners)"),
        (true, false) => match previews {
            (Some(k), Some(a)) => Ok((Side::Preview, k, a)),
            (None, _) => bail!("WASM_PASS_PUBKEY is not set"),
            (_, None) => bail!("WASM_DATA_ADDR is not set"),
        },
        (false, true) => match production {
            (Some(k), Some(a)) => Ok((Side::Production, k, a)),
            (None, _) => bail!("WASM_PROD_PASS_PUBKEY is not set"),
            (_, None) => bail!("WASM_PROD_DATA_ADDR is not set"),
        },
    }
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let epoch_ms: u64 = num("EPOCH_MS", 10)?;
        if epoch_ms == 0 {
            bail!("EPOCH_MS must be at least 1");
        }
        let (side, pass_pubkey, data_addr) = side_of(
            (var("WASM_PASS_PUBKEY"), var("WASM_DATA_ADDR")),
            (var("WASM_PROD_PASS_PUBKEY"), var("WASM_PROD_DATA_ADDR")),
        )?;
        Ok(Config {
            port: num("PORT", 3000)?,
            bind: var("WASM_BIND_ADDR").unwrap_or_else(|| "0.0.0.0".into()),
            side,
            pass_pubkey,
            runner_token: var("WASM_RUNNER_TOKEN").context("WASM_RUNNER_TOKEN is not set")?,
            module_url: var("WASM_MODULE_URL").map(|u| u.trim_end_matches('/').to_string()),
            data_addr,
            data_watch_port: num("WASM_DATA_WATCH_PORT", 3001)?,
            jwt_public_key: pem("USERNODE_JWT_PUBLIC_KEY"),
            guest_jwt_public_key: pem("USERNODE_GUEST_JWT_PUBLIC_KEY"),
            workers: num("WORKERS", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2))?.max(1),
            epoch: Duration::from_millis(epoch_ms),
            test_hooks: var("WASM_TEST_HOOKS").as_deref() == Some("1"),
            rooms_by_hand: var("WASM_ROOMS_BY_HAND").as_deref() == Some("1"),
            cpu_limit: Duration::from_millis(num("WASM_CPU_MS", 2_000)?),
            setup_cpu_limit: Duration::from_millis(num("WASM_SETUP_CPU_MS", 60_000)?),
            // Wall clock, which only waiting uses (CPU has its own limit above): as
            // long as a request on Node may wait, so an app's long call (an AI answer
            // of thousands of words) finishes here too. The ingress ends a request
            // after 300 s with nothing sent; this answers first. The gate
            // (scripts/app-gate.js WASM_ANSWER_MS) and the pass's life
            // (services/wasm-*.js PASS_TTL_S) are longer still.
            request_timeout: Duration::from_millis(num("WASM_REQUEST_TIMEOUT_MS", 280_000)?),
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
            plugin_intl: var("WASM_PLUGIN_INTL").unwrap_or_else(|| "/opt/wasm/plugin-intl.wasm".into()).into(),
            esbuild: var("WASM_ESBUILD").unwrap_or_else(|| "/usr/local/bin/esbuild".into()).into(),
            build_dir: var("WASM_BUILD_DIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir),
            build_concurrency: num("WASM_BUILD_CONCURRENCY", 2)?.max(1),
            build_timeout: Duration::from_millis(num("WASM_BUILD_TIMEOUT_MS", 120_000)?),
            stylesheet: var("WASM_STYLESHEET").filter(|p| !p.is_empty()).map(PathBuf::from),
            stylesheet_cpu_limit: Duration::from_millis(num("WASM_STYLESHEET_CPU_MS", 30_000)?),
            fetch_allow_private: var("WASM_FETCH_ALLOW_PRIVATE").as_deref() == Some("1"),
            platform_url: match (side, var("WASM_PLATFORM_URL")) {
                // A preview runs unreviewed code, which gets no token and no path to the platform.
                (Side::Preview, Some(_)) => bail!("WASM_PLATFORM_URL is for production's runners only"),
                (_, url) => url,
            },
            fetch_timeout: Duration::from_millis(num("WASM_FETCH_TIMEOUT_MS", 280_000)?),
            fetch_extra_ca: var("WASM_FETCH_EXTRA_CA").map(PathBuf::from),
            app_env: var("WASM_APP_ENV").unwrap_or_else(|| "staging".into()),
            warm: num("WASM_WARM", 200)?,
            warm_idle: Duration::from_millis(num("WASM_WARM_IDLE_MS", 60_000)?),
            warm_max: num("WASM_WARM_MAX", 200)?,
            warm_per_module: num("WASM_WARM_PER_MODULE", 4)?,
            warm_two_instances: var("WASM_TEST_TWO_INSTANCES").as_deref() == Some("1")
                && var("WASM_TEST_HOOKS").as_deref() == Some("1")
                && side == Side::Preview,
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
            state_app_bytes: num::<usize>("WASM_STATE_APP_MB", 4)?.max(1) << 20,
            state_app_keys: num("WASM_STATE_APP_KEYS", 10_000)?,
            state_budget_bytes: match var("WASM_STATE_BUDGET_MB") {
                Some(_) => num::<usize>("WASM_STATE_BUDGET_MB", 256)? << 20,
                None => crate::state::default_budget(),
            },
            state_idle_clear: Duration::from_millis(num("WASM_STATE_IDLE_CLEAR_MS", 30_000)?),
            declarations_url: declarations_base(var("PLATFORM_INTERNAL_URL"), var("WASM_MODULE_URL")),
            error_details: side == Side::Preview || var("WASM_ERROR_DETAILS").as_deref() == Some("1"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(k: Option<&str>, a: Option<&str>) -> Pair {
        (k.map(str::to_string), a.map(str::to_string))
    }

    #[test]
    fn a_runner_serves_one_side() {
        let none = pair(None, None);
        let (side, k, a) = side_of(pair(Some("pk"), Some("data:3000")), none.clone()).unwrap();
        assert_eq!((side, k.as_str(), a.as_str()), (Side::Preview, "pk", "data:3000"));
        let (side, k, a) = side_of(none.clone(), pair(Some("prod"), Some("prod-data:3000"))).unwrap();
        assert_eq!((side, k.as_str(), a.as_str()), (Side::Production, "prod", "prod-data:3000"));
        // Never both, even one setting of the other side.
        let e = side_of(pair(Some("pk"), Some("data:3000")), pair(Some("prod"), None)).unwrap_err().to_string();
        assert!(e.contains("never both"), "{e}");
        let e = side_of(pair(None, Some("data:3000")), pair(Some("prod"), Some("prod-data:3000"))).unwrap_err().to_string();
        assert!(e.contains("never both"), "{e}");
        // A side's pair is whole.
        assert!(side_of(pair(Some("pk"), None), none.clone()).unwrap_err().to_string().contains("WASM_DATA_ADDR"));
        assert!(side_of(none.clone(), pair(None, Some("prod-data:3000"))).unwrap_err().to_string().contains("WASM_PROD_PASS_PUBKEY"));
        assert!(side_of(none.clone(), none).is_err());
    }

    #[test]
    fn declarations_come_from_where_modules_do() {
        let s = |v: &str| Some(v.to_string());
        assert_eq!(declarations_base(s("http://p:3000"), s("http://other/internal/wasm/modules")), s("http://p:3000"));
        assert_eq!(declarations_base(None, s("http://p.social:3000/internal/wasm/modules/")), s("http://p.social:3000"));
        assert_eq!(declarations_base(None, s("http://p/modules")), None);
    }
}
