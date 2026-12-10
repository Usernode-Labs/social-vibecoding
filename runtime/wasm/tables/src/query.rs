//! A table request, read and checked against the declarations before any
//! SQL is built (B2, B4).
//!
//!   GET    /_homeroom/v1/t/<table>?where=…&order=…&limit=…&cursor=…&select=…&mine=1
//!   GET    /_homeroom/v1/t/<table>/count?where=…&mine=1
//!   GET    /_homeroom/v1/t/<table>/<id>?select=…
//!   POST   /_homeroom/v1/t/<table>             an object, or an array of 1 to 100
//!   PATCH  /_homeroom/v1/t/<table>/<id>        an object of the columns to change
//!   DELETE /_homeroom/v1/t/<table>/<id>
//!
//! Filters (`where`, repeated, at most 10, joined by AND): `col.op.value`,
//! where op is `eq`, `ne` (IS DISTINCT FROM), `lt`, `lte`, `gt`, `gte`,
//! `in` or `null`. The value is the rest of the parameter, read by the
//! column's type (`title.eq.a.b` looks for "a.b"); `in` takes a JSON array
//! (`list.in.[1,2]`, `title.in.["a","b,c"]`, at most 100); `null` takes
//! `true` or `false`. `json` columns are neither filtered nor sorted on.
//! Order: `order=-due,title`, at most two columns and then `id`, which
//! goes the way of the last column named unless it is named itself (last).
//! `limit` 1 to 200 (50). `select=a,b` names the columns answered (`id` is
//! always answered). `mine=1` keeps the asker's own rows.
//!
//! Every key, column and value is checked: an unknown one is a 400 naming
//! it, never ignored (B2). Nothing here reads the database.

use crate::decl::{ColType, Column, Decls, Table, SYSTEM};
use crate::reply::ApiError;
use crate::values;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::Value;

pub const MAX_FILTERS: usize = 10;
pub const MAX_IN: usize = 100;
pub const MAX_ORDER: usize = 2;
pub const DEFAULT_LIMIT: u32 = 50;
pub const MAX_LIMIT: u32 = 200;
pub const MAX_CREATE: usize = 100;
/// A table write's body (B2).
pub const MAX_BODY: usize = 256 << 10;
/// A cursor's encoded length: it carries up to two sort values, which may be long text.
pub const MAX_CURSOR: usize = 64 << 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
    In,
    Null,
}

impl Op {
    fn parse(s: &str) -> Option<Op> {
        Some(match s {
            "eq" => Op::Eq,
            "ne" => Op::Ne,
            "lt" => Op::Lt,
            "lte" => Op::Lte,
            "gt" => Op::Gt,
            "gte" => Op::Gte,
            "in" => Op::In,
            "null" => Op::Null,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum FilterValue {
    One(String),
    Many(Vec<String>),
    IsNull(bool),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Filter {
    pub col: String,
    pub ty: ColType,
    pub op: Op,
    pub value: FilterValue,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OrderKey {
    pub col: String,
    pub ty: ColType,
    pub nullable: bool,
    pub desc: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    /// The columns named before `id`, at most two.
    pub keys: Vec<OrderKey>,
    pub id_desc: bool,
    /// The order as the cursor records it (`-due,title`, `-id`, or empty).
    pub text: String,
}

/// Where a page starts: the last row's sort values (as text parameters,
/// None for null) and id.
#[derive(Debug, Clone, PartialEq)]
pub struct Position {
    pub values: Vec<Option<String>>,
    pub id: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ListQuery {
    pub filters: Vec<Filter>,
    pub mine: bool,
    pub order: Order,
    pub limit: u32,
    pub after: Option<Position>,
    pub select: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Call {
    List { q: ListQuery },
    Get { id: i64, select: Option<Vec<String>> },
    Count { filters: Vec<Filter>, mine: bool },
    /// Each row: the columns it names, with their parameters (None for null).
    Create { rows: Vec<Vec<(String, Option<String>)>>, many: bool },
    Update { id: i64, set: Vec<(String, Option<String>)> },
    Delete { id: i64 },
}

impl Call {
    pub fn is_write(&self) -> bool {
        matches!(self, Call::Create { .. } | Call::Update { .. } | Call::Delete { .. })
    }
}

/// What a table path names: the table, and `count` or a row's id if any.
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Table,
    Count,
    Row(i64),
}

/// `/_homeroom/v1/t/<table>[/count|/<id>]` after its prefix.
pub fn target(rest: &str) -> Result<(String, Target), ApiError> {
    let mut parts = rest.split('/');
    let table = parts.next().unwrap_or("");
    let second = parts.next();
    if parts.next().is_some() || table.is_empty() || second == Some("") {
        return Err(ApiError::not_found("no such path"));
    }
    if !crate::decl::valid_name(table) {
        return Err(ApiError::not_found(format!("no table {table:?}")));
    }
    let t = match second {
        None => Target::Table,
        Some("count") => Target::Count,
        Some(id) => Target::Row(parse_id(id)?),
    };
    Ok((table.to_string(), t))
}

fn parse_id(s: &str) -> Result<i64, ApiError> {
    match s.parse::<i64>() {
        Ok(i) if (1..=values::MAX_SAFE).contains(&i) && !s.starts_with('+') && !s.starts_with('0') => Ok(i),
        _ => Err(ApiError::bad_request(format!("{s:?} is not a row id"), None)),
    }
}

fn pairs(query: &str) -> Vec<(String, String)> {
    url::form_urlencoded::parse(query.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}

/// The table a request names, if the declarations have it.
pub fn table<'a>(decls: &'a Decls, name: &str) -> Result<&'a Table, ApiError> {
    decls.tables.get(name).ok_or_else(|| ApiError::not_found(format!("no table {name:?}")))
}

fn column<'a>(t: &'a Table, name: &str, key: &str) -> Result<&'a Column, ApiError> {
    t.column(name).ok_or_else(|| ApiError::bad_request(format!("{key}: no column {name:?} in {}", t.name), Some(name)))
}

/// Reads one request against its table.
pub fn parse(method: &hyper::Method, t: &Table, target: &Target, query: &str, body: &[u8]) -> Result<Call, ApiError> {
    use hyper::Method;
    let q = pairs(query);
    let allowed: &[&str] = match (method, target) {
        (&Method::GET, Target::Table) => &["where", "order", "limit", "cursor", "select", "mine"],
        (&Method::GET, Target::Count) => &["where", "mine"],
        (&Method::GET, Target::Row(_)) => &["select"],
        _ => &[],
    };
    for (i, (k, _)) in q.iter().enumerate() {
        if !allowed.contains(&k.as_str()) {
            return Err(ApiError::bad_request(format!("unknown parameter {k:?}"), Some(k)));
        }
        if k != "where" && q[..i].iter().any(|(k2, _)| k2 == k) {
            return Err(ApiError::bad_request(format!("{k} is given twice"), Some(k)));
        }
    }
    let one = |k: &str| q.iter().find(|(k2, _)| k2 == k).map(|(_, v)| v.as_str());
    let no_body = || if body.is_empty() { Ok(()) } else { Err(ApiError::bad_request("this call takes no body", None)) };
    match (method, target) {
        (&Method::GET, Target::Table) => {
            no_body()?;
            let filters = filters(t, &q)?;
            let order = order(t, one("order"))?;
            let limit = match one("limit") {
                None => DEFAULT_LIMIT,
                Some(s) => match s.parse::<u32>() {
                    Ok(n) if (1..=MAX_LIMIT).contains(&n) && !s.starts_with('+') => n,
                    _ => return Err(ApiError::bad_request(format!("limit must be 1 to {MAX_LIMIT}"), Some("limit"))),
                },
            };
            let after = match one("cursor") {
                None => None,
                Some(c) => Some(decode_cursor(t, &order, c)?),
            };
            Ok(Call::List { q: ListQuery { filters, mine: mine(one("mine"))?, order, limit, after, select: select(t, one("select"))? } })
        }
        (&Method::GET, Target::Count) => {
            no_body()?;
            Ok(Call::Count { filters: filters(t, &q)?, mine: mine(one("mine"))? })
        }
        (&Method::GET, Target::Row(id)) => {
            no_body()?;
            Ok(Call::Get { id: *id, select: select(t, one("select"))? })
        }
        (&Method::POST, Target::Table) => {
            let v = json_body(body)?;
            let (objects, many) = match v {
                Value::Array(a) => (a, true),
                o @ Value::Object(_) => (vec![o], false),
                _ => return Err(ApiError::bad_request("the body is a row (an object) or rows (an array)", None)),
            };
            if objects.is_empty() || objects.len() > MAX_CREATE {
                return Err(ApiError::bad_request(format!("a create makes 1 to {MAX_CREATE} rows"), None));
            }
            let mut rows = Vec::with_capacity(objects.len());
            for o in &objects {
                let Value::Object(m) = o else { return Err(ApiError::bad_request("each row is an object", None)) };
                let row = assignments(t, m)?;
                for c in t.declared() {
                    if c.required && !c.has_default && !row.iter().any(|(n, _)| n == &c.name) {
                        return Err(ApiError::bad_request(format!("{} is required", c.name), Some(&c.name)));
                    }
                }
                rows.push(row);
            }
            Ok(Call::Create { rows, many })
        }
        (&Method::PATCH, Target::Row(id)) => {
            let Value::Object(m) = json_body(body)? else { return Err(ApiError::bad_request("the body is an object of the columns to change", None)) };
            if m.is_empty() {
                return Err(ApiError::bad_request("the body names no column to change", None));
            }
            Ok(Call::Update { id: *id, set: assignments(t, &m)? })
        }
        (&Method::DELETE, Target::Row(id)) => {
            no_body()?;
            Ok(Call::Delete { id: *id })
        }
        _ => Err(ApiError::method_not_allowed()),
    }
}

fn json_body(body: &[u8]) -> Result<Value, ApiError> {
    if body.is_empty() {
        return Err(ApiError::bad_request("the body is empty", None));
    }
    serde_json::from_slice(body).map_err(|_| ApiError::bad_request("the body is not JSON", None))
}

/// A row's columns and values, in the table's column order.
fn assignments(t: &Table, m: &serde_json::Map<String, Value>) -> Result<Vec<(String, Option<String>)>, ApiError> {
    for k in m.keys() {
        if SYSTEM.contains(&k.as_str()) {
            let why = if k == "owner_id" { "owner_id is set by Homeroom from who is asking".to_string() } else { format!("{k} is set by Homeroom") };
            return Err(ApiError::bad_request(why, Some(k)));
        }
        if t.column(k).is_none() {
            return Err(ApiError::bad_request(format!("no column {k:?} in {}", t.name), Some(k)));
        }
    }
    let mut out = Vec::with_capacity(m.len());
    for c in t.declared() {
        if let Some(v) = m.get(&c.name) {
            let p = values::from_json(c, v).map_err(|why| ApiError::bad_request(format!("{} {why}", c.name), Some(&c.name)))?;
            out.push((c.name.clone(), p));
        }
    }
    Ok(out)
}

fn mine(v: Option<&str>) -> Result<bool, ApiError> {
    match v {
        None | Some("0") | Some("false") => Ok(false),
        Some("1") | Some("true") => Ok(true),
        Some(_) => Err(ApiError::bad_request("mine is 1 or 0", Some("mine"))),
    }
}

fn select(t: &Table, v: Option<&str>) -> Result<Option<Vec<String>>, ApiError> {
    let Some(v) = v else { return Ok(None) };
    let mut out: Vec<String> = vec![];
    for name in v.split(',') {
        column(t, name, "select")?;
        if !out.iter().any(|n| n == name) {
            out.push(name.to_string());
        }
    }
    Ok(Some(out))
}

fn filters(t: &Table, q: &[(String, String)]) -> Result<Vec<Filter>, ApiError> {
    let mut out = vec![];
    for (_, w) in q.iter().filter(|(k, _)| k == "where") {
        if out.len() == MAX_FILTERS {
            return Err(ApiError::bad_request(format!("at most {MAX_FILTERS} filters"), Some("where")));
        }
        let mut it = w.splitn(3, '.');
        let (name, op, raw) = (it.next().unwrap_or(""), it.next(), it.next());
        let (Some(op), Some(raw)) = (op, raw) else {
            return Err(ApiError::bad_request(format!("a filter is col.op.value, got {w:?}"), Some("where")));
        };
        let c = column(t, name, "where")?;
        if !c.ty.comparable() {
            return Err(ApiError::bad_request(format!("{name} is json and cannot be filtered on"), Some(name)));
        }
        let op = Op::parse(op).ok_or_else(|| ApiError::bad_request(format!("{op:?} is not a filter (eq, ne, lt, lte, gt, gte, in, null)"), Some(name)))?;
        let bad = |why: String| ApiError::bad_request(format!("where {name}: {why}"), Some(name));
        let value = match op {
            Op::Null => match raw {
                "true" => FilterValue::IsNull(true),
                "false" => FilterValue::IsNull(false),
                _ => return Err(bad("null takes true or false".into())),
            },
            Op::In => {
                let Ok(Value::Array(a)) = serde_json::from_str::<Value>(raw) else {
                    return Err(bad("in takes a JSON array, as [1,2]".into()));
                };
                if a.is_empty() || a.len() > MAX_IN {
                    return Err(bad(format!("in takes 1 to {MAX_IN} values")));
                }
                FilterValue::Many(a.iter().map(|v| values::from_filter_json(c, v).map_err(bad)).collect::<Result<_, _>>()?)
            }
            _ => FilterValue::One(values::from_filter_text(c, raw).map_err(bad)?),
        };
        out.push(Filter { col: c.name.clone(), ty: c.ty, op, value });
    }
    Ok(out)
}

fn order(t: &Table, v: Option<&str>) -> Result<Order, ApiError> {
    let mut keys: Vec<OrderKey> = vec![];
    let mut id_desc: Option<bool> = None;
    if let Some(v) = v {
        for part in v.split(',') {
            let (desc, name) = match part.strip_prefix('-') {
                Some(n) => (true, n),
                None => (false, part),
            };
            if id_desc.is_some() {
                return Err(ApiError::bad_request("order: id is the last column", Some("order")));
            }
            let c = column(t, name, "order")?;
            if !c.ty.comparable() {
                return Err(ApiError::bad_request(format!("{name} is json and cannot be sorted on"), Some(name)));
            }
            if name == "id" {
                id_desc = Some(desc);
                continue;
            }
            if keys.iter().any(|k| k.col == name) {
                return Err(ApiError::bad_request(format!("order names {name} twice"), Some(name)));
            }
            if keys.len() == MAX_ORDER {
                return Err(ApiError::bad_request(format!("order takes at most {MAX_ORDER} columns, then id"), Some("order")));
            }
            keys.push(OrderKey { col: name.to_string(), ty: c.ty, nullable: c.nullable, desc });
        }
    }
    let id_desc = id_desc.unwrap_or_else(|| keys.last().is_some_and(|k| k.desc));
    let mut text: Vec<String> = keys.iter().map(|k| format!("{}{}", if k.desc { "-" } else { "" }, k.col)).collect();
    text.push(format!("{}id", if id_desc { "-" } else { "" }));
    Ok(Order { keys, id_desc, text: text.join(",") })
}

/// The cursor: base64url of `{"t": table, "o": order, "v": [sort values], "id": id}`.
/// Not signed: it is the reader's own position, and a forged one only moves
/// where their own reading starts (B4). It must name the same table and
/// order, and each value must be one of its column's type.
pub fn encode_cursor(table: &str, order: &Order, values: &[Value], id: i64) -> String {
    let v = serde_json::json!({ "t": table, "o": order.text, "v": values, "id": id });
    let encoded = URL_SAFE_NO_PAD.encode(v.to_string());
    // Keep the continuation comfortably inside a normal HTTP request line.
    // For large keys, resolve the anchor through the reader's own row policy.
    if encoded.len() <= 2048 {
        encoded
    } else {
        URL_SAFE_NO_PAD.encode(serde_json::json!({ "t": table, "o": order.text, "anchor": id }).to_string())
    }
}

fn decode_cursor(t: &Table, order: &Order, s: &str) -> Result<Position, ApiError> {
    let bad = || ApiError::bad_request("the cursor is not one of this list's", Some("cursor"));
    if s.len() > MAX_CURSOR {
        return Err(bad());
    }
    let bytes = URL_SAFE_NO_PAD.decode(s.trim_end_matches('=')).map_err(|_| bad())?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    if v.get("t").and_then(Value::as_str) != Some(t.name.as_str()) || v.get("o").and_then(Value::as_str) != Some(order.text.as_str()) {
        return Err(bad());
    }
    if let Some(anchor) = v.get("anchor") {
        let id = anchor.as_i64().filter(|i| (1..=values::MAX_SAFE).contains(i)).ok_or_else(bad)?;
        if order.keys.is_empty() || v.get("v").is_some() || v.get("id").is_some() { return Err(bad()); }
        return Ok(Position { values: Vec::new(), id });
    }
    let id = v.get("id").and_then(Value::as_i64).filter(|i| (1..=values::MAX_SAFE).contains(i)).ok_or_else(bad)?;
    let vals = v.get("v").and_then(Value::as_array).ok_or_else(bad)?;
    if vals.len() != order.keys.len() {
        return Err(bad());
    }
    let mut out = vec![];
    for (k, x) in order.keys.iter().zip(vals) {
        out.push(cursor_value(k, x).ok_or_else(bad)?);
    }
    Ok(Position { values: out, id })
}

/// A cursor's value for its key, as the text parameter it becomes: the
/// value as the data service answered it (int8 as a string; a timestamp as
/// Postgres's own text, which keeps its microseconds).
fn cursor_value(k: &OrderKey, x: &Value) -> Option<Option<String>> {
    if x.is_null() {
        return k.nullable.then_some(None);
    }
    let s = match k.ty {
        ColType::Int | ColType::Ref | ColType::User => {
            let i = match x {
                Value::String(s) => s.parse::<i64>().ok()?,
                _ => x.as_i64()?,
            };
            i.to_string()
        }
        ColType::Number => match x {
            Value::Number(n) => n.to_string(),
            Value::String(s) if matches!(s.as_str(), "NaN" | "Infinity" | "-Infinity") => s.clone(),
            _ => return None,
        },
        ColType::Bool => x.as_bool()?.to_string(),
        ColType::Text | ColType::Zone => {
            let s = x.as_str()?;
            if s.contains('\0') {
                return None;
            }
            s.to_string()
        }
        ColType::Date | ColType::Timestamp => {
            let s = x.as_str()?;
            if s.len() > 64 || s.contains('\0') {
                return None;
            }
            s.to_string()
        }
        ColType::Json => return None,
    };
    Some(Some(s))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decl::tests::sample;
    use hyper::Method;

    fn items() -> Table {
        sample().tables["items"].clone()
    }
    fn get(q: &str) -> Result<Call, ApiError> {
        parse(&Method::GET, &items(), &Target::Table, q, b"")
    }
    fn list(q: &str) -> ListQuery {
        match get(q).unwrap() {
            Call::List { q } => q,
            other => panic!("{other:?}"),
        }
    }
    fn refused(r: Result<Call, ApiError>) -> (u16, String, Option<String>) {
        let e = r.unwrap_err();
        (e.status, e.code.to_string(), e.field)
    }

    #[test]
    fn paths() {
        assert_eq!(target("items").unwrap(), ("items".into(), Target::Table));
        assert_eq!(target("items/count").unwrap(), ("items".into(), Target::Count));
        assert_eq!(target("items/42").unwrap(), ("items".into(), Target::Row(42)));
        assert_eq!(target("items/9007199254740991").unwrap().1, Target::Row(9_007_199_254_740_991));
        for bad in ["items/", "items/1/2", "", "Items", "_ops", "items/0", "items/-1", "items/012", "items/+1", "items/1.0", "items/abc", "items/9007199254740992"] {
            assert!(target(bad).is_err(), "{bad}");
        }
        assert_eq!(target("_ops").unwrap_err().status, 404);
        assert_eq!(target("items/abc").unwrap_err().status, 400);
    }

    #[test]
    fn a_plain_list() {
        let q = list("");
        assert_eq!((q.limit, q.mine, q.after.clone(), q.select.clone(), q.order.text.as_str()), (50, false, None, None, "id"));
        assert!(q.filters.is_empty() && q.order.keys.is_empty() && !q.order.id_desc);
    }

    #[test]
    fn filters_as_written() {
        let q = list("where=done.eq.false&where=list.eq.12&where=title.eq.a.b%2Cc&where=due.null.true&where=list.in.[1,2,3]&where=title.in.%5B%22x%2Cy%22%5D&where=rank.gte.1.5&where=title.ne.");
        let f: Vec<_> = q.filters.iter().map(|f| (f.col.as_str(), f.op, f.value.clone())).collect();
        assert_eq!(
            f,
            vec![
                ("done", Op::Eq, FilterValue::One("false".into())),
                ("list", Op::Eq, FilterValue::One("12".into())),
                ("title", Op::Eq, FilterValue::One("a.b,c".into())),
                ("due", Op::Null, FilterValue::IsNull(true)),
                ("list", Op::In, FilterValue::Many(vec!["1".into(), "2".into(), "3".into()])),
                ("title", Op::In, FilterValue::Many(vec!["x,y".into()])),
                ("rank", Op::Gte, FilterValue::One("1.5".into())),
                ("title", Op::Ne, FilterValue::One("".into())),
            ]
        );
        // `+` is a space, as a form encodes it.
        assert_eq!(list("where=title.eq.a+b").filters[0].value, FilterValue::One("a b".into()));
        assert_eq!(list("where=owner_id.eq.7").filters[0].ty, ColType::User);
        assert!(list("mine=1").mine);
    }

    #[test]
    fn filters_refused() {
        assert_eq!(refused(get("where=nope.eq.1")), (400, "bad_request".into(), Some("nope".into())));
        assert_eq!(refused(get("where=lists.name.eq.x")).2, Some("lists".into()), "another table's column");
        assert_eq!(refused(get("where=title.like.x")).2, Some("title".into()));
        assert_eq!(refused(get("where=title.eq")).2, Some("where".into()));
        assert_eq!(refused(get("where=title")).2, Some("where".into()));
        assert_eq!(refused(get("where=list.eq.x")).2, Some("list".into()));
        assert_eq!(refused(get("where=meta.eq.1")).2, Some("meta".into()));
        assert_eq!(refused(get("where=due.null.yes")).2, Some("due".into()));
        assert_eq!(refused(get("where=list.in.1,2")).2, Some("list".into()));
        assert_eq!(refused(get("where=list.in.[]")).2, Some("list".into()));
        assert_eq!(refused(get("where=list.in.[null]")).2, Some("list".into()));
        let many = format!("where=list.in.[{}]", (0..101).map(|i| i.to_string()).collect::<Vec<_>>().join(","));
        assert_eq!(refused(get(&many)).2, Some("list".into()));
        let eleven = (0..11).map(|i| format!("where=list.eq.{i}")).collect::<Vec<_>>().join("&");
        assert_eq!(refused(get(&eleven)).2, Some("where".into()));
        assert_eq!(refused(get("mine=yes")).2, Some("mine".into()));
        assert_eq!(refused(get("bogus=1")), (400, "bad_request".into(), Some("bogus".into())));
        assert_eq!(refused(get("limit=1&limit=2")).2, Some("limit".into()));
    }

    #[test]
    fn orders() {
        let o = list("order=-due,title").order;
        assert_eq!(o.text, "-due,title,id");
        assert!(!o.id_desc, "id goes the way of the last column named");
        assert_eq!(o.keys.iter().map(|k| (k.col.as_str(), k.desc, k.nullable)).collect::<Vec<_>>(), vec![("due", true, true), ("title", false, false)]);
        assert_eq!(list("order=-due").order.text, "-due,-id");
        assert!(list("order=-due").order.id_desc);
        assert_eq!(list("order=-id").order.text, "-id");
        assert_eq!(list("order=title,-id").order.text, "title,-id");
        assert_eq!(list("order=-created_at").order.keys[0].ty, ColType::Timestamp);
        assert_eq!(refused(get("order=a")).2, Some("a".into()));
        assert_eq!(refused(get("order=meta")).2, Some("meta".into()));
        assert_eq!(refused(get("order=title,title")).2, Some("title".into()));
        assert_eq!(refused(get("order=title,due,rank")).2, Some("order".into()));
        assert_eq!(refused(get("order=id,title")).2, Some("order".into()));
        assert!(list("order=title,due,id").order.keys.len() == 2);
        assert_eq!(refused(get("order=")).2, Some("".into()));
    }

    #[test]
    fn limits_and_select() {
        assert_eq!(list("limit=200").limit, 200);
        for bad in ["limit=0", "limit=201", "limit=-1", "limit=x", "limit=+5"] {
            assert_eq!(refused(get(bad)).2, Some("limit".into()), "{bad}");
        }
        assert_eq!(list("select=title,done,title").select, Some(vec!["title".into(), "done".into()]));
        assert_eq!(refused(get("select=title,nope")).2, Some("nope".into()));
    }

    #[test]
    fn cursors_round_trip_and_stay_with_their_list() {
        let o = list("order=-due,title").order;
        let c = encode_cursor("items", &o, &[serde_json::json!("2026-12-09 10:00:00.123456+00"), serde_json::json!("Milk")], 41);
        let q = list(&format!("order=-due,title&cursor={c}"));
        assert_eq!(q.after, Some(Position { values: vec![Some("2026-12-09 10:00:00.123456+00".into()), Some("Milk".into())], id: 41 }));
        // A null where the column may hold one.
        let c = encode_cursor("items", &o, &[Value::Null, serde_json::json!("Milk")], 41);
        assert_eq!(list(&format!("order=-due,title&cursor={c}")).after.unwrap().values[0], None);
        // Another order, another table, a null where none can be, a wrong type, junk.
        assert_eq!(refused(get(&format!("order=due,title&cursor={c}"))).2, Some("cursor".into()));
        let other = encode_cursor("lists", &o, &[Value::Null, serde_json::json!("Milk")], 41);
        assert_eq!(refused(get(&format!("order=-due,title&cursor={other}"))).2, Some("cursor".into()));
        let null_title = encode_cursor("items", &o, &[Value::Null, Value::Null], 41);
        assert_eq!(refused(get(&format!("order=-due,title&cursor={null_title}"))).2, Some("cursor".into()));
        let o2 = list("order=list").order;
        let bad_type = encode_cursor("items", &o2, &[serde_json::json!("x")], 41);
        assert_eq!(refused(get(&format!("order=list&cursor={bad_type}"))).2, Some("cursor".into()));
        let ok_int = encode_cursor("items", &o2, &[serde_json::json!("12")], 41);
        assert_eq!(list(&format!("order=list&cursor={ok_int}")).after.unwrap().values, vec![Some("12".into())]);
        assert_eq!(refused(get("cursor=!!!")).2, Some("cursor".into()));
        let zero = encode_cursor("items", &list("").order, &[], 0);
        assert_eq!(refused(get(&format!("cursor={zero}"))).2, Some("cursor".into()));
    }

    #[test]
    fn creates() {
        let t = items();
        let c = parse(&Method::POST, &t, &Target::Table, "", br#"{"list": 3, "title": "Milk", "done": null}"#).unwrap();
        assert_eq!(c, Call::Create { rows: vec![vec![("done".into(), None), ("list".into(), Some("3".into())), ("title".into(), Some("Milk".into()))]], many: false });
        let c = parse(&Method::POST, &t, &Target::Table, "", br#"[{"list": 3, "title": "a"}, {"list": 3, "title": "b", "rank": 2}]"#).unwrap();
        assert!(matches!(c, Call::Create { ref rows, many: true } if rows.len() == 2));
        let post = |b: &str| refused(parse(&Method::POST, &t, &Target::Table, "", b.as_bytes()));
        assert_eq!(post(r#"{"list": 3, "title": "Milk", "owner_id": 9}"#).2, Some("owner_id".into()));
        assert!(refused(parse(&Method::POST, &t, &Target::Table, "", br#"{"list":3,"title":"x","owner_id":9}"#)).0 == 400);
        assert_eq!(post(r#"{"list": 3, "title": "Milk", "id": 9}"#).2, Some("id".into()));
        assert_eq!(post(r#"{"list": 3, "title": "Milk", "created_at": "2026-12-09T00:00:00Z"}"#).2, Some("created_at".into()));
        assert_eq!(post(r#"{"list": 3, "title": "Milk", "titel": "x"}"#).2, Some("titel".into()));
        assert_eq!(post(r#"{"list": 3}"#).2, Some("title".into()), "required, no default");
        assert_eq!(post(r#"{"list": 3, "title": null}"#).2, Some("title".into()));
        assert_eq!(post(r#"{"list": "3", "title": "x"}"#).2, Some("list".into()));
        assert_eq!(post(r#"[]"#).0, 400);
        assert_eq!(post(r#"[1]"#).0, 400);
        assert_eq!(post(r#""x""#).0, 400);
        assert_eq!(post("not json").0, 400);
        assert_eq!(post("").0, 400);
        let many = format!("[{}]", vec![r#"{"list":1,"title":"x"}"#; 101].join(","));
        assert_eq!(post(&many).0, 400);
        let hundred = format!("[{}]", vec![r#"{"list":1,"title":"x"}"#; 100].join(","));
        assert!(parse(&Method::POST, &t, &Target::Table, "", hundred.as_bytes()).is_ok());
        assert_eq!(refused(parse(&Method::POST, &t, &Target::Table, "x=1", br#"{"list":1,"title":"x"}"#)).2, Some("x".into()));
    }

    #[test]
    fn updates_and_deletes() {
        let t = items();
        let c = parse(&Method::PATCH, &t, &Target::Row(5), "", br#"{"done": true, "due": null}"#).unwrap();
        assert_eq!(c, Call::Update { id: 5, set: vec![("done".into(), Some("true".into())), ("due".into(), None)] });
        assert_eq!(refused(parse(&Method::PATCH, &t, &Target::Row(5), "", br#"{}"#)).0, 400);
        assert_eq!(refused(parse(&Method::PATCH, &t, &Target::Row(5), "", br#"{"title": null}"#)).2, Some("title".into()));
        assert_eq!(refused(parse(&Method::PATCH, &t, &Target::Row(5), "", br#"{"owner_id": 1}"#)).2, Some("owner_id".into()));
        assert_eq!(refused(parse(&Method::PATCH, &t, &Target::Table, "", br#"{"done": true}"#)).0, 405);
        assert_eq!(parse(&Method::DELETE, &t, &Target::Row(5), "", b"").unwrap(), Call::Delete { id: 5 });
        assert_eq!(refused(parse(&Method::DELETE, &t, &Target::Row(5), "", b"{}")).0, 400);
        assert_eq!(refused(parse(&Method::DELETE, &t, &Target::Table, "", b"")).0, 405);
        assert_eq!(refused(parse(&Method::PUT, &t, &Target::Row(5), "", b"{}")).0, 405);
        assert_eq!(refused(parse(&Method::GET, &t, &Target::Row(5), "where=done.eq.true", b"")).2, Some("where".into()));
        assert_eq!(parse(&Method::GET, &t, &Target::Count, "where=done.eq.true&mine=1", b"").unwrap(), Call::Count { filters: list("where=done.eq.true").filters, mine: true });
    }
}
