//! The runner's request log.
//!
//! In a Kata microVM, what the runner writes leaves the VM through the agent
//! and the host's shim, and that costs CPU by the line and by the byte: one
//! line per request cost the runner's VM about a millisecond per request,
//! and lines written in batches still about half a millisecond (measured on
//! the cluster, 30 Nov 2026). So by default (`WASM_LOG_REQUESTS=notable`) a
//! request gets a line of its own only when it is worth reading on its own:
//! it failed or answered 5xx, it took `WASM_LOG_SLOW_MS` or more, its
//! instance was let go, or the app wrote to its console (a developer's own
//! output always shows). Every request is counted in its app's summary, one
//! line per active app every `WASM_LOG_SUMMARY_S` (`msg: "requests"`):
//! requests by status class, time (p50, p99, max), CPU, queries, outside
//! calls, warm and slow-lane counts, and how many had a line of their own.
//! `WASM_LOG_REQUESTS=all` writes a line for every request, as before.

use crate::workers::Done;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use wasm_common::log;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    All,
    Notable,
}

/// Times kept per app and window for its percentiles (the most recent, round robin).
const SAMPLES: usize = 4096;

#[derive(Default)]
struct Summary {
    n: u64,
    /// By status class: none, 1xx, 2xx, 3xx, 4xx, 5xx.
    status: [u64; 6],
    ms: Vec<f32>,
    ms_max: f64,
    cpu_ms: f64,
    queries: u64,
    fetches: u64,
    warm: u64,
    slow_lane: u64,
    logged: u64,
}

pub struct RequestLog {
    mode: Mode,
    slow_ms: f64,
    pub every: Duration,
    apps: Mutex<HashMap<(u64, u64, String), Summary>>,
}

fn round(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Whether a request deserves a line of its own.
pub fn notable(status: Option<u16>, ms: f64, slow_ms: f64, d: &Done) -> bool {
    let o = &d.ended;
    o.error.is_some() || o.discard || !o.stderr.is_empty() || ms >= slow_ms || status.is_none_or(|s| s >= 500)
}

impl RequestLog {
    pub fn new(mode: Mode, slow_ms: f64, every: Duration) -> Self {
        RequestLog { mode, slow_ms, every, apps: Mutex::new(HashMap::new()) }
    }

    /// A request is over: counted in its app's summary, and given a line of
    /// its own when the mode says so. `line` holds app, ses, mod, m, path, user, worker.
    pub fn record(&self, mut line: Value, ms: f64, status: Option<u16>, d: &Done, warm: Option<u64>) {
        let o = &d.ended;
        let own = self.mode == Mode::All || notable(status, ms, self.slow_ms, d);
        {
            let key = (line["app"].as_u64().unwrap_or(0), line["ses"].as_u64().unwrap_or(0), line["mod"].as_str().unwrap_or("").to_string());
            let mut apps = self.apps.lock().unwrap();
            let s = apps.entry(key).or_default();
            s.n += 1;
            s.status[status.map(|c| (c / 100).clamp(1, 5) as usize).unwrap_or(0)] += 1;
            if s.ms.len() < SAMPLES {
                s.ms.push(ms as f32);
            } else {
                let i = (s.n as usize) % SAMPLES;
                s.ms[i] = ms as f32;
            }
            s.ms_max = s.ms_max.max(ms);
            s.cpu_ms += o.cpu_us as f64 / 1000.0;
            if let Some(c) = &d.calls {
                s.queries += c.queries as u64;
                s.fetches += c.fetches as u64;
            }
            s.warm += warm.is_some() as u64;
            s.slow_lane += o.slow as u64;
            s.logged += own as u64;
        }
        if !own {
            return;
        }
        line["status"] = json!(status);
        line["ms"] = json!(round(ms));
        line["cpu_ms"] = json!(round(o.cpu_us as f64 / 1000.0));
        if o.slow {
            line["slow_lane"] = Value::Bool(true);
        }
        if let Some(c) = &d.calls {
            line["queries"] = json!(c.queries);
            line["fetches"] = json!(c.fetches);
            if let Some(op) = &c.op {
                line["op"] = Value::String(op.clone());
            }
        }
        if let Some(id) = warm {
            line["warm"] = json!(id);
            line["memory_mb"] = json!(round(o.memory as f64 / 1048576.0));
            if o.discard {
                line["discarded"] = Value::Bool(true);
            }
        }
        if let Some(e) = &o.error {
            line["error"] = Value::String(e.clone());
        }
        if !o.stderr.is_empty() {
            line["console"] = Value::String(o.stderr.chars().take(2000).collect());
        }
        log::line(if o.error.is_some() { "warn" } else { "info" }, "request", line);
    }

    /// One summary line per app with requests since the last, then a new window.
    pub fn flush(&self) {
        let apps: Vec<_> = self.apps.lock().unwrap().drain().collect();
        for ((app, ses, module), mut s) in apps {
            s.ms.sort_by(|a, b| a.total_cmp(b));
            let q = |p: f64| s.ms.get(((s.ms.len() as f64 * p) as usize).min(s.ms.len().saturating_sub(1))).map(|v| round(*v as f64));
            log::info(
                "requests",
                json!({
                    "app": app, "ses": ses, "mod": module, "window_s": self.every.as_secs(), "n": s.n,
                    "none": s.status[0], "1xx": s.status[1], "2xx": s.status[2], "3xx": s.status[3], "4xx": s.status[4], "5xx": s.status[5],
                    "ms_p50": q(0.5), "ms_p99": q(0.99), "ms_max": round(s.ms_max), "cpu_ms": round(s.cpu_ms),
                    "queries": s.queries, "fetches": s.fetches, "warm": s.warm, "slow_lane": s.slow_lane, "logged": s.logged,
                }),
            );
        }
    }

    #[cfg(test)]
    fn count(&self, app: u64) -> u64 {
        self.apps.lock().unwrap().iter().filter(|(k, _)| k.0 == app).map(|(_, s)| s.n).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::Ended;

    fn done(error: Option<&str>, console: &str) -> Done {
        Done { ended: Ended { error: error.map(str::to_string), stderr: console.into(), ..Default::default() }, calls: None }
    }

    #[test]
    fn which_requests_get_a_line() {
        let ok = done(None, "");
        assert!(!notable(Some(200), 5.0, 1000.0, &ok));
        assert!(!notable(Some(404), 5.0, 1000.0, &ok), "a 4xx is the app's answer, counted in the summary");
        assert!(notable(Some(500), 5.0, 1000.0, &ok));
        assert!(notable(None, 5.0, 1000.0, &ok), "no answer at all");
        assert!(notable(Some(200), 1500.0, 1000.0, &ok), "slow");
        assert!(notable(Some(200), 5.0, 1000.0, &done(Some("time limit"), "")));
        assert!(notable(Some(200), 5.0, 1000.0, &done(None, "console.log output")), "the app's own output always shows");
    }

    #[test]
    fn every_request_is_counted() {
        let l = RequestLog::new(Mode::Notable, 1000.0, Duration::from_secs(60));
        let base = json!({ "app": 7, "ses": 1, "mod": "abc", "m": "GET", "path": "/x" });
        for _ in 0..3 {
            l.record(base.clone(), 4.0, Some(200), &done(None, ""), None);
        }
        l.record(base.clone(), 4.0, Some(500), &done(None, ""), Some(1));
        assert_eq!(l.count(7), 4);
        {
            let g = l.apps.lock().unwrap();
            let s = &g[&(7, 1, "abc".to_string())];
            assert_eq!((s.status[2], s.status[5], s.logged, s.warm), (3, 1, 1, 1));
        }
        l.flush();
        assert_eq!(l.count(7), 0, "a new window");
    }
}
