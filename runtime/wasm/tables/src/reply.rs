//! Answers: B2's error shape, `{ "error": { "code", "message", "field"? } }`,
//! and how a data service error becomes one.
//!
//! Postgres's own message and detail never reach the browser: the detail of
//! a reference's error prints the failing row, another person's private row
//! included (B3). What is answered is worded here, from the SQLSTATE alone:
//!
//! - 23505 (unique) → 409 `conflict`, naming the rule's columns;
//! - on a delete, any integrity error (23xxx: raised by a reference's
//!   action, a `restrict`, a `setNull` on a required column, a check) →
//!   409 `in_use`, with no detail and no table named;
//! - on a create or change, 23503 and a row policy's refusal (42501: the
//!   `ref` column's policy, B3) read the same, 400 "no such row"; a `zone`
//!   the key to `_homeroom_zones` refused, 400; 23502 and 23514 → 400; a
//!   data exception (22xxx) → 400;
//! - on a table shared with chosen people a policy's refusal is about who
//!   may do what there more often than about a reference: 403, in words
//!   that fit both, so neither is told apart from the other;
//! - 42703 and 42P01 (a renamed column or table mid-release, B8) and
//!   transient errors → 503 with `retry-after: 1`;
//! - anything else → 500, logged by SQLSTATE only.

use crate::decl::{ColType, Table, Write};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub field: Option<String>,
    /// More keys for the error object (a conflict's `columns`).
    pub extra: Option<(&'static str, Value)>,
    /// Seconds for `retry-after`.
    pub retry_after: Option<u32>,
}

impl ApiError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        ApiError { status, code, message: message.into(), field: None, extra: None, retry_after: None }
    }
    pub fn bad_request(message: impl Into<String>, field: Option<&str>) -> Self {
        ApiError { field: field.map(str::to_string), ..ApiError::new(400, "bad_request", message) }
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        ApiError::new(404, "not_found", message)
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        ApiError::new(403, "forbidden", message)
    }
    pub fn method_not_allowed() -> Self {
        ApiError::new(405, "method_not_allowed", "this path does not take that method")
    }
    pub fn unavailable(message: impl Into<String>) -> Self {
        ApiError { retry_after: Some(1), ..ApiError::new(503, "unavailable", message) }
    }
    /// The platform's side failed (a pass, the declarations): not the app's.
    pub fn bad_gateway(message: impl Into<String>) -> Self {
        ApiError::new(502, "bad_gateway", message)
    }
    pub fn internal() -> Self {
        ApiError::new(500, "internal", "the request failed")
    }

    pub fn body(&self) -> String {
        let mut e = serde_json::Map::new();
        e.insert("code".into(), json!(self.code));
        e.insert("message".into(), json!(self.message));
        if let Some(f) = &self.field {
            e.insert("field".into(), json!(f));
        }
        if let Some((k, v)) = &self.extra {
            e.insert((*k).into(), v.clone());
        }
        json!({ "error": e }).to_string()
    }
}

/// What kind of statement failed: errors mean different things on each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Read,
    Insert,
    Update,
    Delete,
}

fn is_ref(t: &Table, name: &str) -> bool {
    t.column(name).is_some_and(|c| c.ty == ColType::Ref)
}

fn is_zone(t: &Table, name: &str) -> bool {
    t.column(name).is_some_and(|c| c.ty == ColType::Zone)
}

/// The name the schema step gives a `zone` column's foreign key to
/// `_homeroom_zones` (src/framework2/schema/model.js `fkName`):
/// `hr_fk_` and 20 hex characters of SHA-256 over `[column, "_homeroom_zones", "zone"]`.
pub fn zone_key_name(column: &str) -> String {
    let parts = serde_json::to_string(&serde_json::json!([column, "_homeroom_zones", "zone"])).unwrap_or_default();
    format!("hr_fk_{}", &wasm_common::sha256_hex(parts.as_bytes())[..20])
}

/// The `zone` column whose key refused a write (B8: no such name), by the
/// key's name; else, when the write gave no reference a value, the zones it
/// wrote. A refused zone says nothing of another row, so it is named.
fn zone_refused(t: &Table, constraint: Option<&str>, written: &[&str]) -> Option<ApiError> {
    let by_name = constraint.and_then(|k| written.iter().find(|n| is_zone(t, n) && zone_key_name(n) == k));
    let zones: Vec<&&str> = written.iter().filter(|n| is_zone(t, n)).collect();
    let field = match by_name {
        Some(n) => Some(n.to_string()),
        None if zones.is_empty() || written.iter().any(|n| is_ref(t, n)) => return None,
        None => (zones.len() == 1).then(|| zones[0].to_string()),
    };
    Some(ApiError { field, ..ApiError::bad_request("not a known time zone", None) })
}

/// A refused reference, whether the foreign key or the column's policy
/// refused it: the same answer, said of the column when the write gave
/// exactly one reference a value.
fn ref_refused(t: &Table, written: &[&str]) -> ApiError {
    let refs: Vec<&&str> = written.iter().filter(|n| is_ref(t, n)).collect();
    let field = (refs.len() == 1).then(|| refs[0].to_string());
    ApiError { field, ..ApiError::bad_request("no such row to refer to", None) }
}

/// The name the schema step gives a unique rule's index
/// (src/framework2/schema/model.js `indexName`): `hr_ix_` and the first 20
/// hex characters of SHA-256 over the JSON of `[table, columns, true]`.
pub fn unique_index_name(table: &str, columns: &[String]) -> String {
    let parts = serde_json::to_string(&serde_json::json!([table, columns, true])).unwrap_or_default();
    format!("hr_ix_{}", &wasm_common::sha256_hex(parts.as_bytes())[..20])
}

/// The columns a unique rule's refusal names. From the declarations: the
/// rule whose index name (`unique_index_name`) is the constraint; else (an
/// index named under a table's earlier name) the column list of the
/// detail's `Key (a, b)=`, keeping only the table's own column names, so no
/// value is read.
pub fn conflict_columns(t: &Table, constraint: Option<&str>, detail: Option<&str>) -> Vec<String> {
    if let Some(c) = constraint {
        for u in &t.unique {
            if c == unique_index_name(&t.name, u) {
                return u.clone();
            }
        }
    }
    let Some(d) = detail else { return vec![] };
    let Some(rest) = d.strip_prefix("Key (") else { return vec![] };
    let Some(end) = rest.find(")=(") else { return vec![] };
    rest[..end]
        .split(", ")
        .map(|n| n.trim_matches('"'))
        .filter(|n| t.column(n).is_some())
        .map(str::to_string)
        .collect()
}

/// A data service error answer (`{"e", "code", "detail", "constraint", …}`)
/// as the answer to give. `written` names the columns the write gave a
/// value other than null (a null reference passes its policy).
pub fn from_data_error(e: &Value, kind: Kind, t: &Table, written: &[&str]) -> ApiError {
    let code = e.get("code").and_then(Value::as_str).unwrap_or("");
    let class = code.get(..2).unwrap_or("");
    match (code, class, kind) {
        ("pass", _, _) => ApiError::bad_gateway("the pass was refused"),
        ("42703" | "42P01", _, _) => ApiError::unavailable("the app is being updated; try again"),
        ("23505", _, Kind::Insert | Kind::Update) => {
            let cols = conflict_columns(t, e.get("constraint").and_then(Value::as_str), e.get("detail").and_then(Value::as_str));
            let message = if cols.is_empty() { "another row already has these values".to_string() } else { format!("another row already has these values of {}", cols.join(", ")) };
            ApiError { field: (cols.len() == 1).then(|| cols[0].clone()), extra: Some(("columns", json!(cols))), ..ApiError::new(409, "conflict", message) }
        }
        (_, "23", Kind::Delete) => ApiError::new(409, "in_use", "the row is in use and cannot be deleted"),
        // A write with a reference reads as a refused reference whatever
        // refused it, so the policy's refusal and the key's read the same.
        ("23503", _, _) => zone_refused(t, e.get("constraint").and_then(Value::as_str), written).unwrap_or_else(|| ref_refused(t, written)),
        ("42501", _, _) if t.write == Write::Shared => {
            ApiError::forbidden("you may not do this here, or a row it refers to is not one you can see")
        }
        ("42501", _, Kind::Insert | Kind::Update) if written.iter().any(|n| is_ref(t, n)) => ref_refused(t, written),
        ("42501", _, _) => ApiError::forbidden("not allowed"),
        ("23502", _, _) => ApiError::bad_request("a required column is missing", None),
        ("23514", _, _) | (_, "23", _) => ApiError::bad_request("a value breaks one of the table's rules", None),
        (_, "22", _) => ApiError::bad_request("a value is not valid for its column", None),
        ("57014", _, _) => ApiError::new(504, "timeout", "the request took too long"),
        (_, "40" | "53" | "08" | "57", _) | ("", _, _) => ApiError::unavailable("the database is busy; try again"),
        _ => ApiError::internal(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decl::tests::sample;

    fn items() -> Table {
        sample().tables["items"].clone()
    }
    fn map(e: Value, kind: Kind, written: &[&str]) -> ApiError {
        from_data_error(&e, kind, &items(), written)
    }

    #[test]
    fn the_shape() {
        let e = ApiError::bad_request("title is required", Some("title"));
        assert_eq!(e.body(), r#"{"error":{"code":"bad_request","field":"title","message":"title is required"}}"#);
        assert_eq!(ApiError::not_found("x").body(), r#"{"error":{"code":"not_found","message":"x"}}"#);
    }

    #[test]
    fn unique_index_names_are_the_schema_steps() {
        // node -e "require('./src/framework2/schema/model.js').indexName('items', ['list', 'title'], true)"
        assert_eq!(unique_index_name("items", &["list".into(), "title".into()]), "hr_ix_f51dee82cbae7d86369d");
        assert_eq!(unique_index_name("lists", &["name".into()]), "hr_ix_eca7f731eedebbdc6e2b");
    }

    #[test]
    fn zone_key_names_are_the_schema_steps() {
        // node -e "M.fkName('tz', N.ZONES, 'zone')" (src/framework2/schema/model.js, names.js)
        assert_eq!(zone_key_name("tz"), "hr_fk_3c759fe509ba55204356");
        assert_eq!(zone_key_name("when_zone"), "hr_fk_58d510e2a6ada8453393");
    }

    #[test]
    fn unique_conflicts_name_their_columns_and_nothing_else() {
        // By the rule's Postgres name.
        let e = map(json!({"e": "duplicate key value violates unique constraint", "code": "23505", "constraint": unique_index_name("items", &["list".to_string(), "title".to_string()]), "detail": "Key (list, title)=(3, Secret plans) already exists."}), Kind::Insert, &["list", "title"]);
        assert_eq!((e.status, e.code), (409, "conflict"));
        assert_eq!(e.extra, Some(("columns", json!(["list", "title"]))));
        assert!(!e.body().contains("Secret"), "never the row's values: {}", e.body());
        // By the detail's column list, when the rule's name is another.
        let e = map(json!({"code": "23505", "constraint": "u1", "detail": "Key (title, \"owner_id\")=(x, 4) already exists."}), Kind::Update, &["title"]);
        assert_eq!(e.extra, Some(("columns", json!(["title", "owner_id"]))));
        // Neither: still a conflict, naming nothing.
        let e = map(json!({"code": "23505"}), Kind::Insert, &["title"]);
        assert_eq!((e.status, e.extra.clone()), (409, Some(("columns", json!([])))));
        assert_eq!(e.field, None);
    }

    #[test]
    fn a_references_errors_on_delete_say_in_use_and_nothing_more() {
        for code in ["23503", "23502", "23514", "23P01"] {
            let e = map(json!({"e": "update or delete on table \"lists\" violates…", "code": code, "detail": "Failing row contains (7, private words)", "table": "notes"}), Kind::Delete, &[]);
            assert_eq!((e.status, e.code, e.message.as_str(), e.field.clone()), (409, "in_use", "the row is in use and cannot be deleted", None), "{code}");
            assert!(!e.body().contains("private") && !e.body().contains("notes"));
        }
    }

    #[test]
    fn a_refused_reference_reads_the_same_either_way() {
        let fk = map(json!({"code": "23503", "constraint": "items_list_fkey", "detail": "Key (list)=(99) is not present in table \"lists\"."}), Kind::Insert, &["list", "title"]);
        let policy = map(json!({"code": "42501", "e": "new row violates row-level security policy for table \"items\""}), Kind::Insert, &["list", "title"]);
        assert_eq!(fk, policy);
        assert_eq!((fk.status, fk.field.as_deref()), (400, Some("list")));
        // An unknown zone: by its key's name, or written without a reference.
        let z = map(json!({"code": "23503", "constraint": zone_key_name("tz")}), Kind::Insert, &["tz", "list", "title"]);
        assert_eq!((z.status, z.message.as_str(), z.field.as_deref()), (400, "not a known time zone", Some("tz")));
        assert_eq!(map(json!({"code": "23503", "constraint": "k"}), Kind::Insert, &["tz", "title"]), z);
        assert_eq!(map(json!({"code": "23503"}), Kind::Insert, &["tz", "list"]), fk, "an unnamed key with a reference: as a reference");
        // A policy refusal of a write that names no reference is a refusal.
        assert_eq!(map(json!({"code": "42501"}), Kind::Update, &["title"]).status, 403);
        assert_eq!(map(json!({"code": "42501"}), Kind::Read, &[]).status, 403);
    }

    #[test]
    fn a_refusal_on_a_shared_table_is_one_of_rights() {
        let d = crate::decl::parse(crate::decl::tests::SHARED.as_bytes()).unwrap();
        let m = |v: Value, kind, w: &[&str]| from_data_error(&v, kind, &d.tables["messages"], w);
        // Reading somebody's club is not enough to add to it: not "no such row".
        let add = m(json!({"code": "42501"}), Kind::Insert, &["club", "body"]);
        assert_eq!((add.status, add.code), (403, "forbidden"));
        assert_eq!(m(json!({"code": "42501"}), Kind::Update, &["body"]), add);
        // A row of another club, where both can be seen, is still no such row.
        assert_eq!(m(json!({"code": "23503"}), Kind::Insert, &["club", "body"]).status, 400);
    }

    #[test]
    fn the_rest() {
        let s = |code: &str, kind| map(json!({"code": code, "e": "x"}), kind, &["title"]).status;
        assert_eq!(s("42703", Kind::Read), 503);
        assert_eq!(s("42P01", Kind::Insert), 503);
        assert_eq!(map(json!({"code": "42703"}), Kind::Read, &[]).retry_after, Some(1));
        assert_eq!(s("23502", Kind::Insert), 400);
        assert_eq!(s("23514", Kind::Update), 400);
        assert_eq!(s("22P02", Kind::Read), 400);
        assert_eq!(s("22001", Kind::Insert), 400);
        assert_eq!(s("40001", Kind::Update), 503);
        assert_eq!(s("40P01", Kind::Delete), 503);
        assert_eq!(s("53300", Kind::Read), 503);
        assert_eq!(s("57014", Kind::Read), 504);
        assert_eq!(s("XX000", Kind::Read), 500);
        assert_eq!(s("pass", Kind::Read), 502);
        assert_eq!(map(json!({"e": "no connection"}), Kind::Read, &[]).status, 503, "the data service's own failure");
    }
}
