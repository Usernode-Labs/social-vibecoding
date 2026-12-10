//! The new framework's scopes (`apps.framework = 2`): `tables`, `fn`,
//! `erase` and `migrate` on the main port (the watch port is `watch.rs`).
//! Old apps' `req` and `setup` never come here (service.rs).
//!
//! Every connection here is `<db>_wasm` acting as `<db>_fn` (pool.rs), every
//! statement passes the parser check first (check.rs), and the service keeps
//! its own time limits: a statement 30 s, a transaction 10 s from its BEGIN,
//! after which its connection is cut and the transaction rolled back
//! (`TX_LIMIT`). Under `migrate` and `erase` a statement may run 5 minutes,
//! and an erasure's transaction too (`LONG`).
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
//! FN (the runner's function calls): today's statement, batch and client
//! frames, each statement checked (`MERGE` allowed too). A transaction is
//! opened and ended only by the service's own frames on a client,
//! `{pass, r, c, tx: "begin"|"commit"|"rollback"}`: a `BEGIN` sent as a
//! statement is refused, so the service always knows what is open. Every
//! transaction a function opens carries the person's settings, set LOCAL
//! from the pass's own claims as `tables` sets them (`homeroom.user`, `''`
//! for a guest, and `homeroom.role`; the role stays `<db>_fn`): a client's
//! `begin`, a statement with an operation, and a statement sent outside a
//! transaction, which runs in one of its own (`BEGIN`, the settings, the
//! statement and `COMMIT` in one flight; a batch's plain reads each so, in
//! order). A row a function inserts therefore gets the caller as
//! `owner_id` through the column's default, unless the function sets it.
//! The settings end with their transaction: nothing is left on a
//! connection for the next request. An
//! operation's statements are stored by `sha256(user ":" op)` and `seq`,
//! with the person and the SHA-256 of the statement's text; a repeat whose
//! statement's text differs gets `retry_diverged` rather than another
//! statement's result (B5). The function host's two records,
//! `{pass, r, op, rec: "get"}` and `{pass, r, op, rec: "start"|"answer", v}`,
//! are kept under the same key at `seq` −1 and −2.
//!
//! ERASE: statements and client frames as under `fn` (no `MERGE`, no
//! operations, no batch), run as `<db>_fn`: the platform sends B10's
//! statements in one client, between `tx` frames, under migrate's limits
//! (5 minutes a statement and for the transaction). A statement sent outside
//! a transaction runs in one of its own, so the longer limit applies to it.
//!
//! MIGRATE (`{pass, r, s, p, seq}`): run as `<db>_mig` (`SET LOCAL ROLE`),
//! the one role that may read and write the records in `_homeroom_schema`,
//! so a function cannot forge one. Each statement in a transaction of its
//! own with its record, so a run that failed resumes at the statement that
//! failed: a statement already recorded for the pass's `decl` and `seq` is
//! answered `done` and not run again (and refused as `retry_diverged` if its
//! text changed).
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
use crate::service::{Item, Req, Service};
use crate::sql::{self, Text};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};
use tokio_postgres::Statement;
use wasm_common::pass::{Pass, Role, Scope};
use wasm_common::{mig_role, sha256_hex, tbl_role};

/// A statement's limit (B3).
pub const STATEMENT_LIMIT: Duration = Duration::from_secs(30);
/// A data migration's or an erasure's statement limit, and an erasure's
/// transaction limit (B8, B10).
pub const MIGRATE_LIMIT: Duration = Duration::from_secs(300);
/// How long a transaction may stay open after its BEGIN (B3, B6).
pub const TX_LIMIT: Duration = Duration::from_secs(10);

/// A scope's time limits on the client paths.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Limits {
    statement: Duration,
    tx: Duration,
    /// Postgres's own `statement_timeout` raised inside the transaction (the
    /// connection starts with 30 s), and a statement outside a client's
    /// transaction run in one of its own so that the raise applies.
    long: bool,
}

/// `fn`'s limits.
const FN: Limits = Limits { statement: STATEMENT_LIMIT, tx: TX_LIMIT, long: false };
/// `erase`'s: the `migrate` scope's timers, not the 10 s cut.
const LONG: Limits = Limits { statement: MIGRATE_LIMIT, tx: MIGRATE_LIMIT, long: true };
/// How often a database's `_ops` is pruned by a process that keeps serving it.
const PRUNE_EVERY: Duration = Duration::from_secs(3600);

const OPS_PRUNE: &str = "DELETE FROM public._ops WHERE at < now() - interval '1 hour'";
const OPS_GET: &str = "SELECT reply, stmt FROM public._ops WHERE op = $1 AND seq = $2";
const OPS_PUT: &str = "INSERT INTO public._ops (op, seq, user_id, stmt, reply) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (op, seq) DO NOTHING";
const OP_LOCK: &str = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))";
const REC_GET: &str = "SELECT seq, reply FROM public._ops WHERE op = $1 AND seq IN (-1, -2)";
const REC_PUT: &str = "WITH i AS (INSERT INTO public._ops (op, seq, user_id, stmt, reply) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (op, seq) DO NOTHING RETURNING reply) \
SELECT reply FROM i UNION ALL SELECT reply FROM public._ops WHERE op = $1 AND seq = $2 LIMIT 1";
const MIGRATE_GET: &str = "SELECT stmt FROM public._homeroom_schema WHERE kind = 'migrate' AND decl = $1 AND seq = $2";
const MIGRATE_PUT: &str = "INSERT INTO public._homeroom_schema (kind, decl, seq, stmt) VALUES ('migrate', $1, $2, $3)";
const MIGRATE_TIMEOUT: &str = "SET LOCAL statement_timeout = '300s'";
/// The function host's records' places under an operation.
const REC_START: i32 = -1;
const REC_ANSWER: i32 = -2;

/// An answer the service refuses on purpose, before Postgres.
pub fn refused(why: impl std::fmt::Display) -> String {
    json!({ "e": why.to_string(), "code": "refused" }).to_string()
}

fn diverged() -> String {
    json!({ "e": "this retry took another path than the first attempt: its statement differs from the one stored", "code": "retry_diverged" }).to_string()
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

/// The settings a scope's transactions carry: the person's under `fn`
/// (the role stays `<db>_fn`), none under `erase`.
fn scope_settings(pass: &Pass) -> Option<String> {
    matches!(pass.scope, Scope::Fn).then(|| person(pass))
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

/// What a sequence of the service's own statements ended as.
enum Done {
    /// The statement's answer, and whether it changed an app table.
    Ran(String, bool),
    /// A stored answer (a repeat).
    Stored(String),
    Diverged,
}

impl Service {
    /// A frame of a new-framework scope on the main port.
    pub async fn new_framework(&self, pass: Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        if self.pools.framework_of(&pass.db) == Some(false) {
            return json!({ "e": format!("pass refused: a {} pass names a new-framework database, and this one is not", pass.scope.name()), "code": "pass" }).to_string();
        }
        match pass.scope {
            Scope::Tables => self.tables(&pass, q).await,
            Scope::Fn => self.function(&pass, q, held).await,
            Scope::Erase => self.erase(&pass, q, held).await,
            Scope::Migrate => self.migrate(&pass, q).await,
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

    async fn tables(&self, pass: &Pass, q: Req) -> String {
        if q.b.is_some() || q.c != 0 || q.rel || q.tx.is_some() || q.rec.is_some() {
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
            None => self.tables_read(&mut h, pass, &sql_text, &q.p, &checked).await,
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

    async fn tables_read(&self, h: &mut Held, pass: &Pass, sql_text: &str, params: &[Option<String>], checked: &Checked) -> Result<String, String> {
        let conn = h.conn();
        let st = prepare(conn, sql_text).await?;
        let begin = format!("BEGIN READ ONLY; {}", person_settings(pass));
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
                    stored(conn, &key, 0).await.map_err(|e| pg(&e))?.map(|(r, _)| r).ok_or_else(|| err("lost the stored result"))
                } else {
                    Ok(json)
                }
            }
            Ok(Done::Diverged) => unreachable!("a table write is not compared"),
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

    async fn function(&self, pass: &Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        if let Some(rec) = q.rec.as_deref() {
            return self.record(pass, rec, q.op.as_deref(), q.v.as_ref()).await;
        }
        if let Some(items) = q.b {
            return self.function_batch(pass, items).await;
        }
        self.client_frame(pass, q, held, Allow::WithMerge, true, FN).await
    }

    /// A statement, a `tx` frame or a release, on a pooled connection
    /// (`c` 0) or a client (`c` > 0), under `fn` or `erase`.
    async fn client_frame(&self, pass: &Pass, q: Req, held: &mut HashMap<(u64, u32), Held>, allow: Allow, ops: bool, limits: Limits) -> String {
        let target = Target::new(&pass.db);
        if q.rel {
            if q.c == 0 {
                return refused("only a client is released");
            }
            return self.release_client(held, (q.r, q.c)).await;
        }
        let tx = q.tx.as_deref();
        let checked = match (tx, &q.s) {
            (Some(_), Some(_)) => return refused("a tx frame carries no statement"),
            (Some(_), None) => None,
            (None, None) => return refused("no statement"),
            (None, Some(s)) => match self.checked(s, allow) {
                Ok(c) => Some(c),
                Err(e) => return e,
            },
        };
        if tx.is_some() && q.c == 0 {
            return refused("a transaction is a client's: tx frames need c > 0");
        }
        if !ops && q.op.is_some() {
            return refused("this scope stores no operations");
        }
        let op = if ops { q.op.filter(|o| !o.is_empty() && o.len() <= 128) } else { None };
        self.pools.stats.statements.fetch_add(1, Relaxed);
        let out = if q.c == 0 {
            match self.pools.get(&target).await {
                Ok(mut h) => {
                    let r = self.run_statement(&mut h, pass, q.s.as_deref().unwrap_or(""), &q.p, checked.as_ref().unwrap(), op.as_deref(), q.seq, limits).await;
                    if h.conn().was_cut() {
                        Err(cut_error(limits.tx))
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
            if h.target() != &target {
                return err("this client belongs to another database");
            }
            if h.conn().was_cut() || h.conn().client.is_closed() {
                let cut = h.conn().was_cut();
                if let Some(h) = held.remove(&key) {
                    h.discard();
                }
                return if cut { cut_error(limits.tx) } else { err("this client's connection is closed") };
            }
            let r = match tx {
                Some(word) => self.tx_frame(h, word, limits, scope_settings(pass).as_deref()).await,
                None => self.run_statement(h, pass, q.s.as_deref().unwrap_or(""), &q.p, checked.as_ref().unwrap(), op.as_deref(), q.seq, limits).await,
            };
            if h.conn().was_cut() {
                if let Some(h) = held.remove(&key) {
                    h.discard();
                }
                Err(cut_error(limits.tx))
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

    /// `{tx: "begin" | "commit" | "rollback"}` on a client; a `begin` sets
    /// the scope's settings (`settings`) in the transaction it opens.
    async fn tx_frame(&self, h: &mut Held, word: &str, limits: Limits, settings: Option<&str>) -> Result<String, String> {
        let db = h.db().to_string();
        let conn = h.conn();
        match word {
            "begin" => {
                if conn.in_tx {
                    return Err(refused("a transaction is already open on this client"));
                }
                conn.in_tx = true;
                conn.dirty = false;
                conn.start_clock(limits.tx);
                let begin = match (limits.long, settings) {
                    (true, _) => format!("BEGIN; {MIGRATE_TIMEOUT}"),
                    (false, Some(s)) => format!("BEGIN; {s}"),
                    (false, None) => "BEGIN".to_string(),
                };
                match conn.client.batch_execute(&begin).await {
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

    /// One checked statement: on its own (autocommit), inside its client's
    /// transaction, or with an operation in a transaction of its own.
    async fn run_statement(&self, h: &mut Held, pass: &Pass, sql_text: &str, params: &[Option<String>], checked: &Checked, op: Option<&str>, seq: u32, limits: Limits) -> Result<String, String> {
        let db = h.db().to_string();
        let settings = scope_settings(pass);
        let Some(op) = op else {
            let conn = h.conn();
            if limits.long && !conn.in_tx {
                return self.own_long_transaction(h, sql_text, params, checked, limits).await;
            }
            if let (Some(settings), false) = (&settings, conn.in_tx) {
                return self.own_short_transaction(h, settings, sql_text, params, checked, limits).await;
            }
            let r = run_one(conn, sql_text, params, checked.kind.command(), limits.statement).await;
            return match r {
                Ok((json, rows)) => {
                    if checked.changed(rows) {
                        if conn.in_tx {
                            conn.dirty = true;
                        } else {
                            self.signal(&db);
                        }
                    }
                    Ok(json)
                }
                Err(e) => {
                    // An error ends the transaction's chance to commit: nothing to signal.
                    conn.dirty = false;
                    Err(pg(&e))
                }
            };
        };
        self.prune_ops(&db);
        let key = op_key(pass.user, op);
        let stmt = sha256_hex(sql_text.as_bytes());
        let user = pass.user.map(|u| u.to_string());
        let seq_s = seq.to_string();
        let conn = h.conn();
        if conn.in_tx {
            // Inside the function's transaction: stored with it, or not at all.
            let r: Result<Done, tokio_postgres::Error> = async {
                match stored(conn, &key, seq as i64).await? {
                    Some((_, s)) if s.as_deref() != Some(stmt.as_str()) => return Ok(Done::Diverged),
                    Some((r, _)) => return Ok(Done::Stored(r)),
                    None => {}
                }
                let (json, rows) = run_one(conn, sql_text, params, checked.kind.command(), limits.statement).await?;
                if put(conn, &key, &seq_s, user.clone(), &stmt, &json).await? == 0 {
                    return Ok(Done::Stored(String::new()));
                }
                Ok(Done::Ran(json, checked.changed(rows)))
            }
            .await;
            return match r {
                Ok(Done::Ran(json, changed)) => {
                    conn.dirty |= changed;
                    Ok(json)
                }
                Ok(Done::Stored(r)) if !r.is_empty() => {
                    self.pools.stats.replays.fetch_add(1, Relaxed);
                    Ok(r)
                }
                Ok(Done::Stored(_)) => {
                    conn.dirty = false;
                    Err(err("this operation was already applied by another attempt"))
                }
                Ok(Done::Diverged) => Err(diverged()),
                Err(e) => {
                    conn.dirty = false;
                    Err(pg(&e))
                }
            };
        }
        conn.in_tx = true;
        conn.start_clock(limits.tx);
        let begin = match &settings {
            Some(s) => format!("BEGIN; {s}"),
            None => "BEGIN".to_string(),
        };
        let result: Result<Done, tokio_postgres::Error> = async {
            conn.client.batch_execute(&begin).await?;
            match stored(conn, &key, seq as i64).await? {
                Some((_, s)) if s.as_deref() != Some(stmt.as_str()) => return Ok(Done::Diverged),
                Some((r, _)) => return Ok(Done::Stored(r)),
                None => {}
            }
            let (json, rows) = run_one(conn, sql_text, params, checked.kind.command(), limits.statement).await?;
            if put(conn, &key, &seq_s, user.clone(), &stmt, &json).await? == 0 {
                return Ok(Done::Stored(String::new()));
            }
            Ok(Done::Ran(json, checked.changed(rows)))
        }
        .await;
        if conn.was_cut() {
            return Err(cut_error(limits.tx));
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
            Ok(Done::Stored(r)) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                self.pools.stats.replays.fetch_add(1, Relaxed);
                if r.is_empty() {
                    match stored(conn, &key, seq as i64).await.map_err(|e| pg(&e))? {
                        Some((_, s)) if s.as_deref() != Some(stmt.as_str()) => Err(diverged()),
                        Some((r, _)) => Ok(r),
                        None => Err(err("lost the stored result")),
                    }
                } else {
                    Ok(r)
                }
            }
            Ok(Done::Diverged) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                Err(diverged())
            }
            Err(e) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                Err(pg(&e))
            }
        };
        if !conn.client.is_closed() {
            conn.in_tx = false;
        }
        conn.stop_clock();
        out
    }

    /// A function's statement outside a transaction: in one of its own, so
    /// the person's settings (`settings`) apply to it and end with it.
    /// `BEGIN` and the settings, the statement and `COMMIT` go in one flight
    /// (an error leaves the transaction aborted, and `COMMIT` then rolls it
    /// back), under the statement's limit as before; a plan made stale by a
    /// table's change is prepared and run again once, as outside a
    /// transaction. Until it has ended the connection counts as in a
    /// transaction, so one cut short is closed rather than handed back.
    async fn own_short_transaction(&self, h: &mut Held, settings: &str, sql_text: &str, params: &[Option<String>], checked: &Checked, limits: Limits) -> Result<String, String> {
        let db = h.db().to_string();
        let conn = h.conn();
        let begin = format!("BEGIN; {settings}");
        for attempt in 0..2 {
            let st = prepare(conn, sql_text).await?;
            conn.in_tx = true;
            let token = conn.cancel_token();
            let client = &conn.client;
            let (b, r, c) = sql::limited(token, limits.statement, async {
                futures::join!(client.batch_execute(&begin), sql::execute(client, &st, params, checked.kind.command()), client.batch_execute("COMMIT"))
            })
            .await;
            let out = match (b, r, c) {
                (Ok(()), Ok((json, rows)), Ok(())) => Ok((json, checked.changed(rows))),
                (Err(e), _, _) | (Ok(()), Err(e), _) | (Ok(()), Ok(_), Err(e)) => Err(e),
            };
            if conn.client.is_closed() {
                return out.map(|(json, _)| json).map_err(|e| pg(&e));
            }
            if out.is_err() {
                // A failed BEGIN or COMMIT can leave a transaction open: end it here.
                if conn.client.batch_execute("ROLLBACK").await.is_err() {
                    return out.map(|(json, _)| json).map_err(|e| pg(&e));
                }
            }
            conn.in_tx = false;
            match out {
                Ok((json, changed)) => {
                    if changed {
                        self.signal(&db);
                    }
                    return Ok(json);
                }
                Err(e) if sql::is_stale_plan_error(&e) && attempt == 0 => conn.forget(sql_text),
                Err(e) => {
                    if sql::is_stale_plan_error(&e) {
                        conn.forget(sql_text);
                    }
                    return Err(pg(&e));
                }
            }
        }
        unreachable!("returns within two attempts")
    }

    /// A statement outside a client's transaction under longer limits
    /// (`erase`): in a transaction of its own, so `statement_timeout` can be
    /// raised for it alone, with the transaction's clock running.
    async fn own_long_transaction(&self, h: &mut Held, sql_text: &str, params: &[Option<String>], checked: &Checked, limits: Limits) -> Result<String, String> {
        let db = h.db().to_string();
        let conn = h.conn();
        conn.in_tx = true;
        conn.start_clock(limits.tx);
        let r: Result<(String, Option<u64>), tokio_postgres::Error> = async {
            conn.client.batch_execute(&format!("BEGIN; {MIGRATE_TIMEOUT}")).await?;
            run_one(conn, sql_text, params, checked.kind.command(), limits.statement).await
        }
        .await;
        if conn.was_cut() {
            return Err(cut_error(limits.tx));
        }
        let out = match r {
            Ok((json, rows)) => match conn.client.batch_execute("COMMIT").await {
                Ok(()) => {
                    if checked.changed(rows) {
                        self.signal(&db);
                    }
                    Ok(json)
                }
                Err(e) => Err(pg(&e)),
            },
            Err(e) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                Err(pg(&e))
            }
        };
        if !conn.client.is_closed() {
            conn.in_tx = false;
        }
        conn.stop_clock();
        out
    }

    /// A batch under `fn`: each item checked (a refused one answers its
    /// refusal), then as today: plain reads with no operation together, on
    /// one connection; anything else one by one, in order.
    async fn function_batch(&self, pass: &Pass, items: Vec<Item>) -> String {
        self.pools.stats.statements.fetch_add(items.len() as u64, Relaxed);
        let checks: Vec<Result<Checked, String>> = items.iter().map(|i| self.checked(&i.s, Allow::WithMerge)).collect();
        let target = Target::new(&pass.db);
        let mut h = match self.pools.get(&target).await {
            Ok(h) => h,
            Err(e) => {
                self.pools.log_failure(&pass.db, &e);
                let one = err(e);
                return format!("{{\"rs\":[{}]}}", vec![one; items.len()].join(","));
            }
        };
        let pipelined = items.iter().zip(&checks).all(|(i, c)| c.as_ref().is_ok_and(|c| c.plain_read) && sql::is_read(&i.s) && i.op.as_deref().is_none_or(str::is_empty));
        let mut out = Vec::with_capacity(items.len());
        if pipelined {
            // Each read in a transaction of its own with the person's
            // settings, all in one flight: BEGIN, read, COMMIT, then the
            // next, so a read that fails ends only its own.
            let conn = h.conn();
            let mut statements: Vec<Result<Statement, String>> = vec![];
            for i in &items {
                statements.push(prepare(conn, &i.s).await);
            }
            let begin = format!("BEGIN; {}", person(pass));
            conn.in_tx = true;
            let client = &conn.client;
            let token = conn.cancel_token();
            let begin = &begin;
            let futs = items.iter().zip(statements.iter()).map(|(i, st)| async move {
                match st {
                    Ok(st) => {
                        let (b, r, c) = futures::join!(client.batch_execute(begin), sql::execute(client, st, &i.p, Kind::Select.command()), client.batch_execute("COMMIT"));
                        // The first that failed is the answer; a failed BEGIN or COMMIT may leave one open.
                        match (b, r, c) {
                            (Err(e), _, _) => (pg(&e), true),
                            (Ok(()), Err(e), c) => (pg(&e), c.is_err()),
                            (Ok(()), Ok(_), Err(e)) => (pg(&e), true),
                            (Ok(()), Ok((json, _)), Ok(())) => (json, false),
                        }
                    }
                    Err(e) => (e.clone(), false),
                }
            });
            let answers = sql::limited(token, STATEMENT_LIMIT, futures::future::join_all(futs)).await;
            let odd = answers.iter().any(|(_, odd)| *odd);
            out = answers.into_iter().map(|(json, _)| json).collect();
            let conn = h.conn();
            if !conn.client.is_closed() && (!odd || conn.client.batch_execute("ROLLBACK").await.is_ok()) {
                conn.in_tx = false;
            }
        } else {
            for (i, c) in items.into_iter().zip(checks) {
                let c = match c {
                    Ok(c) => c,
                    Err(e) => {
                        out.push(e);
                        continue;
                    }
                };
                let op = i.op.filter(|o| !o.is_empty() && o.len() <= 128);
                let r = self.run_statement(&mut h, pass, &i.s, &i.p, &c, op.as_deref(), i.seq, FN).await;
                out.push(if h.conn().was_cut() { cut_error(TX_LIMIT) } else { r.unwrap_or_else(|e| e) });
            }
        }
        format!("{{\"rs\":[{}]}}", out.join(","))
    }

    /// The function host's records (B5): `get` answers both, `start` and
    /// `answer` store `v` unless a record is there already, and answer the
    /// one that stands.
    async fn record(&self, pass: &Pass, rec: &str, op: Option<&str>, v: Option<&Value>) -> String {
        let Some(op) = op.filter(|o| !o.is_empty() && o.len() <= 128) else { return refused("a record names its operation") };
        let key = op_key(pass.user, op);
        let target = Target::new(&pass.db);
        let mut h = match self.pools.get(&target).await {
            Ok(h) => h,
            Err(e) => {
                self.pools.log_failure(&pass.db, &e);
                return err(e);
            }
        };
        self.prune_ops(&pass.db);
        let conn = h.conn();
        let k = t(key.as_str());
        match rec {
            "get" => {
                let st = match prepare(conn, REC_GET).await {
                    Ok(s) => s,
                    Err(e) => return e,
                };
                match conn.client.query(&st, &[&k]).await {
                    Ok(rows) => {
                        let mut start = "null".to_string();
                        let mut answer = "null".to_string();
                        for r in rows {
                            let (seq, reply): (i32, String) = (r.get(0), r.get(1));
                            if seq == REC_START {
                                start = reply;
                            } else if seq == REC_ANSWER {
                                answer = reply;
                            }
                        }
                        format!("{{\"start\":{start},\"answer\":{answer}}}")
                    }
                    Err(e) => pg(&e),
                }
            }
            "start" | "answer" => {
                let Some(v) = v else { return refused("a record carries its value, v") };
                let seq = if rec == "start" { REC_START } else { REC_ANSWER };
                let st = match prepare(conn, REC_PUT).await {
                    Ok(s) => s,
                    Err(e) => return e,
                };
                let marker = sha256_hex(format!("homeroom:{rec}").as_bytes());
                let p = [k, t(seq.to_string()), Text(pass.user.map(|u| u.to_string())), t(marker), t(v.to_string())];
                match conn.client.query_one(&st, &[&p[0], &p[1], &p[2], &p[3], &p[4]]).await {
                    Ok(row) => format!("{{\"v\":{}}}", row.get::<_, String>(0)),
                    Err(e) => pg(&e),
                }
            }
            other => refused(format!("rec is get, start or answer, not {other:?}")),
        }
    }

    // -------------------------------------------------------------- erase

    async fn erase(&self, pass: &Pass, q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        if q.b.is_some() || q.rec.is_some() {
            return refused("an erase pass sends statements and client frames, no batch");
        }
        self.client_frame(pass, q, held, Allow::Plain, false, LONG).await
    }

    // ------------------------------------------------------------ migrate

    async fn migrate(&self, pass: &Pass, q: Req) -> String {
        if q.b.is_some() || q.c != 0 || q.rel || q.tx.is_some() || q.rec.is_some() || q.op.is_some() {
            return refused("a migrate pass sends one statement at a time, each committed on its own");
        }
        let Some(sql_text) = q.s else { return refused("no statement") };
        let checked = match self.checked(&sql_text, Allow::Plain) {
            Ok(c) => c,
            Err(e) => return e,
        };
        let Some(decl) = pass.decl.clone() else { return refused("a migrate pass names its declarations") };
        self.pools.stats.statements.fetch_add(1, Relaxed);
        let target = Target::new(&pass.db);
        let mut h = match self.pools.get(&target).await {
            Ok(h) => h,
            Err(e) => {
                self.pools.log_failure(&pass.db, &e);
                return err(e);
            }
        };
        let stmt = sha256_hex(sql_text.as_bytes());
        let seq = q.seq.to_string();
        let conn = h.conn();
        conn.in_tx = true;
        let result: Result<Done, tokio_postgres::Error> = async {
            // As `<db>_mig`: the records are its alone (B3), and the statement
            // reaches what `<db>_fn` does. COMMIT or ROLLBACK ends the role.
            conn.client.batch_execute(&format!("BEGIN; {MIGRATE_TIMEOUT}; SET LOCAL ROLE \"{}\"", mig_role(&pass.db))).await?;
            let get = conn.prepare(MIGRATE_GET).await?;
            if let Some(row) = conn.client.query_opt(&get, &[&t(decl.as_str()), &t(seq.as_str())]).await? {
                let s: Option<String> = row.get(0);
                return Ok(if s.as_deref() == Some(stmt.as_str()) { Done::Stored(String::new()) } else { Done::Diverged });
            }
            let (json, rows) = run_one(conn, &sql_text, &q.p, checked.kind.command(), MIGRATE_LIMIT).await?;
            let put = conn.prepare(MIGRATE_PUT).await?;
            conn.client.execute(&put, &[&t(decl.as_str()), &t(seq.as_str()), &t(stmt.as_str())]).await?;
            Ok(Done::Ran(json, checked.changed(rows)))
        }
        .await;
        let out = match result {
            Ok(Done::Ran(json, changed)) => match conn.client.batch_execute("COMMIT").await {
                Ok(()) => {
                    if changed {
                        self.signal(&pass.db);
                    }
                    json
                }
                Err(e) => pg(&e),
            },
            Ok(Done::Stored(_)) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                format!("{{\"f\":[],\"t\":[],\"n\":0,\"cmd\":\"{}\",\"rows\":[],\"done\":true}}", checked.kind.command())
            }
            Ok(Done::Diverged) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                diverged()
            }
            Err(e) => {
                let _ = conn.client.batch_execute("ROLLBACK").await;
                pg(&e)
            }
        };
        if !conn.client.is_closed() {
            conn.in_tx = false;
        }
        out
    }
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

async fn stored(conn: &mut crate::pool::Conn, key: &str, seq: i64) -> Result<Option<(String, Option<String>)>, tokio_postgres::Error> {
    let st = conn.prepare(OPS_GET).await?;
    let p = [t(key), t(seq.to_string())];
    Ok(conn.client.query_opt(&st, &[&p[0], &p[1]]).await?.map(|r| (r.get::<_, String>(0), r.get::<_, Option<String>>(1))))
}

async fn put(conn: &mut crate::pool::Conn, key: &str, seq: &str, user: Option<String>, stmt: &str, reply: &str) -> Result<u64, tokio_postgres::Error> {
    let st = conn.prepare(OPS_PUT).await?;
    let p = [t(key), t(seq), Text(user), t(stmt), t(reply)];
    conn.client.execute(&st, &[&p[0], &p[1], &p[2], &p[3], &p[4]]).await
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
        // A function's transactions carry the person, and stay `<db>_fn`; an erasure's carry nobody.
        let caller = Pass { db: "app_x".into(), user: Some(42), role: Some(Role::Member), scope: Scope::Fn, ..Default::default() };
        assert_eq!(scope_settings(&caller).as_deref(), Some("SET LOCAL homeroom.\"user\" = '42'; SET LOCAL homeroom.role = 'member'"));
        let guest = Pass { scope: Scope::Fn, role: Some(Role::Guest), ..caller.clone() };
        let guest = Pass { user: None, ..guest };
        assert_eq!(scope_settings(&guest).as_deref(), Some("SET LOCAL homeroom.\"user\" = ''; SET LOCAL homeroom.role = 'guest'"));
        assert_eq!(scope_settings(&Pass { scope: Scope::Erase, ..caller.clone() }), None);
    }

    #[test]
    fn the_limits() {
        assert_eq!((STATEMENT_LIMIT.as_secs(), MIGRATE_LIMIT.as_secs(), TX_LIMIT.as_secs()), (30, 300, 10));
        // An erasure runs under the migrate scope's timers, not the 10 s cut.
        assert_eq!((LONG.statement, LONG.tx, LONG.long), (MIGRATE_LIMIT, MIGRATE_LIMIT, true));
        assert_eq!((FN.statement, FN.tx, FN.long), (STATEMENT_LIMIT, TX_LIMIT, false));
        assert!(cut_error(MIGRATE_LIMIT).contains("300 s"));
        assert!(OPS_PRUNE.contains("interval '1 hour'"));
        assert!(OP_LOCK.contains("pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))"));
    }
}
