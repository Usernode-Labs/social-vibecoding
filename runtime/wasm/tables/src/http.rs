//! The table service's HTTP side (build contract, section 6): requests from
//! the gate only, each with the pass the platform's decision signed for it.
//!
//! ```text
//! GET  /health                   200 {ok, streams, …}, no pass
//! *    /_homeroom/v1/t/<table>…  a `tables` pass: the table calls (query.rs)
//! GET  /_homeroom/v1/me          a `tables` pass: {id, username, role}, or null for a guest
//! GET  /_homeroom/v1/live        a `watch` pass: the live-update stream (live.rs)
//! ```
//!
//! A table call: the pass checked (cached until it expires), the
//! declarations it names read (fetch.rs), the request checked against them
//! (query.rs), the preset's rule for the asker's role applied first, so a
//! guest or a non-member asked to sign in or join rather than told no, one
//! statement built (sql.rs) and sent to the database's data-service replica
//! (data.rs), and its rows shaped (values.rs), with stand-ins for people when
//! the asker is outside the project (visitors.rs). A write carries the gate's
//! `x-usernode-op`. A change or delete that touched no row is followed by a
//! read-only `EXISTS` under the same pass: 403 when the person can read the
//! row, 404 when not (B2).

use crate::data::{DataClient, Frame};
use crate::decl::{ColType, Read, Table, Write};
use crate::fetch::DeclStore;
use crate::live::{self, Live};
use crate::query::{self, Call};
use crate::reply::{self, ApiError, Kind};
use crate::sql::{self, Statement};
use crate::values;
use crate::visitors::{self, StandIns};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Method, Request, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use wasm_common::pass::{now_s, Pass, PassKey, Role, Scope};
use wasm_common::log;

pub type Body = live::Body;
pub type Res = Response<Body>;

pub const PREFIX_TABLES: &str = "/_homeroom/v1/t/";
pub const PATH_ME: &str = "/_homeroom/v1/me";
pub const PATH_LIVE: &str = "/_homeroom/v1/live";

pub struct State {
    pub passes: PassKey,
    pub decls: DeclStore,
    pub data: DataClient,
    pub live: Arc<Live>,
    visitors: visitors::Maker,
    checked: Mutex<HashMap<String, Pass>>,
    pub requests: AtomicU64,
    pub failures: AtomicU64,
}

impl State {
    pub fn new(passes: PassKey, decls: DeclStore, data: DataClient, live: Arc<Live>, visitors: visitors::Maker) -> Self {
        State { passes, decls, data, live, visitors, checked: Mutex::new(HashMap::new()), requests: AtomicU64::new(0), failures: AtomicU64::new(0) }
    }

    /// The pass's claims, remembered until it expires; refused unless its
    /// scope is `scope` and it names a database a pass may name.
    fn pass(&self, raw: &str, scope: Scope) -> Result<Pass, ApiError> {
        let now = now_s();
        let cached = self.checked.lock().unwrap().get(raw).filter(|p| p.exp >= now).cloned();
        let p = match cached {
            Some(p) => p,
            None => {
                let p = self.passes.verify(raw, now).map_err(|e| ApiError::bad_gateway(e.to_string()))?;
                let mut m = self.checked.lock().unwrap();
                if m.len() > 50_000 {
                    m.retain(|_, p| p.exp >= now);
                }
                m.insert(raw.to_string(), p.clone());
                p
            }
        };
        if p.scope != scope {
            return Err(ApiError::bad_gateway(format!("a {} pass, not {}", p.scope.name(), scope.name())));
        }
        if !wasm_common::is_twin_db(&p.db) && !wasm_common::is_production_db(&p.db) {
            return Err(ApiError::bad_gateway("the pass names no app database"));
        }
        Ok(p)
    }
}

fn full(body: impl Into<Bytes>) -> Body {
    Full::new(body.into()).map_err(|never| match never {}).boxed_unsync()
}

fn json_res(status: u16, body: String) -> Res {
    Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store")
        .body(full(body))
        .expect("a response")
}

pub fn error_res(e: &ApiError) -> Res {
    let mut r = json_res(e.status, e.body());
    if let Some(s) = e.retry_after {
        r.headers_mut().insert("retry-after", s.into());
    }
    r
}

/// Answers one request from the gate.
pub async fn route(state: Arc<State>, req: Request<hyper::body::Incoming>) -> Res {
    state.requests.fetch_add(1, Relaxed);
    let path = req.uri().path().to_string();
    let r = if path == "/health" && !req.headers().contains_key("x-usernode-pass") {
        Ok(json_res(200, json!({ "ok": true, "streams": state.live.count(), "requests": state.requests.load(Relaxed), "failures": state.failures.load(Relaxed), "retries": state.data.retries.load(Relaxed), "decl_fetches": state.decls.fetches.load(Relaxed) }).to_string()))
    } else if let Some(rest) = path.strip_prefix(PREFIX_TABLES) {
        let rest = rest.to_string();
        table(&state, req, &rest).await
    } else if path == PATH_ME {
        me(&state, &req)
    } else if path == PATH_LIVE {
        open_live(&state, &req)
    } else {
        Err(ApiError::not_found("no such path"))
    };
    match r {
        Ok(res) => res,
        Err(e) => {
            if e.status >= 500 && e.status != 503 {
                state.failures.fetch_add(1, Relaxed);
            }
            error_res(&e)
        }
    }
}

fn header<'a>(req: &'a Request<hyper::body::Incoming>, name: &str) -> Option<&'a str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

fn reads(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
}

fn me(state: &State, req: &Request<hyper::body::Incoming>) -> Result<Res, ApiError> {
    if !reads(req.method()) {
        return Err(ApiError::method_not_allowed());
    }
    let p = state.pass(header(req, "x-usernode-pass").unwrap_or(""), Scope::Tables)?;
    let body = match (p.role, p.user) {
        (Some(Role::Guest) | None, _) | (_, None) => "null".to_string(),
        (Some(role), Some(id)) => json!({ "id": id, "username": p.username, "role": role.name() }).to_string(),
    };
    Ok(json_res(200, body))
}

fn open_live(state: &State, req: &Request<hyper::body::Incoming>) -> Result<Res, ApiError> {
    if *req.method() != Method::GET {
        return Err(ApiError::method_not_allowed());
    }
    let raw = header(req, "x-usernode-pass").unwrap_or("");
    let p = state.pass(raw, Scope::Watch)?;
    match state.live.open(p.app, &p.db, raw.trim(), p.exp, now_s()) {
        Ok(body) => Ok(Response::builder()
            .status(200)
            .header("content-type", "text/event-stream; charset=utf-8")
            .header("cache-control", "no-store")
            .header("x-accel-buffering", "no")
            .body(body)
            .expect("a response")),
        Err(full) => {
            let why = match full {
                live::Full::Service => "too many live streams here; try again shortly",
                live::Full::App => "too many live streams for this app; try again shortly",
            };
            Err(ApiError { retry_after: Some(3), ..ApiError::new(503, "busy", why) })
        }
    }
}

/// The preset's rule for the asker's role, before any statement: who may
/// not write is asked to sign in or join where that would let them, else
/// refused. The policies refuse the same (B3); this words it.
fn may(t: &Table, call: &Call, role: Role) -> Result<(), ApiError> {
    if !call.is_write() {
        return if t.read == Read::None { Err(ApiError::forbidden(format!("{} is read only by the app's functions", t.name))) } else { Ok(()) };
    }
    let (right, done) = match call {
        Call::Create { .. } => ("add", "added to"),
        Call::Update { .. } => ("edit", "edited"),
        _ => ("remove", "removed from"),
    };
    if t.via_functions.iter().any(|r| r == right) {
        return Err(ApiError::forbidden(format!("{} is {done} only by the app's functions", t.name)));
    }
    match (t.write, role) {
        (Write::None, _) => Err(ApiError::forbidden(format!("{} is changed only by the app's functions", t.name))),
        (Write::Admin, Role::Admin) => Ok(()),
        (Write::Admin, _) => Err(ApiError::forbidden(format!("only the app's admins change {}", t.name))),
        (_, Role::Member | Role::Admin) => Ok(()),
        (_, Role::SignedIn) => Err(ApiError::new(403, "join_required", "join this community to make changes")),
        (_, Role::Guest) => Err(ApiError::new(401, "account_required", "sign in to make changes")),
    }
}

fn valid_op(op: &str) -> bool {
    !op.is_empty() && op.len() <= 128 && op.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

async fn table(state: &State, req: Request<hyper::body::Incoming>, rest: &str) -> Result<Res, ApiError> {
    let raw = header(&req, "x-usernode-pass").unwrap_or("").trim().to_string();
    let p = state.pass(&raw, Scope::Tables)?;
    let role = p.role.ok_or_else(|| ApiError::bad_gateway("the pass says nobody"))?;
    let hash = p.decl.clone().ok_or_else(|| ApiError::bad_gateway("the pass names no declarations"))?;
    let decls = state.decls.get(&hash).await?;
    let (name, target) = query::target(rest)?;
    let t = query::table(&decls, &name)?;
    let method = if *req.method() == Method::HEAD { Method::GET } else { req.method().clone() };
    let op = header(&req, "x-usernode-op").map(str::to_string);
    let query = req.uri().query().unwrap_or("").to_string();
    let body = match Limited::new(req.into_body(), query::MAX_BODY).collect().await {
        Ok(b) => b.to_bytes(),
        Err(e) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => {
            return Err(ApiError::new(413, "too_large", format!("a table write is at most {} KiB", query::MAX_BODY >> 10)));
        }
        Err(_) => return Err(ApiError::bad_request("the body could not be read", None)),
    };
    let mut call = query::parse(&method, t, &target, &query, &body)?;
    may(t, &call, role)?;
    // A visitor's writes have all been refused, so these two reads are all
    // that can answer one with a row.
    let shield = visitors::is_visitor(role).then(|| state.visitors.for_app(p.app));
    if let Some(s) = &shield {
        s.read(&mut call)?;
    }
    let op = if call.is_write() {
        match op {
            Some(o) if valid_op(&o) => Some(o),
            _ => return Err(ApiError::bad_request("a write needs its operation id (x-usernode-op)", None)),
        }
    } else {
        None
    };
    let cx = Cx { state, pass: &raw, db: &p.db, t, op: op.as_deref(), visitor: p.visitor };
    match call {
        Call::List { mut q } => {
            if let Some(pos) = q.after.as_mut().filter(|p| p.values.is_empty() && !q.order.keys.is_empty()) {
                let a = cx.send(&sql::anchor(t, &q.order, pos.id), Kind::Read, &[]).await?;
                let row = a.rows.first().ok_or_else(|| ApiError::new(409, "cursor_stale", "The cursor row has gone; restart this list"))?;
                pos.values = row.iter().map(|v| v.as_str().map(str::to_owned)).collect();
            }
            let st = sql::list(t, &q, p.user);
            let a = cx.send(&st, Kind::Read, &[]).await?;
            let keep = sql::output_columns(t, q.select.as_deref());
            let (rows, fields) = (&a.rows, &a.f);
            let more = rows.len() > q.limit as usize;
            let page = &rows[..rows.len().min(q.limit as usize)];
            let mut o = String::from("{\"rows\":[");
            for (i, r) in page.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                write_row(&mut o, t, fields, r, Some(&keep), shield.as_ref());
            }
            o.push_str("],\"next\":");
            match page.last().filter(|_| more) {
                Some(last) => {
                    let get = |name: &str| fields.iter().position(|f| f == name).map(|i| last[i].clone()).unwrap_or(Value::Null);
                    let vals: Vec<Value> = sql::cursor_sources(&q.order).iter().map(|s| get(s)).collect();
                    let id = int_of(&get("id")).ok_or_else(ApiError::internal)?;
                    o.push_str(&serde_json::to_string(&query::encode_cursor(&t.name, &q.order, &vals, id)).unwrap_or_default());
                }
                None => o.push_str("null"),
            }
            o.push('}');
            Ok(json_res(200, o))
        }
        Call::Get { id, select } => {
            let a = cx.send(&sql::get(t, id, select.as_deref()), Kind::Read, &[]).await?;
            let Some(r) = a.rows.first() else { return Err(ApiError::not_found("no such row")) };
            let mut o = String::new();
            write_row(&mut o, t, &a.f, r, None, shield.as_ref());
            Ok(json_res(200, o))
        }
        Call::Count { filters, mine } => {
            let a = cx.send(&sql::count(t, &filters, mine, p.user), Kind::Read, &[]).await?;
            let n = a.rows.first().and_then(|r| r.first()).and_then(int_of).ok_or_else(ApiError::internal)?;
            let cap = sql::COUNT_CAP as i64;
            Ok(json_res(200, json!({ "count": n.min(cap), "more": n > cap }).to_string()))
        }
        Call::Create { rows, many } => {
            let st = sql::insert(t, &rows)?;
            let written: Vec<&str> = rows.iter().flatten().filter(|(_, v)| v.is_some()).map(|(n, _)| n.as_str()).collect();
            let a = cx.send(&st, Kind::Insert, &written).await?;
            let (out, fields) = (&a.rows, &a.f);
            let mut o = String::new();
            if many {
                o.push_str("{\"rows\":[");
                for (i, r) in out.iter().enumerate() {
                    if i > 0 {
                        o.push(',');
                    }
                    write_row(&mut o, t, fields, r, None, None);
                }
                o.push_str("]}");
            } else {
                let r = out.first().ok_or_else(ApiError::internal)?;
                write_row(&mut o, t, fields, r, None, None);
            }
            Ok(json_res(201, o))
        }
        Call::Update { id, set } => {
            let written: Vec<&str> = set.iter().filter(|(_, v)| v.is_some()).map(|(n, _)| n.as_str()).collect();
            let a = cx.send(&sql::update(t, id, &set), Kind::Update, &written).await?;
            match a.rows.first() {
                Some(r) => {
                    let mut o = String::new();
                    write_row(&mut o, t, &a.f, r, None, None);
                    Ok(json_res(200, o))
                }
                None => Err(cx.none_changed(id).await),
            }
        }
        Call::Delete { id } => {
            let a = cx.send(&sql::delete(t, id), Kind::Delete, &[]).await?;
            if a.rows.is_empty() {
                return Err(cx.none_changed(id).await);
            }
            Ok(json_res(200, json!({ "id": id }).to_string()))
        }
    }
}

/// One request's way to the data service.
struct Cx<'a> {
    state: &'a State,
    pass: &'a str,
    db: &'a str,
    t: &'a Table,
    op: Option<&'a str>,
    visitor: bool,
}

impl Cx<'_> {
    async fn send(&self, st: &Statement, kind: Kind, written: &[&str]) -> Result<Answer, ApiError> {
        let op = if kind == Kind::Read { None } else { self.op };
        self.exchange(st, op, kind, written).await
    }

    async fn exchange(&self, st: &Statement, op: Option<&str>, kind: Kind, written: &[&str]) -> Result<Answer, ApiError> {
        let f = Frame { pass: self.pass, sql: &st.sql, params: &st.params, op, visitor: self.visitor };
        let a = match self.state.data.call(self.db, &f).await {
            Ok(a) => a,
            Err(e) => {
                log::warn("data service unreachable", json!({ "db": self.db, "reason": e.to_string() }));
                return Err(ApiError::unavailable("the database could not be reached; try again"));
            }
        };
        if a.get("e").is_some() {
            let mapped = reply::from_data_error(&a, kind, self.t, written);
            if mapped.status >= 500 || mapped.status == 502 {
                // The SQLSTATE and the constraint's name only: Postgres's
                // message and detail can hold a row's values.
                log::warn("table call failed", json!({ "db": self.db, "table": self.t.name, "code": a.get("code"), "constraint": a.get("constraint"), "status": mapped.status }));
            }
            return Err(mapped);
        }
        serde_json::from_value(a).map_err(|_| ApiError::internal())
    }

    /// A change or delete touched no row: 403 if the person can read it, 404 if not.
    async fn none_changed(&self, id: i64) -> ApiError {
        match self.exchange(&sql::exists(self.t, id), None, Kind::Read, &[]).await {
            Ok(a) => match a.rows.first().and_then(|r| r.first()).and_then(Value::as_bool) {
                Some(true) => ApiError::forbidden("you may not change this row"),
                Some(false) => ApiError::not_found("no such row"),
                None => ApiError::internal(),
            },
            Err(e) => e,
        }
    }
}

/// A statement's result: its fields' names and its rows (README, "Data service").
#[derive(Deserialize)]
struct Answer {
    #[serde(default)]
    f: Vec<String>,
    #[serde(default)]
    rows: Vec<Vec<Value>>,
}

fn int_of(v: &Value) -> Option<i64> {
    match v {
        Value::String(s) => s.parse().ok(),
        _ => v.as_i64(),
    }
}

/// One row as JSON: the answered columns (`keep`, or all but the hidden
/// cursor columns), each shaped for its column's type. With `shield`, every
/// person in it is a stand-in.
fn write_row(o: &mut String, t: &Table, fields: &[String], row: &[Value], keep: Option<&[String]>, shield: Option<&StandIns>) {
    o.push('{');
    let mut first = true;
    for (i, f) in fields.iter().enumerate() {
        if f.starts_with('_') || keep.is_some_and(|k| !k.contains(f)) {
            continue;
        }
        let ty = t.column(f).map(|c| c.ty).unwrap_or(ColType::Json);
        if !first {
            o.push(',');
        }
        first = false;
        o.push_str(&serde_json::to_string(f).unwrap_or_default());
        o.push(':');
        let v = row.get(i).unwrap_or(&Value::Null);
        match shield.filter(|_| ty == ColType::User) {
            Some(s) => values::write_out(o, ty, &int_of(v).and_then(|id| s.of(id)).map_or(Value::Null, Value::from)),
            None => values::write_out(o, ty, v),
        }
    }
    o.push('}');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decl::tests::sample;
    use crate::query::Target;

    #[test]
    fn who_may_write_is_asked_to_sign_in_or_join_first() {
        let d = sample();
        let list = query::parse(&Method::GET, &d.tables["items"], &Target::Table, "", b"").unwrap();
        let del = Call::Delete { id: 1 };
        let code = |t: &str, c: &Call, r: Role| may(&d.tables[t], c, r).err().map(|e| (e.status, e.code));
        // members/members: a guest signs in, a signed-in person joins.
        assert_eq!(code("items", &del, Role::Guest), Some((401, "account_required")));
        assert_eq!(code("items", &del, Role::SignedIn), Some((403, "join_required")));
        assert_eq!(code("items", &del, Role::Member), None);
        assert_eq!(code("items", &list, Role::Guest), None, "reads are the policies' to filter");
        // none/none: nobody, not even an admin, through the table service.
        assert_eq!(code("secrets", &list, Role::Admin), Some((403, "forbidden")));
        assert_eq!(code("secrets", &del, Role::Admin), Some((403, "forbidden")));
        // owner/owner: a member passes here; the row's policy decides.
        assert_eq!(code("notes", &del, Role::Member), None);
        // shared: the same. Somebody outside the project is asked to join it,
        // which is what lets them onto a row at all.
        let shared = crate::decl::parse(crate::decl::tests::SHARED.as_bytes()).unwrap();
        let on = |r: Role| may(&shared.tables["messages"], &del, r).err().map(|e| (e.status, e.code));
        assert_eq!((on(Role::Guest), on(Role::SignedIn)), (Some((401, "account_required")), Some((403, "join_required"))));
        assert_eq!((on(Role::Member), on(Role::Admin)), (None, None));
    }

    #[test]
    fn what_is_left_to_functions_is_refused_to_everybody() {
        let d = crate::decl::parse(br#"{ "tables": { "claims": { "read": "members", "write": "members", "viaFunctions": ["add", "edit"], "columns": {} } } }"#).unwrap();
        let t = &d.tables["claims"];
        for role in [Role::Guest, Role::Member, Role::Admin] {
            let add = may(t, &Call::Create { rows: vec![], many: false }, role).unwrap_err();
            assert_eq!((add.status, add.code, add.message.as_str()), (403, "forbidden", "claims is added to only by the app's functions"));
            let edit = may(t, &Call::Update { id: 1, set: vec![] }, role).unwrap_err();
            assert_eq!(edit.message, "claims is edited only by the app's functions");
        }
        assert!(may(t, &Call::Delete { id: 1 }, Role::Member).is_ok(), "the rest stays the preset's");
    }

    #[test]
    fn operation_ids() {
        assert!(valid_op("a1-B2_c.d:e") && valid_op(&"x".repeat(128)));
        assert!(!valid_op("") && !valid_op(&"x".repeat(129)) && !valid_op("a b") && !valid_op("a/b"));
    }

    #[test]
    fn rows_drop_the_cursor_columns_and_keep_what_was_selected() {
        let d = sample();
        let t = &d.tables["items"];
        let fields: Vec<String> = ["id", "title", "due", "_k0"].iter().map(|s| s.to_string()).collect();
        let row = vec![json!("7"), json!("Milk"), json!(1_765_274_400_123i64), json!("2025-12-09 10:00:00.123456+00")];
        let mut o = String::new();
        write_row(&mut o, t, &fields, &row, Some(&["id".to_string(), "title".to_string()]), None);
        assert_eq!(o, r#"{"id":7,"title":"Milk"}"#);
        let mut o = String::new();
        write_row(&mut o, t, &fields, &row, None, None);
        assert_eq!(o, r#"{"id":7,"title":"Milk","due":"2025-12-09T10:00:00.123Z"}"#);
    }

    #[test]
    fn a_visitor_gets_a_stand_in_for_every_person() {
        let d = sample();
        let t = &d.tables["items"];
        let s = crate::visitors::Maker::new(Some("k")).for_app(1);
        let fields: Vec<String> = ["id", "owner_id", "size", "who"].iter().map(|s| s.to_string()).collect();
        let row = |who: Value| vec![json!("7"), json!("42"), json!("2"), who];
        let mut o = String::new();
        write_row(&mut o, t, &fields, &row(json!("42")), None, Some(&s));
        let x = s.of(42).unwrap();
        assert_eq!(o, format!(r#"{{"id":7,"owner_id":{x},"size":2,"who":{x}}}"#));
        let mut o = String::new();
        write_row(&mut o, t, &fields, &row(Value::Null), None, Some(&s));
        assert_eq!(o, format!(r#"{{"id":7,"owner_id":{x},"size":2,"who":null}}"#));
    }
}
