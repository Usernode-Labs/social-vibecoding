//! A new-framework app's function call: `POST /_homeroom/v1/f/<name>` with an
//! `fn` pass. The guest's side is guest/functions.js, the build bundle.rs
//! ("Functions"), and the transaction the data service's (dsvc/src/fw.rs, FN).
//!
//! Before any of the app's code runs, the release's declarations (by the
//! hash in the pass) say who may call the function and what its input is
//! (`wasm_tables::call`). Then the call is one transaction: begun here, given
//! to the function for its statements, and committed here with its answer
//! when `run` returns, or undone when it fails.
//!
//! AGAIN. Calls that clash, and a call whose connection was lost, are run
//! again from the start: nothing they did was kept. That is safe because the
//! operation is always named (`x-usernode-op`): if the lost one did commit,
//! the next `begin` answers with what it kept. A call starts no new try after
//! `LIMIT`; it is then 503 with `retry-after`, and the SDK sends it again.
//!
//! ANSWERS. The value as JSON; `fail(code, message)` as 409 with its own code
//! and words; anything else in the shape of a table call's errors. What went
//! wrong inside a function is logged, and told only outside production.

use crate::calls::{self, Calls};
use crate::data::DataClient;
use crate::modules::{self, Loaded};
use crate::warm;
use crate::workers::{self, Done};
use crate::{finish_warm, full, kill_after_commit, hooks_on, pass_of, refusal, request_frame, short, take_warm, tenant_of, valid_op, Res, State};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use hyper::{Method, Request, Response, StatusCode};
use ring::rand::SecureRandom;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use wasm_common::log;
use wasm_common::pass::{Pass, Scope};
use wasm_tables::call;
use wasm_tables::reply::ApiError;

/// How long one run may take, as its transaction may (dsvc `TX_LIMIT`), and
/// how long after its arrival a call may start another.
const LIMIT: Duration = Duration::from_secs(10);
/// The call's client at the data service.
const CLIENT: u32 = 1;
/// The longest wait before a clashing call runs again.
const WAIT_MAX_MS: u64 = 250;
const DETAIL_MAX: usize = 500;

pub async fn answer(state: Arc<State>, req: Request<hyper::body::Incoming>) -> Res {
    let (status, body, retry_after) = match handle(&state, req).await {
        Ok(value) => (200, value, None),
        Err(e) => (e.status, e.body(), e.retry_after),
    };
    let mut r = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store");
    if let Some(s) = retry_after {
        r = r.header("retry-after", s.to_string());
    }
    r.body(full(body)).unwrap()
}

/// Why a run gave no value.
enum Stop {
    /// Nothing of it was kept, and running it again may succeed.
    Again(String),
    Error(ApiError),
}

struct Call<'a> {
    state: &'a Arc<State>,
    t0: Instant,
    pass: &'a Pass,
    raw: &'a str,
    name: &'a str,
    op: &'a str,
    input: Vec<u8>,
    module_sha: &'a str,
    module: Arc<Loaded>,
    /// Test hook: the runner dies just after the commit.
    kill: bool,
}

async fn handle(state: &Arc<State>, req: Request<hyper::body::Incoming>) -> Result<String, ApiError> {
    let t0 = Instant::now();
    let (pass, raw, side) = pass_of(state, &req, Scope::Fn).map_err(ApiError::bad_gateway)?;
    let name = call::name_of(req.uri().path()).ok_or_else(|| ApiError::not_found("no such function"))?.to_string();
    if req.method() != Method::POST {
        return Err(ApiError::method_not_allowed());
    }
    let (Some(decl), Some(role), Some(module_sha)) = (pass.decl.as_deref(), pass.role, pass.module()) else {
        return Err(ApiError::bad_gateway("the pass names no module, declarations or role"));
    };
    let store = state.decls.as_ref().ok_or_else(|| ApiError::bad_gateway("this runner has nowhere to read declarations from"))?;
    let decls = store.get(decl).await?;
    let f = decls.functions.get(&name).ok_or_else(|| ApiError::not_found("no such function"))?;
    call::may_call(f.call, role)?;
    let text = |k: &str| req.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let op = text("x-usernode-op").filter(|o| valid_op(o)).ok_or_else(|| ApiError::bad_request("a call needs its operation id (x-usernode-op)", None))?;
    let kill = kill_after_commit(req.headers(), hooks_on(state.cfg.test_hooks, side));
    let body = match Limited::new(req.into_body(), call::MAX_INPUT).collect().await {
        Ok(b) => b.to_bytes(),
        Err(e) if e.downcast_ref::<LengthLimitError>().is_some() => return Err(call::too_large()),
        Err(_) => return Err(ApiError::bad_request("the body could not be read", None)),
    };
    let input = call::check_input(f, &body)?.to_string().into_bytes();
    let module = state.modules.get(module_sha).await.map_err(|e| match e {
        modules::Miss::Unavailable(why) => ApiError::unavailable(why),
        e => ApiError::bad_gateway(e.to_string()),
    })?;

    let c = Call { state, t0, pass: &pass, raw: &raw, name: &name, op: &op, input, module_sha, module, kill };
    let mut tries = 0;
    loop {
        tries += 1;
        let why = match c.run(tries).await {
            Ok(value) => return Ok(value),
            Err(Stop::Error(e)) => return Err(e),
            Err(Stop::Again(why)) => why,
        };
        let wait = pause(tries);
        if t0.elapsed() + wait >= LIMIT {
            log::warn("function call gave up", json!({ "app": pass.app, "ses": pass.ses, "fn": name, "tries": tries, "reason": why }));
            return Err(ApiError::unavailable("this is busy right now; try again"));
        }
        tokio::time::sleep(wait).await;
    }
}

/// A random wait, longer with each try, so calls that clashed do not meet again.
fn pause(tries: u32) -> Duration {
    let mut b = [0u8; 8];
    let _ = ring::rand::SystemRandom::new().fill(&mut b);
    let most = (5u64 << tries.min(10)).min(WAIT_MAX_MS);
    Duration::from_millis(u64::from_le_bytes(b) % (most + 1))
}

impl Call<'_> {
    /// One run of the function, from its transaction's begin to its end.
    async fn run(&self, tries: u32) -> Result<String, Stop> {
        let state = self.state;
        let worker = state.workers.for_tenant(&tenant_of(self.pass)).await.map_err(|r| {
            let (status, why) = refusal(&r);
            log::warn("function call refused", json!({ "app": self.pass.app, "ses": self.pass.ses, "fn": self.name, "reason": why }));
            Stop::Error(if status == StatusCode::SERVICE_UNAVAILABLE { ApiError::unavailable(why) } else { ApiError::bad_gateway(why) })
        })?;
        worker.ensure(&self.module);

        let rid = state.rid.fetch_add(1, Relaxed);
        let mut tx = Tx::new(&state.data, &self.pass.db, self.raw, rid);
        if let Some(kept) = tx.send(json!({ "tx": "begin", "fn": self.name, "op": self.op })).await.map_err(|e| self.stop(e))? {
            return Ok(kept);
        }

        let warm_id = take_warm(state, &worker, &warm::Key::new(self.module_sha, self.pass.app, &self.pass.db, &self.pass.env));
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        // The function sees no environment, address or header.
        let head = json!({
            "m": "POST", "u": "/", "h": [], "ip": "", "env": {}, "warm": warm_id.is_some(),
            "fn": { "name": self.name, "user": { "id": self.pass.user, "username": self.pass.username }, "now": now },
        });
        let deadline = Instant::now() + LIMIT;
        let files = self.module.files.clone();
        let mut calls = Box::new(Calls::new(self.raw.to_string(), self.pass.db.clone(), rid, None, state.data.clone(), state.fetcher.clone(), state.identity.clone(), files.clone(), deadline));
        calls.function = Some(tx.lend());
        let id = state.runs.fetch_add(1, Relaxed) + 1;
        let run = json!({ "mod": self.module.sha, "cpu_ms": state.cfg.cpu_limit.as_millis() as u64, "memory": state.cfg.memory_bytes, "warm": warm_id, "test": null });
        let (reply, done) = worker.start(id, &run, &request_frame(&head, &self.input), Some(calls), files);
        // Its end too: what it left running when it returned is still in its transaction.
        let Ok((reply, done)) = tokio::time::timeout_at(deadline.into(), async { (reply.await.ok(), done.await.ok()) }).await else {
            worker.cancel(id);
            finish_warm(state, warm_id, None);
            log::warn("function timed out", json!({ "app": self.pass.app, "ses": self.pass.ses, "fn": self.name, "worker": worker.seq }));
            return Err(Stop::Error(took_too_long()));
        };
        finish_warm(state, warm_id, done.as_ref());

        let mut done = done.unwrap_or_else(|| Done { ended: crate::worker::Ended { error: Some("the app's process ended".into()), ..Default::default() }, calls: None });
        let out = match done.calls.as_mut().and_then(|c| c.function.take()) {
            Some(FnCalls { stream, again }) => {
                tx.stream = stream;
                self.finish(&mut tx, again, reply.as_ref(), &done).await
            }
            // Its process went, and its connection with it.
            None => Err(Stop::Error(self.failure("", done.ended.error.as_deref().unwrap_or("the function did not finish")))),
        };
        let status = match &out {
            Ok(_) => 200,
            Err(Stop::Error(e)) => e.status,
            Err(Stop::Again(_)) => return out,
        };
        let line = json!({
            "app": self.pass.app, "ses": self.pass.ses, "mod": short(self.module_sha), "m": "POST", "path": format!("/_homeroom/v1/f/{}", self.name),
            "fn": self.name, "user": self.pass.user, "tries": tries, "worker": worker.seq,
        });
        state.requests.record(line, self.t0.elapsed().as_secs_f64() * 1e3, Some(status), &done, warm_id);
        out
    }

    /// Commits what `run` returned, or undoes the call. Either way another
    /// copy of the call may have committed first: its answer is this one's.
    async fn finish(&self, tx: &mut Tx<'_>, again: Option<String>, reply: Option<&workers::Reply>, done: &Done) -> Result<String, Stop> {
        let said = Said::read(reply, done);
        if let (None, Said::Returned(value)) = (&again, &said) {
            let kept = tx.send(json!({ "tx": "commit", "a": value })).await.map_err(|e| self.stop(e))?;
            if self.kill && kept.is_none() {
                calls::kill_now("a function call's commit");
            }
            tx.release();
            return Ok(kept.unwrap_or_else(|| value.clone()));
        }
        let kept = tx.send(json!({ "tx": "rollback" })).await;
        if let Ok(Some(value)) = kept {
            tx.release();
            return Ok(value);
        }
        if kept.is_ok() {
            tx.release();
        }
        if let Some(why) = again {
            return Err(Stop::Again(why));
        }
        Err(Stop::Error(match said {
            Said::Failed { code, message } => refused(&code, message),
            Said::Threw { code, message } => self.failure(&code, &message),
            Said::Returned(_) => ApiError::internal(),
        }))
    }

    /// A data service error as the call's end.
    fn stop(&self, e: DataError) -> Stop {
        match e {
            DataError::Again(why) => Stop::Again(why),
            DataError::Refused { code, why } if code == "pass" => {
                log::warn("function call refused", json!({ "app": self.pass.app, "ses": self.pass.ses, "fn": self.name, "reason": why }));
                Stop::Error(ApiError::bad_gateway("the pass was refused"))
            }
            // The guest logs what its own code threw; nobody else logs this.
            DataError::Refused { code, why } => {
                log::warn("function call refused", json!({ "app": self.pass.app, "ses": self.pass.ses, "fn": self.name, "code": code, "error": why.chars().take(DETAIL_MAX).collect::<String>() }));
                Stop::Error(self.failure(&code, &why))
            }
        }
    }

    /// What went wrong in the function, by a statement's error code.
    fn failure(&self, code: &str, why: &str) -> ApiError {
        failure(self.state, code, why)
    }
}

/// What went wrong in the app's code, and why where that may be told.
pub fn failure(state: &State, code: &str, why: &str) -> ApiError {
    let mut e = failed_with(code);
    if state.cfg.error_details && !why.is_empty() {
        e.message = format!("{}: {}", e.message, why.chars().take(DETAIL_MAX).collect::<String>());
    }
    e
}

fn took_too_long() -> ApiError {
    ApiError::new(504, "timeout", format!("the function took longer than {} seconds", LIMIT.as_secs()))
}

pub fn failed_with(code: &str) -> ApiError {
    match code {
        "42501" => ApiError::forbidden("you may not do this"),
        "23505" => ApiError::new(409, "conflict", "another row already has these values"),
        "tx_timeout" | "57014" => took_too_long(),
        _ => ApiError::new(500, "function_failed", "the function failed"),
    }
}

/// `fail(code, message)`: the function's own refusal, in the shape of every other.
pub fn refused(code: &str, message: String) -> ApiError {
    ApiError { extra: Some(("code", json!(code))), ..ApiError::new(409, "refused", message) }
}

/// How the function ended, as the guest says it (guest/functions.js).
#[derive(Debug, PartialEq)]
enum Said {
    Returned(String),
    Failed { code: String, message: String },
    Threw { code: String, message: String },
}

impl Said {
    fn read(reply: Option<&workers::Reply>, done: &Done) -> Said {
        #[derive(Deserialize)]
        struct Why {
            code: String,
            message: String,
        }
        let lost = |why: &str| Said::Threw { code: String::new(), message: why.to_string() };
        // Stopped (its CPU, its memory) even if it had answered.
        if let Some(why) = &done.ended.error {
            return lost(why);
        }
        let Some(r) = reply else { return lost("the function finished without an answer") };
        let kind = r.headers.iter().find(|(k, _)| k == "x-homeroom-answer").map(|(_, v)| v.as_str()).unwrap_or("");
        let why = || serde_json::from_slice::<Why>(&r.body).ok();
        match kind {
            "returned" => std::str::from_utf8(&r.body).map(|s| Said::Returned(s.to_string())).unwrap_or_else(|_| lost("the answer is not text")),
            "failed" => why().map_or_else(|| lost("no reason"), |w| Said::Failed { code: w.code, message: w.message }),
            _ => why().map_or_else(|| lost("the module answered something else"), |w| Said::Threw { code: w.code, message: w.message }),
        }
    }
}

pub enum DataError {
    Again(String),
    Refused { code: String, why: String },
}

/// An error the data service answered a call's frame with. One with no code
/// is the service's own (no room, a lost connection), as is no answer at all.
pub fn data_error(v: &Value) -> Option<DataError> {
    let why = v.get("e")?.as_str().unwrap_or("").to_string();
    let code = v.get("code").and_then(Value::as_str).unwrap_or("").to_string();
    Some(if code.is_empty() || v.get("again") == Some(&Value::Bool(true)) { DataError::Again(why) } else { DataError::Refused { code, why } })
}

/// The call's transaction, on a connection of its own.
pub struct Tx<'a> {
    data: &'a DataClient,
    db: &'a str,
    pass: &'a str,
    rid: u64,
    stream: Option<TcpStream>,
    /// A room's action deleted the room's row (rooms.rs).
    pub gone: bool,
}

impl<'a> Tx<'a> {
    pub fn new(data: &'a DataClient, db: &'a str, pass: &'a str, rid: u64) -> Tx<'a> {
        Tx { data, db, pass, rid, stream: None, gone: false }
    }

    /// Its connection, for the statements of the app's code, and back.
    pub fn lend(&mut self) -> FnCalls {
        FnCalls { stream: self.stream.take(), again: None }
    }
    pub fn back(&mut self, calls: FnCalls) {
        self.stream = calls.stream;
    }

    /// Undone; with its connection gone, the data service has done it.
    pub async fn undo(&mut self) {
        if self.stream.is_some() && self.send(json!({ "tx": "rollback" })).await.is_ok() {
            self.release();
        }
    }

    /// `begin`, `commit` or `rollback`. The answer another copy of the call
    /// kept, when it says there is one.
    pub async fn send(&mut self, mut frame: Value) -> Result<Option<String>, DataError> {
        if self.stream.is_none() && frame["tx"] != "begin" {
            return Err(DataError::Again("the call's connection was lost".into()));
        }
        frame["pass"] = self.pass.into();
        frame["r"] = self.rid.into();
        frame["c"] = CLIENT.into();
        let (r, stream) = self.data.call_pinned(self.db, self.stream.take(), frame.to_string().as_bytes()).await;
        self.stream = stream;
        let v: Value = r.and_then(|r| Ok(serde_json::from_str(&r)?)).map_err(|e| DataError::Again(e.to_string()))?;
        match data_error(&v) {
            Some(e) => Err(e),
            None => {
                self.gone = v.get("gone") == Some(&Value::Bool(true));
                Ok(v.get("a").and_then(Value::as_str).map(str::to_string))
            }
        }
    }

    /// Its transaction is over: the connection is free for any other frame.
    pub fn release(&mut self) {
        if let Some(s) = self.stream.take() {
            self.data.put_back(s);
        }
    }
}

/// A function's statements (calls.rs): all on its call's connection, in order.
pub struct FnCalls {
    stream: Option<TcpStream>,
    /// Why the call has to run again, once a statement said so.
    again: Option<String>,
}

impl FnCalls {
    /// Why the call has to run again, if it has to.
    pub fn again(&self) -> Option<&str> {
        self.again.as_deref()
    }

    pub async fn query(&mut self, data: &DataClient, db: &str, pass: &str, rid: u64, sql: &str, params: Vec<Option<String>>) -> String {
        let lost = |why: String| json!({ "e": why }).to_string();
        let Some(stream) = self.stream.take() else {
            return lost(self.again.get_or_insert_with(|| "the call's connection was lost".into()).clone());
        };
        let frame = json!({ "pass": pass, "r": rid, "c": CLIENT, "s": sql, "p": params }).to_string();
        let (r, stream) = data.call_pinned(db, Some(stream), frame.as_bytes()).await;
        self.stream = stream;
        let r = r.unwrap_or_else(|e| lost(format!("data service: {e}")));
        if r.starts_with("{\"e\"") || r.contains("\"again\"") {
            if let Some(DataError::Again(why)) = serde_json::from_str(&r).ok().as_ref().and_then(data_error) {
                self.again.get_or_insert(why);
            }
        }
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;

    fn done(error: Option<&str>) -> Done {
        Done { ended: crate::worker::Ended { error: error.map(str::to_string), ..Default::default() }, calls: None }
    }
    fn reply(kind: &str, body: &'static str) -> workers::Reply {
        workers::Reply { status: 200, headers: vec![("x-homeroom-answer".into(), kind.into())], body: Bytes::from_static(body.as_bytes()) }
    }

    #[test]
    fn how_a_function_ended() {
        let read = |r: &workers::Reply| Said::read(Some(r), &done(None));
        assert_eq!(read(&reply("returned", r#"{"n":1}"#)), Said::Returned(r#"{"n":1}"#.into()));
        assert_eq!(read(&reply("failed", r#"{"code":"full","message":"No places left"}"#)), Said::Failed { code: "full".into(), message: "No places left".into() });
        assert_eq!(read(&reply("threw", r#"{"code":"42501","message":"no"}"#)), Said::Threw { code: "42501".into(), message: "no".into() });
        assert!(matches!(read(&reply("", "hello")), Said::Threw { .. }));
        // Stopped after it answered: nothing it returned counts.
        assert!(matches!(Said::read(Some(&reply("returned", "1")), &done(Some("CPU"))), Said::Threw { .. }));
        assert!(matches!(Said::read(None, &done(None)), Said::Threw { .. }));
    }

    #[test]
    fn answers_name_their_code() {
        let e = refused("full", "No places left".into());
        assert_eq!((e.status, e.body().as_str()), (409, r#"{"error":{"code":"full","message":"No places left"}}"#));
        let s = |c: &str| (failed_with(c).status, failed_with(c).code);
        assert_eq!(s("42501"), (403, "forbidden"));
        assert_eq!(s("23505"), (409, "conflict"));
        assert_eq!(s("tx_timeout"), (504, "timeout"));
        assert_eq!(s("22P02"), (500, "function_failed"));
        assert_eq!(s(""), (500, "function_failed"));
    }

    #[test]
    fn what_runs_again() {
        let again = |v: Value| data_error(&v).map(|e| matches!(e, DataError::Again(_)));
        assert_eq!(again(json!({ "e": "could not serialize", "code": "40001", "again": true })), Some(true));
        assert_eq!(again(json!({ "e": "no room" })), Some(true));
        assert_eq!(again(json!({ "e": "duplicate", "code": "23505" })), Some(false));
        assert_eq!(again(json!({ "rows": [] })), None);
        for tries in 1..40 {
            assert!(pause(tries) <= Duration::from_millis(WAIT_MAX_MS));
        }
    }
}
