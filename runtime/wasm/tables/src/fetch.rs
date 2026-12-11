//! The declarations a pass names, by hash: fetched from the platform
//! (`GET ${PLATFORM_INTERNAL_URL}/internal/declarations/<hash>`, with the
//! internal guard's bearer token, as runners fetch modules), checked
//! against the hash, read, and kept in memory. A release's declarations
//! never change under their hash, so nothing kept goes stale; the least
//! recently used are let go past `MAX_KEPT`. Concurrent requests for one
//! hash wait on one fetch; a failed fetch is tried again by the next.

use crate::decl::{self, Decls};
use crate::reply::ApiError;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::OnceCell;
use wasm_common::log;

const MAX_KEPT: usize = 512;
/// Normalized declarations are small; anything near this is not one.
const MAX_BYTES: usize = 4 << 20;
const TIMEOUT: Duration = Duration::from_secs(10);

type Cell = Arc<OnceCell<Arc<Decls>>>;

pub struct DeclStore {
    base: String,
    token: Option<String>,
    http: reqwest::Client,
    kept: Mutex<HashMap<String, (Cell, u64)>>,
    tick: AtomicU64,
    pub fetches: AtomicU64,
}

impl DeclStore {
    pub fn new(base: &str, token: Option<String>) -> Self {
        DeclStore {
            base: base.trim_end_matches('/').to_string(),
            token,
            http: reqwest::Client::builder().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().expect("an HTTP client"),
            kept: Mutex::new(HashMap::new()),
            tick: AtomicU64::new(0),
            fetches: AtomicU64::new(0),
        }
    }

    fn cell(&self, hash: &str) -> Cell {
        let t = self.tick.fetch_add(1, Relaxed);
        let mut m = self.kept.lock().unwrap();
        if let Some((c, used)) = m.get_mut(hash) {
            *used = t;
            return c.clone();
        }
        if m.len() >= MAX_KEPT {
            let mut ages: Vec<u64> = m.values().map(|(_, u)| *u).collect();
            ages.sort_unstable();
            let cut = ages[ages.len() / 2];
            m.retain(|_, (_, u)| *u > cut);
        }
        let c: Cell = Arc::new(OnceCell::new());
        m.insert(hash.to_string(), (c.clone(), t));
        c
    }

    /// The declarations `hash` names.
    pub async fn get(&self, hash: &str) -> Result<Arc<Decls>, ApiError> {
        let cell = self.cell(hash);
        cell.get_or_try_init(|| self.fetch(hash)).await.cloned()
    }

    /// Keeps declarations as if fetched (tests, tools).
    pub fn put(&self, hash: &str, d: Decls) {
        let _ = self.cell(hash).set(Arc::new(d));
    }

    async fn fetch(&self, hash: &str) -> Result<Arc<Decls>, ApiError> {
        self.fetches.fetch_add(1, Relaxed);
        let url = format!("{}/internal/declarations/{hash}", self.base);
        let mut req = self.http.get(&url);
        if let Some(t) = &self.token {
            req = req.bearer_auth(t);
        }
        let fail = |why: String| {
            log::warn("declarations fetch failed", serde_json::json!({ "decl": hash, "reason": why }));
        };
        let res = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                fail(e.to_string());
                return Err(ApiError::unavailable("the app's declarations could not be read; try again"));
            }
        };
        let status = res.status().as_u16();
        if status == 404 {
            fail("404".into());
            return Err(ApiError::bad_gateway("the platform does not know this release's declarations"));
        }
        if status == 401 || status == 403 {
            // The token is wrong or missing: waiting does not change that.
            fail(format!("status {status}: check WASM_RUNNER_TOKEN"));
            return Err(ApiError::bad_gateway("the platform refused this service's token"));
        }
        if status != 200 {
            fail(format!("status {status}"));
            return Err(ApiError::unavailable("the app's declarations could not be read; try again"));
        }
        if res.content_length().is_some_and(|n| n as usize > MAX_BYTES) {
            fail("too large".into());
            return Err(ApiError::bad_gateway("the declarations are too large"));
        }
        let body = match res.bytes().await {
            Ok(b) if b.len() <= MAX_BYTES => b,
            Ok(_) => {
                fail("too large".into());
                return Err(ApiError::bad_gateway("the declarations are too large"));
            }
            Err(e) => {
                fail(e.to_string());
                return Err(ApiError::unavailable("the app's declarations could not be read; try again"));
            }
        };
        if !decl::matches_hash(&body, hash) {
            fail("hash mismatch".into());
            return Err(ApiError::bad_gateway("the declarations do not match their hash"));
        }
        match decl::parse(&body) {
            Ok(d) => Ok(Arc::new(d)),
            Err(why) => {
                fail(why);
                Err(ApiError::bad_gateway("the declarations cannot be served"))
            }
        }
    }
}
