//! The functions guard: a functions build (bundle.rs, "Functions") is read
//! for two or more writes outside `db.tx` in one function (B6, "The
//! transaction boundary"), which is how "the last place" goes wrong: the
//! first write commits, the second fails or races, and the two disagree.
//! It is a warning, never a refusal.
//!
//! The reading is acorn's, as the platform's state guard reads code
//! (src/services/wasm-state-guard.js): the analyzer guest (../analyzer),
//! acorn bundled and compiled with Javy at image build, run in an app
//! process of its own as the stylesheet guest is (stylesheet.rs `Maker`),
//! with no host calls. Its job is the function files' sources; its answer
//! the warnings, each naming the file and the lines.

use crate::stylesheet::Maker;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// Running time the guest may use for one build's files.
pub const CPU: Duration = Duration::from_secs(10);
/// The most source it is given: a larger file is left out.
const MAX_FILE: usize = 1 << 20;

pub struct Analyzer {
    maker: Maker,
}

impl Analyzer {
    pub fn new(maker: Maker) -> Self {
        Analyzer { maker }
    }

    pub fn sha(&self) -> &str {
        self.maker.sha()
    }

    /// The warnings for `files` (path, source), or why there are none.
    pub async fn warnings(&self, files: &[(String, String)], deadline: Instant) -> Result<Vec<String>, String> {
        let files: serde_json::Map<String, Value> = files.iter().filter(|(_, src)| src.len() <= MAX_FILE).map(|(p, src)| (p.clone(), Value::String(src.clone()))).collect();
        if files.is_empty() {
            return Ok(vec![]);
        }
        let job = json!({ "files": files }).to_string();
        let out = self.maker.make(job.as_bytes(), deadline).await?;
        let v: Value = serde_json::from_slice(&out).map_err(|e| format!("the analyzer's answer is not JSON: {e}"))?;
        Ok(v.get("warnings").and_then(Value::as_array).map(|a| a.iter().filter_map(|w| w.as_str().map(str::to_string)).collect()).unwrap_or_default())
    }
}
