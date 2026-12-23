//! The new framework's statement check (B3): every statement sent under the
//! `tables`, `fn` and `erase` scopes is parsed with Postgres's
//! own parser (libpg_query, through the `pg_query` crate), and only exactly
//! one plain statement passes: a `SELECT` without `INTO`, an `INSERT`, an
//! `UPDATE`, a `DELETE`, or under `fn` a `MERGE`. Under `fn` a row lock
//! (`FOR UPDATE` and the like) is refused wherever it is: a function's SQL
//! runs with its caller's rights, and Postgres locks only rows the caller
//! may change, so a lock on a row they may only read finds nothing. Calls
//! need none (fw.rs, FN). Everything else is refused before it reaches
//! Postgres: `SET`, `RESET`, `BEGIN`, `COMMIT`, `LISTEN`, DDL, `DECLARE`,
//! `DO`, `CALL`, `COPY`, `EXPLAIN`, `PREPARE`, `DISCARD`, a string of
//! several statements, and a comment hiding any of them (the parser reads
//! comments as Postgres does). So nothing a request sends changes a setting
//! or a role, opens or ends a transaction, or leaves anything on a
//! connection; the data service's own frames do those.
//!
//! The parse also says what a statement writes, for the live-update signal
//! (B7): its target table and its row count for an `INSERT`, `UPDATE`,
//! `DELETE` or `MERGE`, and a writing `WITH` (a data-modifying statement in
//! the top-level `WITH`, which Postgres reports under the outer statement's
//! command whatever it changed), which always counts. A write to a table
//! whose name starts with `_` (`_ops`, `_homeroom_*`, a kept `_dropped_*`
//! table) is not an app table's change: app tables' names never start with
//! one (B8).
//!
//! Checks are kept by statement text (the table service sends the same few
//! statements with other values), so a repeat costs a lookup.

use pg_query::protobuf::{node::Node as N, Node, RangeVar, SelectStmt, WithClause};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;

/// The statements a scope admits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Allow {
    /// `SELECT` (no `INTO`), `INSERT`, `UPDATE`, `DELETE`: `tables`, `erase`, `migrate`.
    Plain,
    /// The same and `MERGE`, with no row locks: `fn`.
    Call,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Select,
    Insert,
    Update,
    Delete,
    Merge,
}

impl Kind {
    pub fn command(self) -> &'static str {
        match self {
            Kind::Select => "SELECT",
            Kind::Insert => "INSERT",
            Kind::Update => "UPDATE",
            Kind::Delete => "DELETE",
            Kind::Merge => "MERGE",
        }
    }
}

/// What a statement that passed is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked {
    pub kind: Kind,
    /// Its own write's target is an app table (an `INSERT`, `UPDATE`,
    /// `DELETE` or `MERGE` on one): it changed rows when its row count is
    /// above zero.
    pub writes_app_table: bool,
    /// A data-modifying statement in its `WITH` writes an app table: it
    /// counts as a change whatever its row count.
    pub writing_with: bool,
    /// It locks rows (`FOR UPDATE` and the like) or writes, so it is not
    /// run beside other statements in a batch.
    pub plain_read: bool,
}

impl Checked {
    /// Whether, having run with `rows` affected, it changed an app table.
    pub fn changed(&self, rows: Option<u64>) -> bool {
        self.writing_with || (self.writes_app_table && rows.unwrap_or(0) > 0)
    }
}

/// Parses and checks one statement.
pub fn check(sql: &str, allow: Allow) -> Result<Checked, String> {
    let parsed = pg_query::parse(sql, 0).map_err(|e| format!("statement refused: {e}"))?;
    let stmts = &parsed.protobuf.stmts;
    let node = match stmts.as_slice() {
        [] => return Err("statement refused: there is no statement".into()),
        [one] => one.stmt.as_deref().and_then(|n| n.node.as_ref()),
        _ => return Err("statement refused: one statement at a time".into()),
    };
    let Some(node) = node else { return Err("statement refused: there is no statement".into()) };
    let (kind, target, with) = match node {
        N::SelectStmt(s) => (Kind::Select, None, s.with_clause.as_ref()),
        N::InsertStmt(s) => (Kind::Insert, s.relation.as_ref(), s.with_clause.as_ref()),
        N::UpdateStmt(s) => (Kind::Update, s.relation.as_ref(), s.with_clause.as_ref()),
        N::DeleteStmt(s) => (Kind::Delete, s.relation.as_ref(), s.with_clause.as_ref()),
        N::MergeStmt(s) if allow == Allow::Call => (Kind::Merge, s.relation.as_ref(), s.with_clause.as_ref()),
        other => return Err(format!("statement refused: {} is not allowed here", statement_name(other))),
    };
    // `SELECT … INTO` makes a table. Postgres honours it on the top
    // statement and on the leftmost branch of a UNION; anywhere else it
    // refuses it. Any INTO anywhere in the tree is refused here.
    let tree = serde_json::to_value(node).map_err(|e| format!("statement refused: {e}"))?;
    if has_into(&tree) {
        return Err("statement refused: SELECT … INTO is not allowed".into());
    }
    if allow == Allow::Call && has_lock(&tree) {
        return Err("statement refused: a function takes no row lock (FOR UPDATE, FOR SHARE). Leave it out: check, then write. Homeroom runs the call again if another one gets in between".into());
    }
    let writes_app_table = target.is_some_and(is_app_table);
    let writing_with = with.is_some_and(writes_app_tables);
    let plain_read = kind == Kind::Select && with.is_none_or(|w| !writes_any(w)) && !locks(node);
    Ok(Checked { kind, writes_app_table, writing_with, plain_read })
}

fn statement_name(n: &N) -> String {
    // The variant's name (`VariableSetStmt`, `TransactionStmt`, …).
    let s = format!("{n:?}");
    s.split(['(', ' ', '{']).next().unwrap_or("this statement").to_string()
}

fn has_into(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.iter().any(|(k, x)| (k == "into_clause" && !x.is_null()) || has_into(x)),
        Value::Array(a) => a.iter().any(has_into),
        _ => false,
    }
}

/// A locking clause anywhere in the tree (a subquery's, a `WITH`'s).
fn has_lock(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.iter().any(|(k, x)| (k == "locking_clause" && x.as_array().is_some_and(|a| !a.is_empty())) || has_lock(x)),
        Value::Array(a) => a.iter().any(has_lock),
        _ => false,
    }
}

fn is_app_table(r: &RangeVar) -> bool {
    !r.relname.starts_with('_')
}

/// The data-modifying statements of a `WITH` and their targets.
fn with_writes(w: &WithClause) -> impl Iterator<Item = Option<&RangeVar>> {
    w.ctes.iter().filter_map(|c| match c.node.as_ref() {
        Some(N::CommonTableExpr(cte)) => match cte.ctequery.as_deref().and_then(|q: &Node| q.node.as_ref()) {
            Some(N::InsertStmt(s)) => Some(s.relation.as_ref()),
            Some(N::UpdateStmt(s)) => Some(s.relation.as_ref()),
            Some(N::DeleteStmt(s)) => Some(s.relation.as_ref()),
            Some(N::MergeStmt(s)) => Some(s.relation.as_ref()),
            _ => None,
        },
        _ => None,
    })
}

fn writes_any(w: &WithClause) -> bool {
    with_writes(w).next().is_some()
}

fn writes_app_tables(w: &WithClause) -> bool {
    with_writes(w).any(|r| r.is_none_or(is_app_table))
}

fn locks(n: &N) -> bool {
    match n {
        N::SelectStmt(s) => select_locks(s),
        _ => false,
    }
}

fn select_locks(s: &SelectStmt) -> bool {
    !s.locking_clause.is_empty() || s.larg.as_deref().is_some_and(select_locks) || s.rarg.as_deref().is_some_and(select_locks)
}

/// Checks kept by statement text and scope (`CACHE` of them; past that it starts over).
pub struct Cache {
    m: Mutex<HashMap<(Allow, String), Result<Checked, String>>>,
}

const CACHE: usize = 4096;
/// Statements longer than this are checked every time rather than kept.
const CACHE_TEXT: usize = 4096;

impl Default for Cache {
    fn default() -> Self {
        Cache { m: Mutex::new(HashMap::new()) }
    }
}

impl Cache {
    pub fn check(&self, sql: &str, allow: Allow) -> Result<Checked, String> {
        if sql.len() > CACHE_TEXT {
            return check(sql, allow);
        }
        let key = (allow, sql.to_string());
        if let Some(r) = self.m.lock().unwrap().get(&key) {
            return r.clone();
        }
        let r = check(sql, allow);
        let mut m = self.m.lock().unwrap();
        if m.len() >= CACHE {
            m.clear();
        }
        m.insert(key, r.clone());
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(sql: &str, allow: Allow) -> Checked {
        check(sql, allow).unwrap_or_else(|e| panic!("{sql}: {e}"))
    }
    fn refused(sql: &str, allow: Allow) -> String {
        match check(sql, allow) {
            Err(e) => e,
            Ok(c) => panic!("{sql} passed: {c:?}"),
        }
    }

    #[test]
    fn plain_statements_pass() {
        for (sql, kind) in [
            ("SELECT * FROM public.\"items\" WHERE id = $1", Kind::Select),
            ("select 1", Kind::Select),
            ("SELECT 1;", Kind::Select),
            ("/* a comment */ SELECT 1 -- and another", Kind::Select),
            ("VALUES (1), (2)", Kind::Select),
            ("TABLE items", Kind::Select),
            ("WITH x AS (SELECT 1) SELECT * FROM x", Kind::Select),
            ("INSERT INTO public.\"items\" (title) VALUES ($1) RETURNING *", Kind::Insert),
            ("UPDATE items SET done = true WHERE id = $1", Kind::Update),
            ("DELETE FROM items WHERE id = $1", Kind::Delete),
            ("SELECT query_to_xml('SET ROLE x', true, true, '')", Kind::Select),
            ("SELECT set_config('role', 'x_fn', true)", Kind::Select),
        ] {
            assert_eq!(ok(sql, Allow::Plain).kind, kind, "{sql}");
            assert_eq!(ok(sql, Allow::Call).kind, kind, "{sql}");
        }
        assert_eq!(ok("SELECT * FROM items FOR UPDATE", Allow::Plain).kind, Kind::Select);
        let merge = "MERGE INTO items t USING (SELECT 1 AS id) s ON t.id = s.id WHEN MATCHED THEN DELETE";
        assert_eq!(ok(merge, Allow::Call).kind, Kind::Merge);
        assert!(refused(merge, Allow::Plain).contains("MergeStmt"));
    }

    /// B3's list, and the first review's: a first-word check let `SELECT …
    /// INTO` and a nested comment through.
    #[test]
    fn everything_else_is_refused() {
        for sql in [
            "",
            "   ",
            "-- only a comment",
            "SET ROLE app_x_fn",
            "SET LOCAL ROLE app_x_fn",
            "set role none",
            "RESET ROLE",
            "RESET ALL",
            "SET homeroom.user = '1'",
            "SET SESSION AUTHORIZATION DEFAULT",
            "BEGIN",
            "START TRANSACTION",
            "COMMIT",
            "COMMIT AND CHAIN",
            "ROLLBACK",
            "SAVEPOINT a",
            "PREPARE TRANSACTION 'x'",
            "LISTEN x",
            "NOTIFY x",
            "UNLISTEN *",
            "ALTER TABLE items DISABLE ROW LEVEL SECURITY",
            "ALTER ROLE CURRENT_USER SET role = 'x'",
            "CREATE TABLE t (a int)",
            "CREATE TEMP TABLE t (a int)",
            "DROP TABLE items",
            "TRUNCATE items",
            "GRANT SELECT ON items TO PUBLIC",
            "DECLARE c CURSOR WITH HOLD FOR SELECT 1",
            "FETCH ALL FROM c",
            "DO $$ BEGIN PERFORM 1; END $$",
            "CALL p()",
            "COPY items TO STDOUT",
            "EXPLAIN SELECT 1",
            "EXPLAIN ANALYZE DELETE FROM items",
            "PREPARE p AS SELECT 1",
            "EXECUTE p",
            "DEALLOCATE ALL",
            "DISCARD ALL",
            "LOCK items",
            "VACUUM items",
            "SHOW role",
            "SELECT 1; BEGIN",
            "SELECT 1; SELECT 2",
            "SELECT 1 /* ; */; SET ROLE x",
            "/* /* nested */ SELECT 1 */ SET ROLE x",
            "SELECT * INTO t FROM items",
            "SELECT * INTO TEMP t FROM items",
            "SELECT 1 INTO t UNION SELECT 2",
            "(SELECT 1 INTO t)",
            "WITH x AS (SELECT 1) SELECT * INTO t FROM x",
            "SELECT * FROM (SELECT 1 INTO t) s",
            "CREATE TABLE t AS SELECT 1",
            "SELECT 1 FROM",
        ] {
            refused(sql, Allow::Call);
            refused(sql, Allow::Plain);
        }
        assert!(refused("SELECT 1; BEGIN", Allow::Plain).contains("one statement"));
        assert!(refused("BEGIN", Allow::Plain).contains("TransactionStmt"));
        assert!(refused("SET ROLE x", Allow::Plain).contains("VariableSetStmt"));
        assert!(refused("SELECT * INTO t FROM items", Allow::Plain).contains("INTO"));
    }

    /// A lock finds nothing on a row the caller may only read, so a function is told.
    #[test]
    fn a_function_takes_no_row_lock() {
        for sql in [
            "SELECT places FROM shifts WHERE id = $1 FOR UPDATE",
            "SELECT 1 FROM shifts FOR NO KEY UPDATE",
            "SELECT 1 FROM shifts FOR SHARE",
            "select 1 from shifts for key share skip locked",
            "SELECT * FROM (SELECT * FROM shifts FOR UPDATE) s",
            "WITH s AS (SELECT * FROM shifts FOR UPDATE) SELECT * FROM s",
            "WITH s AS MATERIALIZED (SELECT id FROM shifts FOR UPDATE NOWAIT) INSERT INTO claims (shift) SELECT id FROM s",
            "INSERT INTO claims (shift) SELECT id FROM shifts FOR UPDATE",
            "UPDATE shifts SET n = 1 WHERE id = (SELECT id FROM shifts LIMIT 1 FOR UPDATE)",
            "DELETE FROM shifts WHERE EXISTS (SELECT 1 FROM claims FOR SHARE)",
        ] {
            assert!(refused(sql, Allow::Call).contains("no row lock"), "{sql}");
            ok(sql, Allow::Plain);
        }
        // Words that only look like one.
        ok("SELECT 'for update' AS note, for_update FROM shifts -- FOR UPDATE", Allow::Call);
    }

    /// B7: what counts as a change.
    #[test]
    fn what_a_statement_writes() {
        let c = ok("INSERT INTO items (a) VALUES (1)", Allow::Plain);
        assert!(c.writes_app_table && !c.writing_with && !c.plain_read);
        assert!(c.changed(Some(1)) && !c.changed(Some(0)) && !c.changed(None));
        let c = ok("UPDATE public.\"items\" SET a = 1", Allow::Plain);
        assert!(c.writes_app_table && c.changed(Some(3)) && !c.changed(Some(0)));
        let c = ok("DELETE FROM items WHERE false", Allow::Plain);
        assert!(c.writes_app_table && !c.changed(Some(0)));
        // The platform's own tables never count.
        for sql in [
            "INSERT INTO _ops (op, seq, reply) VALUES ('a', 0, '')",
            "DELETE FROM public._ops WHERE at < now()",
            "INSERT INTO _homeroom_schema (kind) VALUES ('x')",
            "UPDATE _dropped_3 SET owner_id = NULL",
        ] {
            let c = ok(sql, Allow::Plain);
            assert!(!c.writes_app_table && !c.writing_with && !c.changed(Some(5)), "{sql}");
        }
        // A writing WITH always counts (Postgres reports the outer command).
        let c = ok("WITH d AS (DELETE FROM items WHERE id = 1 RETURNING *) SELECT count(*) FROM d", Allow::Plain);
        assert_eq!(c.kind, Kind::Select);
        assert!(c.writing_with && !c.plain_read && c.changed(Some(0)) && c.changed(None));
        let c = ok("WITH d AS (DELETE FROM items RETURNING id) INSERT INTO _ops (op, seq, reply) SELECT 'x', id, '' FROM d", Allow::Plain);
        assert!(c.writing_with && !c.writes_app_table && c.changed(Some(0)));
        let c = ok("WITH d AS (DELETE FROM _ops RETURNING op) SELECT count(*) FROM d", Allow::Plain);
        assert!(!c.writing_with && !c.plain_read && !c.changed(Some(1)));
        // Reads.
        let c = ok("SELECT * FROM items", Allow::Plain);
        assert!(c.plain_read && !c.changed(Some(10)));
        assert!(!ok("SELECT * FROM items FOR UPDATE", Allow::Plain).plain_read);
        assert!(!ok("SELECT 1 UNION SELECT a FROM items FOR SHARE", Allow::Plain).plain_read);
        let m = ok("MERGE INTO items t USING (SELECT 1 AS id) s ON t.id = s.id WHEN MATCHED THEN DELETE", Allow::Call);
        assert!(m.writes_app_table && m.changed(Some(1)) && !m.changed(Some(0)));
    }

    #[test]
    fn checks_are_kept() {
        let c = Cache::default();
        for _ in 0..3 {
            assert_eq!(c.check("SELECT 1", Allow::Plain).unwrap().kind, Kind::Select);
            assert!(c.check("SET ROLE x", Allow::Plain).is_err());
        }
        // Kept per scope: MERGE passes for fn only.
        let merge = "MERGE INTO items t USING (SELECT 1 AS id) s ON t.id = s.id WHEN MATCHED THEN DELETE";
        assert!(c.check(merge, Allow::Call).is_ok());
        assert!(c.check(merge, Allow::Plain).is_err());
        assert_eq!(c.m.lock().unwrap().len(), 4);
    }
}
