//! App modules: fetched by SHA-256, checked against it, made again for this
//! runner's runtime when they were made for another, compiled here (the
//! runner compiles; an app's process only loads what it compiled), kept in
//! memory (least recently used out first, by bytes).
//!
//! A module is what `/_wasm/build` made (README.md, "What a module is"): a
//! small Wasm module around the app's bytecode (wrap.rs), plus custom sections:
//!   `usernode.meta`   JSON. Version 2: {v: 2, runtime, entry, from?, abi,
//!                     engine}: the runtime id of the runner that made it, the
//!                     entry, and for a made module the module it was made
//!                     from. `abi` and `engine` are this runner's, so a runner
//!                     from before version 2 reads it as it always did. A
//!                     functions module (new framework) adds `framework: 2`.
//!                     Version 1 is {abi, engine, entry}.
//!   `usernode.files`  the project's files as written (sources, public/, data),
//!                     as repeated (u32 LE name length, name, u32 LE size, bytes).
//!   `usernode.inputs` (version 2, when there are any) the bundle's inputs the
//!                     files leave out (a dotfile it requires), same encoding.
//!                     Only making reads them; the app never sees them.
//!
//! A module whose meta names this runner's runtime is used as it is. Any
//! other (version 1, or another runtime) is made again from its own files
//! (bundle.rs), never refused for its runtime. The platform may hold a module
//! already made for this runtime: the fetch asks for it (header
//! `x-wasm-runtime`, never a query string: the cluster's rule for that path
//! admits the bare path only), and one is taken only if its bytes hash to the
//! name the platform gives and its meta says it was made from the module
//! asked for, for this runtime.

use anyhow::{bail, Context, Result};
use bytes::Bytes;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use wasmtime::Engine;

/// The guest protocol: runtime.js's ABI.
pub const ABI: u32 = 1;
pub const META_SECTION: &str = "usernode.meta";
pub const FILES_SECTION: &str = "usernode.files";
pub const INPUTS_SECTION: &str = "usernode.inputs";
/// The meta's version this runner writes.
pub const META_VERSION: u32 = 2;

/// `usernode.meta`. Version 1 has only `abi`, `engine` and `entry`.
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq)]
pub struct Meta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub v: Option<u32>,
    /// The runtime id of the runner that made it (version 2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    pub entry: String,
    /// A made module: the SHA-256 of the module it was made from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// What a runner from before version 2 checks (with `engine`): written
    /// with this runner's values.
    #[serde(default)]
    pub abi: u32,
    #[serde(default)]
    pub engine: String,
    /// 2 for a new-framework app's functions module (bundle.rs, "Functions"):
    /// its entry is made from its `functions/*.js`. Absent for every other
    /// module, so theirs read as they always did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub framework: Option<u32>,
}

/// The project's files, by path relative to its root.
#[derive(Default)]
pub struct Files {
    files: HashMap<String, Bytes>,
    children: BTreeMap<String, BTreeSet<String>>,
    pub bytes: usize,
}

impl Files {
    pub fn from_entries(entries: Vec<(String, Bytes)>) -> Self {
        let mut f = Files::default();
        for (name, data) in entries {
            f.bytes += data.len();
            let mut dir = String::new();
            for (i, seg) in name.split('/').enumerate() {
                let path = if i == 0 { seg.to_string() } else { format!("{dir}/{seg}") };
                f.children.entry(dir.clone()).or_default().insert(seg.to_string());
                dir = path;
            }
            f.files.insert(name, data);
        }
        f
    }
    pub fn get(&self, p: &str) -> Option<Bytes> {
        self.files.get(p).cloned()
    }
    /// ("f", size) for a file, ("d", 0) for a directory.
    pub fn stat(&self, p: &str) -> Option<(&'static str, usize)> {
        if let Some(b) = self.files.get(p) {
            return Some(("f", b.len()));
        }
        if self.children.contains_key(p) {
            return Some(("d", 0));
        }
        None
    }
    pub fn list(&self, p: &str) -> Option<Vec<String>> {
        self.children.get(p).map(|s| s.iter().cloned().collect())
    }
    pub fn encode<D: AsRef<[u8]>>(entries: &[(String, D)]) -> Vec<u8> {
        let mut out = vec![];
        for (n, d) in entries {
            let d = d.as_ref();
            out.extend_from_slice(&(n.len() as u32).to_le_bytes());
            out.extend_from_slice(n.as_bytes());
            out.extend_from_slice(&(d.len() as u32).to_le_bytes());
            out.extend_from_slice(d);
        }
        out
    }
    pub fn decode(section: Bytes) -> Result<Vec<(String, Bytes)>> {
        let mut out = vec![];
        let mut i = 0usize;
        let rd = |i: usize| -> Result<usize> {
            Ok(u32::from_le_bytes(section.get(i..i + 4).context("truncated files section")?.try_into().unwrap()) as usize)
        };
        while i < section.len() {
            let n = rd(i)?;
            let name = std::str::from_utf8(section.get(i + 4..i + 4 + n).context("truncated files section")?)?.to_string();
            i += 4 + n;
            let d = rd(i)?;
            if i + 4 + d > section.len() {
                bail!("truncated files section");
            }
            out.push((name, section.slice(i + 4..i + 4 + d)));
            i += 4 + d;
        }
        Ok(out)
    }
}

/// Reads a LEB128 u32.
fn leb(b: &[u8], i: &mut usize) -> Result<usize> {
    let (mut v, mut shift) = (0usize, 0);
    loop {
        let x = *b.get(*i).context("truncated module")?;
        *i += 1;
        v |= ((x & 0x7f) as usize) << shift;
        if x & 0x80 == 0 {
            return Ok(v);
        }
        shift += 7;
        if shift > 28 {
            bail!("bad LEB128");
        }
    }
}

/// The custom sections of a Wasm module, by name (the last one of each name wins).
pub fn custom_sections(wasm: &Bytes) -> Result<HashMap<String, Bytes>> {
    if wasm.len() < 8 || &wasm[0..4] != b"\0asm" {
        bail!("not a Wasm module");
    }
    let mut out = HashMap::new();
    let mut i = 8;
    while i < wasm.len() {
        let id = wasm[i];
        i += 1;
        let size = leb(wasm, &mut i)?;
        let end = i.checked_add(size).filter(|e| *e <= wasm.len()).context("truncated module")?;
        if id == 0 {
            let mut j = i;
            let n = leb(wasm, &mut j)?;
            let name = std::str::from_utf8(wasm.get(j..j + n).context("truncated module")?)?.to_string();
            out.insert(name, wasm.slice(j + n..end));
        }
        i = end;
    }
    Ok(out)
}

/// Appends a custom section to a module.
pub fn append_section(wasm: &mut Vec<u8>, name: &str, payload: &[u8]) {
    fn put_leb(out: &mut Vec<u8>, mut v: usize) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(b);
                return;
            }
            out.push(b | 0x80);
        }
    }
    let mut body = vec![];
    put_leb(&mut body, name.len());
    body.extend_from_slice(name.as_bytes());
    body.extend_from_slice(payload);
    wasm.push(0);
    put_leb(wasm, body.len());
    wasm.extend_from_slice(&body);
}

/// What making a module again reads from it.
pub struct Parts {
    pub meta: Meta,
    pub files: Vec<(String, Bytes)>,
    pub inputs: Vec<(String, Bytes)>,
}

/// A module's meta, files and inputs; why not, when it is not one a runner made.
pub fn parts(wasm: &Bytes) -> Result<Parts, String> {
    let sections = custom_sections(wasm).map_err(|e| e.to_string())?;
    let meta: Meta = sections.get(META_SECTION).and_then(|b| serde_json::from_slice(b).ok()).ok_or("it was not built by a Wasm runner")?;
    let list = |name: &str| match sections.get(name) {
        Some(s) => Files::decode(s.clone()).map_err(|e| e.to_string()),
        None => Ok(vec![]),
    };
    Ok(Parts { meta, files: list(FILES_SECTION)?, inputs: list(INPUTS_SECTION)? })
}

pub struct Loaded {
    /// The name it is asked for and kept under: the module a pass names.
    pub sha: String,
    /// The bytes that serve it: that module, or one made from it for this runtime.
    pub wasm: Bytes,
    /// Their SHA-256 (`sha` unless it was made).
    pub own: String,
    /// The module compiled for this runner's engine (what an app's process loads).
    pub compiled: Bytes,
    pub files: Arc<Files>,
    pub size: usize,
}

impl Loaded {
    /// Made for this runtime from the module named `sha`.
    pub fn made(&self) -> bool {
        self.own != self.sha
    }
}

/// Makes a module again for this runner's runtime (bundle.rs `Builder`).
pub trait Remake: Send + Sync {
    /// The module made from `wasm` (named `from`), or why not.
    fn remake<'a>(&'a self, from: &'a str, wasm: &'a Bytes) -> BoxFuture<'a, Result<Vec<u8>, Miss>>;
}

/// The waits before each new try of a module fetch that failed for a reason
/// that may pass: a 5xx on the way to the platform, a connection refused or
/// cut. On the cluster (1 Dec 2026) a new runner's first fetch, 25 s after it
/// started, was answered 503 on its way to the platform, and the member's
/// request failed with it; the same fetch worked a moment later. A 404, a
/// refusal of the token and a timeout are final: waiting does not change them.
const FETCH_WAITS_MS: [u64; 2] = [250, 1000];

/// How one try of a fetch failed.
enum Fetch {
    /// No point trying again.
    Final(Miss),
    /// May pass: try again after a wait.
    Passing(String),
}

/// One fetch-and-compile that every request asking for the same module waits on.
type Loading = Arc<tokio::sync::OnceCell<Result<Arc<Loaded>, Miss>>>;

struct Entry {
    m: Arc<Loaded>,
    used: u64,
}

#[derive(Clone, Debug)]
pub enum Miss {
    /// Not found where modules are kept.
    Unknown(String),
    /// Found but refused: wrong hash, not a runner's module, or its code does
    /// not bundle, compile or start for this runtime.
    Refused(String),
    /// Could not be had now (a fetch, or a making that failed for a reason
    /// that may pass).
    Unavailable(String),
}
impl std::fmt::Display for Miss {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Miss::Unknown(s) | Miss::Refused(s) | Miss::Unavailable(s) => write!(f, "{s}"),
        }
    }
}

/// How long a failure to have a module is remembered: a refusal (its code
/// does not bundle or compile, it is not a runner's module) for minutes; a
/// failure that may pass (a fetch, a time limit, a process that died) for
/// seconds.
pub const REFUSED_FOR: Duration = Duration::from_secs(300);
pub const PASSING_FOR: Duration = Duration::from_secs(10);
/// The most failures remembered, least recently used out first.
pub const FAILURES_MAX: usize = 1000;

pub fn remembered_for(m: &Miss) -> Duration {
    match m {
        Miss::Refused(_) => REFUSED_FOR,
        Miss::Unknown(_) | Miss::Unavailable(_) => PASSING_FOR,
    }
}

/// A remembered failure: why, until when, last used.
type Failure = (Miss, Instant, u64);

/// Failures to have a module, per SHA-256, so a module that cannot be made
/// is not made again for every request.
pub struct Failures {
    max: usize,
    inner: Mutex<(HashMap<String, Failure>, u64)>,
}

impl Failures {
    pub fn new(max: usize) -> Self {
        Failures { max: max.max(1), inner: Mutex::new((HashMap::new(), 0)) }
    }
    pub fn get(&self, sha: &str, now: Instant) -> Option<Miss> {
        let mut g = self.inner.lock().unwrap();
        g.1 += 1;
        let tick = g.1;
        match g.0.get_mut(sha) {
            Some((m, until, used)) if *until > now => {
                *used = tick;
                Some(m.clone())
            }
            Some(_) => {
                g.0.remove(sha);
                None
            }
            None => None,
        }
    }
    pub fn put(&self, sha: &str, m: Miss, now: Instant) {
        let mut g = self.inner.lock().unwrap();
        g.1 += 1;
        let tick = g.1;
        if !g.0.contains_key(sha) && g.0.len() >= self.max {
            // The expired first, else the least recently used.
            g.0.retain(|_, (_, until, _)| *until > now);
            if g.0.len() >= self.max {
                if let Some(k) = g.0.iter().min_by_key(|(_, (_, _, used))| *used).map(|(k, _)| k.clone()) {
                    g.0.remove(&k);
                }
            }
        }
        let until = now + remembered_for(&m);
        g.0.insert(sha.to_string(), (m, until, tick));
    }
    pub fn forget(&self, sha: &str) {
        self.inner.lock().unwrap().0.remove(sha);
    }
    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().0.len()
    }
}

pub struct Store {
    engine: Engine,
    /// This runner's runtime id (bundle.rs `runtime_id`).
    runtime: String,
    http: reqwest::Client,
    url: Option<String>,
    token: String,
    cap: usize,
    /// Makes a module made for another runtime again (None: refuses it).
    maker: Option<Arc<dyn Remake>>,
    /// Waits before each new try of a failed fetch (`FETCH_WAITS_MS`).
    fetch_waits: Vec<Duration>,
    cache: Mutex<(HashMap<String, Entry>, u64, usize)>,
    loading: tokio::sync::Mutex<HashMap<String, Loading>>,
    failures: Failures,
}

impl Store {
    pub fn new(engine: Engine, runtime: String, url: Option<String>, token: String, cap: usize, maker: Option<Arc<dyn Remake>>) -> Result<Self> {
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(30)).build()?;
        Ok(Store {
            engine,
            runtime,
            http,
            url,
            token,
            cap,
            maker,
            fetch_waits: FETCH_WAITS_MS.iter().map(|&ms| Duration::from_millis(ms)).collect(),
            cache: Mutex::new((HashMap::new(), 0, 0)),
            loading: tokio::sync::Mutex::new(HashMap::new()),
            failures: Failures::new(FAILURES_MAX),
        })
    }

    pub fn cached(&self, sha: &str) -> Option<Arc<Loaded>> {
        let mut g = self.cache.lock().unwrap();
        g.1 += 1;
        let tick = g.1;
        g.0.get_mut(sha).map(|e| {
            e.used = tick;
            e.m.clone()
        })
    }

    pub fn stats(&self) -> (usize, usize) {
        let g = self.cache.lock().unwrap();
        (g.0.len(), g.2)
    }

    /// How many failures are remembered.
    pub fn failures(&self) -> usize {
        self.failures.len()
    }

    fn insert(&self, m: Arc<Loaded>) {
        let mut g = self.cache.lock().unwrap();
        g.1 += 1;
        let tick = g.1;
        let size = m.size;
        if let Some(old) = g.0.insert(m.sha.clone(), Entry { m, used: tick }) {
            g.2 -= old.m.size;
        }
        g.2 += size;
        while g.2 > self.cap && g.0.len() > 1 {
            let victim = g.0.iter().min_by_key(|(_, e)| e.used).map(|(k, _)| k.clone()).unwrap();
            if let Some(e) = g.0.remove(&victim) {
                g.2 -= e.m.size;
            }
        }
    }

    /// A module this runner made itself (a build): checked, compiled and kept under its own name.
    pub fn load(&self, wasm: Bytes) -> Result<Arc<Loaded>, Miss> {
        let sha = wasm_common::sha256_hex(&wasm);
        self.load_as(&sha, wasm)
    }

    /// Checks and compiles `wasm`, a module of this runtime, and keeps it under `key`.
    fn load_as(&self, key: &str, wasm: Bytes) -> Result<Arc<Loaded>, Miss> {
        let own = wasm_common::sha256_hex(&wasm);
        let sections = custom_sections(&wasm).map_err(|e| Miss::Refused(format!("module {own}: {e}")))?;
        let meta: Meta = sections
            .get(META_SECTION)
            .and_then(|b| serde_json::from_slice(b).ok())
            .ok_or_else(|| Miss::Refused(format!("module {own} was not built by a Wasm runner")))?;
        if meta.runtime.as_deref() != Some(self.runtime.as_str()) {
            return Err(Miss::Refused(format!(
                "module {own} was made for runtime {}, not this runner's ({})",
                meta.runtime.as_deref().unwrap_or("of version 1"),
                self.runtime
            )));
        }
        let files = match sections.get(FILES_SECTION) {
            Some(s) => Files::from_entries(Files::decode(s.clone()).map_err(|e| Miss::Refused(format!("module {own}: {e}")))?),
            None => Files::default(),
        };
        let compiled = Bytes::from(self.engine.precompile_module(&wasm).map_err(|e| Miss::Refused(format!("module {own} does not compile: {e}")))?);
        // The files are slices of the module's bytes; the compiled code comes on top.
        let size = wasm.len() + compiled.len();
        let m = Arc::new(Loaded { sha: key.to_string(), wasm, own, compiled, files: Arc::new(files), size });
        self.failures.forget(key);
        self.insert(m.clone());
        Ok(m)
    }

    /// The module named `sha`, ready for this runtime: from memory, or
    /// fetched, made again if it was made for another runtime, checked and
    /// compiled (once, however many requests ask at the same time). A failure
    /// is remembered for a while (`remembered_for`).
    pub async fn get(&self, sha: &str) -> Result<Arc<Loaded>, Miss> {
        if let Some(m) = self.cached(sha) {
            return Ok(m);
        }
        if let Some(miss) = self.failures.get(sha, Instant::now()) {
            return Err(miss);
        }
        let cell = {
            let mut l = self.loading.lock().await;
            l.entry(sha.to_string()).or_insert_with(|| Arc::new(tokio::sync::OnceCell::new())).clone()
        };
        let r = cell
            .get_or_init(|| async {
                let t0 = Instant::now();
                let r = self.obtain(sha).await;
                match &r {
                    Ok(m) => wasm_common::log::info(
                        "module loaded",
                        serde_json::json!({ "mod": sha, "bytes": m.size, "ms": t0.elapsed().as_secs_f64() * 1e3, "made": m.made().then(|| m.own.clone()) }),
                    ),
                    Err(miss) => self.failures.put(sha, miss.clone(), Instant::now()),
                }
                r
            })
            .await
            .clone();
        self.loading.lock().await.remove(sha);
        r
    }

    async fn obtain(&self, sha: &str) -> Result<Arc<Loaded>, Miss> {
        let Some(base) = &self.url else {
            return Err(Miss::Unknown(format!("unknown module {sha}")));
        };
        let (bytes, named) = self.fetch(base, sha, Some(&self.runtime)).await?;
        if named == sha {
            return self.own_or_make(sha, bytes).await;
        }
        // A module the platform made from `sha`: taken only if it says it was made from it, for this runtime.
        match made_for(&bytes, sha, &self.runtime) {
            Ok(()) => return tokio::task::block_in_place(|| self.load_as(sha, bytes)),
            Err(why) => wasm_common::log::warn("a made module was refused; making it here", serde_json::json!({ "mod": sha, "made": named, "reason": why })),
        }
        let (bytes, named) = self.fetch(base, sha, None).await?;
        if named != sha {
            return Err(Miss::Refused(format!("module {sha}: the platform answered module {named} for it")));
        }
        self.own_or_make(sha, bytes).await
    }

    /// `wasm` (named `sha`) as it is when it is this runtime's, else made again.
    async fn own_or_make(&self, sha: &str, wasm: Bytes) -> Result<Arc<Loaded>, Miss> {
        let meta = parts(&wasm).map_err(|e| Miss::Refused(format!("module {sha}: {e}")))?.meta;
        if meta.runtime.as_deref() == Some(self.runtime.as_str()) {
            return tokio::task::block_in_place(|| self.load_as(sha, wasm));
        }
        let Some(maker) = &self.maker else {
            return Err(Miss::Refused(format!("module {sha} was made for another runtime, and this runner ({}) makes none", self.runtime)));
        };
        let made = maker.remake(sha, &wasm).await?;
        tokio::task::block_in_place(|| self.load_as(sha, Bytes::from(made)))
    }

    /// The bytes the module endpoint sends for `sha` (asking for the one made
    /// for `runtime` when given, in `x-wasm-runtime`), and the name it gives them
    /// (`x-module-sha256`, else `sha`), which they must hash to.
    async fn fetch(&self, base: &str, sha: &str, runtime: Option<&str>) -> Result<(Bytes, String), Miss> {
        let mut waits = self.fetch_waits.iter();
        let (bytes, named) = loop {
            match self.fetch_once(base, sha, runtime).await {
                Ok(b) => break b,
                Err(Fetch::Final(m)) => return Err(m),
                Err(Fetch::Passing(why)) => {
                    let Some(&wait) = waits.next() else { return Err(Miss::Unavailable(why)) };
                    wasm_common::log::warn("module fetch failed, trying again", serde_json::json!({ "mod": sha, "reason": why, "in_ms": wait.as_millis() as u64 }));
                    tokio::time::sleep(wait).await;
                }
            }
        };
        let got = wasm_common::sha256_hex(&bytes);
        if got != named {
            return Err(Miss::Refused(format!("module {sha}: the bytes fetched hash to {got}, not {named}")));
        }
        Ok((bytes, named))
    }

    /// One try at the module's bytes.
    async fn fetch_once(&self, base: &str, sha: &str, runtime: Option<&str>) -> Result<(Bytes, String), Fetch> {
        let failed = |e: reqwest::Error| {
            let why = format!("fetching module {sha}: {e}");
            if e.is_timeout() { Fetch::Final(Miss::Unavailable(why)) } else { Fetch::Passing(why) }
        };
        let mut get = self.http.get(format!("{base}/{sha}")).bearer_auth(&self.token);
        if let Some(r) = runtime {
            get = get.header("x-wasm-runtime", r);
        }
        let res = get.send().await.map_err(failed)?;
        match res.status().as_u16() {
            200 => {}
            404 => return Err(Fetch::Final(Miss::Unknown(format!("unknown module {sha}")))),
            s if s >= 500 => return Err(Fetch::Passing(format!("fetching module {sha}: status {s}"))),
            s => return Err(Fetch::Final(Miss::Unavailable(format!("fetching module {sha}: status {s}")))),
        }
        let named = match res.headers().get("x-module-sha256").map(|v| v.to_str().unwrap_or("").to_string()) {
            None => sha.to_string(),
            Some(n) if is_sha(&n) => n,
            Some(n) => return Err(Fetch::Final(Miss::Refused(format!("module {sha}: the platform named it {n:?}")))),
        };
        Ok((res.bytes().await.map_err(failed)?, named))
    }
}

/// A SHA-256 as hex, as modules are named.
pub fn is_sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Whether `wasm` says it was made from `sha` for `runtime`.
fn made_for(wasm: &Bytes, sha: &str, runtime: &str) -> Result<(), String> {
    let meta = parts(wasm)?.meta;
    if meta.from.as_deref() != Some(sha) {
        return Err(format!("it says it was made from {}", meta.from.as_deref().unwrap_or("nothing")));
    }
    if meta.runtime.as_deref() != Some(runtime) {
        return Err(format!("it was made for runtime {}", meta.runtime.as_deref().unwrap_or("none")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sections_round_trip() {
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        let files = Files::encode(&[("public/index.html".to_string(), b"<p>hi</p>".to_vec()), ("words.json".into(), b"{}".to_vec())]);
        append_section(&mut wasm, FILES_SECTION, &files);
        append_section(&mut wasm, INPUTS_SECTION, &Files::encode(&[(".config.js".to_string(), b"x".to_vec())]));
        append_section(&mut wasm, META_SECTION, br#"{"abi":1,"engine":"x","entry":"server.js"}"#);
        let wasm = Bytes::from(wasm);
        let s = custom_sections(&wasm).unwrap();
        let meta: Meta = serde_json::from_slice(&s[META_SECTION]).unwrap();
        assert_eq!(meta.entry, "server.js");
        let f = Files::from_entries(Files::decode(s[FILES_SECTION].clone()).unwrap());
        assert_eq!(f.get("public/index.html").unwrap().as_ref(), b"<p>hi</p>");
        assert_eq!(f.stat("public"), Some(("d", 0)));
        assert_eq!(f.stat("words.json"), Some(("f", 2)));
        assert_eq!(f.stat("nope"), None);
        assert_eq!(f.list("").unwrap(), vec!["public".to_string(), "words.json".to_string()]);
        assert_eq!(f.list("public").unwrap(), vec!["index.html".to_string()]);
        let p = parts(&wasm).unwrap();
        assert_eq!((p.files.len(), p.inputs.len(), p.inputs[0].0.as_str()), (2, 1, ".config.js"));
    }

    /// The meta as a runner from before version 2 reads it.
    #[derive(Deserialize)]
    struct OldMeta {
        abi: u32,
        engine: String,
        entry: String,
    }

    #[test]
    fn meta_versions() {
        // Version 1 reads, with no runtime: it is made again.
        let v1: Meta = serde_json::from_str(r#"{"abi":1,"engine":"e0","entry":"server.js"}"#).unwrap();
        assert_eq!((v1.v, v1.runtime.as_deref(), v1.from.as_deref(), v1.entry.as_str()), (None, None, None, "server.js"));
        // Version 2 as written: the runtime, the module it was made from, and the old pair.
        let v2 = Meta { v: Some(META_VERSION), runtime: Some("0123456789abcdef".into()), entry: "app.js".into(), from: Some("f".repeat(64)), abi: ABI, engine: "e1".into(), framework: None };
        let text = serde_json::to_string(&v2).unwrap();
        assert_eq!(text, format!(r#"{{"v":2,"runtime":"0123456789abcdef","entry":"app.js","from":"{}","abi":1,"engine":"e1"}}"#, "f".repeat(64)));
        assert_eq!(serde_json::from_str::<Meta>(&text).unwrap(), v2);
        let built = Meta { from: None, ..v2.clone() };
        assert!(!serde_json::to_string(&built).unwrap().contains("from"), "a built module names no module it was made from");
        // A runner from before version 2 reads its pair, and refuses another engine's module as before.
        let old: OldMeta = serde_json::from_str(&text).unwrap();
        assert_eq!((old.abi, old.engine.as_str(), old.entry.as_str()), (1, "e1", "app.js"));
    }

    fn module(runtime: Option<&str>, from: Option<&str>, filler: usize) -> Bytes {
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        append_section(&mut wasm, FILES_SECTION, &Files::encode(&[("f".to_string(), vec![1u8; filler])]));
        let meta = match runtime {
            Some(r) => Meta { v: Some(2), runtime: Some(r.into()), entry: "server.js".into(), from: from.map(str::to_string), abi: ABI, engine: "e".into(), framework: None },
            None => Meta { entry: "server.js".into(), abi: ABI, engine: "e".into(), ..Default::default() },
        };
        append_section(&mut wasm, META_SECTION, &serde_json::to_vec(&meta).unwrap());
        Bytes::from(wasm)
    }

    fn store(url: Option<String>, cap: usize, maker: Option<Arc<dyn Remake>>) -> Store {
        let mut s = Store::new(Engine::default(), "r1".into(), url, "t".into(), cap, maker).unwrap();
        s.fetch_waits = vec![Duration::from_millis(1), Duration::from_millis(1)];
        s
    }

    #[test]
    fn least_recently_used_goes_first() {
        let one = store(None, 1 << 20, None).load(module(Some("r1"), None, 1000)).unwrap().size;
        // Room for two modules, not three.
        let store = store(None, one * 5 / 2, None);
        let a = store.load(module(Some("r1"), None, 1000)).unwrap().sha.clone();
        let b = store.load(module(Some("r1"), None, 1001)).unwrap().sha.clone();
        assert!(store.cached(&a).is_some()); // a is now the most recently used
        let c = store.load(module(Some("r1"), None, 1002)).unwrap().sha.clone();
        assert!(store.cached(&b).is_none(), "b was used least recently");
        assert!(store.cached(&a).is_some() && store.cached(&c).is_some());
        assert_eq!(store.stats().0, 2);
    }

    #[test]
    fn a_build_is_this_runtimes_and_a_runners() {
        let store = store(None, 1 << 20, None);
        assert!(store.load(module(Some("r1"), None, 10)).is_ok());
        assert!(matches!(store.load(module(Some("r2"), None, 10)), Err(Miss::Refused(_))));
        assert!(matches!(store.load(Bytes::from_static(b"\0asm\x01\0\0\0")), Err(Miss::Refused(_))));
        assert!(matches!(store.load(Bytes::from_static(b"not wasm")), Err(Miss::Refused(_))));
    }

    #[tokio::test]
    async fn unknown_without_an_endpoint() {
        let store = store(None, 1 << 20, None);
        assert!(matches!(store.get(&"0".repeat(64)).await, Err(Miss::Unknown(_))));
    }

    /// One answer of the stand-in endpoint: status, headers, body.
    type Answer = (u16, Vec<(&'static str, String)>, Bytes);

    /// A stand-in for the platform's module endpoint: each connection gets the
    /// next answer, then is closed. Keeps each request's target and the
    /// runtime it named (`x-wasm-runtime`), as "<target> <runtime>".
    async fn endpoint(answers: Vec<Answer>) -> (String, Arc<Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/internal/wasm/modules", l.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(vec![]));
        let s2 = seen.clone();
        tokio::spawn(async move {
            let mut answers = answers.into_iter();
            while let Ok((mut s, _)) = l.accept().await {
                let (status, headers, body) = answers.next().unwrap_or((500, vec![], Bytes::new()));
                let mut head = Vec::new();
                let mut buf = [0u8; 1024];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(k) => head.extend_from_slice(&buf[..k]),
                    }
                }
                let text = String::from_utf8_lossy(&head).to_string();
                let target = text.lines().next().unwrap_or("").split(' ').nth(1).unwrap_or("").to_string();
                let runtime = text.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("x-wasm-runtime:").map(|v| v.trim().to_string())).unwrap_or_default();
                s2.lock().unwrap().push(format!("{target} {runtime}").trim_end().to_string());
                let extra: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
                let _ = s.write_all(format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\n{extra}connection: close\r\n\r\n", body.len()).as_bytes()).await;
                let _ = s.write_all(&body).await;
                let _ = s.shutdown().await;
            }
        });
        (url, seen)
    }

    fn plain(status: u16, body: Bytes) -> Answer {
        (status, vec![], body)
    }

    /// Makes a module again by writing its meta for runtime r1, as bundle.rs does (no bundling).
    struct Stamp;
    impl Remake for Stamp {
        fn remake<'a>(&'a self, from: &'a str, wasm: &'a Bytes) -> BoxFuture<'a, Result<Vec<u8>, Miss>> {
            Box::pin(async move {
                let p = parts(wasm).map_err(Miss::Refused)?;
                if p.meta.entry == "broken.js" {
                    return Err(Miss::Refused("the server code did not bundle".into()));
                }
                let mut out = b"\0asm\x01\0\0\0".to_vec();
                append_section(&mut out, FILES_SECTION, &Files::encode(&p.files));
                let meta = Meta { v: Some(2), runtime: Some("r1".into()), entry: p.meta.entry, from: Some(from.into()), abi: ABI, engine: "e".into(), framework: None };
                append_section(&mut out, META_SECTION, &serde_json::to_vec(&meta).unwrap());
                Ok(out)
            })
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_module_of_this_runtime_is_used_as_it_is() {
        let m = module(Some("r1"), None, 10);
        let sha = wasm_common::sha256_hex(&m);
        let (url, seen) = endpoint(vec![plain(200, m.clone())]).await;
        let store = store(Some(url), 1 << 20, Some(Arc::new(Stamp)));
        let got = store.get(&sha).await.unwrap();
        assert!(!got.made() && got.wasm == m);
        assert_eq!(*seen.lock().unwrap(), vec![format!("/internal/wasm/modules/{sha} r1")]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn another_runtimes_module_is_made_again() {
        for old in [module(None, None, 10), module(Some("r0"), None, 10)] {
            let sha = wasm_common::sha256_hex(&old);
            let (url, _) = endpoint(vec![plain(200, old.clone())]).await;
            let got = store(Some(url.clone()), 1 << 20, Some(Arc::new(Stamp))).get(&sha).await.unwrap();
            assert!(got.made() && got.sha == sha && got.own == wasm_common::sha256_hex(&got.wasm));
            let meta = parts(&got.wasm).unwrap().meta;
            assert_eq!((meta.from.as_deref(), meta.runtime.as_deref()), (Some(sha.as_str()), Some("r1")));
            assert_eq!(got.files.get("f").unwrap().len(), 10);
            // Without a maker it is refused, saying why.
            let (url, _) = endpoint(vec![plain(200, old.clone())]).await;
            let r = store(Some(url), 1 << 20, None).get(&sha).await;
            assert!(matches!(&r, Err(Miss::Refused(why)) if why.contains("another runtime")));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_module_the_platform_made_is_checked() {
        let orig = module(None, None, 10);
        let sha = wasm_common::sha256_hex(&orig);
        // Made from it for r1: taken, in one fetch.
        let made = module(Some("r1"), Some(&sha), 10);
        let made_sha = wasm_common::sha256_hex(&made);
        let (url, seen) = endpoint(vec![(200, vec![("x-module-sha256", made_sha.clone())], made.clone())]).await;
        let got = store(Some(url), 1 << 20, None).get(&sha).await.unwrap();
        assert!(got.made() && got.own == made_sha && got.sha == sha);
        assert_eq!(seen.lock().unwrap().len(), 1);
        // Made from another module, or for another runtime: the module itself is fetched and made here.
        for wrong in [module(Some("r1"), Some(&"0".repeat(64)), 10), module(Some("r2"), Some(&sha), 10)] {
            let wrong_sha = wasm_common::sha256_hex(&wrong);
            let (url, seen) = endpoint(vec![(200, vec![("x-module-sha256", wrong_sha.clone())], wrong), plain(200, orig.clone())]).await;
            let got = store(Some(url), 1 << 20, Some(Arc::new(Stamp))).get(&sha).await.unwrap();
            assert!(got.made() && got.own != wrong_sha);
            let seen = seen.lock().unwrap().clone();
            assert_eq!(seen, vec![format!("/internal/wasm/modules/{sha} r1"), format!("/internal/wasm/modules/{sha}")]);
        }
        // Bytes that do not hash to the name given: refused.
        let (url, _) = endpoint(vec![(200, vec![("x-module-sha256", "a".repeat(64))], made)]).await;
        assert!(matches!(store(Some(url), 1 << 20, None).get(&sha).await, Err(Miss::Refused(_))));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fetch_that_may_pass_is_tried_again() {
        let m = module(Some("r1"), None, 10);
        let sha = wasm_common::sha256_hex(&m);
        // A 503 then the module: loaded on the second try.
        let (url, seen) = endpoint(vec![plain(503, Bytes::new()), plain(200, m.clone())]).await;
        assert!(store(Some(url), 1 << 20, None).get(&sha).await.is_ok());
        assert_eq!(seen.lock().unwrap().len(), 2);
        // Three 5xx in a row: given up after the two waits, and the request is told why.
        let (url, seen) = endpoint(vec![plain(503, Bytes::new()), plain(502, Bytes::new()), plain(503, Bytes::new())]).await;
        assert!(matches!(store(Some(url), 1 << 20, None).get(&sha).await, Err(Miss::Unavailable(why)) if why.contains("status 503")));
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fetch_that_cannot_pass_is_not() {
        let sha = wasm_common::sha256_hex(&module(Some("r1"), None, 10));
        for (status, unknown) in [(404, true), (401, false)] {
            let (url, seen) = endpoint(vec![plain(status, Bytes::new()), plain(200, module(Some("r1"), None, 10))]).await;
            let r = store(Some(url), 1 << 20, None).get(&sha).await;
            assert!(if unknown { matches!(r, Err(Miss::Unknown(_))) } else { matches!(r, Err(Miss::Unavailable(_))) }, "status {status}");
            assert_eq!(seen.lock().unwrap().len(), 1, "status {status}: one try");
        }
        // Bytes that hash to another name: refused, not tried again.
        let (url, seen) = endpoint(vec![plain(200, module(Some("r1"), None, 11)), plain(200, module(Some("r1"), None, 10))]).await;
        assert!(matches!(store(Some(url), 1 << 20, None).get(&sha).await, Err(Miss::Refused(_))));
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failures_are_remembered() {
        // A module that cannot be made: the next request is answered from memory, with no fetch.
        let mut broken = b"\0asm\x01\0\0\0".to_vec();
        append_section(&mut broken, META_SECTION, br#"{"abi":1,"engine":"e","entry":"broken.js"}"#);
        let broken = Bytes::from(broken);
        let sha = wasm_common::sha256_hex(&broken);
        let (url, seen) = endpoint(vec![plain(200, broken.clone()), plain(200, broken)]).await;
        let store = store(Some(url), 1 << 20, Some(Arc::new(Stamp)));
        assert!(matches!(store.get(&sha).await, Err(Miss::Refused(_))));
        assert!(matches!(store.get(&sha).await, Err(Miss::Refused(why)) if why.contains("did not bundle")));
        assert_eq!(seen.lock().unwrap().len(), 1, "remembered");
        assert_eq!(store.failures(), 1);
    }

    #[test]
    fn failure_memory_times_and_bound() {
        let t0 = Instant::now();
        let f = Failures::new(3);
        f.put("refused", Miss::Refused("no".into()), t0);
        f.put("passing", Miss::Unavailable("later".into()), t0);
        f.put("unknown", Miss::Unknown("404".into()), t0);
        let at = |s: u64| t0 + Duration::from_secs(s);
        assert!(f.get("passing", at(9)).is_some() && f.get("unknown", at(9)).is_some());
        assert!(f.get("passing", at(11)).is_none(), "a passing failure for seconds");
        assert!(f.get("refused", at(299)).is_some());
        assert!(f.get("refused", at(301)).is_none(), "a refusal for minutes");
        // The bound: least recently used out first.
        let f = Failures::new(3);
        for k in ["a", "b", "c"] {
            f.put(k, Miss::Refused(k.into()), t0);
        }
        assert!(f.get("a", t0).is_some()); // a is now the most recently used
        f.put("d", Miss::Refused("d".into()), t0);
        assert_eq!(f.len(), 3);
        assert!(f.get("b", t0).is_none(), "b was used least recently");
        assert!(f.get("a", t0).is_some() && f.get("c", t0).is_some() && f.get("d", t0).is_some());
        // The expired go first.
        let f = Failures::new(2);
        f.put("old", Miss::Unavailable("x".into()), t0);
        f.put("kept", Miss::Refused("y".into()), t0);
        f.put("new", Miss::Refused("z".into()), at(60));
        assert!(f.get("kept", at(60)).is_some() && f.get("new", at(60)).is_some());
        assert_eq!(Failures::new(FAILURES_MAX).max, 1000);
    }

    #[test]
    fn long_sections() {
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        let big = vec![7u8; 300_000];
        append_section(&mut wasm, "x", &big);
        let s = custom_sections(&Bytes::from(wasm)).unwrap();
        assert_eq!(s["x"].len(), 300_000);
    }
}
