//! The table service (B1, build contract section 6): a new-framework app's
//! tables over HTTP, served through the data service with no app code, and
//! the app's live-update streams (B7).
//!
//! It holds no database secret and no login: it is a client of the data
//! service, as a runner is, and each statement it sends runs there as the
//! database's `<db>_tbl` under the row policies, with the person and role
//! taken from the pass (B3). What a mistake here can do is send a wrong
//! statement for a database whose pass it holds; the policies still apply.
//!
//! Env: `PORT` (3000), `WASM_PASS_PUBKEY` (the side's pass key, as the
//! runners'), `DSVC_URLS` (the data service's replicas), `DSVC_WATCH_PORT`
//! (3001), `PLATFORM_INTERNAL_URL` (where the declarations are read),
//! `WASM_RUNNER_TOKEN` (the runners' token: the declarations sit behind the
//! module fetch's guard, src/routes/wasm-internal.js; visitors' stand-ins are
//! keyed by it too, visitors.rs), `LIVE_MAX` (10000),
//! `LIVE_PER_APP` (2000), `WORKERS` (threads).

// An error answer is built once per failed request and returned at once;
// boxing it would buy nothing measurable.
#![allow(clippy::result_large_err)]

pub mod call;
pub mod data;
pub mod decl;
pub mod fetch;
pub mod http;
pub mod live;
pub mod query;
pub mod reply;
pub mod room;
pub mod sql;
pub mod values;
pub mod visitors;

use anyhow::Result;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use wasm_common::log;
use wasm_common::pass::PassKey;

pub struct Config {
    pub pass_key: PassKey,
    pub dsvc_urls: Vec<String>,
    pub watch_port: u16,
    pub platform_url: String,
    pub platform_token: Option<String>,
    pub live: live::Config,
}

/// Serves on `listener` until the process ends; the watch connections run beside it.
pub async fn serve(cfg: Config, listener: tokio::net::TcpListener) -> Result<()> {
    let live = live::Live::new(cfg.live.clone());
    let visitors = visitors::Maker::new(cfg.platform_token.as_deref());
    let state = Arc::new(http::State::new(
        cfg.pass_key,
        fetch::DeclStore::new(&cfg.platform_url, cfg.platform_token),
        data::DataClient::new(cfg.dsvc_urls.clone()),
        live.clone(),
        visitors,
    ));
    tokio::spawn(live.watch(cfg.dsvc_urls.clone(), cfg.watch_port));
    log::info(
        "table service listening",
        json!({ "addr": listener.local_addr()?.to_string(), "dsvc": cfg.dsvc_urls, "watch_port": cfg.watch_port, "live_max": cfg.live.max, "live_per_app": cfg.live.per_app }),
    );
    loop {
        let (sock, _) = match listener.accept().await {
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
                async move { Ok::<_, std::convert::Infallible>(http::route(state, req).await) }
            });
            let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(sock), svc).await;
        });
    }
}
