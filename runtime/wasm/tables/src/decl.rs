//! The release's normalized declarations (build contract, section 3): the
//! tables, their presets and columns, as `src/framework2/declarations.js`
//! writes them. The table service reads them by the hash a `tables` pass
//! names (`decl`), fetched from the platform and checked against that hash
//! (`fetch.rs`), and builds every statement from them alone.
//!
//! Only what this service needs is read: a table's `read` and `write`, its
//! columns' `type`, `required`, `default`, `maxLength`, `min`, `max`,
//! `oneOf` and `to`, and its `unique` lists (to name a conflict's columns).
//! The runner reads them here too, for each function's `call` and `input`
//! (`call.rs`), and each room: who may take part, its live values and its
//! actions' `input` (`room.rs`). Other keys (`index`, `private`, `onOwnerDeleted`, a function's
//! `allow`, `drop`, a column's `was` or `sort`, and who may do what on a
//! `shared` table, which the row policies alone decide) are left to the
//! platform. Names are checked again here, so a name that reaches SQL is
//! always `[a-z][a-z0-9_]*`.

use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// A column's type (contract, section 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColType {
    Text,
    Int,
    Number,
    Bool,
    Timestamp,
    Date,
    Json,
    Ref,
    User,
    Zone,
}

impl ColType {
    pub fn parse(s: &str) -> Option<ColType> {
        Some(match s {
            "text" => ColType::Text,
            "int" => ColType::Int,
            "number" => ColType::Number,
            "bool" => ColType::Bool,
            "timestamp" => ColType::Timestamp,
            "date" => ColType::Date,
            "json" => ColType::Json,
            "ref" => ColType::Ref,
            "user" => ColType::User,
            "zone" => ColType::Zone,
            _ => return None,
        })
    }

    /// The Postgres type a parameter of this column is cast to.
    pub fn cast(self) -> &'static str {
        match self {
            ColType::Text | ColType::Zone => "text",
            ColType::Int | ColType::Ref | ColType::User => "bigint",
            ColType::Number => "double precision",
            ColType::Bool => "boolean",
            ColType::Timestamp => "timestamptz",
            ColType::Date => "date",
            ColType::Json => "jsonb",
        }
    }

    /// Whether lists may filter and sort on it: everything but `json`.
    pub fn comparable(self) -> bool {
        self != ColType::Json
    }

    /// Whether its values are integers held as `bigint`.
    pub fn is_integer(self) -> bool {
        matches!(self, ColType::Int | ColType::Ref | ColType::User)
    }
}

/// Who may read a table's rows (B3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Read {
    Anyone,
    Members,
    Owner,
    Admin,
    None,
    /// By row: the policies know who is on each (`src/framework2/sharing.js`).
    Shared,
}

/// Who may change them (B3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Write {
    Members,
    Owner,
    Admin,
    None,
    Shared,
}

impl Read {
    fn parse(s: &str) -> Option<Read> {
        Some(match s {
            "anyone" => Read::Anyone,
            "members" => Read::Members,
            "owner" => Read::Owner,
            "admin" => Read::Admin,
            "none" => Read::None,
            "shared" => Read::Shared,
            _ => return None,
        })
    }
}

impl Write {
    fn parse(s: &str) -> Option<Write> {
        Some(match s {
            "members" => Write::Members,
            "owner" => Write::Owner,
            "admin" => Write::Admin,
            "none" => Write::None,
            "shared" => Write::Shared,
            _ => return None,
        })
    }
}

/// B3's allowed pairs: whoever may change a row may also see it. `shared`
/// goes only with itself.
pub fn allowed(read: Read, write: Write) -> bool {
    if (read == Read::Shared) != (write == Write::Shared) {
        return false;
    }
    match read {
        Read::Shared => true,
        Read::Anyone | Read::Members => true,
        Read::Owner => matches!(write, Write::Owner | Write::None),
        Read::Admin => matches!(write, Write::Admin | Write::None),
        Read::None => write == Write::None,
    }
}

/// Text's longest value unless a column says otherwise (B8).
pub const DEFAULT_MAX_LENGTH: u64 = 10_000;
/// A zone name's longest value: tzdata's are under 40 characters.
pub const ZONE_MAX_LENGTH: u64 = 64;

/// The system columns, in the order a row lists them (B3, `owner_id`).
pub const SYSTEM: [&str; 4] = ["id", "owner_id", "created_at", "updated_at"];

#[derive(Debug, Clone, PartialEq)]
pub struct Column {
    pub name: String,
    pub ty: ColType,
    /// `id`, `owner_id`, `created_at`, `updated_at`: never written by a request.
    pub system: bool,
    /// May hold a null: a declared column that is not `required`, and `owner_id`.
    pub nullable: bool,
    pub required: bool,
    /// The column has a default, so a create may leave a required one out.
    pub has_default: bool,
    pub max_length: Option<u64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub one_of: Option<Vec<Value>>,
    /// The table a `ref` points at.
    pub to: Option<String>,
}

impl Column {
    fn system(name: &str, ty: ColType, nullable: bool) -> Column {
        Column { name: name.into(), ty, system: true, nullable, required: !nullable, has_default: true, max_length: None, min: None, max: None, one_of: None, to: None }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub name: String,
    pub read: Read,
    pub write: Write,
    /// What only the app's functions do, whatever `write` says: some of
    /// `add`, `edit` and `remove`.
    pub via_functions: Vec<String>,
    /// The system columns, then the declared ones by name.
    pub columns: Vec<Column>,
    /// The table's unique rules, each a list of columns.
    pub unique: Vec<Vec<String>>,
}

impl Table {
    pub fn column(&self, name: &str) -> Option<&Column> {
        self.columns.iter().find(|c| c.name == name)
    }

    /// The declared columns (the ones a request may write).
    pub fn declared(&self) -> impl Iterator<Item = &Column> {
        self.columns.iter().filter(|c| !c.system)
    }
}

/// Who may call a function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Caller {
    Members,
    Admin,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Function {
    pub call: Caller,
    /// Its parameters, by name.
    pub input: Vec<Column>,
}

/// Something live on one row of a table (`src/framework2/declarations.js`, NormalizedRoom).
#[derive(Debug, Clone, PartialEq)]
pub struct Room {
    pub name: String,
    /// The table whose rows have it.
    pub on: String,
    /// Who may take part: `members` alone, or some of `owner` and the roles
    /// of the people the row is shared with.
    pub act: Vec<String>,
    /// The column that names the shared row this table's rows go with, and
    /// the shared table; none for a table that is not shared.
    pub shared: Option<(Option<String>, String)>,
    /// Ticks a second; 0 for a room with no clock.
    pub ticks: u32,
    /// Its code says what each person gets.
    pub view: bool,
    pub version: i32,
    /// Its live values, each one that may be left out or cleared.
    pub live: Vec<Column>,
    pub actions: BTreeMap<String, Function>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Decls {
    pub rooms: BTreeMap<String, Room>,
    pub tables: BTreeMap<String, Table>,
    pub functions: BTreeMap<String, Function>,
}

#[derive(Deserialize)]
struct RawDecls {
    #[serde(default)]
    v: Option<u64>,
    #[serde(default)]
    tables: BTreeMap<String, RawTable>,
    #[serde(default)]
    functions: BTreeMap<String, RawFunction>,
    #[serde(default)]
    rooms: BTreeMap<String, RawRoom>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRoom {
    on: String,
    act: Vec<String>,
    #[serde(default)]
    ticks_per_second: u32,
    #[serde(default)]
    view: bool,
    #[serde(default)]
    version: i32,
    #[serde(default)]
    live: BTreeMap<String, RawColumn>,
    #[serde(default)]
    actions: BTreeMap<String, RawFunction>,
}

#[derive(Deserialize)]
struct RawShared {
    table: String,
    #[serde(default)]
    through: Option<String>,
}

#[derive(Deserialize)]
struct RawFunction {
    #[serde(default)]
    call: Option<String>,
    #[serde(default)]
    input: BTreeMap<String, RawColumn>,
}

#[derive(Deserialize)]
struct RawTable {
    read: String,
    write: String,
    #[serde(default, rename = "viaFunctions")]
    via_functions: Vec<String>,
    #[serde(default)]
    columns: BTreeMap<String, RawColumn>,
    #[serde(default)]
    unique: Vec<Vec<String>>,
    #[serde(default)]
    shared: Option<RawShared>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawColumn {
    #[serde(rename = "type")]
    ty: String,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    default: Option<Value>,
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

/// `[a-z][a-z0-9_]{0,62}`: a declared name (B8), safe to quote.
pub fn valid_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 63 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// `[a-z][A-Za-z0-9]{0,63}`: a function's name.
pub fn valid_function_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 64 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_alphanumeric())
}

/// A declared column, or a function's parameter; `what` names its owner in an error.
fn read_column(what: &str, name: &str, c: &RawColumn, tables: &BTreeMap<String, RawTable>) -> Result<Column, String> {
    let ty = ColType::parse(&c.ty).ok_or_else(|| format!("{what} {name}: type {:?} is unknown", c.ty))?;
    if ty == ColType::Ref && !c.to.as_ref().is_some_and(|to| tables.contains_key(to)) {
        return Err(format!("{what} {name}: ref to {:?} names no table", c.to));
    }
    let max_length = match ty {
        ColType::Text => Some(c.max_length.unwrap_or(DEFAULT_MAX_LENGTH)),
        ColType::Zone => Some(ZONE_MAX_LENGTH),
        _ => None,
    };
    Ok(Column {
        name: name.to_string(),
        ty,
        system: false,
        nullable: !c.required,
        required: c.required,
        has_default: c.default.as_ref().is_some_and(|d| !d.is_null()),
        max_length,
        min: c.min,
        max: c.max,
        one_of: c.one_of.clone(),
        to: if ty == ColType::Ref { c.to.clone() } else { None },
    })
}

/// Reads normalized declarations. An error here is the platform's: the
/// release stored something this service cannot serve.
pub fn parse(json: &[u8]) -> Result<Decls, String> {
    let raw: RawDecls = serde_json::from_slice(json).map_err(|e| format!("declarations are not readable: {e}"))?;
    if let Some(v) = raw.v.filter(|v| *v != 1) {
        return Err(format!("declarations of version {v}; this service reads version 1"));
    }
    let mut tables = BTreeMap::new();
    for (name, t) in &raw.tables {
        if !valid_name(name) {
            return Err(format!("table name {name:?} is not allowed"));
        }
        let read = Read::parse(&t.read).ok_or_else(|| format!("table {name}: read {:?} is not a preset", t.read))?;
        let write = Write::parse(&t.write).ok_or_else(|| format!("table {name}: write {:?} is not a preset", t.write))?;
        if !allowed(read, write) {
            return Err(format!("table {name}: read {} with write {} is not an allowed pair", t.read, t.write));
        }
        if let Some(r) = t.via_functions.iter().find(|r| !matches!(r.as_str(), "add" | "edit" | "remove")) {
            return Err(format!("table {name}: viaFunctions {r:?} is not a right"));
        }
        let mut columns = vec![
            Column::system("id", ColType::Int, false),
            Column::system("owner_id", ColType::User, true),
            Column::system("created_at", ColType::Timestamp, false),
            Column::system("updated_at", ColType::Timestamp, false),
        ];
        for (cname, c) in &t.columns {
            if !valid_name(cname) || SYSTEM.contains(&cname.as_str()) {
                return Err(format!("table {name}: column name {cname:?} is not allowed"));
            }
            columns.push(read_column(&format!("table {name}: column"), cname, c, &raw.tables)?);
        }
        for u in &t.unique {
            for c in u {
                if !columns.iter().any(|k| &k.name == c) {
                    return Err(format!("table {name}: unique names no column {c:?}"));
                }
            }
        }
        tables.insert(name.clone(), Table { name: name.clone(), read, write, via_functions: t.via_functions.clone(), columns, unique: t.unique.clone() });
    }
    let mut functions = BTreeMap::new();
    for (name, f) in &raw.functions {
        if !valid_function_name(name) {
            return Err(format!("function name {name:?} is not allowed"));
        }
        let call = match f.call.as_deref() {
            None | Some("members") => Caller::Members,
            Some("admin") => Caller::Admin,
            Some(other) => return Err(format!("function {name}: call {other:?} is not members or admin")),
        };
        let input = f.input.iter().map(|(p, c)| read_column(&format!("function {name}: parameter"), p, c, &raw.tables)).collect::<Result<_, _>>()?;
        functions.insert(name.clone(), Function { call, input });
    }
    let mut rooms = BTreeMap::new();
    for (name, r) in &raw.rooms {
        if !valid_function_name(name) {
            return Err(format!("room name {name:?} is not allowed"));
        }
        let on = raw.tables.get(&r.on).ok_or_else(|| format!("room {name}: on {:?} names no table", r.on))?;
        let shared = match &on.shared {
            Some(s) if !valid_name(&s.table) || s.through.as_ref().is_some_and(|t| !valid_name(t)) => return Err(format!("room {name}: its table's people are unreadable")),
            Some(s) => Some((s.through.clone(), s.table.clone())),
            None => None,
        };
        let live = r.live.iter().map(|(p, c)| {
            let c = read_column(&format!("room {name}: live value"), p, c, &raw.tables)?;
            Ok::<_, String>(Column { required: false, nullable: true, ..c })
        }).collect::<Result<_, _>>()?;
        let mut actions = BTreeMap::new();
        for (action, a) in &r.actions {
            if !valid_function_name(action) {
                return Err(format!("room {name}: action name {action:?} is not allowed"));
            }
            let input = a.input.iter().map(|(p, c)| read_column(&format!("room {name}: action {action}: parameter"), p, c, &raw.tables)).collect::<Result<_, _>>()?;
            actions.insert(action.clone(), Function { call: Caller::Members, input });
        }
        rooms.insert(name.clone(), Room { name: name.clone(), on: r.on.clone(), act: r.act.clone(), shared, ticks: r.ticks_per_second, view: r.view, version: r.version, live, actions });
    }
    Ok(Decls { tables, functions, rooms })
}

/// The canonical JSON the platform hashes (contract, section 3): keys
/// sorted, no spaces.
pub fn canonical(v: &Value) -> String {
    let mut o = String::new();
    write_canonical(&mut o, v);
    o
}

fn write_canonical(o: &mut String, v: &Value) {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            o.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                o.push_str(&serde_json::to_string(k).unwrap_or_default());
                o.push(':');
                write_canonical(o, &m[k]);
            }
            o.push('}');
        }
        Value::Array(a) => {
            o.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                write_canonical(o, x);
            }
            o.push(']');
        }
        other => o.push_str(&other.to_string()),
    }
}

/// Whether `body` is the declarations `hash` names: the platform sends the
/// canonical JSON itself, so its bytes hash to it.
pub fn matches_hash(body: &[u8], hash: &str) -> bool {
    wasm_common::sha256_hex(body) == hash
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The contract's example, normalized: what the tests build on.
    pub fn sample() -> Decls {
        parse(SAMPLE.as_bytes()).unwrap()
    }

    pub const SAMPLE: &str = r#"{
      "tables": {
        "lists": { "read": "members", "write": "members", "onOwnerDeleted": "keep", "private": false,
                   "columns": { "name": { "type": "text", "required": true, "maxLength": 80, "sort": "natural" } },
                   "index": [], "unique": [] },
        "items": { "read": "members", "write": "members", "private": false,
                   "columns": { "list": { "type": "ref", "to": "lists", "required": true, "onDelete": "cascade" },
                                "title": { "type": "text", "required": true, "maxLength": 10000 },
                                "done": { "type": "bool", "required": false, "default": false },
                                "due": { "type": "timestamp", "required": false },
                                "day": { "type": "date", "required": false },
                                "rank": { "type": "number", "required": false, "min": 0, "max": 100 },
                                "size": { "type": "int", "required": false, "oneOf": [1, 2, 3] },
                                "meta": { "type": "json", "required": false },
                                "tz": { "type": "zone", "required": false },
                                "who": { "type": "user", "required": false } },
                   "index": [["list", "created_at"]], "unique": [["list", "title"]] },
        "notes": { "read": "owner", "write": "owner", "private": true,
                   "columns": { "body": { "type": "text", "required": false } }, "unique": [] },
        "secrets": { "read": "none", "write": "none", "columns": {} }
      },
      "functions": { "claimSpot": { "call": "members", "input": {} } },
      "drop": { "tables": [], "columns": {} }
    }"#;

    pub const SHARED: &str = r#"{ "v": 1, "tables": {
        "clubs": { "read": "shared", "write": "shared", "private": false, "onOwnerDeleted": "delete",
                   "access": { "read": { "any": ["members"], "own": [] } }, "index": [], "unique": [],
                   "shared": { "table": "clubs", "through": null, "roles": ["member"], "grants": {}, "join": "member" },
                   "columns": { "name": { "type": "text", "required": true, "maxLength": 80 } } },
        "clubs_people": { "read": "shared", "write": "shared", "private": true,
                   "shared": { "table": "clubs", "through": "row", "people": true },
                   "columns": { "row": { "type": "ref", "to": "clubs", "required": true, "onDelete": "cascade" },
                                "person": { "type": "user", "required": true },
                                "role": { "type": "text", "required": true, "maxLength": 31, "oneOf": ["member"] } },
                   "index": [["person", "row"]], "unique": [["row", "person"]] },
        "messages": { "read": "shared", "write": "shared", "private": true, "shared": { "table": "clubs", "through": "club" },
                   "columns": { "club": { "type": "ref", "to": "clubs", "required": true, "onDelete": "cascade" },
                                "body": { "type": "text", "required": false } }, "unique": [] }
      } }"#;

    #[test]
    fn reads_the_normalized_form() {
        let d = sample();
        let items = &d.tables["items"];
        assert_eq!((items.read, items.write), (Read::Members, Write::Members));
        let names: Vec<_> = items.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["id", "owner_id", "created_at", "updated_at", "day", "done", "due", "list", "meta", "rank", "size", "title", "tz", "who"]);
        let list = items.column("list").unwrap();
        assert_eq!((list.ty, list.required, list.nullable, list.to.as_deref()), (ColType::Ref, true, false, Some("lists")));
        assert!(items.column("done").unwrap().has_default);
        assert!(!items.column("due").unwrap().has_default);
        assert_eq!(items.column("title").unwrap().max_length, Some(10_000));
        assert_eq!(d.tables["lists"].column("name").unwrap().max_length, Some(80));
        assert_eq!(d.tables["notes"].column("body").unwrap().max_length, Some(DEFAULT_MAX_LENGTH));
        assert!(items.column("owner_id").unwrap().nullable && items.column("owner_id").unwrap().system);
        assert!(!items.column("id").unwrap().nullable);
        assert_eq!(items.unique, vec![vec!["list".to_string(), "title".to_string()]]);
        assert_eq!(d.tables["secrets"].read, Read::None);
    }

    #[test]
    fn refuses_what_it_cannot_serve() {
        let bad = |t: &str| parse(format!(r#"{{"tables":{{{t}}}}}"#).as_bytes()).unwrap_err();
        assert!(bad(r#""Items":{"read":"members","write":"members","columns":{}}"#).contains("not allowed"));
        assert!(bad(r#""_x":{"read":"members","write":"members","columns":{}}"#).contains("not allowed"));
        assert!(bad(r#""x":{"read":"owner","write":"members","columns":{}}"#).contains("allowed pair"));
        assert!(bad(r#""x":{"read":"none","write":"admin","columns":{}}"#).contains("allowed pair"));
        assert!(bad(r#""x":{"read":"members","write":"members","viaFunctions":["read"],"columns":{}}"#).contains("not a right"));
        assert!(bad(r#""x":{"read":"public","write":"members","columns":{}}"#).contains("preset"));
        assert!(bad(r#""x":{"read":"members","write":"members","columns":{"owner_id":{"type":"int"}}}"#).contains("not allowed"));
        assert!(bad(r#""x":{"read":"members","write":"members","columns":{"a b":{"type":"int"}}}"#).contains("not allowed"));
        assert!(bad(r#""x":{"read":"members","write":"members","columns":{"a":{"type":"money"}}}"#).contains("unknown"));
        assert!(bad(r#""x":{"read":"members","write":"members","columns":{"a":{"type":"ref","to":"y"}}}"#).contains("names no table"));
        assert!(bad(r#""x":{"read":"members","write":"members","columns":{"a":{"type":"int"}},"unique":[["b"]]}"#).contains("unique"));
        assert!(bad(r#""x":{"read":"members","write":"members","columns":{"a":{"type":"ref","table":"x"}}}"#).contains("names no table"), "a ref names its table with `to`");
        assert!(parse(br#"{"v":2,"tables":{}}"#).unwrap_err().contains("version 2"));
    }

    /// The platform's own example of the normalized form (contract, section 3).
    #[test]
    fn reads_the_platforms_fixture() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../tests/fixtures/declarations/normalized-grocery.json");
        let raw = std::fs::read(path).expect("tests/fixtures/declarations/normalized-grocery.json");
        let d = parse(&raw).unwrap();
        let items = &d.tables["items"];
        assert_eq!((items.read, items.write), (Read::Members, Write::Members));
        let list = items.column("list").unwrap();
        assert_eq!((list.ty, list.to.as_deref(), list.required), (ColType::Ref, Some("lists"), true));
        let done = items.column("done").unwrap();
        assert!(done.has_default && !done.required);
        assert_eq!(d.tables["lists"].column("name").unwrap().max_length, Some(80));
        // Its canonical form is what the platform hashes and serves.
        let v: Value = serde_json::from_slice(&raw).unwrap();
        let c = canonical(&v);
        assert!(matches_hash(c.as_bytes(), &wasm_common::sha256_hex(c.as_bytes())));
        assert_eq!(parse(c.as_bytes()).unwrap().tables.len(), 2);
    }

    #[test]
    fn every_allowed_pair_and_no_other() {
        let reads = [Read::Anyone, Read::Members, Read::Owner, Read::Admin, Read::None, Read::Shared];
        let writes = [Write::Members, Write::Owner, Write::Admin, Write::None, Write::Shared];
        let n = reads.iter().flat_map(|r| writes.iter().map(move |w| allowed(*r, *w))).filter(|x| *x).count();
        assert_eq!(n, 14);
        assert!(allowed(Read::Shared, Write::Shared) && !allowed(Read::Shared, Write::Members) && !allowed(Read::Members, Write::Shared));
        assert!(allowed(Read::Owner, Write::Owner) && !allowed(Read::Owner, Write::Admin));
        assert!(allowed(Read::Admin, Write::Admin) && !allowed(Read::Admin, Write::Owner));
    }

    /// A table shared with chosen people, one that follows it and the people
    /// table Homeroom adds: read like any other, their extra keys left alone.
    #[test]
    fn reads_shared_tables() {
        let d = parse(SHARED.as_bytes()).unwrap();
        for t in ["clubs", "clubs_people", "messages"] {
            assert_eq!((d.tables[t].read, d.tables[t].write), (Read::Shared, Write::Shared), "{t}");
        }
        let people = &d.tables["clubs_people"];
        assert_eq!(people.column("row").unwrap().to.as_deref(), Some("clubs"));
        assert_eq!(people.column("person").unwrap().ty, ColType::User);
        assert_eq!(people.unique, vec![vec!["row".to_string(), "person".to_string()]]);
    }

    #[test]
    fn hash_of_the_canonical_form() {
        let v: Value = serde_json::from_str(r#"{ "b": [1, {"d": true, "c": "x"}], "a": null }"#).unwrap();
        assert_eq!(canonical(&v), r#"{"a":null,"b":[1,{"c":"x","d":true}]}"#);
        let spaced = br#"{ "b": [1, {"d": true, "c": "x"}], "a": null }"#;
        let h = wasm_common::sha256_hex(canonical(&v).as_bytes());
        assert!(!matches_hash(spaced, &h), "the platform sends the canonical bytes themselves");
        assert!(matches_hash(canonical(&v).as_bytes(), &h));
        assert!(!matches_hash(br#"{"a":null,"b":[1]}"#, &h));
        assert!(!matches_hash(b"not json", &h));
    }
}
