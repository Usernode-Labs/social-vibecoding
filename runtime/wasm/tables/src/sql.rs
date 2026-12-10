//! One statement per call, built from the declarations alone (B1, B4):
//! every name quoted and schema-qualified (`public."items"`), every value a
//! parameter cast to its column's type, and nothing else. The data service
//! runs it as `<db>_tbl` under the row policies (B3), so a wrong `WHERE`
//! here still cannot show or change a row the person may not.
//!
//! LISTS. `ORDER BY` the named columns, then `id` (B4). A null is the
//! largest value, which is Postgres's own order (`ASC` puts them last,
//! `DESC` first), so one index serves both directions and no `NULLS` clause
//! is written. One row more than the page is read, to know whether a next
//! page exists. The limit is written as a number, not a parameter, so a
//! prepared statement's generic plan still knows it.
//!
//! THE CURSOR. A page after a cursor (the last row's sort values and id)
//! is written column by column, nulls included, never as a row comparison
//! (which cannot mix directions and drops rows with a null). It also
//! carries a leading bound on the first column, which becomes the index
//! scan's start: Postgres cannot start a scan from an OR. Where the rows
//! still to come are both values and nulls of the first column, they are
//! two ranges, each `ORDER BY … LIMIT n` from the index, in the list's own
//! order (ascending after a value: the values after it, then the nulls;
//! descending after a null: the nulls after it, then the values), joined by
//! `UNION ALL` under an outer `ORDER BY` of the same columns and `LIMIT n`,
//! so the answer is never more than `n` rows and its order does not depend
//! on how Postgres runs the union.
//!
//! A timestamp's value is answered in milliseconds (B4), but Postgres keeps
//! microseconds: a sorted timestamp is also selected as Postgres's own text
//! (`"due"::text AS "_k0"`), which the cursor carries, so the next page
//! starts exactly after the last row.

use crate::decl::{ColType, Table};
use crate::query::{Filter, FilterValue, ListQuery, Op, Order, OrderKey, Position};
use crate::reply::ApiError;

/// A count stops here: "10000+" beyond (B2).
pub const COUNT_CAP: u32 = 10_000;

#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    pub sql: String,
    pub params: Vec<Option<String>>,
}

#[derive(Default)]
struct Params(Vec<Option<String>>);

impl Params {
    fn add(&mut self, v: Option<String>, ty: ColType) -> String {
        self.0.push(v);
        format!("${}::{}", self.0.len(), ty.cast())
    }
}

/// `"name"`. Names are `[a-z][a-z0-9_]*` (decl.rs), quoted all the same.
pub fn ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn table_ref(t: &Table) -> String {
    format!("public.{}", ident(&t.name))
}

/// The columns a row is answered with: every column, or `id` and the
/// selected ones, in the table's order.
pub fn output_columns(t: &Table, select: Option<&[String]>) -> Vec<String> {
    t.columns.iter().filter(|c| select.is_none_or(|s| c.name == "id" || s.contains(&c.name))).map(|c| c.name.clone()).collect()
}

/// Where the cursor reads each sort value from: the hidden text of a
/// timestamp, else the column itself.
pub fn cursor_sources(order: &Order) -> Vec<String> {
    order.keys.iter().enumerate().map(|(i, k)| if k.ty == ColType::Timestamp { format!("_k{i}") } else { k.col.clone() }).collect()
}

/// The select list of a list: the answered columns, the sort columns (to
/// build the cursor and order the union), and a timestamp's exact text.
fn list_columns(t: &Table, select: Option<&[String]>, order: &Order) -> String {
    let mut names = output_columns(t, select);
    for k in &order.keys {
        if !names.contains(&k.col) {
            names.push(k.col.clone());
        }
    }
    let mut out: Vec<String> = t.columns.iter().filter(|c| names.contains(&c.name)).map(|c| ident(&c.name)).collect();
    for (i, k) in order.keys.iter().enumerate() {
        if k.ty == ColType::Timestamp {
            out.push(format!("{}::text AS {}", ident(&k.col), ident(&format!("_k{i}"))));
        }
    }
    out.join(", ")
}

fn all_columns(t: &Table) -> String {
    t.columns.iter().map(|c| ident(&c.name)).collect::<Vec<_>>().join(", ")
}

fn order_by(order: &Order) -> String {
    let mut parts: Vec<String> = order.keys.iter().map(|k| format!("{}{}", ident(&k.col), if k.desc { " DESC" } else { "" })).collect();
    parts.push(format!("\"id\"{}", if order.id_desc { " DESC" } else { "" }));
    parts.join(", ")
}

/// A filter's value: a parameter, or for a `zone` the canonical name it
/// stands for, as the column's trigger stores it (B8).
fn value(p: &mut Params, ty: ColType, v: &str) -> String {
    let x = p.add(Some(v.to_string()), ty);
    if ty == ColType::Zone {
        format!("coalesce((SELECT z.\"canonical\" FROM public.\"_homeroom_zones\" AS z WHERE z.\"name\" = {x}), {x})")
    } else {
        x
    }
}

fn filter(p: &mut Params, f: &Filter) -> String {
    let col = ident(&f.col);
    match (f.op, &f.value) {
        (_, FilterValue::IsNull(true)) => format!("{col} IS NULL"),
        (_, FilterValue::IsNull(false)) => format!("{col} IS NOT NULL"),
        (_, FilterValue::Many(vs)) => format!("{col} IN ({})", vs.iter().map(|v| value(p, f.ty, v)).collect::<Vec<_>>().join(", ")),
        (op, FilterValue::One(v)) => {
            let sym = match op {
                Op::Eq | Op::In | Op::Null => "=",
                Op::Ne => "IS DISTINCT FROM",
                Op::Lt => "<",
                Op::Lte => "<=",
                Op::Gt => ">",
                Op::Gte => ">=",
            };
            format!("{col} {sym} {}", value(p, f.ty, v))
        }
    }
}

fn conditions(p: &mut Params, filters: &[Filter], mine: bool, user: Option<i64>) -> Vec<String> {
    let mut c: Vec<String> = filters.iter().map(|f| filter(p, f)).collect();
    if mine {
        // A guest owns nothing: `owner_id = NULL` matches no row.
        c.push(format!("\"owner_id\" = {}", p.add(user.map(|u| u.to_string()), ColType::User)));
    }
    c
}

fn where_of(conds: &[String]) -> String {
    if conds.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conds.join(" AND "))
    }
}

/// A sort key with the cursor's value for it (a parameter, or None for null).
struct Key {
    col: String,
    nullable: bool,
    desc: bool,
    at: Option<String>,
}

/// Rows strictly after the cursor on this column alone; None when there
/// are none (ascending after a null: nothing is larger).
fn after(k: &Key) -> Option<String> {
    let c = &k.col;
    match (k.desc, &k.at) {
        (false, Some(v)) if k.nullable => Some(format!("({c} > {v} OR {c} IS NULL)")),
        (false, Some(v)) => Some(format!("{c} > {v}")),
        (false, None) => None,
        (true, Some(v)) => Some(format!("{c} < {v}")),
        (true, None) => Some(format!("{c} IS NOT NULL")),
    }
}

fn equal(k: &Key) -> String {
    match &k.at {
        Some(v) => format!("{} = {v}", k.col),
        None => format!("{} IS NULL", k.col),
    }
}

/// Rows after the cursor on `keys` (the last one `id`, never null).
fn rest(keys: &[Key]) -> String {
    let k = &keys[0];
    if keys.len() == 1 {
        return after(k).expect("id is never null");
    }
    let tail = rest(&keys[1..]);
    match after(k) {
        Some(a) => format!("({a} OR ({} AND {tail}))", equal(k)),
        None => format!("({} AND {tail})", equal(k)),
    }
}

/// The ranges of rows after the cursor, in the list's own order, each
/// starting from the index by a bound on the first column.
fn ranges(keys: &[Key]) -> Vec<String> {
    let k = &keys[0];
    if keys.len() == 1 {
        return vec![after(k).expect("id is never null")];
    }
    let c = &k.col;
    let tail = rest(&keys[1..]);
    match (k.desc, &k.at) {
        (false, Some(v)) => {
            let values = format!("{c} >= {v} AND ({c} > {v} OR ({c} = {v} AND {tail}))");
            if k.nullable {
                vec![values, format!("{c} IS NULL")]
            } else {
                vec![values]
            }
        }
        (true, Some(v)) => vec![format!("{c} <= {v} AND ({c} < {v} OR ({c} = {v} AND {tail}))")],
        (false, None) => vec![format!("{c} IS NULL AND {tail}")],
        (true, None) => vec![format!("{c} IS NULL AND {tail}"), format!("{c} IS NOT NULL")],
    }
}

fn cursor_keys(p: &mut Params, keys: &[OrderKey], id_desc: bool, pos: &Position) -> Vec<Key> {
    let mut out: Vec<Key> = keys
        .iter()
        .zip(&pos.values)
        .map(|(k, v)| Key { col: ident(&k.col), nullable: k.nullable, desc: k.desc, at: v.clone().map(|v| p.add(Some(v), k.ty)) })
        .collect();
    out.push(Key { col: "\"id\"".into(), nullable: false, desc: id_desc, at: Some(p.add(Some(pos.id.to_string()), ColType::Int)) });
    out
}

/// The exact parameter text for a large cursor, visible under the same row policies as a list.
pub fn anchor(t: &Table, order: &Order, id: i64) -> Statement {
    let cols = order.keys.iter().map(|k| format!("{}::text", ident(&k.col))).collect::<Vec<_>>().join(", ");
    Statement { sql: format!("SELECT {cols} FROM {} WHERE \"id\" = $1::bigint", table_ref(t)), params: vec![Some(id.to_string())] }
}

/// A page of a list (B4).
pub fn list(t: &Table, q: &ListQuery, user: Option<i64>) -> Statement {
    let mut p = Params::default();
    let conds = conditions(&mut p, &q.filters, q.mine, user);
    let cols = list_columns(t, q.select.as_deref(), &q.order);
    let order = order_by(&q.order);
    let n = q.limit + 1;
    let from = table_ref(t);
    let page = |extra: Option<&String>| {
        let mut w = conds.clone();
        w.extend(extra.cloned());
        format!("SELECT {cols} FROM {from}{} ORDER BY {order} LIMIT {n}", where_of(&w))
    };
    let ranges = match &q.after {
        None => vec![],
        Some(pos) => ranges(&cursor_keys(&mut p, &q.order.keys, q.order.id_desc, pos)),
    };
    let sql = match ranges.as_slice() {
        [] => page(None),
        [one] => page(Some(one)),
        many => format!(
            "SELECT * FROM ({}) AS \"r\" ORDER BY {order} LIMIT {n}",
            many.iter().map(|r| format!("({})", page(Some(r)))).collect::<Vec<_>>().join(" UNION ALL ")
        ),
    };
    Statement { sql, params: p.0 }
}

/// One row by id.
pub fn get(t: &Table, id: i64, select: Option<&[String]>) -> Statement {
    let cols = output_columns(t, select).iter().map(|c| ident(c)).collect::<Vec<_>>().join(", ");
    Statement { sql: format!("SELECT {cols} FROM {} WHERE \"id\" = $1::bigint", table_ref(t)), params: vec![Some(id.to_string())] }
}

/// How many rows match, read no further than one past the cap.
pub fn count(t: &Table, filters: &[Filter], mine: bool, user: Option<i64>) -> Statement {
    let mut p = Params::default();
    let conds = conditions(&mut p, filters, mine, user);
    Statement {
        sql: format!("SELECT count(*) AS \"n\" FROM (SELECT 1 FROM {}{} LIMIT {}) AS \"c\"", table_ref(t), where_of(&conds), COUNT_CAP + 1),
        params: p.0,
    }
}

/// Rows made (B2): the columns any row names, in the table's order, a
/// row's missing ones `DEFAULT`, so each row gets the database's defaults
/// and `owner_id` from who is asking.
pub fn insert(t: &Table, rows: &[Vec<(String, Option<String>)>]) -> Result<Statement, ApiError> {
    let mut p = Params::default();
    let mut named: Vec<&crate::decl::Column> = t.declared().filter(|c| rows.iter().any(|r| r.iter().any(|(n, _)| n == &c.name))).collect();
    let target = format!("INSERT INTO {}", table_ref(t));
    let returning = format!(" RETURNING {}", all_columns(t));
    if named.is_empty() {
        if rows.len() == 1 {
            return Ok(Statement { sql: format!("{target} DEFAULT VALUES{returning}"), params: vec![] });
        }
        // Several rows of defaults only: one declared column, each `DEFAULT`.
        named = t.declared().take(1).collect();
        if named.is_empty() {
            return Err(ApiError::bad_request("this table makes one row at a time", None));
        }
    }
    let mut values = vec![];
    for r in rows {
        let row: Vec<String> = named
            .iter()
            .map(|c| match r.iter().find(|(n, _)| n == &c.name) {
                Some((_, v)) => p.add(v.clone(), c.ty),
                None => "DEFAULT".into(),
            })
            .collect();
        values.push(format!("({})", row.join(", ")));
    }
    let cols = named.iter().map(|c| ident(&c.name)).collect::<Vec<_>>().join(", ");
    Ok(Statement { sql: format!("{target} ({cols}) VALUES {}{returning}", values.join(", ")), params: p.0 })
}

/// A row changed: one plain `UPDATE … RETURNING`, so its row count says
/// whether anything changed (B2, B7).
pub fn update(t: &Table, id: i64, set: &[(String, Option<String>)]) -> Statement {
    let mut p = Params::default();
    let sets: Vec<String> = set
        .iter()
        .map(|(n, v)| {
            let ty = t.column(n).map(|c| c.ty).unwrap_or(ColType::Text);
            format!("{} = {}", ident(n), p.add(v.clone(), ty))
        })
        .collect();
    let idp = p.add(Some(id.to_string()), ColType::Int);
    Statement { sql: format!("UPDATE {} SET {} WHERE \"id\" = {idp} RETURNING {}", table_ref(t), sets.join(", "), all_columns(t)), params: p.0 }
}

pub fn delete(t: &Table, id: i64) -> Statement {
    Statement { sql: format!("DELETE FROM {} WHERE \"id\" = $1::bigint RETURNING \"id\"", table_ref(t)), params: vec![Some(id.to_string())] }
}

/// After a change or delete that touched no row: may the person read it?
/// (403 if so, else 404; B2.) A read, under the same policies, not stored.
pub fn exists(t: &Table, id: i64) -> Statement {
    Statement { sql: format!("SELECT EXISTS (SELECT 1 FROM {} WHERE \"id\" = $1::bigint) AS \"e\"", table_ref(t)), params: vec![Some(id.to_string())] }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decl::tests::sample;
    use crate::query::{encode_cursor, parse, Call, Target};
    use hyper::Method;
    use serde_json::{json, Value};

    fn items() -> Table {
        sample().tables["items"].clone()
    }
    fn lq(q: &str) -> ListQuery {
        match parse(&Method::GET, &items(), &Target::Table, q, b"").unwrap() {
            Call::List { q } => q,
            other => panic!("{other:?}"),
        }
    }
    fn list_sql(q: &str) -> Statement {
        list(&items(), &lq(q), Some(42))
    }
    /// A list after a cursor whose values are `vals`, last id 41.
    fn after_sql(order: &str, vals: &[Value]) -> Statement {
        let o = lq(&format!("order={order}")).order;
        let c = encode_cursor("items", &o, vals, 41);
        list_sql(&format!("order={order}&cursor={c}&limit=10"))
    }
    fn s(v: &[&str]) -> Vec<Option<String>> {
        v.iter().map(|x| Some(x.to_string())).collect()
    }

    const ALL: &str = r#""id", "owner_id", "created_at", "updated_at", "day", "done", "due", "list", "meta", "rank", "size", "title", "tz", "who""#;

    #[test]
    fn a_plain_page() {
        let st = list_sql("");
        assert_eq!(st.sql, format!(r#"SELECT {ALL} FROM public."items" ORDER BY "id" LIMIT 51"#));
        assert!(st.params.is_empty());
        assert_eq!(list_sql("limit=200").sql, format!(r#"SELECT {ALL} FROM public."items" ORDER BY "id" LIMIT 201"#));
    }

    #[test]
    fn each_filter() {
        let cases = [
            ("where=done.eq.false", r#""done" = $1::boolean"#, s(&["false"])),
            ("where=title.ne.x", r#""title" IS DISTINCT FROM $1::text"#, s(&["x"])),
            ("where=list.lt.3", r#""list" < $1::bigint"#, s(&["3"])),
            ("where=list.lte.3", r#""list" <= $1::bigint"#, s(&["3"])),
            ("where=rank.gt.1.5", r#""rank" > $1::double precision"#, s(&["1.5"])),
            ("where=due.gte.2026-12-09T00:00:00Z", r#""due" >= $1::timestamptz"#, s(&["2026-12-09T00:00:00Z"])),
            ("where=day.eq.2026-12-09", r#""day" = $1::date"#, s(&["2026-12-09"])),
            ("where=list.in.[1,2]", r#""list" IN ($1::bigint, $2::bigint)"#, s(&["1", "2"])),
            ("where=due.null.true", r#""due" IS NULL"#, vec![]),
            ("where=due.null.false", r#""due" IS NOT NULL"#, vec![]),
            ("where=who.eq.7", r#""who" = $1::bigint"#, s(&["7"])),
            ("where=owner_id.eq.7", r#""owner_id" = $1::bigint"#, s(&["7"])),
            ("where=created_at.lt.2026-12-09T00:00:00Z", r#""created_at" < $1::timestamptz"#, s(&["2026-12-09T00:00:00Z"])),
            ("mine=1", r#""owner_id" = $1::bigint"#, s(&["42"])),
            (
                "where=tz.eq.Asia/Calcutta",
                r#""tz" = coalesce((SELECT z."canonical" FROM public."_homeroom_zones" AS z WHERE z."name" = $1::text), $1::text)"#,
                s(&["Asia/Calcutta"]),
            ),
            (
                "where=tz.in.[\"US/Eastern\",\"UTC\"]",
                r#""tz" IN (coalesce((SELECT z."canonical" FROM public."_homeroom_zones" AS z WHERE z."name" = $1::text), $1::text), coalesce((SELECT z."canonical" FROM public."_homeroom_zones" AS z WHERE z."name" = $2::text), $2::text))"#,
                s(&["US/Eastern", "UTC"]),
            ),
        ];
        for (q, cond, params) in cases {
            let st = list_sql(q);
            assert_eq!(st.sql, format!(r#"SELECT {ALL} FROM public."items" WHERE {cond} ORDER BY "id" LIMIT 51"#), "{q}");
            assert_eq!(st.params, params, "{q}");
        }
        // Several, joined by AND, numbered in order; a guest's `mine` matches nothing.
        let st = list(&items(), &lq("where=done.eq.false&where=list.eq.12&mine=1"), None);
        assert_eq!(st.sql, format!(r#"SELECT {ALL} FROM public."items" WHERE "done" = $1::boolean AND "list" = $2::bigint AND "owner_id" = $3::bigint ORDER BY "id" LIMIT 51"#));
        assert_eq!(st.params, vec![Some("false".into()), Some("12".into()), None]);
    }

    #[test]
    fn orders_and_select() {
        assert_eq!(list_sql("order=-id").sql, format!(r#"SELECT {ALL} FROM public."items" ORDER BY "id" DESC LIMIT 51"#));
        assert_eq!(list_sql("order=title").sql, format!(r#"SELECT {ALL} FROM public."items" ORDER BY "title", "id" LIMIT 51"#));
        // A timestamp's exact text rides along for the cursor.
        assert_eq!(
            list_sql("order=-due,title").sql,
            format!(r#"SELECT {ALL}, "due"::text AS "_k0" FROM public."items" ORDER BY "due" DESC, "title", "id" LIMIT 51"#)
        );
        assert_eq!(list_sql("order=title,-id").sql, format!(r#"SELECT {ALL} FROM public."items" ORDER BY "title", "id" DESC LIMIT 51"#));
        // `select`: id and the named columns, plus what the order needs.
        assert_eq!(list_sql("select=title").sql, r#"SELECT "id", "title" FROM public."items" ORDER BY "id" LIMIT 51"#);
        assert_eq!(
            list_sql("select=title&order=-created_at").sql,
            r#"SELECT "id", "created_at", "title", "created_at"::text AS "_k0" FROM public."items" ORDER BY "created_at" DESC, "id" DESC LIMIT 51"#
        );
        assert_eq!(cursor_sources(&lq("order=-created_at,title").order), vec!["_k0".to_string(), "title".to_string()]);
        assert_eq!(output_columns(&items(), Some(&["title".to_string()])), vec!["id".to_string(), "title".to_string()]);
    }

    #[test]
    fn the_cursor_by_id_alone() {
        let st = after_sql("id", &[]);
        assert_eq!(st.sql, format!(r#"SELECT {ALL} FROM public."items" WHERE "id" > $1::bigint ORDER BY "id" LIMIT 11"#));
        assert_eq!(st.params, s(&["41"]));
        let st = after_sql("-id", &[]);
        assert_eq!(st.sql, format!(r#"SELECT {ALL} FROM public."items" WHERE "id" < $1::bigint ORDER BY "id" DESC LIMIT 11"#));
    }

    #[test]
    fn the_cursor_on_a_column_without_nulls() {
        let st = after_sql("title", &[json!("Milk")]);
        assert_eq!(
            st.sql,
            format!(r#"SELECT {ALL} FROM public."items" WHERE "title" >= $1::text AND ("title" > $1::text OR ("title" = $1::text AND "id" > $2::bigint)) ORDER BY "title", "id" LIMIT 11"#)
        );
        assert_eq!(st.params, s(&["Milk", "41"]));
        let st = after_sql("-title", &[json!("Milk")]);
        assert_eq!(
            st.sql,
            format!(r#"SELECT {ALL} FROM public."items" WHERE "title" <= $1::text AND ("title" < $1::text OR ("title" = $1::text AND "id" < $2::bigint)) ORDER BY "title" DESC, "id" DESC LIMIT 11"#)
        );
    }

    #[test]
    fn ascending_after_a_value_the_values_then_the_nulls() {
        let st = after_sql("rank", &[json!(2.5)]);
        let page = |w: &str| format!(r#"(SELECT {ALL} FROM public."items" WHERE {w} ORDER BY "rank", "id" LIMIT 11)"#);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT * FROM ({} UNION ALL {}) AS "r" ORDER BY "rank", "id" LIMIT 11"#,
                page(r#""rank" >= $1::double precision AND ("rank" > $1::double precision OR ("rank" = $1::double precision AND "id" > $2::bigint))"#),
                page(r#""rank" IS NULL"#)
            )
        );
        assert_eq!(st.params, s(&["2.5", "41"]));
    }

    #[test]
    fn ascending_after_a_null_only_nulls_are_left() {
        let st = after_sql("rank", &[Value::Null]);
        assert_eq!(st.sql, format!(r#"SELECT {ALL} FROM public."items" WHERE "rank" IS NULL AND "id" > $1::bigint ORDER BY "rank", "id" LIMIT 11"#));
        assert_eq!(st.params, s(&["41"]));
    }

    #[test]
    fn descending_after_a_value_only_values_are_left() {
        let st = after_sql("-rank", &[json!(2.5)]);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT {ALL} FROM public."items" WHERE "rank" <= $1::double precision AND ("rank" < $1::double precision OR ("rank" = $1::double precision AND "id" < $2::bigint)) ORDER BY "rank" DESC, "id" DESC LIMIT 11"#
            )
        );
    }

    #[test]
    fn descending_after_a_null_the_nulls_then_the_values() {
        let st = after_sql("-rank", &[Value::Null]);
        let page = |w: &str| format!(r#"(SELECT {ALL} FROM public."items" WHERE {w} ORDER BY "rank" DESC, "id" DESC LIMIT 11)"#);
        assert_eq!(
            st.sql,
            format!(r#"SELECT * FROM ({} UNION ALL {}) AS "r" ORDER BY "rank" DESC, "id" DESC LIMIT 11"#, page(r#""rank" IS NULL AND "id" < $1::bigint"#), page(r#""rank" IS NOT NULL"#))
        );
        assert_eq!(st.params, s(&["41"]));
    }

    #[test]
    fn two_columns_in_mixed_directions_with_nulls() {
        // -due (nullable, a timestamp), then title ascending, then id ascending.
        let ts = "2026-12-09 10:00:00.123456+00";
        let st = after_sql("-due,title", &[json!(ts), json!("Milk")]);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT {ALL}, "due"::text AS "_k0" FROM public."items" WHERE "due" <= $1::timestamptz AND ("due" < $1::timestamptz OR ("due" = $1::timestamptz AND ("title" > $2::text OR ("title" = $2::text AND "id" > $3::bigint)))) ORDER BY "due" DESC, "title", "id" LIMIT 11"#
            )
        );
        assert_eq!(st.params, s(&[ts, "Milk", "41"]));
        // After a null due: the nulls after it (by title, id), then every value.
        let st = after_sql("-due,title", &[Value::Null, json!("Milk")]);
        let page = |w: &str| format!(r#"(SELECT {ALL}, "due"::text AS "_k0" FROM public."items" WHERE {w} ORDER BY "due" DESC, "title", "id" LIMIT 11)"#);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT * FROM ({} UNION ALL {}) AS "r" ORDER BY "due" DESC, "title", "id" LIMIT 11"#,
                page(r#""due" IS NULL AND ("title" > $1::text OR ("title" = $1::text AND "id" > $2::bigint))"#),
                page(r#""due" IS NOT NULL"#)
            )
        );
        // A nullable second column: ascending after its value, its nulls follow it.
        let st = after_sql("title,rank", &[json!("Milk"), json!(3)]);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT {ALL} FROM public."items" WHERE "title" >= $1::text AND ("title" > $1::text OR ("title" = $1::text AND (("rank" > $2::double precision OR "rank" IS NULL) OR ("rank" = $2::double precision AND "id" > $3::bigint)))) ORDER BY "title", "rank", "id" LIMIT 11"#
            )
        );
        // ...and after its null, only its nulls with a larger id.
        let st = after_sql("title,rank", &[json!("Milk"), Value::Null]);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT {ALL} FROM public."items" WHERE "title" >= $1::text AND ("title" > $1::text OR ("title" = $1::text AND ("rank" IS NULL AND "id" > $2::bigint))) ORDER BY "title", "rank", "id" LIMIT 11"#
            )
        );
        // Descending second column after its null: its values all follow.
        let st = after_sql("title,-rank", &[json!("Milk"), Value::Null]);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT {ALL} FROM public."items" WHERE "title" >= $1::text AND ("title" > $1::text OR ("title" = $1::text AND ("rank" IS NOT NULL OR ("rank" IS NULL AND "id" < $2::bigint)))) ORDER BY "title", "rank" DESC, "id" DESC LIMIT 11"#
            )
        );
    }

    #[test]
    fn filters_go_into_every_range_with_one_set_of_parameters() {
        let o = lq("order=rank").order;
        let c = encode_cursor("items", &o, &[json!(1)], 9);
        let st = list_sql(&format!("order=rank&where=done.eq.false&cursor={c}&limit=5"));
        let page = |w: &str| format!(r#"(SELECT {ALL} FROM public."items" WHERE "done" = $1::boolean AND {w} ORDER BY "rank", "id" LIMIT 6)"#);
        assert_eq!(
            st.sql,
            format!(
                r#"SELECT * FROM ({} UNION ALL {}) AS "r" ORDER BY "rank", "id" LIMIT 6"#,
                page(r#""rank" >= $2::double precision AND ("rank" > $2::double precision OR ("rank" = $2::double precision AND "id" > $3::bigint))"#),
                page(r#""rank" IS NULL"#)
            )
        );
        assert_eq!(st.params, s(&["false", "1", "9"]));
    }

    #[test]
    fn get_count_and_exists() {
        let t = items();
        assert_eq!(get(&t, 7, None).sql, format!(r#"SELECT {ALL} FROM public."items" WHERE "id" = $1::bigint"#));
        assert_eq!(get(&t, 7, Some(&["title".to_string()])).sql, r#"SELECT "id", "title" FROM public."items" WHERE "id" = $1::bigint"#);
        assert_eq!(get(&t, 7, None).params, s(&["7"]));
        let c = match parse(&Method::GET, &t, &Target::Count, "where=done.eq.true&mine=1", b"").unwrap() {
            Call::Count { filters, mine } => count(&t, &filters, mine, Some(3)),
            other => panic!("{other:?}"),
        };
        assert_eq!(c.sql, r#"SELECT count(*) AS "n" FROM (SELECT 1 FROM public."items" WHERE "done" = $1::boolean AND "owner_id" = $2::bigint LIMIT 10001) AS "c""#);
        assert_eq!(c.params, s(&["true", "3"]));
        assert_eq!(count(&t, &[], false, None).sql, r#"SELECT count(*) AS "n" FROM (SELECT 1 FROM public."items" LIMIT 10001) AS "c""#);
        assert_eq!(exists(&t, 7).sql, r#"SELECT EXISTS (SELECT 1 FROM public."items" WHERE "id" = $1::bigint) AS "e""#);
    }

    #[test]
    fn writes() {
        let t = items();
        let rows = |b: &str| match parse(&Method::POST, &t, &Target::Table, "", b.as_bytes()).unwrap() {
            Call::Create { rows, .. } => rows,
            other => panic!("{other:?}"),
        };
        let st = insert(&t, &rows(r#"{"list": 3, "title": "Milk"}"#)).unwrap();
        assert_eq!(st.sql, format!(r#"INSERT INTO public."items" ("list", "title") VALUES ($1::bigint, $2::text) RETURNING {ALL}"#));
        assert_eq!(st.params, s(&["3", "Milk"]));
        // Rows naming different columns: DEFAULT where one leaves a column out, NULL where it says null.
        let st = insert(&t, &rows(r#"[{"list": 3, "title": "a", "due": null}, {"list": 3, "title": "b", "rank": 2}]"#)).unwrap();
        assert_eq!(
            st.sql,
            format!(r#"INSERT INTO public."items" ("due", "list", "rank", "title") VALUES ($1::timestamptz, $2::bigint, DEFAULT, $3::text), (DEFAULT, $4::bigint, $5::double precision, $6::text) RETURNING {ALL}"#)
        );
        assert_eq!(st.params, vec![None, Some("3".into()), Some("a".into()), Some("3".into()), Some("2".into()), Some("b".into())]);
        // Rows of defaults only.
        let notes = sample().tables["notes"].clone();
        let all_notes = r#""id", "owner_id", "created_at", "updated_at", "body""#;
        assert_eq!(insert(&notes, &[vec![]]).unwrap().sql, format!(r#"INSERT INTO public."notes" DEFAULT VALUES RETURNING {all_notes}"#));
        assert_eq!(insert(&notes, &[vec![], vec![]]).unwrap().sql, format!(r#"INSERT INTO public."notes" ("body") VALUES (DEFAULT), (DEFAULT) RETURNING {all_notes}"#));
        let bare = crate::decl::parse(br#"{"tables":{"x":{"read":"members","write":"members","columns":{}}}}"#).unwrap().tables["x"].clone();
        assert_eq!(insert(&bare, &[vec![], vec![]]).unwrap_err().status, 400);

        let st = update(&t, 9, &[("done".into(), Some("true".into())), ("due".into(), None)]);
        assert_eq!(st.sql, format!(r#"UPDATE public."items" SET "done" = $1::boolean, "due" = $2::timestamptz WHERE "id" = $3::bigint RETURNING {ALL}"#));
        assert_eq!(st.params, vec![Some("true".into()), None, Some("9".into())]);
        let st = delete(&t, 9);
        assert_eq!(st.sql, r#"DELETE FROM public."items" WHERE "id" = $1::bigint RETURNING "id""#);
        assert_eq!(st.params, s(&["9"]));
    }

    #[test]
    fn names_are_quoted() {
        assert_eq!(ident("order"), "\"order\"");
        assert_eq!(ident("a\"b"), "\"a\"\"b\"");
    }
}
