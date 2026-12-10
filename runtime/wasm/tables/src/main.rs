//! The table service's binary. See lib.rs for what it does and its env,
//! and ../../README.md for the runtime it is part of.

use anyhow::{Context, Result};
use wasm_common::pass::PassKey;
use wasm_tables::{live, Config};

fn env_or<T: std::str::FromStr>(k: &str, d: T) -> T {
    std::env::var(k).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(d)
}

fn required(k: &str) -> Result<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty()).with_context(|| format!("{k} is not set"))
}

fn main() -> Result<()> {
    let workers = env_or("WORKERS", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2));
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(workers.max(1)).enable_all().build()?;
    rt.block_on(async {
        let dsvc_urls = wasm_tables::data::parse_urls(&required("DSVC_URLS")?);
        anyhow::ensure!(!dsvc_urls.is_empty(), "DSVC_URLS names no replica");
        let defaults = live::Config::default();
        let cfg = Config {
            pass_key: PassKey::from_base64(&required("WASM_PASS_PUBKEY")?)?,
            dsvc_urls,
            watch_port: env_or("DSVC_WATCH_PORT", 3001u16),
            platform_url: required("PLATFORM_INTERNAL_URL")?,
            platform_token: Some(required("WASM_RUNNER_TOKEN")?),
            live: live::Config { max: env_or("LIVE_MAX", defaults.max).max(1), per_app: env_or("LIVE_PER_APP", defaults.per_app).max(1), ..defaults },
        };
        let port: u16 = env_or("PORT", 3000u16);
        let host = env_or("WASM_BIND_ADDR", String::from("0.0.0.0"));
        let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await.with_context(|| format!("listening on {port}"))?;
        wasm_tables::serve(cfg, listener).await
    })
}
