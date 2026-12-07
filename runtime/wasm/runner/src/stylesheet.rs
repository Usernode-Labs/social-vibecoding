//! The project's stylesheet, built in Wasm (../README.md, "The stylesheet").
//!
//! An app's image build compiles its Tailwind stylesheet with Node: `npm run
//! build` runs the Tailwind CLI with the project's config, which is the
//! project's code, and the runner never runs that itself. So a build that
//! comes without a stylesheet has it made here the way the image makes it,
//! in Wasm: Tailwind 3.4.17 and its CLI's plugins, compiled at image build
//! into the stylesheet guest (../stylesheet), run once in an app process of
//! its own (a fresh instance, no host calls), given the project's text files
//! and its config (bundled by esbuild, which runs none of it). The guest
//! answers the stylesheet, which goes to public/tailwind.css as a sent one does.
//!
//! Only a build that is the app template's is made so: package.json's
//! `build` script (or the `build:css` it runs) is `tailwindcss` with nothing
//! but -c, -i, -o public/tailwind.css, --minify and --no-autoprefixer, and
//! its Tailwind is 3.4.17. For any other the module is built without one and
//! the answer says why (`x-wasm-stylesheet: none`).

use crate::modules::{Files, Loaded};
use crate::workers::{Pool, Refused};
use bytes::Bytes;
use serde_json::{json, Value};
use std::path::{Component, Path};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The Tailwind the guest carries (stylesheet/package.json).
pub const TAILWIND: &str = "3.4.17";
/// The stylesheet the CLI writes, which index.html links as /tailwind.css.
pub const OUTPUT: &str = "public/tailwind.css";
/// A file the job carries (larger ones are left out, as binary files are).
const MAX_FILE: u64 = 2 << 20;
/// The job's files together.
const MAX_JOB_FILES: usize = 8 << 20;
/// The most the guest may answer (as a stylesheet sent beside the source).
pub const MAX_CSS: usize = 2 << 20;

/// How the module got its stylesheet, for the build's answer.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The platform sent it.
    Sent,
    /// Made here.
    Built { bytes: usize, ms: f64 },
    /// Not made: the project's build is not one this makes (why).
    None(String),
    /// Made here, and it failed (why).
    Failed(String),
}

impl Outcome {
    /// `x-wasm-stylesheet`: sent, built, none or failed.
    pub fn word(&self) -> &'static str {
        match self {
            Outcome::Sent => "sent",
            Outcome::Built { .. } => "built",
            Outcome::None(_) => "none",
            Outcome::Failed(_) => "failed",
        }
    }
    pub fn reason(&self) -> Option<&str> {
        match self {
            Outcome::None(r) | Outcome::Failed(r) => Some(r),
            _ => None,
        }
    }
}

/// What the project's Tailwind command asks for (paths from the root).
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub config: Option<String>,
    pub input: Option<String>,
    pub minify: bool,
    pub autoprefixer: bool,
}

/// The project's stylesheet build, when it is one this makes; else why not.
pub fn plan(root: &Path) -> Result<Plan, String> {
    let pkg: Value = match std::fs::read(root.join("package.json")) {
        Ok(b) => serde_json::from_slice(&b).map_err(|_| "package.json is not JSON".to_string())?,
        Err(_) => return Err("the project has no package.json".into()),
    };
    let scripts = pkg.get("scripts");
    let script = |name: &str| scripts.and_then(|s| s.get(name)).and_then(Value::as_str).map(str::trim);
    let build = script("build").ok_or("package.json has no build script")?;
    // `build` may hand over to another script, as the template's does (`npm run build:css`).
    let command = match build.strip_prefix("npm run ").map(str::trim) {
        Some(name) if !name.contains(char::is_whitespace) => script(name).ok_or_else(|| format!("package.json has no {name} script"))?,
        _ => build,
    };
    let mut plan = command_plan(command)?;
    tailwind_version(root, &pkg)?;
    if plan.config.is_none() {
        // The CLI's own default: a config at the root.
        plan.config = ["tailwind.config.js", "tailwind.config.cjs"].iter().find(|f| root.join(f).is_file()).map(|f| f.to_string());
    }
    for (what, p) in [("config", &plan.config), ("input", &plan.input)] {
        if let Some(p) = p {
            if !root.join(p).is_file() {
                return Err(format!("the Tailwind {what} {p} is not a file in the project"));
            }
        }
    }
    Ok(plan)
}

/// Reads `tailwindcss -c <config> -i <input> -o public/tailwind.css [--minify] [--no-autoprefixer]`.
fn command_plan(command: &str) -> Result<Plan, String> {
    let not_ours = || format!("the build script is not a Tailwind command this builds: {}", command.chars().take(200).collect::<String>());
    let mut words = command.split_whitespace();
    match words.next() {
        Some("tailwindcss") => {}
        Some("npx") if words.next() == Some("tailwindcss") => {}
        _ => return Err(not_ours()),
    }
    let (mut config, mut input, mut output, mut minify, mut autoprefixer) = (None, None, None, false, true);
    while let Some(w) = words.next() {
        let (flag, inline) = match w.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (w, None),
        };
        let mut value = || inline.clone().or_else(|| words.next().map(str::to_string)).ok_or_else(not_ours);
        match flag {
            "-c" | "--config" => config = Some(path_of(&value()?)?),
            "-i" | "--input" => input = Some(path_of(&value()?)?),
            "-o" | "--output" => output = Some(path_of(&value()?)?),
            "-m" | "--minify" if inline.is_none() => minify = true,
            "--no-autoprefixer" if inline.is_none() => autoprefixer = false,
            _ => return Err(format!("the Tailwind command has {w}, which the stylesheet build does not take")),
        }
    }
    if output.as_deref() != Some(OUTPUT) {
        return Err(format!("the Tailwind command does not write {OUTPUT}"));
    }
    Ok(Plan { config, input, minify, autoprefixer })
}

/// A path from the project's root, which stays inside it.
fn path_of(p: &str) -> Result<String, String> {
    let p = p.trim_matches(|c| c == '"' || c == '\'');
    let path = Path::new(p);
    let ok = !p.is_empty() && path.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
    if !ok {
        return Err(format!("the Tailwind command names {p}, outside the project"));
    }
    Ok(path.components().filter_map(|c| if let Component::Normal(s) = c { s.to_str() } else { None }).collect::<Vec<_>>().join("/"))
}

/// The project's Tailwind must be the guest's: the lockfile's, else package.json's exact version.
fn tailwind_version(root: &Path, pkg: &Value) -> Result<(), String> {
    let locked = std::fs::read(root.join("package-lock.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|l| l.pointer("/packages/node_modules~1tailwindcss/version").and_then(Value::as_str).map(str::to_string));
    let declared = ["devDependencies", "dependencies"].iter().find_map(|k| pkg.get(k).and_then(|d| d.get("tailwindcss")).and_then(Value::as_str).map(str::to_string));
    match locked.or(declared) {
        Some(v) if v.trim_start_matches('=') == TAILWIND => Ok(()),
        Some(v) => Err(format!("the project's Tailwind is {v}; the stylesheet build has {TAILWIND}")),
        None => Err("the project does not depend on tailwindcss".into()),
    }
}

/// The project's text files, by path from the root: what Tailwind reads
/// (content, the input and its imports). Read before the build changes any.
pub fn text_files(root: &Path) -> Result<Vec<(String, String)>, String> {
    let mut out = vec![];
    let mut total = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|e| e.to_string())?;
        for e in entries.flatten() {
            let name = e.file_name();
            // Packages, history and lockfiles: nothing Tailwind reads, and the bulk of a tree.
            if ["node_modules", ".git", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"].iter().any(|n| name == *n) {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(e.path());
            } else if ft.is_file() && e.metadata().is_ok_and(|m| m.len() <= MAX_FILE) {
                let Ok(text) = String::from_utf8(std::fs::read(e.path()).map_err(|e| e.to_string())?) else { continue };
                total += text.len();
                if total > MAX_JOB_FILES {
                    return Err(format!("the project's text files are over {} MiB", MAX_JOB_FILES >> 20));
                }
                let rel = e.path().strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                out.push((rel, text));
            }
        }
    }
    out.sort();
    Ok(out)
}

/// The guest's job (stylesheet/compiler.js): the files, the config's bundle, the command's flags.
pub fn job(plan: &Plan, files: &[(String, String)], config: Option<&str>) -> Vec<u8> {
    let files: serde_json::Map<String, Value> = files.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
    serde_json::to_vec(&json!({ "files": files, "config": config, "input": plan.input, "minify": plan.minify, "autoprefixer": plan.autoprefixer })).unwrap()
}

/// Runs the stylesheet guest.
pub struct Maker {
    pool: Arc<Pool>,
    module: Arc<Loaded>,
    cpu: Duration,
    memory: usize,
}

/// The guest at `path`, compiled by the runner's `engine` as an app's module is.
pub fn compile(path: &Path, engine: &wasmtime::Engine) -> anyhow::Result<Arc<Loaded>> {
    let wasm = Bytes::from(std::fs::read(path).map_err(|e| anyhow::anyhow!("reading {}: {e}", path.display()))?);
    let sha = wasm_common::sha256_hex(&wasm);
    let compiled = Bytes::from(engine.precompile_module(&wasm).map_err(|e| anyhow::anyhow!("compiling {}: {e:?}", path.display()))?);
    let size = wasm.len() + compiled.len();
    Ok(Arc::new(Loaded { own: sha.clone(), sha, wasm, compiled, files: Arc::new(Files::default()), size }))
}

impl Maker {
    pub fn new(module: Arc<Loaded>, pool: Arc<Pool>, cpu: Duration, memory: usize) -> Self {
        Maker { pool, module, cpu, memory }
    }

    pub fn sha(&self) -> &str {
        &self.module.sha
    }

    /// The stylesheet for `job`, from a process of its own that is let go after.
    pub async fn make(&self, job: &[u8], deadline: Instant) -> Result<Vec<u8>, String> {
        let worker = self.pool.one_off().await.map_err(|r| match r {
            Refused::Failed(why) => why,
            Refused::Full | Refused::Busy => "no process for it".into(),
        })?;
        worker.ensure(&self.module);
        let run = json!({ "mod": self.module.sha, "cpu_ms": self.cpu.as_millis() as u64, "memory": self.memory });
        let frame = crate::request_frame(&json!({ "m": "STYLESHEET" }), job);
        let (mut reply_rx, done_rx) = worker.start(1, &run, &frame, None, self.module.files.clone());
        let left = deadline.saturating_duration_since(Instant::now());
        let done = tokio::time::timeout(left, done_rx).await;
        worker.let_go();
        let done = match done {
            Ok(Ok(d)) => d,
            Ok(Err(_)) => return Err("its process stopped".into()),
            Err(_) => return Err("it took too long".into()),
        };
        let reply = reply_rx.try_recv().ok();
        match (reply, done.ended.error) {
            (Some(r), _) if r.status == 200 && r.body.len() <= MAX_CSS => Ok(r.body.to_vec()),
            (Some(r), _) if r.status == 200 => Err(format!("the stylesheet is over {} MiB", MAX_CSS >> 20)),
            (Some(r), _) => Err(String::from_utf8_lossy(&r.body).chars().take(1000).collect()),
            (None, Some(e)) => Err(e),
            (None, None) => Err("it gave no answer".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        for (p, text) in files {
            let f = t.path().join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, text).unwrap();
        }
        t
    }

    const TEMPLATE_PKG: &str = r#"{"scripts":{"build":"npm run build:css","build:css":"tailwindcss -c tailwind.config.js -i styles/tailwind-input.css -o public/tailwind.css --minify"},"devDependencies":{"tailwindcss":"3.4.17"}}"#;

    #[test]
    fn the_templates_build_is_made_here() {
        let t = project(&[("package.json", TEMPLATE_PKG), ("tailwind.config.js", "module.exports = {}"), ("styles/tailwind-input.css", "@tailwind base;")]);
        let p = plan(t.path()).unwrap();
        assert_eq!(p, Plan { config: Some("tailwind.config.js".into()), input: Some("styles/tailwind-input.css".into()), minify: true, autoprefixer: true });
    }

    #[test]
    fn commands_are_read_word_by_word() {
        let p = command_plan("tailwindcss --config=./cfg.js --input ./in.css --output=public/tailwind.css --no-autoprefixer").unwrap();
        assert_eq!(p, Plan { config: Some("cfg.js".into()), input: Some("in.css".into()), minify: false, autoprefixer: false });
        assert!(command_plan("npx tailwindcss -o public/tailwind.css -m").unwrap().minify);
        // Anything else is the Node image's to build.
        for other in [
            "tailwindcss -i a.css -o public/tailwind.css --watch",
            "tailwindcss -i a.css -o public/other.css",
            "tailwindcss -i a.css -o public/tailwind.css && node x.js",
            "tailwindcss -i ../outside.css -o public/tailwind.css",
            "tailwindcss -i /etc/passwd -o public/tailwind.css",
            "postcss in.css -o public/tailwind.css",
            "tailwindcss -o",
        ] {
            assert!(command_plan(other).is_err(), "{other}");
        }
    }

    #[test]
    fn only_the_guests_tailwind() {
        let pkg = |v: &str| TEMPLATE_PKG.replace("3.4.17", v);
        let t = project(&[("package.json", &pkg("^3.4.0")), ("tailwind.config.js", "")]);
        assert!(plan(t.path()).unwrap_err().contains("3.4.17"));
        // The lockfile, when there is one, says which Tailwind is installed.
        let lock = r#"{"packages":{"node_modules/tailwindcss":{"version":"3.4.17"}}}"#;
        let t = project(&[("package.json", &pkg("^3.4.0")), ("package-lock.json", lock), ("tailwind.config.js", ""), ("styles/tailwind-input.css", "")]);
        assert!(plan(t.path()).is_ok());
        let t = project(&[("package.json", TEMPLATE_PKG), ("package-lock.json", &lock.replace("3.4.17", "3.4.1")), ("tailwind.config.js", ""), ("styles/tailwind-input.css", "")]);
        assert!(plan(t.path()).unwrap_err().contains("3.4.1"));
        let t = project(&[("package.json", r#"{"scripts":{"build":"node build.js"}}"#)]);
        assert!(plan(t.path()).is_err());
        let t = project(&[("package.json", TEMPLATE_PKG), ("tailwind.config.js", "")]);
        assert!(plan(t.path()).unwrap_err().contains("styles/tailwind-input.css"), "a missing input");
    }

    #[test]
    fn the_job_carries_text_files_but_no_packages() {
        let t = project(&[("public/index.html", "<p class=\"p-4\">"), ("node_modules/x/index.js", "x"), (".git/HEAD", "ref"), ("a/b.js", "b"), ("package-lock.json", "{}")]);
        std::fs::write(t.path().join("public/logo.png"), [0xff, 0xd8, 0x00, 0x9f]).unwrap();
        let files = text_files(t.path()).unwrap();
        let names: Vec<&str> = files.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, vec!["a/b.js", "public/index.html"]);
        let plan = Plan { config: None, input: None, minify: true, autoprefixer: true };
        let j: Value = serde_json::from_slice(&job(&plan, &files, Some("module.exports={}"))).unwrap();
        assert_eq!(j["files"]["public/index.html"], "<p class=\"p-4\">");
        assert_eq!((j["config"].as_str(), j["minify"].as_bool()), (Some("module.exports={}"), Some(true)));
    }
}
