//! Making a module: `POST /_wasm/build` (a commit's tree in, a module out),
//! and making a module again for this runner's runtime from the module's own
//! files (modules.rs asks for it, through `Remake`). Both take one path,
//! `make`.
//!
//! A build:
//! 1. Unpack into a temporary directory (regular files only; no absolute
//!    paths, no `..`, no links: nothing is written outside it; at most 100
//!    MiB and 20,000 entries). A tree wrapped in one top directory is
//!    unwrapped.
//! 2. The stylesheet, at public/tailwind.css, replacing whatever was there
//!    and never through a link: the one sent beside the source (the
//!    platform built it), else, when the project's build is the template's
//!    Tailwind command, one made here in Wasm from the project's files as
//!    they came (stylesheet.rs). The answer says which
//!    (`x-wasm-stylesheet`).
//! 3. Read the project's files (`bundled`) as they are written: they go
//!    into the module unchanged, sources included.
//!
//! Making a module again writes its files and its inputs into a temporary
//! directory instead, and names the entry its meta names. Then `make`:
//! 4. Find the server entry: server.js, else package.json's main.
//! 5. Give each source file its own __dirname and __filename (the bundle
//!    is one file; the project lives at /app as in its container), and the
//!    entry its `require.main`.
//! 6. Bundle with esbuild: the entry and everything it requires, with
//!    express, pg, jsonwebtoken and Node's modules pointed at the adapters
//!    (guest/aliases.json); async functions lowered to generators over the
//!    guest's Promise. A package nothing covers fails here, by name. Its
//!    metafile names the bundle's inputs: those in the project that the
//!    files leave out (a dotfile it requires) are kept as written, in
//!    `usernode.inputs`, so the module can be made again.
//! 7. Compile the bundle to bytecode in a process of its own, locked down
//!    as an app's (workers.rs `Pool::compiler`, engine.rs
//!    `Runtime::compile`), against one of the image's two engines: the one
//!    with `Intl` when the bundle names `Intl` or a `toLocale…String`
//!    method (`uses_intl`), else the one every app gets (README: "Intl").
//! 8. Wrap the bytecode in the module that runs it on that engine, as Javy
//!    does (wrap.rs).
//! 9. Append the files, the inputs and the meta as custom sections
//!    (modules.rs). A build then compiles the module here once to check it
//!    (and keeps it: this runner can serve it at once); modules.rs does the
//!    same with a module made again.
//!
//! A build answers the module with its SHA-256, or 422 with the reason.
//!
//! FUNCTIONS (a new-framework app, `x-wasm-framework: 2`, `build_functions`;
//! contract, section 9). Steps 1 and 3 as above, without a stylesheet; then:
//! - Refused: a `server.js` (its backend is its functions); a file in
//!   `functions/` (not `functions/_lib/`, whose helpers it may import)
//!   whose name is not a function's name; a function file without a
//!   declaration, or a declaration without a file.
//! - The entry hands `guest/functions.js` the table of `functions/*.js`.
//! - esbuild points only `homeroom/state` at its adapter, and, for the
//!   packages a function bundles, the adapters that only compute (path,
//!   events, util, buffer, …; `FN_PACKAGE_ADAPTERS`). Every other adapter
//!   (express, pg, jsonwebtoken, fs, http, …) and Node's other modules are
//!   left out, and the metafile names whoever imports one: refused, by
//!   name. The project's own code may import none of the adapters but
//!   `homeroom/state`: a function has `ctx.db` and no files (B6).
//! - The module carries no files: its inputs (every source the bundle
//!   read in the project, packages included) are kept as written, so it is
//!   made again as a build makes it. Its meta says `framework: 2`.
//! - Two or more writes outside `db.tx` in one function are a warning
//!   (analyzer.rs), in the answer's `x-wasm-warning`.
//!
//! The runtime id (`runtime_id`) names everything that decides what a
//! module made here is: `MAKE_VERSION` (steps 4 to 9), the guest protocol,
//! both engines, esbuild and every guest file. A module made for another
//! runtime is made again here.

use crate::analyzer::Analyzer;
use crate::modules::{self, Files, Meta, Miss};
use crate::stylesheet::{self, Maker, Outcome};
use crate::workers::{Pool, Refused as NoProcess};
use anyhow::{anyhow, Context, Result};
use bytes::Bytes;
use futures::future::BoxFuture;
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use wasm_common::log;

/// The version of steps 4 to 9 (and of wrap.rs): bump it with any change to
/// them, so the runtime id changes and every module is made again.
pub const MAKE_VERSION: u32 = 1;

const MAX_UNPACKED: u64 = 100 << 20;
const MAX_ENTRIES: usize = 20_000;
const MAX_FILES_BYTES: usize = 50 << 20;
const ENTRY_NAME: &str = "__usernode_entry.js";
/// A compile's limits: the engine's time, and its memory above the engine's image.
const COMPILE_CPU: Duration = Duration::from_secs(10);
const COMPILE_MEMORY: usize = 512 << 20;

/// Node's own modules: when one of these is missing, the message says so.
const NODE_BUILTINS: &[&str] = &[
    "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns",
    "domain", "events", "fs", "http", "http2", "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode",
    "querystring", "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events", "tty", "url", "util", "v8", "vm",
    "wasi", "worker_threads", "zlib", "sqlite", "test",
];

/// The adapters a package a function bundles may use (they compute, and
/// reach nothing outside). A function's own code imports none of them.
const FN_PACKAGE_ADAPTERS: &[&str] = &[
    "assert", "assert/strict", "buffer", "crypto", "events", "os", "path", "path/posix", "process", "querystring", "string_decoder", "timers", "timers/promises", "url",
    "util",
];
/// The one adapter a function's own code imports.
const FN_STATE: &str = "homeroom/state";
/// Where a functions module's meta says its entry is: the build makes it from `functions/`.
pub const FUNCTIONS_ENTRY: &str = "functions";

/// What a module's entry is made from.
enum Entry {
    /// An old app: server.js (or package.json's main), or the entry a module made again names.
    Server(Option<String>),
    /// A new-framework app's functions, by name (`functions/<name>.js`).
    Functions(Vec<String>),
}

#[derive(Debug)]
pub enum BuildError {
    /// The project cannot be made (422): the reason, for people.
    Refused(String),
    /// The runner failed, or may do better later (500).
    Failed(String),
}

/// What steps 6 to 8 took, in milliseconds.
#[derive(Default, Clone, Copy, Debug)]
pub struct Times {
    pub bundle: f64,
    pub compile: f64,
    pub wrap: f64,
}

/// A module `make` made.
pub struct Made {
    pub wasm: Vec<u8>,
    pub bundle_bytes: usize,
    pub files_bytes: usize,
    /// How many inputs it keeps (`usernode.inputs`).
    pub inputs: usize,
    /// Made for the engine with `Intl`.
    pub intl: bool,
    pub times: Times,
    /// The bundle, when it was asked for (a test hook).
    pub bundle: Option<Vec<u8>>,
}

pub struct Built {
    /// What making took and found (its `wasm` taken: it is `wasm` here).
    pub made: Made,
    pub wasm: Bytes,
    pub sha: String,
    pub ms: f64,
    /// Compiling it here once to check it.
    pub check_ms: f64,
    pub stylesheet: Outcome,
    /// What the build warns of (a functions build: analyzer.rs).
    pub warnings: Vec<String>,
}

pub struct Builder {
    guest_dir: PathBuf,
    esbuild: PathBuf,
    work_dir: PathBuf,
    timeout: Duration,
    /// This runner's runtime id: what every module it makes records.
    pub runtime: String,
    /// The engines' id, written beside it for runners from before version 2.
    engine_id: String,
    /// The engines' import namespaces: the one every app gets, the one with `Intl`.
    namespaces: (String, String),
    workers: Arc<Pool>,
    aliases: Vec<(String, PathBuf)>,
    /// A functions build's aliases (`FN_PACKAGE_ADAPTERS` and `homeroom/state`)
    /// and what it leaves out to refuse by name (every other adapter, Node's other modules).
    fn_aliases: Vec<(String, PathBuf)>,
    fn_refused: Vec<String>,
    /// Builds at once, and makings again at once (WASM_BUILD_CONCURRENCY each).
    permits: tokio::sync::Semaphore,
    remakes: tokio::sync::Semaphore,
}

impl Builder {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        guest_dir: PathBuf,
        esbuild: PathBuf,
        work_dir: PathBuf,
        timeout: Duration,
        runtime: String,
        engine_id: String,
        namespaces: (String, String),
        workers: Arc<Pool>,
        concurrency: usize,
    ) -> Result<Self> {
        let table: BTreeMap<String, serde_json::Value> = serde_json::from_slice(&std::fs::read(guest_dir.join("aliases.json")).context("reading guest/aliases.json")?)?;
        let mut aliases = vec![];
        for (k, v) in table {
            if k.starts_with("//") {
                continue;
            }
            let p = guest_dir.join(v.as_str().context("aliases.json values are paths")?);
            if !p.is_file() {
                return Err(anyhow!("aliases.json names {} which is not there", p.display()));
            }
            if NODE_BUILTINS.contains(&k.as_str()) || NODE_BUILTINS.iter().any(|b| k.starts_with(&format!("{b}/"))) {
                aliases.push((format!("node:{k}"), p.clone()));
            }
            aliases.push((k, p));
        }
        if !guest_dir.join("runtime.js").is_file() {
            return Err(anyhow!("{} has no runtime.js", guest_dir.display()));
        }
        if !guest_dir.join("functions.js").is_file() {
            return Err(anyhow!("{} has no functions.js", guest_dir.display()));
        }
        let fn_kept = |k: &str| k == FN_STATE || FN_PACKAGE_ADAPTERS.contains(&k.trim_start_matches("node:"));
        let fn_aliases: Vec<(String, PathBuf)> = aliases.iter().filter(|(k, _)| fn_kept(k)).cloned().collect();
        let mut fn_refused: Vec<String> = aliases.iter().map(|(k, _)| k.clone()).filter(|k| !fn_kept(k) && k != "uuid").collect();
        for b in NODE_BUILTINS {
            for name in [b.to_string(), format!("{b}/*"), format!("node:{b}"), format!("node:{b}/*")] {
                if !fn_kept(&name) && !fn_aliases.iter().any(|(k, _)| *k == name) && !fn_refused.contains(&name) {
                    fn_refused.push(name);
                }
            }
        }
        Ok(Builder {
            guest_dir,
            esbuild,
            work_dir,
            timeout,
            runtime,
            engine_id,
            namespaces,
            workers,
            aliases,
            fn_aliases,
            fn_refused,
            permits: tokio::sync::Semaphore::new(concurrency),
            remakes: tokio::sync::Semaphore::new(concurrency),
        })
    }

    fn covered(&self) -> String {
        let mut names: Vec<&str> = self.aliases.iter().map(|(k, _)| k.as_str()).filter(|k| !k.starts_with("node:") && !NODE_BUILTINS.contains(k) && !k.contains('/')).collect();
        names.sort();
        names.join(", ")
    }

    /// A module from `tar_gz`, with the stylesheet sent, else one `maker` makes.
    pub async fn build(&self, tar_gz: Bytes, stylesheet: Option<Bytes>, maker: Option<&Maker>, store: &modules::Store, keep_bundle: bool) -> Result<Built, BuildError> {
        let _permit = self.permits.acquire().await.map_err(|_| BuildError::Failed("shutting down".into()))?;
        let t0 = Instant::now();
        let deadline = t0 + self.timeout;
        let dir = tempfile::Builder::new().prefix("wasm-build-").tempdir_in(&self.work_dir).map_err(|e| BuildError::Failed(format!("temporary directory: {e}")))?;
        let work = dir.path().to_path_buf();

        // Unpack (file system work, off the async threads).
        let w2 = work.clone();
        let root = tokio::task::spawn_blocking(move || unpacked(&tar_gz, &w2)).await.map_err(|e| BuildError::Failed(e.to_string()))??;

        // The stylesheet, before any source changes.
        let stylesheet = match (stylesheet, maker) {
            (Some(css), _) => {
                place_stylesheet(&root, &css)?;
                Outcome::Sent
            }
            (None, None) => Outcome::None("this runner makes no stylesheets (WASM_STYLESHEET is not set)".into()),
            (None, Some(m)) => self.make_stylesheet(m, &root, &work, deadline).await?,
        };

        // The files as written.
        let r2 = root.clone();
        let files = tokio::task::spawn_blocking(move || read_files(&r2)).await.map_err(|e| BuildError::Failed(e.to_string()))??;
        let mut made = self.make(&root, &work, files, None, Entry::Server(None), None, deadline, keep_bundle).await?;

        let t = Instant::now();
        let wasm = Bytes::from(std::mem::take(&mut made.wasm));
        let sha = wasm_common::sha256_hex(&wasm);
        tokio::task::block_in_place(|| store.load(wasm.clone())).map_err(|e| BuildError::Failed(format!("the built module does not load: {e}")))?;
        let check_ms = t.elapsed().as_secs_f64() * 1e3;
        Ok(Built { made, wasm, sha, ms: t0.elapsed().as_secs_f64() * 1e3, check_ms, stylesheet, warnings: vec![] })
    }

    /// A new-framework app's functions module from `tar_gz` (module docs,
    /// "Functions"): `declared` is every function its declarations name.
    pub async fn build_functions(&self, tar_gz: Bytes, declared: Vec<String>, store: &modules::Store, analyzer: Option<&Analyzer>, keep_bundle: bool) -> Result<Built, BuildError> {
        let _permit = self.permits.acquire().await.map_err(|_| BuildError::Failed("shutting down".into()))?;
        let t0 = Instant::now();
        let deadline = t0 + self.timeout;
        let dir = tempfile::Builder::new().prefix("wasm-build-").tempdir_in(&self.work_dir).map_err(|e| BuildError::Failed(format!("temporary directory: {e}")))?;
        let work = dir.path().to_path_buf();
        let w2 = work.clone();
        let root = tokio::task::spawn_blocking(move || unpacked(&tar_gz, &w2)).await.map_err(|e| BuildError::Failed(e.to_string()))??;
        if std::fs::symlink_metadata(root.join("server.js")).is_ok() {
            return Err(BuildError::Refused("server.js is not used here: this project's backend is its functions (functions/*.js, each declared in dapp.json's functions). Remove server.js; code the functions share goes in functions/_lib/".into()));
        }
        let names = function_files(&root)?;
        let missing: Vec<String> = names.iter().filter(|n| !declared.contains(n)).map(|n| format!("functions/{n}.js has no declaration in dapp.json's functions")).collect();
        let unfiled: Vec<String> = declared.iter().filter(|n| !names.contains(n)).map(|n| format!("dapp.json declares the function {n}, which has no file functions/{n}.js")).collect();
        if !missing.is_empty() || !unfiled.is_empty() {
            return Err(BuildError::Refused(missing.into_iter().chain(unfiled).collect::<Vec<_>>().join("; ")));
        }
        // What the guard reads, before the build changes any source.
        let sources: Vec<(String, String)> = names.iter().filter_map(|n| std::fs::read_to_string(root.join(format!("functions/{n}.js"))).ok().map(|s| (format!("functions/{n}.js"), s))).collect();
        let mut made = self.make(&root, &work, vec![], None, Entry::Functions(names), None, deadline, keep_bundle).await?;
        let warnings = match analyzer {
            Some(a) => a.warnings(&sources, deadline).await.unwrap_or_else(|why| {
                log::warn("the functions guard did not run", json!({ "reason": why }));
                vec![]
            }),
            None => vec![],
        };

        let t = Instant::now();
        let wasm = Bytes::from(std::mem::take(&mut made.wasm));
        let sha = wasm_common::sha256_hex(&wasm);
        tokio::task::block_in_place(|| store.load(wasm.clone())).map_err(|e| BuildError::Failed(format!("the built module does not load: {e}")))?;
        let check_ms = t.elapsed().as_secs_f64() * 1e3;
        let stylesheet = Outcome::None("a functions module has no stylesheet".into());
        Ok(Built { made, wasm, sha, ms: t0.elapsed().as_secs_f64() * 1e3, check_ms, stylesheet, warnings })
    }

    /// The module made again for this runtime from `wasm` (named `from`): its
    /// files and inputs, written out and made as a build makes them. They go
    /// into the new module unchanged.
    pub async fn remake_module(&self, from: &str, wasm: &Bytes) -> Result<Vec<u8>, Miss> {
        let _permit = self.remakes.acquire().await.map_err(|_| Miss::Unavailable("shutting down".into()))?;
        let t0 = Instant::now();
        let deadline = t0 + self.timeout;
        let refused = |why: String| Miss::Refused(format!("module {from} could not be made for runtime {}: {why}", self.runtime));
        let parts = modules::parts(wasm).map_err(refused)?;
        let entry = parts.meta.entry.clone();
        let functions = match parts.meta.framework {
            None => false,
            Some(2) => true,
            Some(n) => return Err(refused(format!("it is of framework {n}, which this runner does not make"))),
        };
        if !functions && !safe_rel(Path::new(&entry)) {
            return Err(refused(format!("its entry {entry:?} is not a path in the project")));
        }
        let dir = tempfile::Builder::new().prefix("wasm-make-").tempdir_in(&self.work_dir).map_err(|e| Miss::Unavailable(format!("temporary directory: {e}")))?;
        let root = dir.path().join("src");
        let (r2, f2, i2) = (root.clone(), parts.files.clone(), parts.inputs.clone());
        let written = tokio::task::spawn_blocking(move || write_tree(&r2, &f2, &i2)).await.map_err(|e| Miss::Unavailable(e.to_string()))?;
        let made = match written {
            Ok(()) if functions => match function_files(&root) {
                Ok(names) => self.make(&root, dir.path(), parts.files, Some(parts.inputs), Entry::Functions(names), Some(from), deadline, false).await,
                Err(e) => Err(e),
            },
            Ok(()) => self.make(&root, dir.path(), parts.files, Some(parts.inputs), Entry::Server(Some(entry)), Some(from), deadline, false).await,
            Err(e) => Err(e),
        };
        let made = made.map_err(|e| match e {
            BuildError::Refused(why) => refused(why),
            BuildError::Failed(why) => Miss::Unavailable(format!("module {from} could not be made now: {why}")),
        })?;
        let sha = wasm_common::sha256_hex(&made.wasm);
        log::info(
            "made",
            json!({
                "from": from, "mod": sha, "runtime": self.runtime, "ms": round(t0.elapsed().as_secs_f64() * 1e3), "bundle_ms": round(made.times.bundle),
                "compile_ms": round(made.times.compile), "wrap_ms": round(made.times.wrap), "intl": made.intl, "bytes": made.wasm.len(),
                "bundle_bytes": made.bundle_bytes, "files_bytes": made.files_bytes, "inputs": made.inputs,
            }),
        );
        Ok(made.wasm)
    }

    /// Steps 4 to 9 on the project at `root` (`work` holds what they write):
    /// `files` and `inputs` (found here when None) go into the module as
    /// they are.
    #[allow(clippy::too_many_arguments)]
    async fn make(
        &self,
        root: &Path,
        work: &Path,
        files: Vec<(String, Bytes)>,
        inputs: Option<Vec<(String, Bytes)>>,
        entry: Entry,
        from: Option<&str>,
        deadline: Instant,
        keep_bundle: bool,
    ) -> Result<Made, BuildError> {
        let t = Instant::now();
        let (r2, runtime_js, functions_js) = (root.to_path_buf(), self.guest_dir.join("runtime.js"), self.guest_dir.join("functions.js"));
        let functions = matches!(entry, Entry::Functions(_));
        let prepared = tokio::task::spawn_blocking(move || match entry {
            Entry::Server(e) => prepare(&r2, &runtime_js, e),
            Entry::Functions(names) => prepare_functions(&r2, &runtime_js, &functions_js, &names),
        })
        .await
        .map_err(|e| BuildError::Failed(e.to_string()))??;

        // Bundle.
        let metafile = work.join("meta.json");
        let mut args: Vec<String> = vec![
            ENTRY_NAME.into(),
            "--bundle".into(),
            "--format=iife".into(),
            "--platform=neutral".into(),
            "--target=es2022".into(),
            "--supported:async-await=false".into(),
            "--supported:async-generator=false".into(),
            "--supported:for-await=false".into(),
            "--supported:top-level-await=false".into(),
            "--main-fields=main,module".into(),
            "--resolve-extensions=.js,.cjs,.mjs,.json".into(),
            "--charset=utf8".into(),
            "--legal-comments=none".into(),
            "--minify-whitespace".into(),
            "--minify-syntax".into(),
            "--log-level=error".into(),
            "--color=false".into(),
            format!("--metafile={}", metafile.display()),
            format!("--outfile={}", work.join("bundle.js").display()),
        ];
        if functions {
            for (k, v) in &self.fn_aliases {
                args.push(format!("--alias:{k}={}", v.display()));
            }
            for k in &self.fn_refused {
                args.push(format!("--external:{k}"));
            }
        } else {
            for (k, v) in &self.aliases {
                args.push(format!("--alias:{k}={}", v.display()));
            }
        }
        let out = run(&self.esbuild, &args, root, deadline).await?;
        if !out.ok {
            let why = self.esbuild_reason(&out.stderr, work);
            return Err(BuildError::Refused(if functions { why.replacen("the server code did not bundle", "the functions did not bundle", 1) } else { why }));
        }
        if functions {
            let (r2, m2, adapters) = (root.to_path_buf(), metafile.clone(), self.guest_dir.join("adapters"));
            let state_js = self.fn_aliases.iter().find(|(k, _)| k == FN_STATE).map(|(_, p)| p.clone());
            let refusals = tokio::task::spawn_blocking(move || refused_imports(&r2, &m2, &adapters, state_js.as_deref())).await.map_err(|e| BuildError::Failed(e.to_string()))??;
            if !refusals.is_empty() {
                return Err(BuildError::Refused(refusals.join("; ")));
            }
        }
        let bundle = std::fs::read(work.join("bundle.js")).map_err(|e| BuildError::Failed(format!("reading the bundle: {e}")))?;
        let files_bytes: usize = files.iter().map(|(_, d)| d.len()).sum();
        let inputs = match inputs {
            Some(i) => i,
            None => {
                let (r2, room, originals) = (root.to_path_buf(), MAX_FILES_BYTES.saturating_sub(files_bytes), prepared.originals.clone());
                // A functions module carries no files: every input is kept.
                tokio::task::spawn_blocking(move || inputs_of(&r2, &metafile, &originals, room, !functions)).await.map_err(|e| BuildError::Failed(e.to_string()))??
            }
        };
        let bundle_bytes = bundle.len();
        let intl = uses_intl(&bundle);
        let bundle_ms = t.elapsed().as_secs_f64() * 1e3;

        // Compile, against the engine the code needs, in a process of its own.
        let t = Instant::now();
        let kept = keep_bundle.then(|| bundle.clone());
        let bytecode = self.compile(intl, bundle, deadline).await?;
        let compile_ms = t.elapsed().as_secs_f64() * 1e3;

        // Wrap, and append what the module carries.
        let t = Instant::now();
        let namespace = if intl { &self.namespaces.1 } else { &self.namespaces.0 };
        let meta = Meta {
            v: Some(modules::META_VERSION),
            runtime: Some(self.runtime.clone()),
            entry: prepared.entry,
            from: from.map(str::to_string),
            abi: modules::ABI,
            engine: self.engine_id.clone(),
            framework: functions.then_some(2),
        };
        let wasm = assemble(namespace, &bytecode, &files, &inputs, &meta)?;
        let wrap_ms = t.elapsed().as_secs_f64() * 1e3;
        Ok(Made { wasm, bundle_bytes, files_bytes, inputs: inputs.len(), intl, times: Times { bundle: bundle_ms, compile: compile_ms, wrap: wrap_ms }, bundle: kept })
    }

    /// The bundle's bytecode, compiled in a process started for it (its
    /// limits: `COMPILE_CPU` and `COMPILE_MEMORY`), then let go.
    async fn compile(&self, intl: bool, src: Vec<u8>, deadline: Instant) -> Result<Vec<u8>, BuildError> {
        let worker = self.workers.compiler(COMPILE_MEMORY).await.map_err(|r| match r {
            NoProcess::Failed(why) => BuildError::Failed(format!("no process to compile in: {why}")),
            NoProcess::Full | NoProcess::Busy => BuildError::Failed("no process to compile in".into()),
        })?;
        let run = json!({ "mod": "", "cpu_ms": COMPILE_CPU.as_millis() as u64, "memory": COMPILE_MEMORY, "compile": if intl { "intl" } else { "base" } });
        let (mut reply_rx, done_rx) = worker.start(1, &run, &src, None, Arc::new(Files::default()));
        drop(src);
        // Its own limit and a little more, never past the making's.
        let left = deadline.saturating_duration_since(Instant::now()).min(COMPILE_CPU + Duration::from_secs(5));
        let done = tokio::time::timeout(left, done_rx).await;
        worker.let_go();
        let done = match done {
            Ok(Ok(d)) => d,
            Ok(Err(_)) => return Err(BuildError::Failed("the compile's process stopped".into())),
            Err(_) => return Err(BuildError::Failed("the compile did not finish in time".into())),
        };
        match (reply_rx.try_recv().ok(), done.ended.error) {
            (Some(r), _) if r.status == 200 => Ok(r.body.to_vec()),
            (Some(r), _) => Err(BuildError::Refused(format!("the bundle did not compile: {}", clean_text(&String::from_utf8_lossy(&r.body))))),
            (None, Some(e)) if e.starts_with("the app's process stopped") || e == "stopped by the runner" => Err(BuildError::Failed(format!("the compile's process stopped: {e}"))),
            (None, Some(e)) if e.starts_with("time limit") => Err(BuildError::Refused(format!("the bundle took over {} s to compile", COMPILE_CPU.as_secs()))),
            (None, Some(e)) => Err(BuildError::Refused(format!("the bundle did not compile: {e}"))),
            (None, None) => Err(BuildError::Failed("the compile gave no answer".into())),
        }
    }

    /// The project's stylesheet, made in Wasm and placed; or why there is none.
    /// A project whose stylesheet cannot be made here still gets its module.
    async fn make_stylesheet(&self, maker: &Maker, root: &Path, work: &Path, deadline: Instant) -> Result<Outcome, BuildError> {
        let t = Instant::now();
        let r2 = root.to_path_buf();
        let read = tokio::task::spawn_blocking(move || stylesheet::plan(&r2).map(|plan| (stylesheet::text_files(&r2), plan)))
            .await
            .map_err(|e| BuildError::Failed(e.to_string()))?;
        let (files, plan) = match read {
            Err(why) => return Ok(Outcome::None(why)),
            Ok((Err(why), _)) => return Ok(Outcome::Failed(why)),
            Ok((Ok(files), plan)) => (files, plan),
        };
        // The config, bundled with what it requires from the project:
        // esbuild reads it and runs none of it. Tailwind's own modules are
        // the guest's (stylesheet/compiler.js).
        let config = match &plan.config {
            None => None,
            Some(c) => {
                let out = work.join("tailwind-config.js");
                let args: Vec<String> = vec![
                    c.clone(),
                    "--bundle".into(),
                    "--format=cjs".into(),
                    "--platform=neutral".into(),
                    "--target=es2020".into(),
                    "--supported:async-await=false".into(),
                    "--supported:async-generator=false".into(),
                    "--supported:for-await=false".into(),
                    "--supported:top-level-await=false".into(),
                    "--main-fields=main,module".into(),
                    "--external:tailwindcss".into(),
                    "--external:tailwindcss/*".into(),
                    "--external:@tailwindcss/*".into(),
                    "--charset=utf8".into(),
                    "--log-level=error".into(),
                    "--color=false".into(),
                    format!("--outfile={}", out.display()),
                ];
                let ran = run(&self.esbuild, &args, root, deadline).await?;
                if !ran.ok {
                    return Ok(Outcome::Failed(format!("{c} did not bundle: {}", clean(&ran.stderr, work))));
                }
                Some(std::fs::read_to_string(&out).map_err(|e| BuildError::Failed(format!("reading the config's bundle: {e}")))?)
            }
        };
        let job = stylesheet::job(&plan, &files, config.as_deref());
        match maker.make(&job, deadline).await {
            Ok(css) => {
                place_stylesheet(root, &css)?;
                Ok(Outcome::Built { bytes: css.len(), ms: t.elapsed().as_secs_f64() * 1e3 })
            }
            Err(why) => Ok(Outcome::Failed(why)),
        }
    }

    /// esbuild's errors, as a person would want them.
    fn esbuild_reason(&self, stderr: &str, work: &Path) -> String {
        let mut missing: Vec<String> = vec![];
        for line in stderr.lines() {
            if let Some(i) = line.find("Could not resolve \"") {
                let rest = &line[i + 19..];
                if let Some(j) = rest.find('"') {
                    let name = &rest[..j];
                    if !missing.iter().any(|m| m == name) {
                        missing.push(name.to_string());
                    }
                }
            }
        }
        if !missing.is_empty() {
            let parts: Vec<String> = missing
                .iter()
                .map(|m| {
                    let base = m.trim_start_matches("node:");
                    let top = base.split('/').next().unwrap_or(base);
                    if m.starts_with('.') || m.starts_with('/') {
                        format!("the file {m} is not in the project")
                    } else if NODE_BUILTINS.contains(&top) {
                        format!("the Node module {base} is not available in Wasm previews")
                    } else {
                        let pkg = if base.starts_with('@') { base.splitn(3, '/').take(2).collect::<Vec<_>>().join("/") } else { top.to_string() };
                        format!("the npm package {pkg} is not covered by the adapters")
                    }
                })
                .collect();
            return format!("{} (covered: {})", parts.join("; "), self.covered());
        }
        format!("the server code did not bundle: {}", clean(stderr, work))
    }
}

impl modules::Remake for Builder {
    fn remake<'a>(&'a self, from: &'a str, wasm: &'a Bytes) -> BoxFuture<'a, Result<Vec<u8>, Miss>> {
        Box::pin(self.remake_module(from, wasm))
    }
}

fn round(ms: f64) -> f64 {
    (ms * 10.0).round() / 10.0
}

/// The module: the wrapper around `bytecode` for the engine of
/// `namespace`, then the files, the inputs (when there are any) and the meta.
fn assemble(namespace: &str, bytecode: &[u8], files: &[(String, Bytes)], inputs: &[(String, Bytes)], meta: &Meta) -> Result<Vec<u8>, BuildError> {
    let mut wasm = crate::wrap::wrap(namespace, bytecode).ok_or_else(|| BuildError::Refused("the bundle's bytecode is over 2 GiB".into()))?;
    modules::append_section(&mut wasm, modules::FILES_SECTION, &Files::encode(files));
    if !inputs.is_empty() {
        modules::append_section(&mut wasm, modules::INPUTS_SECTION, &Files::encode(inputs));
    }
    modules::append_section(&mut wasm, modules::META_SECTION, &serde_json::to_vec(meta).unwrap());
    Ok(wasm)
}

/// This runner's runtime id: the first 16 hex digits of the SHA-256 of
/// everything that decides what a module made here is (`MAKE_VERSION`, the
/// guest protocol, both engines, esbuild, and each guest file by its path).
/// Two runners with the same id make the same module from the same files.
pub fn runtime_id(plugin: &[u8], plugin_intl: &[u8], esbuild: &[u8], guest: &[(String, Vec<u8>)]) -> String {
    let h = wasm_common::sha256_hex;
    let mut s = format!("usernode-runtime\n{MAKE_VERSION}\n{}\n{}\n{}\n{}\n", modules::ABI, h(plugin), h(plugin_intl), h(esbuild));
    let mut guest: Vec<&(String, Vec<u8>)> = guest.iter().collect();
    guest.sort_by(|a, b| a.0.cmp(&b.0));
    for (path, data) in guest {
        s.push_str(&format!("{path}\0{}\n", h(data)));
    }
    h(s.as_bytes())[..16].to_string()
}

/// Every file under the guest directory, by its path there.
pub fn guest_files(dir: &Path) -> Result<Vec<(String, Vec<u8>)>> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) -> Result<()> {
        for e in std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))? {
            let e = e?;
            let p = e.path();
            let ft = e.file_type()?;
            if ft.is_dir() {
                walk(root, &p, out)?;
            } else if ft.is_file() {
                let rel = p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                out.push((rel, std::fs::read(&p)?));
            }
        }
        Ok(())
    }
    let mut out = vec![];
    walk(dir, dir, &mut out)?;
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// A module's files and inputs, written under `root` to be made again.
fn write_tree(root: &Path, files: &[(String, Bytes)], inputs: &[(String, Bytes)]) -> Result<(), BuildError> {
    for (rel, data) in files.iter().chain(inputs) {
        if !safe_rel(Path::new(rel)) || rel.contains('\\') {
            return Err(BuildError::Refused(format!("it names an unsafe path: {rel:?}")));
        }
        let path = root.join(rel);
        let fail = |e: std::io::Error| BuildError::Refused(format!("its file {rel} could not be written: {e}"));
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(fail)?;
        }
        // create_new: a name given twice, or a file where a directory goes, is refused.
        use std::io::Write;
        std::fs::OpenOptions::new().write(true).create_new(true).open(&path).and_then(|mut f| f.write_all(data)).map_err(fail)?;
    }
    Ok(())
}

/// The project's files that go into the module (`bundled`), as written.
fn read_files(root: &Path) -> Result<Vec<(String, Bytes)>, BuildError> {
    let mut files = vec![];
    let mut total = 0usize;
    walk(root, root, &mut |rel: &str, path: &Path| -> Result<(), BuildError> {
        if bundled(rel) {
            let data = std::fs::read(path).map_err(|e| BuildError::Failed(e.to_string()))?;
            total += data.len();
            if total > MAX_FILES_BYTES {
                return Err(BuildError::Refused(format!("the project's files are over {} MiB", MAX_FILES_BYTES >> 20)));
            }
            files.push((rel.to_string(), Bytes::from(data)));
        }
        Ok(())
    })?;
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(files)
}

/// The bundle's inputs (esbuild's metafile) in the project that the files
/// leave out (`bundled`): a dotfile, a vendored package. As written, so
/// before `prepare` changed them (`originals`). At most `room` bytes.
fn inputs_of(root: &Path, metafile: &Path, originals: &HashMap<String, Vec<u8>>, room: usize, skip_bundled: bool) -> Result<Vec<(String, Bytes)>, BuildError> {
    let meta: serde_json::Value = std::fs::read(metafile)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| BuildError::Failed("esbuild's metafile could not be read".into()))?;
    let mut out = vec![];
    let mut total = 0usize;
    for rel in meta.get("inputs").and_then(|i| i.as_object()).map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
        if rel == ENTRY_NAME || (skip_bundled && bundled(&rel)) || !safe_rel(Path::new(&rel)) {
            continue;
        }
        let path = root.join(&rel);
        if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            continue;
        }
        let data = match originals.get(&rel) {
            Some(o) => o.clone(),
            None => std::fs::read(&path).map_err(|e| BuildError::Failed(e.to_string()))?,
        };
        total += data.len();
        if total > room {
            return Err(BuildError::Refused(format!("the project's files are over {} MiB", MAX_FILES_BYTES >> 20)));
        }
        out.push((rel, Bytes::from(data)));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// Unpacks into `work`/src; the project's root (a tree wrapped in one directory is unwrapped).
fn unpacked(tar_gz: &[u8], work: &Path) -> Result<PathBuf, BuildError> {
    let src = work.join("src");
    std::fs::create_dir_all(&src).map_err(|e| BuildError::Failed(e.to_string()))?;
    unpack(tar_gz, &src)?;
    let mut root = src.clone();
    if !root.join("package.json").exists() && !root.join("server.js").exists() {
        let dirs: Vec<PathBuf> = std::fs::read_dir(&root).map_err(|e| BuildError::Failed(e.to_string()))?.flatten().map(|e| e.path()).collect();
        if dirs.len() == 1 && std::fs::symlink_metadata(&dirs[0]).is_ok_and(|m| m.is_dir()) {
            root = dirs[0].clone();
        }
    }
    Ok(root)
}

struct Prepared {
    entry: String,
    /// The files it changed, as they were.
    originals: HashMap<String, Vec<u8>>,
}

/// Finds the entry (or takes the one given: a module made again names its
/// own), rewrites __dirname and the entry's require.main, and writes the
/// bundle's entry.
fn prepare(root: &Path, runtime_js: &Path, entry: Option<String>) -> Result<Prepared, BuildError> {
    let entry = match entry {
        Some(e) if safe_rel(Path::new(&e)) && root.join(&e).is_file() => e,
        Some(e) => return Err(BuildError::Refused(format!("its entry {e} is not among its files"))),
        None if root.join("server.js").is_file() => "server.js".to_string(),
        None => {
            let main = std::fs::read(root.join("package.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
                .and_then(|v| v.get("main").and_then(|m| m.as_str()).map(str::to_string))
                .ok_or_else(|| BuildError::Refused("no server entry: the project has no server.js and package.json names no main".into()))?;
            let main = main.trim_start_matches("./").to_string();
            let candidates = [main.clone(), format!("{main}.js"), format!("{main}/index.js")];
            candidates
                .into_iter()
                .find(|c| safe_rel(Path::new(c)) && root.join(c).is_file())
                .ok_or_else(|| BuildError::Refused(format!("package.json's main ({main}) is not a file in the project")))?
        }
    };

    let mut originals = HashMap::new();
    walk(root, root, &mut |rel: &str, path: &Path| -> Result<(), BuildError> {
        let is_source = [".js", ".cjs", ".mjs"].iter().any(|x| rel.ends_with(x));
        if is_source && !rel.starts_with("public/") {
            if let Some(was) = give_dirname(path, rel).map_err(|e| BuildError::Failed(e.to_string()))? {
                originals.insert(rel.to_string(), was);
            }
        }
        Ok(())
    })?;
    if let Some(was) = give_require_main(&root.join(&entry)).map_err(|e| BuildError::Failed(e.to_string()))? {
        originals.entry(entry.clone()).or_insert(was);
    }

    let entry_js = format!(
        "// Generated by the Wasm runner's build.\nconst runtime = require({});\nruntime.run(() => require({}));\n",
        serde_json::to_string(&runtime_js.display().to_string()).unwrap(),
        serde_json::to_string(&format!("./{entry}")).unwrap()
    );
    std::fs::write(root.join(ENTRY_NAME), entry_js).map_err(|e| BuildError::Failed(e.to_string()))?;
    Ok(Prepared { entry, originals })
}

/// The functions in `functions/`: each `<name>.js` there, named as its
/// function (B6). A folder there holds helpers (`functions/_lib/`); any other
/// file is the function's data, except a source of another kind, which is
/// refused (a function is a `.js` file).
fn function_files(root: &Path) -> Result<Vec<String>, BuildError> {
    let dir = root.join("functions");
    if !std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
        return Err(BuildError::Refused("the project has no functions/ folder: a release with no functions has no module".into()));
    }
    let mut entries: Vec<_> = std::fs::read_dir(&dir).map_err(|e| BuildError::Failed(e.to_string()))?.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    let (mut names, mut bad) = (vec![], vec![]);
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        let ft = e.file_type().map_err(|e| BuildError::Failed(e.to_string()))?;
        if name.starts_with('.') || ft.is_dir() {
            continue;
        }
        match name.rsplit_once('.') {
            Some((n, "js")) if crate::functions::valid_name(n) && ft.is_file() => names.push(n.to_string()),
            Some((_, "js")) => bad.push(format!("functions/{name} is not a function's file: it is named as its function, a lowercase letter then letters and digits (helpers go in functions/_lib/)")),
            Some((_, x)) if ["mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx"].contains(&x) => bad.push(format!("functions/{name}: a function is a .js file")),
            _ => {}
        }
    }
    if !bad.is_empty() {
        return Err(BuildError::Refused(bad.join("; ")));
    }
    if names.is_empty() {
        return Err(BuildError::Refused("functions/ holds no function (functions/<name>.js)".into()));
    }
    Ok(names)
}

/// A functions module's preparation: __dirname as for an old app, and the
/// entry that hands `guest/functions.js` the table of functions.
fn prepare_functions(root: &Path, runtime_js: &Path, functions_js: &Path, names: &[String]) -> Result<Prepared, BuildError> {
    let mut originals = HashMap::new();
    walk(root, root, &mut |rel: &str, path: &Path| -> Result<(), BuildError> {
        let is_source = [".js", ".cjs", ".mjs"].iter().any(|x| rel.ends_with(x));
        if is_source && !rel.starts_with("public/") {
            if let Some(was) = give_dirname(path, rel).map_err(|e| BuildError::Failed(e.to_string()))? {
                originals.insert(rel.to_string(), was);
            }
        }
        Ok(())
    })?;
    let quote = |s: &str| serde_json::to_string(s).unwrap();
    let table: Vec<String> = names.iter().map(|n| format!("  {}: () => require({}),", quote(n), quote(&format!("./functions/{n}.js")))).collect();
    let entry_js = format!(
        "// Generated by the Wasm runner's build (a functions module).\nconst runtime = require({});\nconst functions = require({});\nruntime.run(() => functions.serve({{\n{}\n}}));\n",
        quote(&runtime_js.display().to_string()),
        quote(&functions_js.display().to_string()),
        table.join("\n")
    );
    std::fs::write(root.join(ENTRY_NAME), entry_js).map_err(|e| BuildError::Failed(e.to_string()))?;
    Ok(Prepared { entry: FUNCTIONS_ENTRY.into(), originals })
}

/// `p` with its `.` and `..` resolved, as written (no link is followed).
fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// What a functions bundle may not import (module docs, "Functions"), from
/// esbuild's metafile: each import left out (every adapter but those a
/// package may use, Node's other modules), and each adapter the project's
/// own code imports but `homeroom/state`. Worded for the person, by name.
fn refused_imports(root: &Path, metafile: &Path, adapters: &Path, state_js: Option<&Path>) -> Result<Vec<String>, BuildError> {
    let meta: serde_json::Value = std::fs::read(metafile)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| BuildError::Failed("esbuild's metafile could not be read".into()))?;
    let adapters = lexical(adapters);
    let state_js = state_js.map(lexical);
    let mut out: Vec<String> = vec![];
    let Some(inputs) = meta.get("inputs").and_then(|i| i.as_object()) else { return Ok(out) };
    for (rel, input) in inputs {
        // The guest's own files are outside the project.
        if rel == ENTRY_NAME || !safe_rel(Path::new(rel)) {
            continue;
        }
        let package = rel.starts_with("node_modules/") || rel.contains("/node_modules/");
        for imp in input.get("imports").and_then(|i| i.as_array()).into_iter().flatten() {
            let Some(path) = imp.get("path").and_then(|p| p.as_str()) else { continue };
            // esbuild's own helpers (ES module interop), listed as an external import.
            if path == "<runtime>" {
                continue;
            }
            let name = imp.get("original").and_then(|p| p.as_str()).unwrap_or(path);
            let why = if imp.get("external").and_then(|e| e.as_bool()) == Some(true) {
                Some(if package {
                    format!("{rel} imports {name}, which a function cannot use: a package a function bundles reaches nothing outside (no http, fs, net or the old server's modules)")
                } else {
                    format!("{rel} imports {name}: a function uses ctx.db, its own files and homeroom/state, never the old server's modules (express, pg, http, fs and the other adapters)")
                })
            } else if !package {
                let target = lexical(&root.join(path));
                (target.starts_with(&adapters) && Some(&target) != state_js.as_ref()).then(|| {
                    let name = imp.get("original").and_then(|p| p.as_str()).map(str::to_string).unwrap_or_else(|| target.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default());
                    format!("{rel} imports {name}: a function uses ctx.db, its own files and homeroom/state, never Node's modules or the old server's adapters")
                })
            } else {
                None
            };
            if let Some(w) = why.filter(|w| !out.contains(w)) {
                out.push(w);
            }
        }
    }
    out.sort();
    Ok(out)
}

/// Writes the stylesheet to `public/tailwind.css`. Neither
/// `public` nor the file is ever followed if it is a link: a link or a file
/// where the directory goes, and a link or a file where the stylesheet goes,
/// are removed and made again.
fn place_stylesheet(root: &Path, css: &[u8]) -> Result<(), BuildError> {
    use std::io::{ErrorKind, Write};
    let failed = |e: std::io::Error| BuildError::Failed(format!("placing the stylesheet: {e}"));
    let public = root.join("public");
    match std::fs::symlink_metadata(&public) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => {
            std::fs::remove_file(&public).map_err(failed)?;
            std::fs::create_dir(&public).map_err(failed)?;
        }
        Err(e) if e.kind() == ErrorKind::NotFound => std::fs::create_dir(&public).map_err(failed)?,
        Err(e) => return Err(failed(e)),
    }
    let file = public.join("tailwind.css");
    match std::fs::symlink_metadata(&file) {
        Ok(m) if m.is_dir() => return Err(BuildError::Refused("the project has a directory at public/tailwind.css, where the stylesheet goes".into())),
        Ok(_) => std::fs::remove_file(&file).map_err(failed)?,
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(failed(e)),
    }
    // create_new: fails rather than follow anything that appeared there.
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&file).map_err(failed)?;
    f.write_all(css).map_err(failed)
}

fn safe_rel(p: &Path) -> bool {
    !p.as_os_str().is_empty() && p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

fn unpack(tar_gz: &[u8], dest: &Path) -> Result<(), BuildError> {
    let refused = |e: std::io::Error| BuildError::Refused(format!("the source is not a gzip tar: {e}"));
    let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(tar_gz));
    let mut total = 0u64;
    let mut count = 0usize;
    for entry in ar.entries().map_err(refused)? {
        let mut e = entry.map_err(refused)?;
        count += 1;
        if count > MAX_ENTRIES {
            return Err(BuildError::Refused(format!("the source has over {MAX_ENTRIES} entries")));
        }
        let kind = e.header().entry_type();
        if !kind.is_file() {
            // Directories are made as needed; links and devices are left out.
            continue;
        }
        let path = e.path().map_err(refused)?.into_owned();
        if !safe_rel(&path) {
            return Err(BuildError::Refused(format!("the source has an unsafe path: {}", path.display())));
        }
        let size = e.header().size().map_err(refused)?;
        total += size;
        if total > MAX_UNPACKED {
            return Err(BuildError::Refused(format!("the source unpacks to over {} MiB", MAX_UNPACKED >> 20)));
        }
        let out = dest.join(&path);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| BuildError::Failed(e.to_string()))?;
        }
        let mut data = Vec::with_capacity(size as usize);
        (&mut e).take(size).read_to_end(&mut data).map_err(refused)?;
        std::fs::write(&out, data).map_err(|e| BuildError::Failed(e.to_string()))?;
    }
    Ok(())
}

/// The bundle's code uses `Intl`: it names `Intl` or a `toLocale…String`
/// method, as a whole word (README: "Intl"). The engine every app gets has
/// no `Intl`, and its `toLocale…String` methods throw, so a use only a name
/// made while the app runs could hide fails where it is. A word in a string
/// or a comment counts too: a module built against the engine with `Intl`
/// that does not need it costs only that engine's memory.
pub fn uses_intl(bundle: &[u8]) -> bool {
    const WORDS: [&[u8]; 4] = [b"Intl", b"toLocaleString", b"toLocaleDateString", b"toLocaleTimeString"];
    let part = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
    WORDS.iter().any(|w| {
        bundle.windows(w.len()).enumerate().any(|(at, x)| {
            let end = at + w.len();
            x == *w && (at == 0 || !part(bundle[at - 1])) && (end == bundle.len() || !part(bundle[end]))
        })
    })
}

/// Which files go into the module: everything but dotfiles, dependencies,
/// lockfiles, documents and build recipes.
fn bundled(rel: &str) -> bool {
    if rel == ENTRY_NAME || rel.split('/').any(|s| s.starts_with('.')) || rel.starts_with("node_modules/") {
        return false;
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    !(name == "package-lock.json"
        || name.ends_with(".md")
        || name.starts_with("LICENSE")
        || name.starts_with("Dockerfile")
        || name == "project.toml"
        || name == "yarn.lock"
        || name == "pnpm-lock.yaml")
}

fn walk(root: &Path, dir: &Path, f: &mut dyn FnMut(&str, &Path) -> Result<(), BuildError>) -> Result<(), BuildError> {
    let mut entries: Vec<_> = std::fs::read_dir(dir).map_err(|e| BuildError::Failed(e.to_string()))?.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if name == "node_modules" || name == ".git" {
            continue;
        }
        let ft = e.file_type().map_err(|e| BuildError::Failed(e.to_string()))?;
        if ft.is_dir() {
            walk(root, &p, f)?;
        } else if ft.is_file() {
            let rel = p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            f(&rel, &p)?;
        }
    }
    Ok(())
}

/// Puts `var __dirname = "/app/<dir>", __filename = "/app/<file>";` at the
/// top of a source file that uses them, after a "use strict" directive (on
/// the same line, so line numbers stay). The file as it was, if it changed.
fn give_dirname(path: &Path, rel: &str) -> std::io::Result<Option<Vec<u8>>> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Ok(None),
    };
    if !text.contains("__dirname") && !text.contains("__filename") {
        return Ok(None);
    }
    let dir = match rel.rfind('/') {
        Some(i) => format!("/app/{}", &rel[..i]),
        None => "/app".to_string(),
    };
    let decl = format!(
        "var __dirname = {}, __filename = {};",
        serde_json::to_string(&dir).unwrap(),
        serde_json::to_string(&format!("/app/{rel}")).unwrap()
    );
    let at = after_prologue(&text);
    let sep = if at > 0 { " " } else { "" };
    std::fs::write(path, format!("{}{sep}{decl}{}", &text[..at], &text[at..]))?;
    Ok(Some(text.into_bytes()))
}

/// `require.main === module` is how a Node app asks whether it was started as
/// the program (`node server.js`) rather than required by a test. A bundle has
/// no `require.main`, so such an app never started (it made no Express app).
/// In the entry file it is the entry's own module, as in Node; elsewhere it
/// stays as it was. The file as it was, if it changed.
fn give_require_main(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Ok(None),
    };
    let out = require_main_as_module(&text);
    if out == text {
        return Ok(None);
    }
    std::fs::write(path, out)?;
    Ok(Some(text.into_bytes()))
}

/// Each `require.main` that is a name of its own (not `x.require.main`, not
/// `require.mainFile`) becomes `module`.
fn require_main_as_module(text: &str) -> String {
    const NEEDLE: &str = "require.main";
    let ident = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (i, _) in text.match_indices(NEEDLE) {
        let before = text[..i].chars().next_back();
        let after = text[i + NEEDLE.len()..].chars().next();
        if before.is_some_and(|c| ident(c) || c == '.') || after.is_some_and(ident) {
            continue;
        }
        out.push_str(&text[last..i]);
        out.push_str("module");
        last = i + NEEDLE.len();
    }
    out.push_str(&text[last..]);
    out
}

/// Where code may be inserted without changing a file's meaning: after a
/// shebang line and a leading "use strict" directive.
fn after_prologue(text: &str) -> usize {
    let b = text.as_bytes();
    let mut i = 0;
    if text.starts_with("#!") {
        i = text.find('\n').map(|n| n + 1).unwrap_or(text.len());
    }
    let start = i;
    // Skip whitespace and comments.
    loop {
        while i < b.len() && (b[i] as char).is_ascii_whitespace() {
            i += 1;
        }
        if text[i..].starts_with("//") {
            i = text[i..].find('\n').map(|n| i + n + 1).unwrap_or(b.len());
        } else if text[i..].starts_with("/*") {
            i = text[i..].find("*/").map(|n| i + n + 2).unwrap_or(b.len());
        } else {
            break;
        }
    }
    for d in ["'use strict'", "\"use strict\""] {
        if text[i..].starts_with(d) {
            let mut j = i + d.len();
            while j < b.len() && (b[j] == b' ' || b[j] == b'\t') {
                j += 1;
            }
            if j < b.len() && b[j] == b';' {
                j += 1;
            }
            return j;
        }
    }
    start
}

struct Ran {
    ok: bool,
    stderr: String,
}

async fn run(program: &Path, args: &[String], cwd: &Path, deadline: Instant) -> Result<Ran, BuildError> {
    let left = deadline.saturating_duration_since(Instant::now());
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = cmd.spawn().map_err(|e| BuildError::Failed(format!("starting {}: {e}", program.display())))?;
    match tokio::time::timeout(left, child.wait_with_output()).await {
        Ok(Ok(o)) => {
            let mut stderr = String::from_utf8_lossy(&o.stderr).into_owned();
            if stderr.trim().is_empty() {
                stderr = String::from_utf8_lossy(&o.stdout).into_owned();
            }
            Ok(Ran { ok: o.status.success(), stderr })
        }
        Ok(Err(e)) => Err(BuildError::Failed(format!("running {}: {e}", program.display()))),
        Err(_) => Err(BuildError::Refused("the build took too long".into())),
    }
}

/// Tool output without the build directory's paths, cut to a readable length.
fn clean(s: &str, work: &Path) -> String {
    let w = work.display().to_string();
    clean_text(&s.replace(&format!("{w}/src/"), "").replace(&w, ""))
}

/// Text cut to a readable length: 20 lines, 2,000 bytes.
fn clean_text(s: &str) -> String {
    let mut out: String = s.lines().filter(|l| !l.trim().is_empty()).take(20).collect::<Vec<_>>().join("\n");
    if out.len() > 2000 {
        let mut at = 2000;
        while !out.is_char_boundary(at) {
            at -= 1;
        }
        out.truncate(at);
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_functions_bundle_imports_only_what_a_function_may() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("p");
        let adapters = dir.path().join("guest/adapters");
        let state = adapters.join("state.js");
        let meta = dir.path().join("meta.json");
        let a = |f: &str| adapters.join(f).to_string_lossy().into_owned();
        std::fs::write(
            &meta,
            serde_json::json!({ "inputs": {
                "functions/ok.js": { "imports": [
                    { "path": "<runtime>", "kind": "require-call", "external": true },
                    { "path": "functions/_lib/util.js", "kind": "import-statement", "original": "./_lib/util.js" },
                    { "path": a("state.js"), "kind": "import-statement", "original": "homeroom/state" },
                    { "path": "node_modules/left-pad/index.js", "kind": "require-call", "original": "left-pad" },
                ] },
                "functions/bad.js": { "imports": [
                    { "path": "express", "kind": "require-call", "external": true },
                    { "path": a("node-crypto.js"), "kind": "require-call", "original": "crypto" },
                ] },
                "node_modules/left-pad/index.js": { "imports": [
                    { "path": a("node-util.js"), "kind": "require-call", "original": "util" },
                    { "path": "node:fs", "kind": "require-call", "external": true },
                ] },
            } })
            .to_string(),
        )
        .unwrap();
        let out = super::refused_imports(&root, &meta, &adapters, Some(&state)).unwrap();
        let joined = out.join("\n");
        assert_eq!(out.len(), 3, "{joined}");
        assert!(joined.contains("functions/bad.js imports express"), "{joined}");
        assert!(joined.contains("functions/bad.js imports crypto"), "{joined}");
        assert!(joined.contains("node_modules/left-pad/index.js imports node:fs"), "{joined}");
        assert!(!joined.contains("<runtime>") && !joined.contains("ok.js"), "{joined}");
    }

    use super::*;

    #[test]
    fn intl_is_found_by_its_names() {
        for code in [
            "const f = new Intl.DateTimeFormat('en-CA');",
            "x=(1234.5).toLocaleString()",
            "d.toLocaleDateString('en-US',{month:'long'})",
            "d.toLocaleTimeString()",
            "if(typeof Intl!==\"undefined\")a()",
            "Intl",
        ] {
            assert!(uses_intl(code.as_bytes()), "{code}");
        }
        for code in ["a.localeCompare(b)", "const IntlProvider = 1; myIntl(); intl_x; $Intl", "toLocaleStringify()", "d.toLocaleUpperCase()", ""] {
            assert!(!uses_intl(code.as_bytes()), "{code}");
        }
    }

    #[test]
    fn require_main_is_the_entry_module() {
        assert_eq!(require_main_as_module("if (require.main === module) start();"), "if (module === module) start();");
        assert_eq!(require_main_as_module("if (module === require.main) {}"), "if (module === module) {}");
        assert_eq!(require_main_as_module("const f = require.main.filename;"), "const f = module.filename;");
        assert_eq!(require_main_as_module("a.require.main; require.mainly; myrequire.main"), "a.require.main; require.mainly; myrequire.main");
        assert_eq!(require_main_as_module("no mention"), "no mention");
    }

    /// A raw tar entry: (name as written, type, link target, data).
    type RawEntry<'a> = (&'a [u8], tar::EntryType, &'a [u8], &'a [u8]);

    /// A gzip tar of raw entries.
    fn tar_gz(entries: &[RawEntry]) -> Vec<u8> {
        let mut b = tar::Builder::new(flate2::write::GzEncoder::new(vec![], flate2::Compression::fast()));
        for (name, kind, link, data) in entries {
            let mut h = tar::Header::new_old();
            {
                let old = h.as_old_mut();
                old.name[..name.len()].copy_from_slice(name);
                old.linkname[..link.len()].copy_from_slice(link);
            }
            h.set_entry_type(*kind);
            h.set_size(data.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            b.append(&h, *data).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap()
    }

    /// Every file under `dir`, by path.
    fn files_under(dir: &Path) -> Vec<String> {
        let mut out = vec![];
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if std::fs::symlink_metadata(&p).is_ok_and(|m| m.is_dir()) {
                    out.extend(files_under(&p));
                } else {
                    out.push(p.display().to_string());
                }
            }
        }
        out
    }

    #[test]
    fn unpack_never_writes_outside() {
        let t = tempfile::tempdir().unwrap();
        let (dest, outside) = (t.path().join("dest"), t.path().join("outside"));
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let out = outside.display().to_string();
        let reg = tar::EntryType::Regular;
        // `..` and absolute paths are refused outright.
        for bad in [b"../evil".as_slice(), b"a/../../evil", format!("{out}/abs").as_bytes()] {
            let r = unpack(&tar_gz(&[(bad, reg, b"", b"x")]), &dest);
            assert!(matches!(r, Err(BuildError::Refused(_))), "{}", String::from_utf8_lossy(bad));
        }
        // Links are left out, so a file "through" one lands inside, in a real directory.
        let link_to_outside = out.as_bytes();
        let tree = tar_gz(&[
            (b"public", tar::EntryType::Symlink, link_to_outside, b""),
            (b"public/tailwind.css", reg, b"", b"inside"),
            (b"hard", tar::EntryType::Link, b"/etc/passwd", b""),
            (b"up", tar::EntryType::Symlink, b"..", b""),
            (b"up/escaped", reg, b"", b"inside too"),
            (b"server.js", reg, b"", b"1"),
        ]);
        unpack(&tree, &dest).unwrap();
        assert!(files_under(&outside).is_empty(), "nothing outside: {:?}", files_under(&outside));
        assert!(std::fs::symlink_metadata(dest.join("public")).unwrap().is_dir());
        assert_eq!(std::fs::read(dest.join("public/tailwind.css")).unwrap(), b"inside");
        assert_eq!(std::fs::read(dest.join("up/escaped")).unwrap(), b"inside too");
        assert!(!dest.join("hard").exists());
        assert!(files_under(t.path()).iter().all(|f| f.starts_with(&dest.display().to_string())));
    }

    #[cfg(unix)]
    #[test]
    fn stylesheet_replaces_links_and_files() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let outside = t.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("tailwind.css"), b"theirs").unwrap();

        // public is a link to a directory outside.
        let root = t.path().join("a");
        std::fs::create_dir_all(&root).unwrap();
        symlink(&outside, root.join("public")).unwrap();
        place_stylesheet(&root, b"ours").unwrap();
        assert!(std::fs::symlink_metadata(root.join("public")).unwrap().is_dir());
        assert_eq!(std::fs::read(root.join("public/tailwind.css")).unwrap(), b"ours");
        assert_eq!(std::fs::read(outside.join("tailwind.css")).unwrap(), b"theirs");

        // public/tailwind.css is a link to a file outside.
        let root = t.path().join("b");
        std::fs::create_dir_all(root.join("public")).unwrap();
        symlink(outside.join("tailwind.css"), root.join("public/tailwind.css")).unwrap();
        place_stylesheet(&root, b"ours").unwrap();
        assert!(std::fs::symlink_metadata(root.join("public/tailwind.css")).unwrap().is_file());
        assert_eq!(std::fs::read(outside.join("tailwind.css")).unwrap(), b"theirs");

        // A dangling link, a file where the directory goes, an old stylesheet.
        let root = t.path().join("c");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("public"), b"not a dir").unwrap();
        place_stylesheet(&root, b"ours").unwrap();
        assert_eq!(std::fs::read(root.join("public/tailwind.css")).unwrap(), b"ours");
        let root = t.path().join("d");
        std::fs::create_dir_all(root.join("public")).unwrap();
        symlink(t.path().join("nowhere"), root.join("public/tailwind.css")).unwrap();
        place_stylesheet(&root, b"ours").unwrap();
        assert!(!t.path().join("nowhere").exists());
        std::fs::write(root.join("public/tailwind.css"), b"old").unwrap();
        place_stylesheet(&root, b"new").unwrap();
        assert_eq!(std::fs::read(root.join("public/tailwind.css")).unwrap(), b"new");

        // A directory where the stylesheet goes is refused.
        let root = t.path().join("e");
        std::fs::create_dir_all(root.join("public/tailwind.css")).unwrap();
        assert!(matches!(place_stylesheet(&root, b"x"), Err(BuildError::Refused(_))));
        assert!(files_under(&outside) == vec![outside.join("tailwind.css").display().to_string()]);
    }

    #[test]
    fn prologue() {
        assert_eq!(after_prologue("'use strict';\nconst a = 1;"), 13);
        assert_eq!(after_prologue("// hi\n\"use strict\"\nx"), 18);
        assert_eq!(after_prologue("const a = __dirname;"), 0);
        assert_eq!(after_prologue("#!/usr/bin/env node\nx"), 20);
        assert_eq!(after_prologue("/* c */ 'use strict'; x"), 21);
    }

    #[test]
    fn which_files() {
        assert!(bundled("public/index.html"));
        assert!(bundled("words.json"));
        assert!(bundled("data/countries.json"));
        assert!(!bundled(".env"));
        assert!(!bundled(".claude/settings.json"));
        assert!(!bundled("README.md"));
        assert!(!bundled("package-lock.json"));
        assert!(!bundled("node_modules/x/index.js"));
        assert!(!bundled("LICENSE"));
    }

    #[test]
    fn runtime_id_names_what_makes_a_module() {
        let guest = vec![("runtime.js".to_string(), b"rt".to_vec()), ("adapters/node-os.js".to_string(), b"os".to_vec())];
        let id = runtime_id(b"base", b"intl", b"esbuild", &guest);
        assert_eq!(id.len(), 16);
        assert!(id.bytes().all(|b| b.is_ascii_hexdigit()));
        // The same inputs, in any order: the same id.
        let reversed: Vec<_> = guest.iter().rev().cloned().collect();
        assert_eq!(runtime_id(b"base", b"intl", b"esbuild", &reversed), id);
        // One guest file changed, one engine, esbuild, a file more or renamed: another id.
        let mut changed = guest.clone();
        changed[1].1 = b"os, changed".to_vec();
        let mut more = guest.clone();
        more.push(("adapters/new.js".to_string(), vec![]));
        let mut renamed = guest.clone();
        renamed[1].0 = "adapters/node-os2.js".into();
        let others = [
            runtime_id(b"base", b"intl", b"esbuild", &changed),
            runtime_id(b"base2", b"intl", b"esbuild", &guest),
            runtime_id(b"base", b"intl2", b"esbuild", &guest),
            runtime_id(b"base", b"intl", b"esbuild2", &guest),
            runtime_id(b"base", b"intl", b"esbuild", &more),
            runtime_id(b"base", b"intl", b"esbuild", &renamed),
        ];
        for (i, o) in others.iter().enumerate() {
            assert_ne!(o, &id, "{i}");
        }
        // Read from a directory, by path.
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(t.path().join("adapters")).unwrap();
        std::fs::write(t.path().join("runtime.js"), b"rt").unwrap();
        std::fs::write(t.path().join("adapters/node-os.js"), b"os").unwrap();
        assert_eq!(runtime_id(b"base", b"intl", b"esbuild", &guest_files(t.path()).unwrap()), id);
    }

    fn write(root: &Path, files: &[(&str, &str)]) {
        for (p, text) in files {
            let f = root.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, text).unwrap();
        }
    }

    #[test]
    fn a_build_keeps_its_sources_as_written() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path();
        let server = "'use strict';\nconst cfg = require('./.config.js');\nconst p = __dirname + '/public';\nif (require.main === module) listen();\n";
        write(root, &[("server.js", server), (".config.js", "module.exports = { dir: __dirname };\n"), ("public/app.js", "x(__dirname)"), ("README.md", "hi")]);
        let files = read_files(root).unwrap();
        let names: Vec<&str> = files.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, ["public/app.js", "server.js"]);
        let p = prepare(root, Path::new("/opt/wasm/guest/runtime.js"), None).unwrap();
        assert_eq!(p.entry, "server.js");
        // What esbuild runs on changed; what the module keeps did not.
        let now = std::fs::read_to_string(root.join("server.js")).unwrap();
        assert!(now.contains("var __dirname = \"/app\"") && now.contains("if (module === module)"), "{now}");
        assert_eq!(files[1].1.as_ref(), server.as_bytes());
        assert_eq!(p.originals["server.js"], server.as_bytes());
        assert_eq!(p.originals[".config.js"], b"module.exports = { dir: __dirname };\n");
        assert!(!p.originals.contains_key("public/app.js"), "public/ is never changed");
        assert!(root.join(ENTRY_NAME).is_file());
        // The inputs the files leave out, as written: the dotfile, not the entry or the files.
        let meta = root.join("meta.json");
        std::fs::write(&meta, r#"{"inputs":{"__usernode_entry.js":{},"server.js":{},".config.js":{},"../../opt/wasm/guest/runtime.js":{},"/etc/passwd":{},"gone.js":{}}}"#).unwrap();
        let inputs = inputs_of(root, &meta, &p.originals, 1 << 20, true).unwrap();
        assert_eq!(inputs.len(), 1);
        assert_eq!((inputs[0].0.as_str(), inputs[0].1.as_ref()), (".config.js", &b"module.exports = { dir: __dirname };\n"[..]));
        assert!(matches!(inputs_of(root, &meta, &p.originals, 4, true), Err(BuildError::Refused(_))));
    }

    /// A version 1 module: its sources as its build changed them, no inputs.
    #[test]
    fn a_version_1_module_is_made_again() {
        let server_v1 = "'use strict'; var __dirname = \"/app\", __filename = \"/app/server.js\";\nconst p = __dirname;\nif (module === module) listen();\n";
        let files: Vec<(String, Bytes)> = vec![("public/index.html".into(), Bytes::from_static(b"<p>hi</p>")), ("server.js".into(), Bytes::from(server_v1))];
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join("src");
        write_tree(&root, &files, &[]).unwrap();
        let p = prepare(&root, Path::new("/opt/wasm/guest/runtime.js"), Some("server.js".into())).unwrap();
        // Given again: a second line naming the same values, which changes nothing.
        let now = std::fs::read_to_string(root.join("server.js")).unwrap();
        assert_eq!(now.matches("var __dirname = \"/app\"").count(), 2, "{now}");
        assert_eq!(p.entry, "server.js");
        // The new module carries the files as they were stored, says what it was made from and for.
        let meta = Meta { v: Some(2), runtime: Some("0123456789abcdef".into()), entry: p.entry, from: Some("a".repeat(64)), abi: modules::ABI, engine: "e".into(), framework: None };
        let wasm = Bytes::from(assemble("javy-default-plugin-v4", b"bytecode", &files, &[], &meta).unwrap());
        let back = modules::parts(&wasm).unwrap();
        assert_eq!(back.meta, meta);
        assert_eq!(back.files, files);
        assert!(back.inputs.is_empty());
        assert!(!modules::custom_sections(&wasm).unwrap().contains_key(modules::INPUTS_SECTION), "no inputs, no section");
        // An entry that is not among the files, an unsafe path, a name twice: refused.
        assert!(matches!(prepare(&root, Path::new("/rt.js"), Some("main.js".into())), Err(BuildError::Refused(_))));
        let t2 = tempfile::tempdir().unwrap();
        assert!(matches!(write_tree(t2.path(), &[("../x".into(), Bytes::new())], &[]), Err(BuildError::Refused(_))));
        let twice = vec![("a".to_string(), Bytes::new()), ("a".to_string(), Bytes::new())];
        assert!(matches!(write_tree(&t2.path().join("b"), &twice, &[]), Err(BuildError::Refused(_))));
    }

    #[test]
    fn safe_paths() {
        assert!(safe_rel(Path::new("a/b.js")));
        assert!(safe_rel(Path::new("./a")));
        assert!(!safe_rel(Path::new("../a")));
        assert!(!safe_rel(Path::new("/etc/passwd")));
        assert!(!safe_rel(Path::new("a/../../b")));
    }
}
