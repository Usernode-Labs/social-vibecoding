//! A new-framework app's function calls (B5, B6; build contract, section 9):
//! what the runner checks before a function's code runs, and what it keeps
//! about a call. The call itself is `main.rs` `function_call`; the guest's
//! side is `guest/functions.js`; the build is bundle.rs, "Functions".
//!
//! DECLARATIONS. The pass's `decl` names the release's normalized
//! declarations by SHA-256. They are read once per hash from
//! `GET ${PLATFORM_INTERNAL_URL}/internal/declarations/<hash>`, with the
//! runner's token as the module fetch sends it, checked against the hash
//! (the body is the canonical JSON itself), and kept (the 512 most recently
//! used). This file reads each function's `call` and `input` and nothing
//! else.
//!
//! WHO MAY CALL. `members` (the default): a member or an admin; `admin`: an
//! admin. A guest or a signed-in person who is not a member never calls one
//! (401 `account_required`, as the table service answers a guest, and 403
//! `join_required`, which the SDK turns into the same prompts as a table
//! write); a member calling an admin function is 403 `forbidden`.
//!
//! INPUT. A JSON object of at most 1 MiB, each parameter checked by its
//! declared type with the table service's own column rules
//! (`wasm_tables::values`), so a function's input and a table's row are
//! held to one set: `int` within ±(2^53 − 1) (12.0 is 12, "12" is refused),
//! `text` within its `maxLength` and without NUL, a time with its offset, a
//! date as `YYYY-MM-DD`, `min`, `max` and `oneOf`. An unknown key, a missing
//! required one or a value that breaks its rule is 400 naming the field. A
//! value goes to the function as JSON of its type (an `int` a number).
//!
//! CALLS IN FLIGHT. All of an app's requests reach one runner, which keeps
//! its calls by (database, person, operation ID): a repeat sent while the
//! first still runs waits for it and gets its answer (`InFlight`).
//!
//! RECORDS. The data service keeps two under the operation (bound to the
//! person): the start, `{now}`, written just before the call's first write,
//! transaction or outside call (calls.rs), and the answer, `{s, b}` (status
//! and body), written when a call that started returns. A repeat finds the
//! answer before any code runs, or the start's `now` for a call that died
//! midway (`record_get`).

use crate::data::DataClient;
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, OnceCell};
use wasm_common::log;
use wasm_common::pass::Role;
use wasm_tables::decl::{ColType, Column, DEFAULT_MAX_LENGTH, ZONE_MAX_LENGTH};
pub use wasm_tables::reply::ApiError;
use wasm_tables::values;

/// The most a call's input may be.
pub const MAX_INPUT: usize = 1 << 20;
const MAX_KEPT: usize = 512;
/// Normalized declarations are small; anything near this is not one.
const MAX_DECL_BYTES: usize = 4 << 20;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// Where a call's path starts.
pub const PREFIX: &str = "/_homeroom/v1/f/";

/// Who may call a function (B6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Call {
    Members,
    Admin,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Function {
    pub call: Call,
    /// Its parameters, by name.
    pub input: BTreeMap<String, Column>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Decls {
    pub functions: HashMap<String, Function>,
}

/// `[a-z][A-Za-z0-9]{0,63}`: a function's name (B6), and so its file's.
pub fn valid_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 64 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_alphanumeric())
}

/// The function a call's path names: `/_homeroom/v1/f/<name>`, nothing after it.
pub fn name_of(path: &str) -> Option<&str> {
    path.strip_prefix(PREFIX).filter(|n| valid_name(n))
}

#[derive(Deserialize)]
struct RawDecls {
    #[serde(default)]
    v: Option<u64>,
    #[serde(default)]
    functions: BTreeMap<String, RawFunction>,
}

#[derive(Deserialize)]
struct RawFunction {
    #[serde(default)]
    call: Option<String>,
    #[serde(default)]
    input: BTreeMap<String, RawParam>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawParam {
    #[serde(rename = "type")]
    ty: String,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    max_length: Option<u64>,
    #[serde(default)]
    min: Option<f64>,
    #[serde(default)]
    max: Option<f64>,
    #[serde(default)]
    one_of: Option<Vec<Value>>,
    #[serde(default)]
    to: Option<String>,
}

/// Reads the functions of normalized declarations (the tables are the
/// table service's). An error here is the platform's: the release stored
/// something this runner cannot serve.
pub fn parse(json: &[u8]) -> Result<Decls, String> {
    let raw: RawDecls = serde_json::from_slice(json).map_err(|e| format!("declarations are not readable: {e}"))?;
    if let Some(v) = raw.v.filter(|v| *v != 1) {
        return Err(format!("declarations of version {v}; this runner reads version 1"));
    }
    let mut functions = HashMap::new();
    for (name, f) in raw.functions {
        if !valid_name(&name) {
            return Err(format!("function name {name:?} is not allowed"));
        }
        let call = match f.call.as_deref() {
            None | Some("members") => Call::Members,
            Some("admin") => Call::Admin,
            Some(other) => return Err(format!("function {name}: call {other:?} is not members or admin")),
        };
        let mut input = BTreeMap::new();
        for (pname, p) in f.input {
            let ty = ColType::parse(&p.ty).ok_or_else(|| format!("function {name}: parameter {pname}: type {:?} is unknown", p.ty))?;
            let max_length = match ty {
                ColType::Text => Some(p.max_length.unwrap_or(DEFAULT_MAX_LENGTH)),
                ColType::Zone => Some(ZONE_MAX_LENGTH),
                _ => None,
            };
            input.insert(
                pname.clone(),
                Column { name: pname, ty, system: false, nullable: !p.required, required: p.required, has_default: false, max_length, min: p.min, max: p.max, one_of: p.one_of, to: p.to },
            );
        }
        functions.insert(name, Function { call, input });
    }
    Ok(Decls { functions })
}

/// Whether the pass's role may call a function declared with `call`.
pub fn may_call(call: Call, role: Role) -> Result<(), ApiError> {
    match (call, role) {
        (_, Role::Guest) => Err(ApiError::new(401, "account_required", "sign in to do this")),
        (_, Role::SignedIn) => Err(ApiError::new(403, "join_required", "join this app's community to do this")),
        (Call::Admin, Role::Member) => Err(ApiError::forbidden("only the app's admins may call this function")),
        (_, Role::Member | Role::Admin) => Ok(()),
    }
}

/// The call's input, checked against `f`'s parameters and written as JSON
/// of their types: an empty body is no parameters.
pub fn check_input(f: &Function, body: &[u8]) -> Result<Value, ApiError> {
    if body.len() > MAX_INPUT {
        return Err(ApiError::new(413, "too_large", format!("a function's input is at most {} MiB", MAX_INPUT >> 20)));
    }
    let v: Value = if body.iter().all(u8::is_ascii_whitespace) {
        Value::Object(Map::new())
    } else {
        serde_json::from_slice(body).map_err(|_| ApiError::bad_request("the body is not JSON", None))?
    };
    let Value::Object(given) = v else { return Err(ApiError::bad_request("the input is an object of the function's parameters", None)) };
    for k in given.keys() {
        if !f.input.contains_key(k) {
            return Err(ApiError::bad_request(format!("unknown parameter {k:?}"), Some(k)));
        }
    }
    let mut out = Map::new();
    for (name, c) in &f.input {
        let Some(v) = given.get(name) else {
            if c.required {
                return Err(ApiError::bad_request(format!("{name} is required"), Some(name)));
            }
            continue;
        };
        match values::from_json(c, v) {
            Err(why) => return Err(ApiError::bad_request(format!("{name} {why}"), Some(name))),
            Ok(None) => {
                out.insert(name.clone(), Value::Null);
            }
            Ok(Some(text)) => {
                let converted = match c.ty {
                    // 12.0 is 12: the integer the rule read.
                    ColType::Int | ColType::Ref | ColType::User => text.parse::<i64>().map(Value::from).unwrap_or_else(|_| v.clone()),
                    _ => v.clone(),
                };
                out.insert(name.clone(), converted);
            }
        }
    }
    Ok(Value::Object(out))
}

// ---------------------------------------------------------------- declarations

type Cell = Arc<OnceCell<Arc<Decls>>>;

pub struct DeclStore {
    base: Option<String>,
    token: String,
    http: reqwest::Client,
    kept: Mutex<HashMap<String, (Cell, u64)>>,
    tick: AtomicU64,
    pub fetches: AtomicU64,
}

impl DeclStore {
    pub fn new(base: Option<String>, token: String) -> Self {
        DeclStore {
            base: base.map(|b| b.trim_end_matches('/').to_string()),
            token,
            http: reqwest::Client::builder().timeout(FETCH_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().expect("an HTTP client"),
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

    /// The declarations `hash` names. Concurrent calls for one hash wait on
    /// one fetch; a failed fetch is tried again by the next call.
    pub async fn get(&self, hash: &str) -> Result<Arc<Decls>, ApiError> {
        if !crate::modules::is_sha(hash) {
            return Err(ApiError::bad_gateway("the pass names no declarations"));
        }
        let cell = self.cell(hash);
        cell.get_or_try_init(|| self.fetch(hash)).await.cloned()
    }

    async fn fetch(&self, hash: &str) -> Result<Arc<Decls>, ApiError> {
        let Some(base) = &self.base else { return Err(ApiError::bad_gateway("this runner reads no declarations (PLATFORM_INTERNAL_URL is not set)")) };
        self.fetches.fetch_add(1, Relaxed);
        let fail = |why: String| log::warn("declarations fetch failed", json!({ "decl": hash, "reason": why }));
        let res = match self.http.get(format!("{base}/internal/declarations/{hash}")).bearer_auth(&self.token).send().await {
            Ok(r) => r,
            Err(e) => {
                fail(e.to_string());
                return Err(ApiError::unavailable("the app's declarations could not be read; try again"));
            }
        };
        match res.status().as_u16() {
            200 => {}
            404 => {
                fail("404".into());
                return Err(ApiError::bad_gateway("the platform does not know this release's declarations"));
            }
            s @ (401 | 403) => {
                fail(format!("status {s}: check WASM_RUNNER_TOKEN"));
                return Err(ApiError::bad_gateway("the platform refused this runner's token"));
            }
            s => {
                fail(format!("status {s}"));
                return Err(ApiError::unavailable("the app's declarations could not be read; try again"));
            }
        }
        let body = match res.bytes().await {
            Ok(b) if b.len() <= MAX_DECL_BYTES => b,
            Ok(_) => {
                fail("too large".into());
                return Err(ApiError::bad_gateway("the declarations are too large"));
            }
            Err(e) => {
                fail(e.to_string());
                return Err(ApiError::unavailable("the app's declarations could not be read; try again"));
            }
        };
        if wasm_common::sha256_hex(&body) != hash {
            fail("hash mismatch".into());
            return Err(ApiError::bad_gateway("the declarations do not match their hash"));
        }
        parse(&body).map(Arc::new).map_err(|why| {
            fail(why);
            ApiError::bad_gateway("the declarations cannot be served")
        })
    }
}

// ---------------------------------------------------------------- calls in flight

/// A call's answer: its status and JSON body.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub body: Bytes,
    /// A header or two besides the content type (`retry-after`).
    pub retry_after: Option<u32>,
}

impl Answer {
    pub fn of_error(e: &ApiError) -> Self {
        Answer { status: e.status, body: Bytes::from(e.body()), retry_after: e.retry_after }
    }
    /// As the answer record keeps it: `{s, b}`.
    pub fn record(&self) -> Value {
        let b: Value = serde_json::from_slice(&self.body).unwrap_or(Value::Null);
        json!({ "s": self.status, "b": b })
    }
    /// An answer record read back.
    pub fn from_record(v: &Value) -> Option<Self> {
        let status = v.get("s")?.as_u64().filter(|s| (200..600).contains(s))? as u16;
        let b = v.get("b")?;
        Some(Answer { status, body: Bytes::from(b.to_string()), retry_after: None })
    }
}

/// A call in flight: the app database, the person, the operation ID.
pub type Key = (String, Option<i64>, String);
type Slot = watch::Receiver<Option<Arc<Answer>>>;

#[derive(Default)]
pub struct InFlight {
    calls: Mutex<HashMap<Key, (u64, Slot)>>,
    seq: AtomicU64,
}

/// The first call of its operation here: it answers for every repeat
/// (`finish`), and its place goes when it does, answered or not.
pub struct First {
    inflight: Arc<InFlight>,
    key: Key,
    id: u64,
    tx: watch::Sender<Option<Arc<Answer>>>,
}

pub enum Joined {
    First(First),
    /// A repeat of a call still running here: its answer, when it comes.
    Repeat(Slot),
}

impl InFlight {
    pub fn join(self: &Arc<Self>, key: Key) -> Joined {
        let mut m = self.calls.lock().unwrap();
        if let Some((_, rx)) = m.get(&key) {
            return Joined::Repeat(rx.clone());
        }
        let (tx, rx) = watch::channel(None);
        let id = self.seq.fetch_add(1, Relaxed);
        m.insert(key.clone(), (id, rx));
        Joined::First(First { inflight: self.clone(), key, id, tx })
    }

    pub fn len(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

impl First {
    pub fn finish(self, a: Arc<Answer>) {
        // Out of the map before the answer goes (Drop): a repeat that comes
        // after this reads the stored answer, never a slot that will not change.
        self.leave();
        let _ = self.tx.send(Some(a));
    }

    fn leave(&self) {
        let mut m = self.inflight.calls.lock().unwrap();
        if m.get(&self.key).is_some_and(|(id, _)| *id == self.id) {
            m.remove(&self.key);
        }
    }
}

impl Drop for First {
    fn drop(&mut self) {
        self.leave();
    }
}

/// A repeat's wait for the first's answer: None when the first ended
/// without one (the repeat then runs itself).
pub async fn wait(mut rx: Slot) -> Option<Arc<Answer>> {
    match rx.wait_for(Option::is_some).await {
        Ok(v) => v.clone(),
        Err(_) => None,
    }
}

// ---------------------------------------------------------------- records

/// The records kept under an operation: the start, and the answer.
#[derive(Debug, Default, PartialEq)]
pub struct Records {
    pub start: Option<Value>,
    pub answer: Option<Value>,
}

fn record_frame(pass: &str, rid: u64, op: &str, rec: &str, v: Option<&Value>) -> Vec<u8> {
    let mut f = json!({ "pass": pass, "r": rid, "op": op, "rec": rec });
    if let Some(v) = v {
        f["v"] = v.clone();
    }
    f.to_string().into_bytes()
}

fn service_error(answer: &Value) -> Option<String> {
    answer.get("e").map(|e| e.as_str().map(str::to_string).unwrap_or_else(|| e.to_string()))
}

/// Both records of `op` (None each when absent).
pub async fn record_get(data: &DataClient, db: &str, pass: &str, rid: u64, op: &str) -> Result<Records, String> {
    let r = data.call(db, &record_frame(pass, rid, op, "get", None), true).await.map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&r).map_err(|e| format!("the data service's answer is not JSON: {e}"))?;
    if let Some(e) = service_error(&v) {
        return Err(e);
    }
    let some = |k: &str| v.get(k).filter(|x| !x.is_null()).cloned();
    Ok(Records { start: some("start"), answer: some("answer") })
}

/// Stores `v` as `op`'s `rec` ("start" or "answer") unless one is there;
/// the one that stands.
pub async fn record_put(data: &DataClient, db: &str, pass: &str, rid: u64, op: &str, rec: &str, v: &Value) -> Result<Value, String> {
    let r = data.call(db, &record_frame(pass, rid, op, rec, Some(v)), true).await.map_err(|e| e.to_string())?;
    let a: Value = serde_json::from_str(&r).map_err(|e| format!("the data service's answer is not JSON: {e}"))?;
    if let Some(e) = service_error(&a) {
        return Err(e);
    }
    a.get("v").cloned().ok_or_else(|| "the data service kept no record".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const GROCERY: &str = include_str!("../../../../tests/fixtures/declarations/normalized-grocery.json");

    fn decls() -> Decls {
        parse(
            br#"{"v":1,"tables":{},"drop":{"tables":[],"columns":{}},"functions":{
              "claimSpot":{"call":"members","input":{"shiftId":{"type":"int","required":true},"note":{"type":"text","required":false,"maxLength":5},
                "when":{"type":"timestamp","required":false},"size":{"type":"number","required":false,"min":1,"max":3},"kind":{"type":"text","required":false,"maxLength":10000,"oneOf":["a","b"]},
                "data":{"type":"json","required":false},"on":{"type":"bool","required":false},"day":{"type":"date","required":false}}},
              "reset":{"call":"admin","input":{}}}}"#,
        )
        .unwrap()
    }

    #[test]
    fn names() {
        assert!(valid_name("claimSpot"));
        assert!(valid_name("a"));
        assert!(valid_name(&format!("a{}", "B".repeat(63))));
        for bad in ["", "Claim", "1a", "claim_spot", "claim-spot", "_lib", &format!("a{}", "b".repeat(64))] {
            assert!(!valid_name(bad), "{bad}");
        }
        assert_eq!(name_of("/_homeroom/v1/f/claimSpot"), Some("claimSpot"));
        assert_eq!(name_of("/_homeroom/v1/f/claimSpot/x"), None);
        assert_eq!(name_of("/_homeroom/v1/f/"), None);
        assert_eq!(name_of("/api/x"), None);
    }

    #[test]
    fn reads_the_platforms_normalized_form() {
        let d = parse(GROCERY.as_bytes()).unwrap();
        let f = &d.functions["clearDone"];
        assert_eq!(f.call, Call::Members);
        let p = &f.input["listId"];
        assert_eq!((p.ty, p.required, p.nullable), (ColType::Int, true, false));
        assert!(parse(br#"{"v":2}"#).unwrap_err().contains("version 2"));
        assert!(parse(br#"{"v":1,"functions":{"x":{"call":"everyone"}}}"#).is_err());
        assert!(parse(br#"{"v":1,"functions":{"x":{"input":{"a":{"type":"money"}}}}}"#).is_err());
        assert!(parse(br#"{"v":1,"functions":{"Bad":{}}}"#).is_err());
        assert_eq!(parse(br#"{"v":1,"functions":{"x":{}}}"#).unwrap().functions["x"].call, Call::Members, "members by default");
    }

    #[test]
    fn who_may_call() {
        let code = |c, r| may_call(c, r).err().map(|e| (e.status, e.code));
        assert_eq!(code(Call::Members, Role::Member), None);
        assert_eq!(code(Call::Members, Role::Admin), None);
        assert_eq!(code(Call::Admin, Role::Admin), None);
        assert_eq!(code(Call::Members, Role::Guest), Some((401, "account_required")), "as the table service answers a guest");
        assert_eq!(code(Call::Admin, Role::Guest), Some((401, "account_required")));
        assert_eq!(code(Call::Members, Role::SignedIn), Some((403, "join_required")));
        assert_eq!(code(Call::Admin, Role::Member), Some((403, "forbidden")));
    }

    #[test]
    fn input_is_checked_and_converted_by_the_column_rules() {
        let d = decls();
        let f = &d.functions["claimSpot"];
        let ok = |b: &str| check_input(f, b.as_bytes()).unwrap();
        let refused = |b: &str| {
            let e = check_input(f, b.as_bytes()).unwrap_err();
            (e.status, e.field, e.message)
        };
        assert_eq!(ok(r#"{"shiftId": 12}"#), json!({ "shiftId": 12 }));
        assert_eq!(ok(r#"{"shiftId": 12.0}"#), json!({ "shiftId": 12 }), "12.0 is 12");
        assert_eq!(ok(r#"{"shiftId": 1, "note": null, "size": 2.5, "kind": "a", "data": {"x": [1]}, "on": true, "day": "2026-12-09", "when": "2026-12-09T10:00:00Z"}"#)["data"], json!({ "x": [1] }));
        let (s, field, m) = refused(r#"{"shiftId": "12"}"#);
        assert_eq!((s, field.as_deref()), (400, Some("shiftId")));
        assert!(m.contains("integer"), "{m}");
        assert_eq!(refused("{}").1.as_deref(), Some("shiftId"), "required");
        assert_eq!(refused("").1.as_deref(), Some("shiftId"), "an empty body is no parameters");
        assert_eq!(refused(r#"{"shiftId": 1, "extra": 1}"#).1.as_deref(), Some("extra"), "unknown keys are refused");
        assert_eq!(refused(r#"{"shiftId": 1, "note": "toolong"}"#).1.as_deref(), Some("note"));
        assert_eq!(refused(r#"{"shiftId": 1, "size": 4}"#).1.as_deref(), Some("size"));
        assert_eq!(refused(r#"{"shiftId": 1, "kind": "c"}"#).1.as_deref(), Some("kind"));
        assert_eq!(refused(r#"{"shiftId": 1, "when": "2026-12-09 10:00"}"#).1.as_deref(), Some("when"));
        assert_eq!(refused(r#"{"shiftId": 9007199254740992}"#).1.as_deref(), Some("shiftId"));
        assert_eq!(refused(r#"{"shiftId": null}"#).1.as_deref(), Some("shiftId"));
        assert_eq!(refused("[1]").0, 400);
        assert_eq!(refused("{bad").0, 400);
        let big = format!(r#"{{"shiftId": 1, "note": "{}"}}"#, "x".repeat(MAX_INPUT));
        assert_eq!(refused(&big).0, 413);
        assert_eq!(check_input(&d.functions["reset"], b"  ").unwrap(), json!({}));
    }

    #[test]
    fn answers_as_records() {
        let a = Answer { status: 409, body: Bytes::from(r#"{"error":{"code":"full","message":"x"}}"#), retry_after: None };
        let r = a.record();
        assert_eq!(r, json!({ "s": 409, "b": { "error": { "code": "full", "message": "x" } } }));
        assert_eq!(Answer::from_record(&r).unwrap(), a);
        assert_eq!(Answer::from_record(&json!({ "s": 99, "b": 1 })), None);
    }

    #[tokio::test]
    async fn a_repeat_waits_for_the_first() {
        let f = Arc::new(InFlight::default());
        let key: Key = ("db".into(), Some(1), "op".into());
        let Joined::First(first) = f.join(key.clone()) else { panic!("the first") };
        let Joined::Repeat(rx) = f.join(key.clone()) else { panic!("a repeat") };
        let waiting = tokio::spawn(wait(rx));
        first.finish(Arc::new(Answer { status: 200, body: Bytes::from_static(b"1"), retry_after: None }));
        assert_eq!(waiting.await.unwrap().unwrap().body, Bytes::from_static(b"1"));
        assert_eq!(f.len(), 0);
        // A first that ends with no answer lets its repeats run themselves.
        let Joined::First(first) = f.join(key.clone()) else { panic!("the first") };
        let Joined::Repeat(rx) = f.join(key.clone()) else { panic!("a repeat") };
        drop(first);
        assert_eq!(wait(rx).await, None);
        assert!(matches!(f.join(key), Joined::First(_)));
    }

    #[tokio::test]
    async fn declarations_are_fetched_checked_and_kept() {
        let body = br#"{"functions":{"hello":{"call":"admin","input":{}}},"v":1}"#.to_vec();
        let hash = wasm_common::sha256_hex(&body);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let served = Arc::new(AtomicU64::new(0));
        let (b2, s2) = (body.clone(), served.clone());
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            loop {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = s.read(&mut buf).await.unwrap();
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                s2.fetch_add(1, Relaxed);
                let (status, out): (&str, Vec<u8>) = if !head.contains("authorization: Bearer tok") && !head.contains("Authorization: Bearer tok") {
                    ("401 Unauthorized", vec![])
                } else if head.starts_with(&format!("GET /internal/declarations/{} ", wasm_common::sha256_hex(&b2))) {
                    ("200 OK", b2.clone())
                } else if head.contains("/internal/declarations/") && head.contains(&"e".repeat(64)) {
                    ("200 OK", b"{\"v\":1}".to_vec())
                } else {
                    ("404 Not Found", vec![])
                };
                let _ = s.write_all(format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", out.len()).as_bytes()).await;
                let _ = s.write_all(&out).await;
            }
        });
        let store = DeclStore::new(Some(format!("http://{addr}/")), "tok".into());
        let d = store.get(&hash).await.unwrap();
        assert_eq!(d.functions["hello"].call, Call::Admin);
        store.get(&hash).await.unwrap();
        assert_eq!(served.load(Relaxed), 1, "kept after the first read");
        assert_eq!(store.get(&"f".repeat(64)).await.unwrap_err().status, 502, "unknown to the platform");
        let e = store.get(&"e".repeat(64)).await.unwrap_err();
        assert!(e.message.contains("do not match"), "{e:?}");
        let wrong = DeclStore::new(Some(format!("http://{addr}")), "nope".into());
        assert!(wrong.get(&hash).await.unwrap_err().message.contains("token"));
        let none = DeclStore::new(None, "tok".into());
        assert!(none.get(&hash).await.unwrap_err().message.contains("PLATFORM_INTERNAL_URL"));
        assert_eq!(store.get("x").await.unwrap_err().status, 502);
    }
}
