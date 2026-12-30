//! The new framework's scopes (`apps.framework = 2`): `tables`, `fn` and
//! `erase` on the main port (rooms are `room.rs`, the watch port `watch.rs`).
//! Old apps' `req` and `setup` never come here (service.rs).
//!
//! Every connection here is `<db>_wasm` acting as `<db>_fn` (pool.rs), every
//! statement passes the parser check first (check.rs), and the service keeps
//! its own time limits: a statement 30 s, a transaction 10 s from its BEGIN,
//! after which its connection is cut and the transaction rolled back
//! (`TX_LIMIT`). An erasure's statement may run 5 minutes, and its
//! transaction too (`LONG_LIMIT`).
//!
//! TABLES (`{pass, r, s, p, op?, ro}`, one statement the table service built):
//! a read runs `BEGIN READ ONLY`, the person's settings and `SET LOCAL ROLE
//! <db>_tbl`, the statement, `COMMIT`. A write runs `BEGIN`, the operation's
//! transaction-level advisory lock (a repeat sent at once through another
//! table-service replica waits for the first, then finds its answer), the
//! `_ops` lookup as `<db>_fn`, the settings and the role, the statement, back
//! to `<db>_fn`, the answer stored, `COMMIT`. The settings are literals the
//! service writes from the pass's own claims: `homeroom.user` (`''` for a
//! guest) and `homeroom.role`.
//!
//! FN (the runner's function calls): a call is one transaction on a client of
//! its own (`c` > 0), opened and ended by the service's frames:
//!
//!   `{pass, r, c, tx: "begin", fn, op?}`   the call starts
//!   `{pass, r, c, s, p}`                   one of its statements
//!   `{pass, r, c, tx: "commit", a}`        it succeeded with the answer `a`
//!   `{pass, r, c, tx: "rollback"}`         it did not (as does `rel`)
//!
//! Its statements run as `<db>_call`, so the row policies decide as for the
//! caller's own table requests, plus what the function `fn` is lent
//! (`src/framework2/schema/model.js`). `homeroom.user`, `homeroom.role` and
//! `homeroom.fn` are LOCAL to the transaction, from the pass and the runner's
//! frame, and no statement can set them. Only members and admins call.
//!
//! The transaction is SERIALIZABLE, so calls that clash end in an error with
//! `"again": true` (Postgres's 40001 or 40P01), as does a plan a release made
//! stale or a connection a restarting Postgres closed. The runner then runs
//! the function again from the start; the author locks nothing (check.rs).
//! The first statement that fails ends the call:
//! later frames repeat its error, and a `commit` rolls back, whatever the
//! function's code caught.
//!
//! A call with an `op` that changed rows keeps its answer in `_ops` in its own
//! transaction, bound to the person and the function. `begin` answers a
//! repeat `{"a": …}` with it. Two copies running at once both go on, and one
//! commits: any way the other can then end (a clash, a unique key the first
//! took, its answer already there) is answered with the first's, because a
//! call that did not commit looks for one before it says so (unless its
//! connection is gone: then the next `begin` finds it). `begin` looks
//! before its transaction opens: read inside it, every call would depend on
//! every other's place in `_ops`, and unrelated calls would clash. A call
//! that changed nothing keeps nothing: running it again is as good.
//!
//! ERASE: statements, `tx` frames (`begin`, `commit`, `rollback`) and
//! releases on a client, with no `MERGE`, operations or batch, run as
//! `<db>_fn`: the platform sends B10's statements in one client, between
//! `tx` frames, with 5 minutes for each and for the transaction. A statement
//! sent outside a transaction runs in one of its own, so the longer limit
//! applies to it.
//!
//! A commit that changed an app table's rows is signalled on the watch port
//! (B7): an `INSERT`, `UPDATE`, `DELETE` or `MERGE` with a row count above
//! zero, or a writing `WITH`, of the request's own statements; never the
//! service's own writes to `_ops` or `_homeroom_schema`.
//!
//! `_ops` is the schema step's for these databases (made with `user_id` and
//! `stmt`, marked `staging:private`): the service never makes or marks it,
//! and prunes it after an hour.

use crate::check::{Allow, Checked, Kind};
use crate::pool::{Held, Target};
use crate::room;
use crate::service::{Req, Service};
use crate::sql::{self, Text};
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};
use tokio_postgres::Statement;
use wasm_common::pass::{Pass, Role, Scope};
use wasm_common::{sha256_hex, tbl_role};

/// A statement's limit (B3).
pub const STATEMENT_LIMIT: Duration = Duration::from_secs(30);
/// An erasure's statement and transaction limit (B10).
pub const LONG_LIMIT: Duration = Duration::from_secs(300);
/// How long a transaction may stay open after its BEGIN (B3, B6).
pub const TX_LIMIT: Duration = Duration::from_secs(10);

/// How often a database's `_ops` is pruned by a process that keeps serving it.
const PRUNE_EVERY: Duration = Duration::from_secs(3600);

const OPS_PRUNE: &str = "DELETE FROM public._ops WHERE at < now() - interval '1 hour'";
const OPS_GET: &str = "SELECT reply FROM public._ops WHERE op = $1 AND seq = $2";
const OPS_PUT: &str = "INSERT INTO public._ops (op, seq, user_id, stmt, reply) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (op, seq) DO NOTHING";
const OP_LOCK: &str = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))";
/// Postgres's own limit raised for an erasure (a connection starts with 30 s).
const LONG_TIMEOUT: &str = "SET LOCAL statement_timeout = '300s'";
/// Where a call's answer is kept under its operation (a table write's is at 0).
const CALL_SEQ: i64 = -1;
/// A call's answer, at most (its input is at most this too).
const ANSWER_MAX: usize = 1 << 20;

/// A function call: what its open transaction is (`Conn::call`).
pub struct Call {
    /// Whose it is, from the pass that began it.
    who: (Option<i64>, Option<Role>),
    /// Its operation's key in `_ops`, when it has one.
    key: Option<String>,
    /// The first error a statement ended with: the transaction is over.
    failed: Option<String>,
    /// The room whose action it is (room.rs): its commit saves that room.
    room: Option<String>,
}

/// An answer the service refuses on purpose, before Postgres.
pub fn refused(why: impl std::fmt::Display) -> String {
    json!({ "e": why.to_string(), "code": "refused" }).to_string()
}

fn cut_error(limit: Duration) -> String {
    json!({ "e": format!("the transaction was ended {} s after it began", limit.as_secs()), "code": "tx_timeout" }).to_string()
}

fn pg(e: &tokio_postgres::Error) -> String {
    sql::error_json(e).to_string()
}

fn err(e: impl std::fmt::Display) -> String {
    json!({ "e": e.to_string() }).to_string()
}

/// An operation's key: bound to the person, so no client of the service can
/// ask for another person's stored answer (B5).
pub fn op_key(user: Option<i64>, op: &str) -> String {
    let who = user.map(|u| u.to_string()).unwrap_or_default();
    sha256_hex(format!("{who}:{op}").as_bytes())
}

/// The person's settings, as literals the service writes itself from the
/// pass's claims (an integer and one of four words), LOCAL to the
/// transaction they open.
pub fn person(pass: &Pass) -> String {
    let user = pass.user.map(|u| u.to_string()).unwrap_or_default();
    let role = pass.role.unwrap_or(Role::Guest).name();
    format!("SET LOCAL homeroom.\"user\" = '{user}'; SET LOCAL homeroom.role = '{role}'")
}

/// The person's settings and the table role (`tables`).
pub fn person_settings(pass: &Pass) -> String {
    format!("{}; SET LOCAL ROLE \"{}\"", person(pass), tbl_role(&pass.db))
}

/// The settings of a table read. The policies open some tables to the role
/// `visitor` (src/framework2/schema/model.js), which takes both the pass, where
/// Homeroom says the app is shared with this person, and the frame, where the
/// table service says it hides who people are: one that does not reads nothing
/// for them.
fn read_settings(pass: &Pass, visitor: bool) -> String {
    let role = if visitor && pass.visitor { "; SET LOCAL homeroom.role = 'visitor'" } else { "" };
    format!("{}{role}", person_settings(pass))
}

/// The person's settings, the function's name and the call role (`fn`).
/// `name` has passed `is_function_name`, so it holds no quote.
fn call_settings(pass: &Pass, name: &str) -> String {
    format!("{}; SET LOCAL homeroom.fn = '{name}'; SET LOCAL ROLE \"{}\"", person(pass), wasm_common::call_role(&pass.db))
}

/// A declared function's name (`declarations.js` FUNCTION_NAME_RE).
fn is_function_name(s: &str) -> bool {
    s.len() <= 64 && s.starts_with(|c: char| c.is_ascii_lowercase()) && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// A failed call's error; `again` when running it once more can succeed.
fn call_error(e: &tokio_postgres::Error) -> String {
    let mut v = sql::error_json(e);
    // It clashed with another call, or Postgres is restarting and closed its connection.
    let undone = e.as_db_error().is_some_and(|d| matches!(d.code().code(), "40001" | "40P01" | "57P01" | "57P02" | "57P03"));
    if undone || sql::is_stale_plan_error(e) {
        v["again"] = true.into();
    }
    v.to_string()
}

fn answer(a: String) -> String {
    json!({ "a": a }).to_string()
}

fn back_to_fn(db: &str) -> String {
    format!("SET LOCAL ROLE \"{}\"", wasm_common::fn_role(db))
}

fn tx_result(cmd: &str) -> String {
    format!("{{\"f\":[],\"t\":[],\"n\":0,\"cmd\":\"{cmd}\",\"rows\":[]}}")
}

fn t(s: impl Into<String>) -> Text {
    Text(Some(s.into()))
}

/// What a frame of an erasure asks for.
enum Step<'a> {
    Tx(&'a str),
    Run(&'a str, Checked),
}

/// What a sequence of the service's own statements ended as.
enum Done {
    /// The statement's answer, and whether it changed an app table.
    Ran(String, bool),
    /// A stored answer (a repeat).
    Stored(String),
}

impl Service {
    /// A frame of a new-framework scope on the main port.
    pub async fn new_framework(&self, pass: Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        if self.pools.framework_of(&pass.db) == Some(false) {
            return json!({ "e": format!("pass refused: a {} pass names a new-framework database, and this one is not", pass.scope.name()), "code": "pass" }).to_string();
        }
        match pass.scope {
            Scope::Tables => self.tables(&pass, q).await,
            Scope::Fn => self.call(&pass, q, held).await,
            Scope::Room => self.room(&pass, q, held).await,
            Scope::Erase => self.erase(&pass, q, held).await,
            other => json!({ "e": format!("pass refused: a {} pass is not for this port", other.name()), "code": "pass" }).to_string(),
        }
    }

    fn checked(&self, sql: &str, allow: Allow) -> Result<Checked, String> {
        self.checks.check(sql, allow).map_err(|e| {
            self.pools.stats.checks_refused.fetch_add(1, Relaxed);
            refused(e)
        })
    }

    fn signal(&self, db: &str) {
        self.pools.stats.signals.fetch_add(1, Relaxed);
        self.watch.signal(db);
    }

    /// `_ops` pruned after an hour, at most hourly per database, on a
    /// connection of its own and off the request's path.
    fn prune_ops(&self, db: &str) {
        let now = Instant::now();
        {
            let mut m = self.pruned.lock().unwrap();
            if m.get(db).is_some_and(|t| now.duration_since(*t) < PRUNE_EVERY) {
                return;
            }
            m.insert(db.to_string(), now);
        }
        let (pools, target) = (self.pools.clone(), Target::new(db));
        tokio::spawn(async move {
            if let Ok(mut h) = pools.get(&target).await {
                let conn = h.conn();
                let token = conn.cancel_token();
                if let Err(e) = sql::limited(token, STATEMENT_LIMIT, conn.client.batch_execute(OPS_PRUNE)).await {
                    wasm_common::log::warn("pruning _ops failed", json!({ "db": target.db, "error": sql::error_text(&e) }));
                }
            }
        });
    }

    // ------------------------------------------------------------- tables

    pub(crate) async fn tables(&self, pass: &Pass, q: Req) -> String {
        if q.b.is_some() || q.c != 0 || q.rel || q.tx.is_some() {
            return refused("a tables pass sends one statement, with no batch, client or transaction");
        }
        let Some(sql_text) = q.s else { return refused("no statement") };
        let checked = match self.checked(&sql_text, Allow::Plain) {
            Ok(c) => c,
            Err(e) => return e,
        };
        let op = q.op.filter(|o| !o.is_empty() && o.len() <= 128);
        match (q.ro, checked.kind, &op) {
            (true, Kind::Select, None) | (false, Kind::Insert | Kind::Update | Kind::Delete, Some(_)) => {}
            (true, _, _) => return refused("a read is one SELECT, with no operation"),
            (false, _, None) => return refused("a write carries its operation"),
            (false, _, Some(_)) => return refused("a write is one INSERT, UPDATE or DELETE"),
        }
        self.pools.stats.statements.fetch_add(1, Relaxed);
        let target = Target::new(&pass.db);
        let mut h = match self.pools.get(&target).await {
            Ok(h) => h,
            Err(e) => {
                self.pools.log_failure(&pass.db, &e);
                return err(e);
            }
        };
        let out = match &op {
            None => self.tables_read(&mut h, pass, q.visitor, &sql_text, &q.p, &checked).await,
            Some(op) => {
                self.prune_ops(&pass.db);
                self.tables_write(&mut h, pass, &sql_text, &q.p, &checked, op).await
            }
        };
        out.unwrap_or_else(|e| {
            self.pools.stats.errors.fetch_add(1, Relaxed);
            e
        })
    }

    async fn tables_read(&self, h: &mut Held, pass: &Pass, visitor: bool, sql_text: &str, params: &[Option<String>], checked: &Checked) -> Result<String, String> {
        let conn = h.conn();
        let st = prepare(conn, sql_text).await?;
        let begin = format!("BEGIN READ ONLY; {}", read_settings(pass, visitor));
        conn.in_tx = true;
        conn.start_clock(TX_LIMIT);
        let client = &conn.client;
        // One flight: the settings, the statement, the end (an error leaves
        // the transaction aborted, and COMMIT then rolls it back).
        let (b, r, c) = futures::join!(client.batch_execute(&begin), sql::execute(client, &st, params, checked.kind.command()), client.batch_execute("COMMIT"));
        if conn.was_cut() {
            return Err(cut_error(TX_LIMIT));
        }
        let out = match (b, r, c) {
            (Err(e), _, _) | (Ok(()), Err(e), _) => Err(pg(&e)),
            (Ok(()), Ok(_), Err(e)) => Err(pg(&e)),
            (Ok(()), Ok((json, _)), Ok(())) => Ok(json),
        };
        if conn.client.is_closed() {
            return out;
        }
        if out.is_err() {
            // A failed BEGIN or COMMIT can leave a transaction open: end it here.
            let _ = conn.client.batch_execute("ROLLBACK").await;
            if let Err(e) = &out {
                if e.contains("\"0A000\"") {
                    conn.forget(sql_text);
                }
            }
        }
        conn.in_tx = false;
        conn.stop_clock();
        out
    }

    async fn tables_write(&self, h: &mut Held, pass: &Pass, sql_text: &str, params: &[Option<String>], checked: &Checked, op: &str) -> Result<String, String> {
        let db = pass.db.clone();
        let key = op_key(pass.user, op);
        let stmt = sha256_hex(sql_text.as_bytes());
        let user = pass.user.map(|u| u.to_string());
        let conn = h.conn();
        let app = prepare(conn, sql_text).await?;
        let (lock, get, put) = (prepare(conn, OP_LOCK).await?, prepare(conn, OPS_GET).await?, prepare(conn, OPS_PUT).await?);
        conn.in_tx = true;
        conn.dirty = false;
        conn.start_clock(TX_LIMIT);
        let settings = person_settings(pass);
        let back = back_to_fn(&db);
        let result: Result<Done, tokio_postgres::Error> = async {
            let client = &conn.client;
            let (k, seq) = (t(key.as_str()), t("0"));
            let (lock_args, get_args): ([&(dyn tokio_postgres::types::ToSql + Sync); 1], [&(dyn tokio_postgres::types::ToSql + Sync); 2]) = ([&k], [&k, &seq]);
            let (b, l, g) = futures::join!(client.batch_execute("BEGIN"), client.query(&lock, &lock_args), client.query_opt(&get, &get_args));
            b?;
            l?;
            if let Some(row) = g? {
                return Ok(Done::Stored(row.get(0)));
            }
            let (s, r) = futures::join!(client.batch_execute(&settings), sql::execute(client, &app, params, checked.kind.command()));
            s?;
            let (json, rows) = r?;
            let p = [t(key.as_str()), t("0"), Text(user.clone()), t(stmt.as_str()), t(json.as_str())];
            let put_args: [&(dyn tokio_postgres::types::ToSql + Sync); 5] = [&p[0], &p[1], &p[2], &p[3], &p[4]];
            let (b, n) = futures::join!(client.batch_execute(&back), client.execute(&put, &put_args));
            b?;
            if n? == 0 {
                // Stored by another attempt (one that took no lock): its answer stands.
                return Ok(Done::Stored(String::new()));
            }
            Ok(Done::Ran(json, checked.changed(rows)))
        }
        .await;
        if conn.was_cut() {
            return Err(cut_error(TX_LIMIT));
        }
        let out = match result {
            Ok(Done::Ran(json, changed)) => match conn.client.batch_execute("COMMIT").await {
                Ok(()) => {
                    if changed {
                        self.signal(&db);
                    }
                    Ok(json)
                }
                Err(e) => Err(pg(&e)),
            },
            Ok(Done::Stored(json)) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                self.pools.stats.replays.fetch_add(1, Relaxed);
                if json.is_empty() {
                    stored(conn, &key, 0).await.map_err(|e| pg(&e))?.ok_or_else(|| err("lost the stored result"))
                } else {
                    Ok(json)
                }
            }
            Err(e) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                if sql::is_stale_plan_error(&e) {
                    conn.forget(sql_text);
                }
                Err(pg(&e))
            }
        };
        if !conn.client.is_closed() {
            conn.in_tx = false;
        }
        conn.stop_clock();
        out
    }

    // ----------------------------------------------------------------- fn

    /// One frame of a function call (see FN above). A call holds its client
    /// from its `begin` to its end.
    pub(crate) async fn call(&self, pass: &Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        if q.b.is_some() || q.c == 0 {
            return refused("a function call is one client's frames, with no batch");
        }
        let key = (q.r, q.c);
        let end = q.rel || q.tx.as_deref() == Some("rollback");
        let Some(h) = held.get_mut(&key) else {
            return match q.tx.as_deref() {
                Some("begin") => self.call_begin(pass, q, held).await,
                _ if end => "{\"ok\":true}".into(),
                _ => refused("a function's statement runs inside its call, which begins first"),
            };
        };
        if h.target() != &Target::new(&pass.db) || h.conn().call.as_ref().is_none_or(|c| c.who != (pass.user, pass.role)) {
            return err("this client belongs to something else");
        }
        let out = match (q.tx.as_deref(), q.s) {
            _ if h.conn().was_cut() || h.conn().client.is_closed() => Err(err("this call's connection is closed")),
            _ if end => {
                let h = held.remove(&key).unwrap();
                return self.call_undone(h, None).await;
            }
            (Some("commit"), None) => {
                let h = held.remove(&key).unwrap();
                return self.call_commit(pass, h, q.a, q.room).await;
            }
            (None, Some(s)) => self.call_statement(h, &s, &q.p).await,
            _ => return refused("a call's frame is one statement, or its commit or rollback"),
        };
        // One that closed after it answered is the next frame's to say.
        if out.is_err() && (h.conn().was_cut() || h.conn().client.is_closed()) {
            let mut h = held.remove(&key).unwrap();
            let cut = h.conn().was_cut();
            h.discard();
            self.pools.stats.errors.fetch_add(1, Relaxed);
            return if cut { cut_error(TX_LIMIT) } else { out.unwrap_or_else(|e| e) };
        }
        out.unwrap_or_else(|e| {
            self.pools.stats.errors.fetch_add(1, Relaxed);
            e
        })
    }

    async fn call_begin(&self, pass: &Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        let named = if pass.scope == Scope::Room { room::is_action_name } else { is_function_name };
        let Some(name) = q.name.filter(|n| named(n)) else { return refused("a call names its function") };
        if !matches!(pass.role, Some(Role::Member | Role::Admin)) {
            return refused("only the project's members call a function");
        }
        let op = q.op.filter(|o| !o.is_empty() && o.len() <= 128).map(|op| op_key(pass.user, &format!("{name}:{op}")));
        if op.is_some() {
            self.prune_ops(&pass.db);
        }
        let permit = match self.pools.pin_permit(&pass.db).await {
            Ok(p) => p,
            Err(e) => return err(e),
        };
        let mut h = match self.pools.get(&Target::new(&pass.db)).await {
            Ok(h) => h,
            Err(e) => {
                self.pools.log_failure(&pass.db, &e);
                return err(e);
            }
        };
        h.set_permit(permit);
        let conn = h.conn();
        let lookup = match op {
            Some(key) => match conn.prepare(OPS_GET).await {
                Ok(st) => Some((key, st)),
                Err(e) => return call_error(&e),
            },
            None => None,
        };
        conn.in_tx = true;
        conn.dirty = false;
        conn.start_clock(TX_LIMIT);
        let begin = format!("BEGIN ISOLATION LEVEL SERIALIZABLE; {}", call_settings(pass, &name));
        let client = &conn.client;
        // In one flight, the lookup first and on its own (see FN).
        let (first, began) = futures::join!(
            async {
                let Some((key, get)) = &lookup else { return Ok(None) };
                let p = [t(key.as_str()), t(CALL_SEQ.to_string())];
                client.query_opt(get, &[&p[0], &p[1]]).await
            },
            client.batch_execute(&begin)
        );
        let room = name.split_once('.').map(|(room, _)| room.to_string());
        conn.call = Some(Call { who: (pass.user, pass.role), key: lookup.map(|(key, _)| key), failed: None, room });
        match (first, began) {
            (Ok(None), Ok(())) => {
                held.insert((q.r, q.c), h);
                "{\"ok\":true}".into()
            }
            (Ok(Some(row)), _) => {
                self.pools.stats.replays.fetch_add(1, Relaxed);
                end_call(h).await;
                answer(row.get(0))
            }
            (Err(e), _) | (Ok(None), Err(e)) => {
                self.pools.stats.errors.fetch_add(1, Relaxed);
                end_call(h).await;
                call_error(&e)
            }
        }
    }

    async fn call_statement(&self, h: &mut Held, sql_text: &str, params: &[Option<String>]) -> Result<String, String> {
        let conn = h.conn();
        if let Some(e) = conn.call.as_ref().and_then(|c| c.failed.clone()) {
            return Err(e);
        }
        // Refused before Postgres: the transaction stands.
        let checked = self.checked(sql_text, Allow::Call)?;
        self.pools.stats.statements.fetch_add(1, Relaxed);
        match run_one(conn, sql_text, params, checked.kind.command(), STATEMENT_LIMIT).await {
            Ok((json, rows)) => {
                conn.dirty |= checked.changed(rows);
                Ok(json)
            }
            Err(e) => {
                let e = call_error(&e);
                if let Some(c) = conn.call.as_mut() {
                    c.failed = Some(e.clone());
                }
                Err(e)
            }
        }
    }

    /// The call's end when its function returned: its answer kept with what
    /// it changed, then `COMMIT`.
    async fn call_commit(&self, pass: &Pass, mut h: Held, a: Option<String>, saves: Option<room::RoomFrame>) -> String {
        let conn = h.conn();
        let failed = conn.call.as_ref().and_then(|c| c.failed.clone());
        if failed.is_some() {
            return self.call_undone(h, failed).await;
        }
        let a = a.unwrap_or_else(|| "null".into());
        if a.len() > ANSWER_MAX {
            return self.call_undone(h, Some(refused(format!("a function answers with at most {} KiB", ANSWER_MAX >> 10)))).await;
        }
        if conn.call.as_ref().and_then(|c| c.room.as_deref()) != saves.as_ref().map(|r| r.name.as_str()) {
            return self.call_undone(h, Some(refused("an action's commit saves its own room, and a function's none"))).await;
        }
        if let Some(e) = saves.as_ref().and_then(room::RoomFrame::wrong) {
            return self.call_undone(h, Some(e)).await;
        }
        let key = conn.call.as_ref().and_then(|c| c.key.clone());
        let changed = conn.dirty;
        // An action always leaves something behind: the room's state.
        if let (Some(key), true) = (key, changed || saves.is_some()) {
            let put = match conn.prepare(OPS_PUT).await {
                Ok(s) => s,
                Err(e) => return self.call_undone(h, Some(call_error(&e))).await,
            };
            let p = [t(key), t(CALL_SEQ.to_string()), Text(pass.user.map(|u| u.to_string())), Text(None), t(a)];
            let back = back_to_fn(&pass.db);
            let args: [&(dyn tokio_postgres::types::ToSql + Sync); 5] = [&p[0], &p[1], &p[2], &p[3], &p[4]];
            let (b, n) = futures::join!(conn.client.batch_execute(&back), conn.client.execute(&put, &args));
            match b.and(n) {
                Ok(1) => {}
                // Another copy of this call was first: its answer stands.
                Ok(_) => return self.call_undone(h, Some(err("this call was already made"))).await,
                Err(e) => return self.call_undone(h, Some(call_error(&e))).await,
            }
        }
        let mut done = "{\"ok\":true}";
        if let Some(saves) = &saves {
            if let Err(e) = conn.client.batch_execute(&back_to_fn(&pass.db)).await {
                return self.call_undone(h, Some(call_error(&e))).await;
            }
            match room::keep(conn, saves).await {
                Ok(room::Kept::Yes) => {}
                Ok(room::Kept::Gone) => done = "{\"ok\":true,\"gone\":true}",
                Ok(room::Kept::Moved) => return self.call_undone(h, Some(room::moved())).await,
                Err(e) => return self.call_undone(h, Some(call_error(&e))).await,
            }
        }
        match conn.client.batch_execute("COMMIT").await {
            Ok(()) => {
                conn.stop_clock();
                conn.in_tx = false;
                conn.dirty = false;
                conn.call = None;
                if changed {
                    self.signal(&pass.db);
                }
                done.into()
            }
            Err(e) => self.call_undone(h, Some(call_error(&e))).await,
        }
    }

    /// The call's end when it did not commit. If another copy of it did, its
    /// answer is this one's too; else `why`, or that it was undone.
    async fn call_undone(&self, mut h: Held, why: Option<String>) -> String {
        let key = h.conn().call.as_ref().and_then(|c| c.key.clone());
        let cut = h.conn().was_cut();
        let Some(mut h) = end_call(h).await else {
            self.pools.stats.errors.fetch_add(1, Relaxed);
            return if cut { cut_error(TX_LIMIT) } else { why.unwrap_or_else(|| "{\"ok\":true}".into()) };
        };
        if let Some(key) = key {
            if let Ok(Some(a)) = stored(h.conn(), &key, CALL_SEQ).await {
                self.pools.stats.replays.fetch_add(1, Relaxed);
                return answer(a);
            }
        }
        match why {
            Some(e) => {
                self.pools.stats.errors.fetch_add(1, Relaxed);
                e
            }
            None => "{\"ok\":true}".into(),
        }
    }

    // -------------------------------------------------------------- erase

    /// A statement, a `tx` frame or a release, on a pooled connection
    /// (`c` 0) or a client (`c` > 0).
    async fn erase(&self, pass: &Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        let target = Target::new(&pass.db);
        if q.b.is_some() {
            return refused("an erase pass sends statements and client frames, no batch");
        }
        if q.rel {
            if q.c == 0 {
                return refused("only a client is released");
            }
            return self.release_client(held, (q.r, q.c)).await;
        }
        if q.op.is_some() {
            return refused("this scope stores no operations");
        }
        if q.tx.is_some() && q.c == 0 {
            return refused("a transaction is a client's: tx frames need c > 0");
        }
        let step = match (q.tx.as_deref(), &q.s) {
            (Some(_), Some(_)) => return refused("a tx frame carries no statement"),
            (Some(word), None) => Step::Tx(word),
            (None, None) => return refused("no statement"),
            (None, Some(s)) => match self.checked(s, Allow::Plain) {
                Ok(c) => Step::Run(s, c),
                Err(e) => return e,
            },
        };
        self.pools.stats.statements.fetch_add(1, Relaxed);
        let out = if q.c == 0 {
            match self.pools.get(&target).await {
                Ok(mut h) => {
                    let r = self.erase_step(&mut h, &step, &q.p).await;
                    if h.conn().was_cut() {
                        Err(cut_error(LONG_LIMIT))
                    } else {
                        r
                    }
                }
                Err(e) => {
                    self.pools.log_failure(&pass.db, &e);
                    Err(err(e))
                }
            }
        } else {
            let key = (q.r, q.c);
            if !held.contains_key(&key) {
                let permit = match self.pools.pin_permit(&pass.db).await {
                    Ok(p) => p,
                    Err(e) => return err(e),
                };
                let mut h = match self.pools.get(&target).await {
                    Ok(h) => h,
                    Err(e) => {
                        self.pools.log_failure(&pass.db, &e);
                        return err(e);
                    }
                };
                h.set_permit(permit);
                held.insert(key, h);
            }
            let h = held.get_mut(&key).unwrap();
            if h.target() != &target || h.conn().call.is_some() {
                return err("this client belongs to something else");
            }
            if h.conn().was_cut() || h.conn().client.is_closed() {
                let cut = h.conn().was_cut();
                if let Some(h) = held.remove(&key) {
                    h.discard();
                }
                return if cut { cut_error(LONG_LIMIT) } else { err("this client's connection is closed") };
            }
            let r = self.erase_step(h, &step, &q.p).await;
            if h.conn().was_cut() {
                if let Some(h) = held.remove(&key) {
                    h.discard();
                }
                Err(cut_error(LONG_LIMIT))
            } else {
                r
            }
        };
        out.unwrap_or_else(|e| {
            self.pools.stats.errors.fetch_add(1, Relaxed);
            e
        })
    }

    async fn release_client(&self, held: &mut HashMap<(u64, u32), Held>, key: (u64, u32)) -> String {
        if let Some(mut h) = held.remove(&key) {
            let conn = h.conn();
            if conn.in_tx {
                conn.stop_clock();
                if conn.client.batch_execute("ROLLBACK").await.is_err() {
                    h.discard();
                    return "{\"ok\":true}".into();
                }
                conn.in_tx = false;
                conn.dirty = false;
            }
        }
        "{\"ok\":true}".into()
    }

    /// One step of an erasure. A statement outside a client's transaction
    /// runs in one of its own, so that `statement_timeout` can be raised for
    /// it, with the transaction's clock running.
    async fn erase_step(&self, h: &mut Held, step: &Step<'_>, params: &[Option<String>]) -> Result<String, String> {
        let (sql_text, checked) = match step {
            Step::Tx(word) => return self.tx_frame(h, word).await,
            Step::Run(s, c) => (*s, c),
        };
        let alone = !h.conn().in_tx;
        if alone {
            self.tx_frame(h, "begin").await?;
        }
        let conn = h.conn();
        let r = match run_one(conn, sql_text, params, checked.kind.command(), LONG_LIMIT).await {
            Ok((json, rows)) => {
                conn.dirty |= checked.changed(rows);
                Ok(json)
            }
            Err(e) => {
                // An error ends the transaction's chance to commit: nothing to signal.
                conn.dirty = false;
                Err(pg(&e))
            }
        };
        if alone {
            let ended = self.tx_frame(h, if r.is_ok() { "commit" } else { "rollback" }).await;
            return r.and_then(|json| ended.map(|_| json));
        }
        r
    }

    /// An erasure's `begin`, `commit` or `rollback` (its settings: none).
    async fn tx_frame(&self, h: &mut Held, word: &str) -> Result<String, String> {
        let db = h.db().to_string();
        let conn = h.conn();
        match word {
            "begin" => {
                if conn.in_tx {
                    return Err(refused("a transaction is already open on this client"));
                }
                conn.in_tx = true;
                conn.dirty = false;
                conn.start_clock(LONG_LIMIT);
                match conn.client.batch_execute(&format!("BEGIN; {LONG_TIMEOUT}")).await {
                    Ok(()) => Ok(tx_result("BEGIN")),
                    Err(e) => {
                        conn.stop_clock();
                        // A BEGIN that ran before a setting failed leaves the transaction open: end it.
                        let ended = conn.client.batch_execute("ROLLBACK").await.is_ok();
                        if ended || conn.client.is_closed() {
                            conn.in_tx = false;
                        }
                        Err(pg(&e))
                    }
                }
            }
            "commit" | "rollback" => {
                let (sql_word, cmd) = if word == "commit" { ("COMMIT", "COMMIT") } else { ("ROLLBACK", "ROLLBACK") };
                if !conn.in_tx {
                    return Ok(tx_result(cmd));
                }
                let r = conn.client.batch_execute(sql_word).await;
                conn.stop_clock();
                let changed = std::mem::take(&mut conn.dirty);
                match r {
                    Ok(()) => {
                        conn.in_tx = false;
                        if word == "commit" && changed {
                            self.signal(&db);
                        }
                        Ok(tx_result(cmd))
                    }
                    Err(e) => {
                        if e.as_db_error().is_some() {
                            conn.in_tx = false;
                        }
                        Err(pg(&e))
                    }
                }
            }
            other => Err(refused(format!("tx is begin, commit or rollback, not {other:?}"))),
        }
    }
}

/// Ends a call's transaction and hands its connection back for another use;
/// none when the connection is gone.
async fn end_call(mut h: Held) -> Option<Held> {
    let conn = h.conn();
    conn.stop_clock();
    conn.dirty = false;
    conn.call = None;
    if conn.was_cut() || conn.client.batch_execute("ROLLBACK").await.is_err() {
        h.discard();
        return None;
    }
    conn.in_tx = false;
    Some(h)
}

/// Prepares a statement on a connection (kept for the next time).
async fn prepare(conn: &mut crate::pool::Conn, sql_text: &str) -> Result<Statement, String> {
    conn.prepare(sql_text).await.map_err(|e| pg(&e))
}

/// One checked statement, prepared, under its limit; never the
/// several-statement fallback. A statement whose table changed under its
/// cached plan is prepared again (outside a transaction run again).
async fn run_one(conn: &mut crate::pool::Conn, sql_text: &str, params: &[Option<String>], cmd: &str, limit: Duration) -> Result<(String, Option<u64>), tokio_postgres::Error> {
    for attempt in 0..2 {
        let st = conn.prepare(sql_text).await?;
        let token = conn.cancel_token();
        match sql::limited(token, limit, sql::execute(&conn.client, &st, params, cmd)).await {
            Err(e) if sql::is_stale_plan_error(&e) => {
                conn.forget(sql_text);
                if conn.in_tx || attempt == 1 {
                    return Err(e);
                }
            }
            r => return r,
        }
    }
    unreachable!("returns within two attempts")
}

async fn stored(conn: &mut crate::pool::Conn, key: &str, seq: i64) -> Result<Option<String>, tokio_postgres::Error> {
    let st = conn.prepare(OPS_GET).await?;
    let p = [t(key), t(seq.to_string())];
    Ok(conn.client.query_opt(&st, &[&p[0], &p[1]]).await?.map(|r| r.get::<_, String>(0)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operations_are_bound_to_the_person() {
        let a = op_key(Some(42), "abc");
        assert_eq!(a, sha256_hex(b"42:abc"));
        assert_ne!(a, op_key(Some(43), "abc"));
        assert_ne!(a, op_key(None, "abc"));
        assert_eq!(op_key(None, "abc"), sha256_hex(b":abc"));
    }

    #[test]
    fn settings_are_literals_from_the_pass() {
        let member = Pass { db: "app_x".into(), user: Some(42), role: Some(Role::Member), scope: Scope::Tables, ..Default::default() };
        assert_eq!(person_settings(&member), "SET LOCAL homeroom.\"user\" = '42'; SET LOCAL homeroom.role = 'member'; SET LOCAL ROLE \"app_x_tbl\"");
        let guest = Pass { db: "app_x".into(), user: None, role: Some(Role::Guest), scope: Scope::Tables, ..Default::default() };
        assert_eq!(person_settings(&guest), "SET LOCAL homeroom.\"user\" = ''; SET LOCAL homeroom.role = 'guest'; SET LOCAL ROLE \"app_x_tbl\"");
        let admin = Pass { db: "app_x".into(), user: Some(-7), role: Some(Role::Admin), scope: Scope::Tables, ..Default::default() };
        assert!(person_settings(&admin).contains("'-7'") && person_settings(&admin).contains("'admin'"));
        assert_eq!(back_to_fn("app_x"), "SET LOCAL ROLE \"app_x_fn\"");
    }

    #[test]
    fn a_visitor_takes_both_the_pass_and_the_frame() {
        let pass = |visitor| Pass { db: "app_x".into(), user: Some(42), role: Some(Role::SignedIn), visitor, scope: Scope::Tables, ..Default::default() };
        assert_eq!(read_settings(&pass(true), true), format!("{}; SET LOCAL homeroom.role = 'visitor'", person_settings(&pass(true))));
        for (told, frame) in [(true, false), (false, true), (false, false)] {
            assert_eq!(read_settings(&pass(told), frame), person_settings(&pass(told)));
        }
    }

    #[test]
    fn a_call_runs_as_its_caller_with_its_function_named() {
        let p = Pass { db: "app_x".into(), user: Some(42), role: Some(Role::Member), scope: Scope::Fn, ..Default::default() };
        assert_eq!(
            call_settings(&p, "claimPlace"),
            "SET LOCAL homeroom.\"user\" = '42'; SET LOCAL homeroom.role = 'member'; SET LOCAL homeroom.fn = 'claimPlace'; SET LOCAL ROLE \"app_x_call\""
        );
        for ok in ["a", "claimPlace", "a1"] {
            assert!(is_function_name(ok), "{ok}");
        }
        let long = "a".repeat(65);
        for bad in ["", "A", "1a", "a_b", "a'b", "a b", "a;", "é", long.as_str()] {
            assert!(!is_function_name(bad), "{bad}");
        }
    }

    #[test]
    fn the_limits() {
        assert_eq!((STATEMENT_LIMIT.as_secs(), LONG_LIMIT.as_secs(), TX_LIMIT.as_secs()), (30, 300, 10));
        assert!(cut_error(LONG_LIMIT).contains("300 s"));
        assert!(OPS_PRUNE.contains("interval '1 hour'"));
        assert!(OP_LOCK.contains("pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))"));
    }
}
