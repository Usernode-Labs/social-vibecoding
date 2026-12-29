//! The table service against the real data service and a real Postgres
//! (build contract, sections 4 to 6; B16's line 6 for tables). Skipped
//! unless `TABLES_IT_PG_PORT` names a Postgres with a superuser `postgres`
//! (password `TABLES_IT_PG_PASSWORD`, `check` by default); `tables/test/it.sh`
//! starts Postgres 17 and 18 with the unit suite's settings and runs it on
//! each. `TABLES_IT_DSVC_BIN` names the data service's binary (the
//! workspace's debug build by default).
//!
//! The database is made by hand as section 4 and B3 say the platform makes
//! it: the four roles, the system columns, the presets' grants and policies
//! `TO PUBLIC`, a `ref`'s policy, `_homeroom_zones` and its trigger, `_ops`,
//! and the revokes made as the superuser. Then, through the table service:
//! every allowed preset pair × guest, signed-in, member, the row's owner and
//! admin × list, get, count, create, update and delete; conflicts, refused
//! references, `in_use`, zones; a list with nulls paged in both directions
//! and mixed orders (no row skipped or repeated, never more than the limit);
//! a deep page's plan, which starts from the index; a count past 10,000; a
//! repeated write; `/me`; what a visitor gets instead of people; and the live
//! stream's signals.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_postgres::types::{IsNull, ToSql, Type};
use wasm_common::pass::{now_s, sign, Pass, PassKey, Role, Scope};
use wasm_tables::query::{self, Call, Target};

const DB: &str = "app_tblit_staging_s1_abcdef_w";
const APP: u64 = 77;
const OWNER: i64 = 101;
const MEMBER: i64 = 102;
const ADMIN: i64 = 103;
const SIGNED_IN: i64 = 104;

const WHO: &str = "nullif(current_setting('homeroom.user', true), '')::bigint";
const IS_MEMBER: &str = "current_setting('homeroom.role', true) IN ('member', 'admin')";
const IS_ADMIN: &str = "current_setting('homeroom.role', true) = 'admin'";

const READS: [&str; 5] = ["anyone", "members", "owner", "admin", "none"];
const WRITES: [&str; 4] = ["members", "owner", "admin", "none"];

fn allowed(r: &str, w: &str) -> bool {
    match r {
        "anyone" | "members" => true,
        "owner" => matches!(w, "owner" | "none"),
        "admin" => matches!(w, "admin" | "none"),
        _ => w == "none",
    }
}

fn pairs() -> Vec<(&'static str, &'static str)> {
    READS.iter().flat_map(|r| WRITES.iter().map(move |w| (*r, *w))).filter(|(r, w)| allowed(r, w)).collect()
}

fn read_expr(r: &str) -> Option<String> {
    match r {
        "anyone" => Some("true".into()),
        // A table every member reads, as the schema step writes it (model.js).
        "open" => Some("current_setting('homeroom.role', true) IN ('member', 'admin', 'visitor')".into()),
        "members" => Some(IS_MEMBER.into()),
        "owner" => Some(format!("{IS_MEMBER} AND owner_id = {WHO}")),
        "admin" => Some(IS_ADMIN.into()),
        _ => None,
    }
}

fn write_expr(w: &str) -> Option<String> {
    match w {
        "members" => Some(IS_MEMBER.into()),
        "owner" => Some(format!("{IS_MEMBER} AND owner_id = {WHO}")),
        "admin" => Some(IS_ADMIN.into()),
        _ => None,
    }
}

/// B3: an admin may delete another's row in an owner-write table members read.
fn delete_expr(r: &str, w: &str) -> Option<String> {
    let base = write_expr(w)?;
    Some(if w == "owner" && matches!(r, "anyone" | "members" | "open") { format!("({base}) OR {IS_ADMIN}") } else { base })
}

/// One table as the schema step would make it: system columns, `cols`
/// (SQL), RLS, the preset's policies (`extra_check` added to the write
/// checks: a reference's), grants to `<db>_tbl` column by column, and all
/// rows to `<db>_fn`.
fn table_sql(name: &str, r: &str, w: &str, cols: &[(&str, &str)], extra_check: Option<&str>) -> String {
    let tb = format!("{DB}_tbl");
    let f = format!("{DB}_fn");
    let mut s = format!(
        "CREATE TABLE public.\"{name}\" (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner_id bigint DEFAULT {WHO}, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(){});\n",
        cols.iter().map(|(n, t)| format!(", \"{n}\" {t}")).collect::<String>()
    );
    s += &format!("CREATE TRIGGER \"{name}_touch\" BEFORE UPDATE ON public.\"{name}\" FOR EACH ROW EXECUTE FUNCTION public._homeroom_touch();\n");
    s += &format!("ALTER TABLE public.\"{name}\" ENABLE ROW LEVEL SECURITY;\n");
    let declared: Vec<String> = cols.iter().map(|(n, _)| format!("\"{n}\"")).collect();
    let all = format!("id, owner_id, created_at, updated_at{}", declared.iter().map(|c| format!(", {c}")).collect::<String>());
    if let Some(e) = read_expr(r) {
        s += &format!("CREATE POLICY \"{name}_read\" ON public.\"{name}\" FOR SELECT TO PUBLIC USING ({e});\n");
        s += &format!("GRANT SELECT ({all}) ON public.\"{name}\" TO \"{tb}\";\n");
    }
    if let Some(e) = write_expr(w) {
        let check = match extra_check {
            Some(x) => format!("({e}) AND {x}"),
            None => e.clone(),
        };
        let d = delete_expr(r, w).unwrap();
        s += &format!("CREATE POLICY \"{name}_insert\" ON public.\"{name}\" FOR INSERT TO PUBLIC WITH CHECK ({check});\n");
        s += &format!("CREATE POLICY \"{name}_update\" ON public.\"{name}\" FOR UPDATE TO PUBLIC USING ({e}) WITH CHECK ({check});\n");
        s += &format!("CREATE POLICY \"{name}_delete\" ON public.\"{name}\" FOR DELETE TO PUBLIC USING ({d});\n");
        if !declared.is_empty() {
            let dc = declared.join(", ");
            s += &format!("GRANT INSERT ({dc}), UPDATE ({dc}) ON public.\"{name}\" TO \"{tb}\";\n");
        }
        s += &format!("GRANT DELETE ON public.\"{name}\" TO \"{tb}\";\n");
    }
    s += &format!("GRANT SELECT, INSERT, UPDATE, DELETE ON public.\"{name}\" TO \"{f}\";\n");
    s
}

fn decl_table(r: &str, w: &str, cols: Value, unique: Value) -> Value {
    json!({ "read": r, "write": w, "columns": cols, "unique": unique, "index": [], "onOwnerDeleted": "delete", "private": matches!(r, "owner" | "admin" | "none") })
}

/// A unique rule as the schema step makes it: an index named by its hash.
fn unique_index(table: &str, cols: &[&str]) -> String {
    let owned: Vec<String> = cols.iter().map(|c| c.to_string()).collect();
    let name = wasm_tables::reply::unique_index_name(table, &owned);
    format!("CREATE UNIQUE INDEX \"{name}\" ON public.\"{table}\" ({});\n", cols.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", "))
}

/// The schema and the matching normalized declarations.
fn schema() -> (String, Value) {
    let mut sql = String::new();
    let mut tables = serde_json::Map::new();
    for (r, w) in pairs() {
        let name = format!("p_{r}_{w}");
        sql += &table_sql(&name, r, w, &[("title", "text COLLATE \"und-x-icu\" NOT NULL"), ("n", "bigint")], None);
        tables.insert(name, decl_table(r, w, json!({ "title": { "type": "text", "required": true, "maxLength": 10000 }, "n": { "type": "int", "required": false } }), json!([])));
    }
    // A list and its items: unique names, a required reference with its policy, a zone.
    sql += &table_sql("lists", "members", "members", &[("name", "text COLLATE \"und-x-icu\" NOT NULL")], None);
    sql += &unique_index("lists", &["name"]);
    tables.insert("lists".into(), decl_table("members", "members", json!({ "name": { "type": "text", "required": true, "maxLength": 80 } }), json!([["name"]])));
    let list_ok = "EXISTS (SELECT 1 FROM public.\"lists\" AS p WHERE p.id = \"list\")";
    sql += &table_sql(
        "items",
        "members",
        "members",
        &[
            ("list", "bigint NOT NULL REFERENCES public.\"lists\"(id) ON DELETE CASCADE"),
            ("title", "text COLLATE \"und-x-icu\" NOT NULL"),
            ("tz", "text"),
            ("due", "timestamptz"),
        ],
        Some(list_ok),
    );
    sql += &unique_index("items", &["list", "title"]);
    // The zone's key, named as the schema step names it.
    sql += &format!("ALTER TABLE public.items ADD CONSTRAINT \"{}\" FOREIGN KEY (tz) REFERENCES public._homeroom_zones(name);\n", wasm_tables::reply::zone_key_name("tz"));
    sql += "CREATE TRIGGER items_tz BEFORE INSERT OR UPDATE ON public.items FOR EACH ROW EXECUTE FUNCTION public._homeroom_zone_tz();\n";
    tables.insert(
        "items".into(),
        decl_table(
            "members",
            "members",
            json!({ "list": { "type": "ref", "to": "lists", "required": true, "onDelete": "cascade" }, "title": { "type": "text", "required": true, "maxLength": 10000 }, "tz": { "type": "zone", "required": false }, "due": { "type": "timestamp", "required": false } }),
            json!([["list", "title"]]),
        ),
    );
    // Private notes on a list (cascade), and pins that hold a list (restrict).
    sql += &table_sql("notes", "owner", "owner", &[("list", "bigint REFERENCES public.\"lists\"(id) ON DELETE CASCADE"), ("body", "text")], Some("(\"list\" IS NULL OR EXISTS (SELECT 1 FROM public.\"lists\" AS p WHERE p.id = \"list\"))"));
    tables.insert("notes".into(), decl_table("owner", "owner", json!({ "list": { "type": "ref", "to": "lists", "required": false, "onDelete": "cascade" }, "body": { "type": "text", "required": false } }), json!([])));
    sql += &table_sql("pins", "members", "members", &[("list", "bigint NOT NULL REFERENCES public.\"lists\"(id) ON DELETE RESTRICT")], Some(list_ok));
    tables.insert("pins".into(), decl_table("members", "members", json!({ "list": { "type": "ref", "to": "lists", "required": true, "onDelete": "restrict" } }), json!([])));
    // A vault only admins read, and members' references to it.
    sql += &table_sql("vault", "admin", "admin", &[("word", "text")], None);
    tables.insert("vault".into(), decl_table("admin", "admin", json!({ "word": { "type": "text", "required": false } }), json!([])));
    sql += &table_sql("vault_refs", "members", "members", &[("v", "bigint REFERENCES public.\"vault\"(id) ON DELETE SET NULL")], Some("(\"v\" IS NULL OR EXISTS (SELECT 1 FROM public.\"vault\" AS p WHERE p.id = \"v\"))"));
    tables.insert("vault_refs".into(), decl_table("members", "members", json!({ "v": { "type": "ref", "to": "vault", "required": false, "onDelete": "setNull" } }), json!([])));
    // Lists to page: a nullable number and a text, and a big one with its index.
    sql += &table_sql("ranked", "anyone", "members", &[("rank", "double precision"), ("title", "text COLLATE \"und-x-icu\" NOT NULL")], None);
    tables.insert("ranked".into(), decl_table("anyone", "members", json!({ "rank": { "type": "number", "required": false }, "title": { "type": "text", "required": true, "maxLength": 10000 } }), json!([])));
    sql += &table_sql("big", "anyone", "members", &[("rank", "double precision")], None);
    sql += "CREATE INDEX big_rank_id ON public.big (rank, id);\n";
    tables.insert("big".into(), decl_table("anyone", "members", json!({ "rank": { "type": "number", "required": false } }), json!([])));
    // Open to visitors, with people in it besides who added each row.
    sql += &table_sql("games", "open", "owner", &[("title", "text COLLATE \"und-x-icu\" NOT NULL"), ("host", "bigint")], None);
    tables.insert("games".into(), decl_table("members", "owner", json!({ "title": { "type": "text", "required": true, "maxLength": 10000 }, "host": { "type": "user", "required": false } }), json!([])));
    // As the platform normalizes: every text column says its sort.
    for t in tables.values_mut() {
        for c in t["columns"].as_object_mut().unwrap().values_mut() {
            if c["type"] == "text" {
                c["sort"] = json!("standard");
            }
        }
    }
    tables.get_mut("vault_refs").unwrap()["private"] = json!(true);
    (sql, json!({ "v": 1, "tables": tables, "functions": {}, "drop": { "tables": [], "columns": {} } }))
}

/// A parameter sent as text, as the data service sends them.
#[derive(Debug)]
struct Text(Option<String>);
impl ToSql for Text {
    fn to_sql(&self, _: &Type, out: &mut bytes::BytesMut) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        match &self.0 {
            None => Ok(IsNull::Yes),
            Some(s) => {
                out.extend_from_slice(s.as_bytes());
                Ok(IsNull::No)
            }
        }
    }
    fn accepts(_: &Type) -> bool {
        true
    }
    fn encode_format(&self, _: &Type) -> tokio_postgres::types::Format {
        tokio_postgres::types::Format::Text
    }
    tokio_postgres::types::to_sql_checked!();
}

struct Env {
    http: reqwest::Client,
    base: String,
    pk8: Vec<u8>,
    decl: String,
    su: tokio_postgres::Client,
    ops: std::sync::atomic::AtomicU64,
    /// Whether the app is shared with who is outside the project.
    shared: std::sync::atomic::AtomicBool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Who {
    Guest,
    SignedIn,
    Member,
    Owner,
    /// Added a row, then left the project.
    Former,
    Admin,
}

impl Who {
    fn user(self) -> Option<i64> {
        match self {
            Who::Guest => None,
            Who::SignedIn => Some(SIGNED_IN),
            Who::Member => Some(MEMBER),
            Who::Owner | Who::Former => Some(OWNER),
            Who::Admin => Some(ADMIN),
        }
    }
    fn role(self) -> Role {
        match self {
            Who::Guest => Role::Guest,
            Who::SignedIn | Who::Former => Role::SignedIn,
            Who::Member | Who::Owner => Role::Member,
            Who::Admin => Role::Admin,
        }
    }
}

const ALL_WHO: [Who; 6] = [Who::Guest, Who::SignedIn, Who::Member, Who::Owner, Who::Former, Who::Admin];

struct Answer {
    status: u16,
    body: Value,
}

impl Env {
    fn pass(&self, who: Who, scope: Scope) -> String {
        let p = Pass {
            v: 1,
            app: APP,
            ses: 0,
            db: DB.into(),
            user: who.user(),
            username: who.user().map(|u| format!("user{u}")),
            role: Some(who.role()),
            visitor: scope == Scope::Tables && matches!(who.role(), Role::Guest | Role::SignedIn) && self.shared.load(std::sync::atomic::Ordering::Relaxed),
            decl: (scope == Scope::Tables).then(|| self.decl.clone()),
            scope,
            exp: now_s() + if scope == Scope::Watch { 1800 } else { 60 },
            ..Default::default()
        };
        sign(&self.pk8, &p).unwrap()
    }

    fn op(&self) -> String {
        format!("op{}x{}", now_s(), self.ops.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
    }

    async fn call(&self, who: Who, method: &str, path: &str, body: Option<Value>) -> Answer {
        self.call_op(who, method, path, body, None).await
    }

    async fn call_op(&self, who: Who, method: &str, path: &str, body: Option<Value>, op: Option<String>) -> Answer {
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
        let mut req = self.http.request(m.clone(), format!("{}{path}", self.base)).header("x-usernode-pass", self.pass(who, Scope::Tables));
        if m != reqwest::Method::GET {
            req = req.header("x-usernode-op", op.unwrap_or_else(|| self.op()));
        }
        if let Some(b) = body {
            req = req.header("content-type", "application/json").body(b.to_string());
        }
        let res = req.send().await.unwrap();
        let status = res.status().as_u16();
        let text = res.text().await.unwrap();
        Answer { status, body: serde_json::from_str(&text).unwrap_or(Value::String(text)) }
    }

    async fn su_exec(&self, sql: &str) {
        self.su.batch_execute(sql).await.unwrap_or_else(|e| panic!("{sql}: {e:?}"));
    }

    async fn su_id(&self, sql: &str) -> i64 {
        self.su.query_one(sql, &[]).await.unwrap_or_else(|e| panic!("{sql}: {e:?}")).get::<_, i64>(0)
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

async fn wait_port(port: u16) {
    let t0 = Instant::now();
    while tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err() {
        assert!(t0.elapsed() < Duration::from_secs(20), "nothing listens on {port}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The platform's declarations path, standing in: the declarations by their hash.
async fn platform(decl_hash: String, body: String) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let body = Arc::new(body);
    tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else { continue };
            let (h, b) = (decl_hash.clone(), body.clone());
            tokio::spawn(async move {
                let svc = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                    let (h, b) = (h.clone(), b.clone());
                    async move {
                        let ok = req.uri().path() == format!("/internal/declarations/{h}");
                        let res = hyper::Response::builder()
                            .status(if ok { 200 } else { 404 })
                            .body(http_body_util::Full::new(bytes::Bytes::from(if ok { b.to_string() } else { String::new() })))
                            .unwrap();
                        Ok::<_, std::convert::Infallible>(res)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(sock), svc).await;
            });
        }
    });
    format!("http://{addr}")
}

async fn setup() -> Option<(Env, tokio::process::Child)> {
    let Ok(pg_port) = std::env::var("TABLES_IT_PG_PORT") else {
        eprintln!("skipped: TABLES_IT_PG_PORT is not set (tables/test/it.sh runs this on Postgres 17 and 18)");
        return None;
    };
    let password = std::env::var("TABLES_IT_PG_PASSWORD").unwrap_or_else(|_| "check".into());
    let conn = |db: &str| format!("host=127.0.0.1 port={pg_port} user=postgres password={password} dbname={db}");
    let (root, c) = tokio_postgres::connect(&conn("postgres"), tokio_postgres::NoTls).await.expect("the test Postgres");
    tokio::spawn(c);
    let secret = wasm_common::sha256_hex(format!("tables-it-{}", now_s()).as_bytes());
    let (pk8, public) = wasm_common::pass::generate().unwrap();
    use base64::Engine as _;
    let pubkey = base64::engine::general_purpose::STANDARD.encode(&public);

    let (o, f, tb, w, mig) = (format!("{DB}_owner"), format!("{DB}_fn"), format!("{DB}_tbl"), format!("{DB}_wasm"), format!("{DB}_mig"));
    // One statement at a time: DROP and CREATE DATABASE refuse a transaction.
    for st in [
        format!("DROP DATABASE IF EXISTS \"{DB}\" WITH (FORCE)"),
        format!("DROP ROLE IF EXISTS \"{w}\""),
        format!("DROP ROLE IF EXISTS \"{tb}\""),
        format!("DROP ROLE IF EXISTS \"{mig}\""),
        format!("DROP ROLE IF EXISTS \"{f}\""),
        format!("DROP ROLE IF EXISTS \"{o}\""),
        format!("CREATE ROLE \"{o}\" NOLOGIN"),
        format!("CREATE ROLE \"{f}\" NOLOGIN BYPASSRLS"),
        format!("CREATE ROLE \"{tb}\" NOLOGIN"),
        // The migrations' role (contract section 4): only its revokes matter here.
        format!("CREATE ROLE \"{mig}\" NOLOGIN BYPASSRLS"),
        format!("CREATE ROLE \"{w}\" LOGIN NOINHERIT PASSWORD '{}'", wasm_common::db_password(&secret, DB)),
        format!("GRANT \"{f}\" TO \"{w}\" WITH INHERIT FALSE, SET TRUE"),
        format!("GRANT \"{tb}\" TO \"{w}\" WITH INHERIT FALSE, SET TRUE"),
        format!("GRANT \"{mig}\" TO \"{w}\" WITH INHERIT FALSE, SET TRUE"),
        format!("CREATE DATABASE \"{DB}\" OWNER \"{o}\" TEMPLATE template0 ENCODING 'UTF8'"),
    ] {
        root.simple_query(&st).await.unwrap_or_else(|e| panic!("{st}: {e:?}"));
    }
    let (su, c) = tokio_postgres::connect(&conn(DB), tokio_postgres::NoTls).await.unwrap();
    tokio::spawn(c);
    let (schema_sql, decls) = schema();
    su.batch_execute(&format!(
        "REVOKE TEMPORARY ON DATABASE \"{DB}\" FROM PUBLIC;
         GRANT USAGE ON SCHEMA public TO \"{f}\", \"{tb}\", \"{mig}\";
         SET ROLE \"{o}\";
         CREATE FUNCTION public._homeroom_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
         CREATE TABLE public._homeroom_zones (name text PRIMARY KEY, canonical text NOT NULL);
         INSERT INTO public._homeroom_zones VALUES ('UTC', 'UTC'), ('Europe/Paris', 'Europe/Paris'), ('Asia/Kolkata', 'Asia/Kolkata'),
           ('Asia/Calcutta', 'Asia/Kolkata'), ('America/New_York', 'America/New_York'), ('US/Eastern', 'America/New_York');
         GRANT SELECT ON public._homeroom_zones TO \"{f}\", \"{tb}\";
         CREATE FUNCTION public._homeroom_zone_tz() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN NEW.tz := coalesce((SELECT z.canonical FROM public._homeroom_zones z WHERE z.name = NEW.tz), NEW.tz); RETURN NEW; END $$;
         CREATE TABLE public._ops (op text, seq int, user_id bigint, stmt text, reply text, at timestamptz DEFAULT now(), PRIMARY KEY (op, seq));
         COMMENT ON TABLE public._ops IS 'staging:private';
         GRANT SELECT, INSERT, UPDATE, DELETE ON public._ops TO \"{f}\";
         CREATE TABLE public._homeroom_schema (kind text NOT NULL, decl text, seq int, stmt text, at timestamptz NOT NULL DEFAULT now());
         GRANT SELECT, INSERT ON public._homeroom_schema TO \"{mig}\";
         {schema_sql}
         RESET ROLE;
         REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean), pg_catalog.setseed(double precision) FROM PUBLIC;
         REVOKE UPDATE ON pg_catalog.pg_settings FROM PUBLIC;
         DO $$ DECLARE r record; BEGIN
           FOR r IN SELECT oid::regprocedure AS f FROM pg_catalog.pg_proc
                     WHERE pronamespace = 'pg_catalog'::regnamespace
                       AND (proname IN ('pg_advisory_lock', 'pg_advisory_lock_shared', 'pg_try_advisory_lock', 'pg_try_advisory_lock_shared',
                                        'pg_advisory_unlock', 'pg_advisory_unlock_shared', 'pg_advisory_unlock_all', 'loread', 'lowrite')
                            OR proname LIKE 'lo\\_%')
           LOOP EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', r.f); END LOOP;
         END $$;"
    ))
    .await
    .unwrap_or_else(|e| panic!("making the database: {e:?}"));

    // The data service, as built in this workspace.
    let bin = std::env::var("TABLES_IT_DSVC_BIN").unwrap_or_else(|_| format!("{}/../target/debug/wasm-data", env!("CARGO_MANIFEST_DIR")));
    let (dport, wport) = (free_port(), free_port());
    let log = std::fs::File::create(format!("{}/../target/tables-it-dsvc-{pg_port}.log", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let child = tokio::process::Command::new(&bin)
        .env("PORT", dport.to_string())
        .env("DSVC_WATCH_PORT", wport.to_string())
        .env("WASM_PASS_PUBKEY", &pubkey)
        .env("WASM_DB_SECRET", &secret)
        .env("WASM_PG_HOST", "127.0.0.1")
        .env("WASM_PG_PORT", &pg_port)
        .stdout(Stdio::null())
        .stderr(log)
        .kill_on_drop(true)
        .spawn()
        .unwrap_or_else(|e| panic!("starting the data service {bin}: {e}"));
    wait_port(dport).await;
    wait_port(wport).await;

    let canonical = wasm_tables::decl::canonical(&decls);
    let hash = wasm_common::sha256_hex(canonical.as_bytes());
    let platform_url = platform(hash.clone(), canonical).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let cfg = wasm_tables::Config {
        pass_key: PassKey::from_base64(&pubkey).unwrap(),
        dsvc_urls: vec![format!("127.0.0.1:{dport}")],
        watch_port: wport,
        platform_url,
        platform_token: None,
        live: wasm_tables::live::Config::default(),
    };
    tokio::spawn(wasm_tables::serve(cfg, listener));
    let env = Env { http: reqwest::Client::new(), base, pk8, decl: hash, su, ops: Default::default(), shared: Default::default() };
    Some((env, child))
}

fn visible(r: &str, who: Who, row_owner: i64) -> bool {
    match r {
        "anyone" => true,
        "members" => matches!(who, Who::Member | Who::Owner | Who::Admin),
        "owner" => who != Who::Former && who.user() == Some(row_owner),
        "admin" => who == Who::Admin,
        _ => false,
    }
}

/// The status a write's preset rule gives before any row: None if it passes.
fn pre_write(w: &str, who: Who) -> Option<(u16, &'static str)> {
    match (w, who) {
        ("none", _) => Some((403, "forbidden")),
        ("admin", Who::Admin) => None,
        ("admin", _) => Some((403, "forbidden")),
        (_, Who::Guest) => Some((401, "account_required")),
        (_, Who::SignedIn | Who::Former) => Some((403, "join_required")),
        _ => None,
    }
}

fn may_change(w: &str, who: Who, row_owner: i64) -> bool {
    match w {
        "members" | "admin" => true,
        "owner" => who.user() == Some(row_owner),
        _ => false,
    }
}

fn may_delete(r: &str, w: &str, who: Who, row_owner: i64) -> bool {
    may_change(w, who, row_owner) || (w == "owner" && who == Who::Admin && matches!(r, "anyone" | "members"))
}

fn expect(a: &Answer, status: u16, code: Option<&str>, what: &str) {
    assert_eq!(a.status, status, "{what}: {}", a.body);
    if let Some(c) = code {
        assert_eq!(a.body["error"]["code"], c, "{what}: {}", a.body);
    }
}

async fn presets(env: &Env) {
    let mut n = 0;
    for (r, w) in pairs() {
        let t = format!("p_{r}_{w}");
        let r1 = env.su_id(&format!("INSERT INTO public.\"{t}\" (owner_id, title) VALUES ({OWNER}, 'owner row') RETURNING id")).await;
        env.su_id(&format!("INSERT INTO public.\"{t}\" (owner_id, title) VALUES ({MEMBER}, 'member row') RETURNING id")).await;
        for who in ALL_WHO {
            let what = |op: &str| format!("{t} {op} as {who:?}");
            let seen = [OWNER, MEMBER].iter().filter(|o| visible(r, who, **o)).count();
            // list, count, get
            let a = env.call(who, "GET", &format!("/_homeroom/v1/t/{t}"), None).await;
            if r == "none" {
                expect(&a, 403, Some("forbidden"), &what("list"));
            } else {
                expect(&a, 200, None, &what("list"));
                assert_eq!(a.body["rows"].as_array().unwrap().len(), seen, "{}: {}", what("list"), a.body);
                assert_eq!(a.body["next"], Value::Null);
            }
            let a = env.call(who, "GET", &format!("/_homeroom/v1/t/{t}/count"), None).await;
            if r == "none" {
                expect(&a, 403, Some("forbidden"), &what("count"));
            } else {
                assert_eq!((a.status, a.body["count"].as_u64()), (200, Some(seen as u64)), "{}: {}", what("count"), a.body);
            }
            let a = env.call(who, "GET", &format!("/_homeroom/v1/t/{t}/{r1}"), None).await;
            match (r, visible(r, who, OWNER)) {
                ("none", _) => expect(&a, 403, Some("forbidden"), &what("get")),
                (_, true) => {
                    expect(&a, 200, None, &what("get"));
                    assert_eq!((a.body["id"].as_i64(), a.body["title"].as_str()), (Some(r1), Some("owner row")));
                    let visitor = matches!(who, Who::Guest | Who::SignedIn | Who::Former);
                    assert_eq!(a.body["owner_id"].as_i64() == Some(OWNER), !visitor, "{}: {}", what("get"), a.body);
                    assert!(a.body["created_at"].as_str().unwrap().ends_with('Z'));
                }
                (_, false) => expect(&a, 404, Some("not_found"), &what("get")),
            }
            // create
            let a = env.call(who, "POST", &format!("/_homeroom/v1/t/{t}"), Some(json!({ "title": "new", "n": 5 }))).await;
            match pre_write(w, who) {
                Some((s, c)) => expect(&a, s, Some(c), &what("create")),
                None => {
                    expect(&a, 201, None, &what("create"));
                    assert_eq!((a.body["owner_id"].as_i64(), a.body["n"].as_i64()), (who.user(), Some(5)), "owner_id is the asker's");
                    env.su_exec(&format!("DELETE FROM public.\"{t}\" WHERE id = {}", a.body["id"])).await;
                }
            }
            // update the owner's row
            let a = env.call(who, "PATCH", &format!("/_homeroom/v1/t/{t}/{r1}"), Some(json!({ "n": 9 }))).await;
            match pre_write(w, who) {
                Some((s, c)) => expect(&a, s, Some(c), &what("update")),
                None if may_change(w, who, OWNER) => {
                    expect(&a, 200, None, &what("update"));
                    assert_eq!(a.body["n"], 9);
                }
                None if visible(r, who, OWNER) => expect(&a, 403, Some("forbidden"), &what("update")),
                None => expect(&a, 404, Some("not_found"), &what("update")),
            }
            // delete a fresh row of the owner's
            let d = env.su_id(&format!("INSERT INTO public.\"{t}\" (owner_id, title) VALUES ({OWNER}, 'to delete') RETURNING id")).await;
            let a = env.call(who, "DELETE", &format!("/_homeroom/v1/t/{t}/{d}"), None).await;
            match pre_write(w, who) {
                Some((s, c)) => expect(&a, s, Some(c), &what("delete")),
                None if may_delete(r, w, who, OWNER) => {
                    expect(&a, 200, None, &what("delete"));
                    assert_eq!(a.body, json!({ "id": d }));
                }
                None if visible(r, who, OWNER) => expect(&a, 403, Some("forbidden"), &what("delete")),
                None => expect(&a, 404, Some("not_found"), &what("delete")),
            }
            env.su_exec(&format!("DELETE FROM public.\"{t}\" WHERE id = {d}")).await;
            n += 6;
        }
        // mine=1 keeps the asker's own rows, of those they may read.
        let a = env.call(Who::Owner, "GET", &format!("/_homeroom/v1/t/{t}?mine=1"), None).await;
        if r != "none" {
            let want = usize::from(visible(r, Who::Owner, OWNER));
            assert_eq!(a.body["rows"].as_array().unwrap().len(), want, "{t} mine=1: {}", a.body);
        }
    }
    eprintln!("  presets: {} pairs, {n} calls", pairs().len());
}

async fn rules(env: &Env) {
    let path = "/_homeroom/v1/t";
    // A body naming owner_id, an unknown column, another table's column.
    let a = env.call(Who::Member, "POST", &format!("{path}/lists"), Some(json!({ "name": "x", "owner_id": 1 }))).await;
    expect(&a, 400, Some("bad_request"), "owner_id in a body");
    assert_eq!(a.body["error"]["field"], "owner_id");
    expect(&env.call(Who::Member, "POST", &format!("{path}/lists"), Some(json!({ "nam": "x" }))).await, 400, Some("bad_request"), "a typo");
    expect(&env.call(Who::Member, "GET", &format!("{path}/items?where=lists.name.eq.x"), None).await, 400, Some("bad_request"), "another table's column");
    expect(&env.call(Who::Member, "GET", &format!("{path}/_ops"), None).await, 404, Some("not_found"), "a platform table");
    expect(&env.call(Who::Member, "GET", &format!("{path}/nope"), None).await, 404, Some("not_found"), "no such table");
    let big = json!({ "name": "x".repeat(300 << 10) });
    expect(&env.call(Who::Member, "POST", &format!("{path}/lists"), Some(big)).await, 413, Some("too_large"), "a body past 256 KiB");

    // A unique rule: 409 naming its columns, never the values.
    let l = env.call(Who::Owner, "POST", &format!("{path}/lists"), Some(json!({ "name": "Groceries" }))).await;
    expect(&l, 201, None, "a list");
    let list = l.body["id"].as_i64().unwrap();
    let a = env.call(Who::Member, "POST", &format!("{path}/lists"), Some(json!({ "name": "Groceries" }))).await;
    expect(&a, 409, Some("conflict"), "a duplicate name");
    assert_eq!(a.body["error"]["columns"], json!(["name"]));
    assert!(!a.body.to_string().contains("Groceries"), "{}", a.body);
    let a = env.call(Who::Member, "POST", &format!("{path}/items"), Some(json!([{ "list": list, "title": "Milk" }, { "list": list, "title": "Eggs", "tz": "Asia/Calcutta" }]))).await;
    expect(&a, 201, None, "two items");
    assert_eq!(a.body["rows"].as_array().unwrap().len(), 2);
    assert_eq!(a.body["rows"][1]["tz"], "Asia/Kolkata", "an old zone name is stored as its canonical one");
    let a = env.call(Who::Member, "POST", &format!("{path}/items"), Some(json!({ "list": list, "title": "Milk" }))).await;
    expect(&a, 409, Some("conflict"), "a duplicate item");
    assert_eq!(a.body["error"]["columns"], json!(["list", "title"]));
    // Zones: a filter by an old name finds the canonical one; an unknown name is refused.
    let a = env.call(Who::Member, "GET", &format!("{path}/items?where=tz.eq.Asia/Calcutta"), None).await;
    assert_eq!(a.body["rows"].as_array().unwrap().len(), 1, "{}", a.body);
    let a = env.call(Who::Member, "POST", &format!("{path}/items"), Some(json!({ "list": list, "title": "Tea", "tz": "Mars/Olympus" }))).await;
    expect(&a, 400, Some("bad_request"), "an unknown zone");
    assert_eq!(a.body["error"]["field"], "tz");
    // A reference to a row one cannot read reads as one that does not exist.
    let hidden = env.su_id("INSERT INTO public.vault (owner_id, word) VALUES (103, 'secret') RETURNING id").await;
    let a1 = env.call(Who::Member, "POST", &format!("{path}/vault_refs"), Some(json!({ "v": hidden }))).await;
    let a2 = env.call(Who::Member, "POST", &format!("{path}/vault_refs"), Some(json!({ "v": hidden + 1000 }))).await;
    expect(&a1, 400, Some("bad_request"), "a reference to a hidden row");
    assert_eq!(a1.body, a2.body, "the hidden row and a missing one read the same");
    assert_eq!(a1.body["error"]["field"], "v");
    let a = env.call(Who::Admin, "POST", &format!("{path}/vault_refs"), Some(json!({ "v": hidden }))).await;
    expect(&a, 201, None, "an admin may refer to it");
    // Deleting a list: a pin holds it (restrict), 409 with nothing named; without
    // it, the private notes on it go too (cascade), as declared.
    let note = env.call(Who::Member, "POST", &format!("{path}/notes"), Some(json!({ "list": list, "body": "my private words" }))).await;
    expect(&note, 201, None, "a private note");
    let pin = env.call(Who::Member, "POST", &format!("{path}/pins"), Some(json!({ "list": list }))).await;
    expect(&pin, 201, None, "a pin");
    let a = env.call(Who::Owner, "DELETE", &format!("{path}/lists/{list}"), None).await;
    expect(&a, 409, Some("in_use"), "a list held by a pin");
    let s = a.body.to_string();
    assert!(!s.contains("pins") && !s.contains("private") && !s.contains(&list.to_string()), "{s}");
    expect(&env.call(Who::Member, "DELETE", &format!("{path}/pins/{}", pin.body["id"]), None).await, 200, None, "the pin goes");
    expect(&env.call(Who::Owner, "DELETE", &format!("{path}/lists/{list}"), None).await, 200, None, "then the list");
    let left = env.su_id(&format!("SELECT count(*) FROM public.notes WHERE id = {}", note.body["id"])).await;
    assert_eq!(left, 0, "the member's private note went with the list (cascade)");

    // A write sent twice with one operation id: one row, the same answer.
    let op = env.op();
    let a = env.call_op(Who::Member, "POST", &format!("{path}/lists"), Some(json!({ "name": "Once" })), Some(op.clone())).await;
    let b = env.call_op(Who::Member, "POST", &format!("{path}/lists"), Some(json!({ "name": "Once" })), Some(op.clone())).await;
    expect(&a, 201, None, "the first");
    assert_eq!((b.status, &b.body), (201, &a.body), "the repeat gets the first answer");
    // ...and sent at once, twice, on a table with a unique rule.
    let op = env.op();
    let lists = format!("{path}/lists");
    let (x, y) = tokio::join!(
        env.call_op(Who::Member, "POST", &lists, Some(json!({ "name": "Racing" })), Some(op.clone())),
        env.call_op(Who::Member, "POST", &lists, Some(json!({ "name": "Racing" })), Some(op.clone()))
    );
    assert_eq!((x.status, y.status, &x.body), (201, 201, &y.body), "one row, one answer: {} {}", x.body, y.body);
    // Another person's repeat of the same operation id is another operation.
    let c = env.call_op(Who::Owner, "POST", &format!("{path}/lists"), Some(json!({ "name": "Once" })), Some(env.op())).await;
    expect(&c, 409, Some("conflict"), "a new operation conflicts");

    // /me from the pass only.
    for who in ALL_WHO {
        let res = env.http.get(format!("{}/_homeroom/v1/me", env.base)).header("x-usernode-pass", env.pass(who, Scope::Tables)).send().await.unwrap();
        let v: Value = serde_json::from_str(&res.text().await.unwrap()).unwrap();
        match who.user() {
            None => assert_eq!(v, Value::Null),
            Some(u) => assert_eq!(v, json!({ "id": u, "username": format!("user{u}"), "role": who.role().name() })),
        }
    }
    // A watch pass is not a tables pass, nor the other way round.
    let res = env.http.get(format!("{}/_homeroom/v1/t/lists", env.base)).header("x-usernode-pass", env.pass(Who::Member, Scope::Watch)).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 502);
    let res = env.http.get(format!("{}/_homeroom/v1/live", env.base)).header("x-usernode-pass", env.pass(Who::Member, Scope::Tables)).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 502);
}

/// `ORDER BY` as the table service writes it, for Postgres to give the truth.
fn order_by(order: &str) -> String {
    let mut parts = vec![];
    let mut last_desc = false;
    for p in order.split(',') {
        let (desc, name) = p.strip_prefix('-').map(|n| (true, n)).unwrap_or((false, p));
        parts.push(format!("\"{name}\"{}", if desc { " DESC" } else { "" }));
        last_desc = desc;
    }
    parts.push(format!("\"id\"{}", if last_desc { " DESC" } else { "" }));
    parts.join(", ")
}

async fn paging(env: &Env) {
    let mut values = vec![];
    for i in 0..61 {
        let rank = if i % 3 == 0 { "NULL".to_string() } else { format!("{}", (i * 7) % 5) };
        let title = ["b", "a", "C", "a", "é", "B"][i % 6];
        values.push(format!("({OWNER}, {rank}, '{title}')"));
    }
    env.su_exec(&format!("INSERT INTO public.ranked (owner_id, rank, title) VALUES {}", values.join(", "))).await;
    for order in ["rank", "-rank", "-rank,title", "rank,-title", "title,rank", "title,-rank", "-title,-rank", "-id", "title"] {
        let truth: Vec<i64> = env.su.query(&format!("SELECT id FROM public.ranked ORDER BY {}", order_by(order)), &[]).await.unwrap().iter().map(|r| r.get(0)).collect();
        for limit in [1, 5, 7, 200] {
            let mut got = vec![];
            let mut cursor: Option<String> = None;
            let mut pages = 0;
            loop {
                let c = cursor.as_ref().map(|c| format!("&cursor={c}")).unwrap_or_default();
                let a = env.call(Who::Guest, "GET", &format!("/_homeroom/v1/t/ranked?order={order}&limit={limit}{c}"), None).await;
                expect(&a, 200, None, &format!("{order} page {pages}"));
                let rows = a.body["rows"].as_array().unwrap();
                assert!(rows.len() <= limit, "{order}: {} rows, limit {limit}", rows.len());
                got.extend(rows.iter().map(|r| r["id"].as_i64().unwrap()));
                pages += 1;
                match a.body["next"].as_str() {
                    Some(n) => cursor = Some(n.to_string()),
                    None => break,
                }
                assert!(pages < 100, "{order}: no end");
            }
            let unique: HashSet<_> = got.iter().collect();
            assert_eq!(unique.len(), got.len(), "{order} limit {limit}: a row repeated");
            assert_eq!(got, truth, "{order} limit {limit}: a row skipped or out of order");
        }
    }
    // Timestamps keep their microseconds through the cursor.
    let l = env.su_id(&format!("INSERT INTO public.lists (owner_id, name) VALUES ({OWNER}, 'times') RETURNING id")).await;
    env.su_exec(&format!(
        "INSERT INTO public.items (owner_id, list, title, due) SELECT {OWNER}, {l}, 't' || g, CASE WHEN g % 4 = 0 THEN NULL ELSE timestamptz '2026-12-09 10:00:00.123' + (g % 3) * interval '1 microsecond' END FROM generate_series(1, 30) g"
    ))
    .await;
    for order in ["due", "-due", "-due,title"] {
        let truth: Vec<i64> = env.su.query(&format!("SELECT id FROM public.items WHERE list = {l} ORDER BY {}", order_by(order)), &[]).await.unwrap().iter().map(|r| r.get(0)).collect();
        let mut got = vec![];
        let mut cursor: Option<String> = None;
        loop {
            let c = cursor.as_ref().map(|c| format!("&cursor={c}")).unwrap_or_default();
            let a = env.call(Who::Member, "GET", &format!("/_homeroom/v1/t/items?where=list.eq.{l}&order={order}&limit=4{c}"), None).await;
            expect(&a, 200, None, order);
            got.extend(a.body["rows"].as_array().unwrap().iter().map(|r| r["id"].as_i64().unwrap()));
            match a.body["next"].as_str() {
                Some(n) => cursor = Some(n.to_string()),
                None => break,
            }
        }
        assert_eq!(got, truth, "{order}: microseconds apart");
    }
    // Each title is valid under the declared limit; two 10k Unicode sort
    // values can exceed a proxy request line even without the base64 overhead.
    let long_list = env.su.query_one("INSERT INTO public.lists (name) VALUES ('long keys') RETURNING id", &[]).await.unwrap().get::<_, i64>(0);
    let root = format!("/_homeroom/v1/t/items?where=list.eq.{long_list}&order=title&select=id&limit=1");
    env.su_exec(&format!("INSERT INTO public.items (list,title) VALUES ({long_list}, repeat('界',9000)), ({long_list},repeat('界',9001))")).await;
    let first = env.call(Who::Member, "GET", &root, None).await;
    expect(&first, 200, None, "large key page");
    let cursor = first.body["next"].as_str().unwrap();
    assert!(cursor.len() <= 2048);
    let second = env.call(Who::Member, "GET", &format!("{root}&cursor={cursor}"), None).await;
    expect(&second, 200, None, "large key continuation");
    assert_ne!(first.body["rows"][0]["id"], second.body["rows"][0]["id"]);
    assert!(second.body["next"].is_null());
    eprintln!("  paging: nulls both ways, mixed orders, microseconds and large keys");
}

/// The plan of a deep page, run as `<db>_tbl` under the policies: it must
/// start from the index, not read and throw away the rows before the cursor.
async fn deep_page(env: &Env) {
    env.su_exec(&format!(
        "INSERT INTO public.big (owner_id, rank) SELECT {OWNER}, CASE WHEN g % 10 = 0 THEN NULL ELSE (g % 997)::double precision END FROM generate_series(1, 200000) g; ANALYZE public.big;"
    ))
    .await;
    let decls = wasm_tables::decl::parse(wasm_tables::decl::canonical(&schema().1).as_bytes()).unwrap();
    let t = &decls.tables["big"];
    let mid = env.su_id("SELECT id FROM public.big WHERE rank = 500 ORDER BY id LIMIT 1 OFFSET 50").await;
    let null_id = env.su_id("SELECT id FROM public.big WHERE rank IS NULL ORDER BY id LIMIT 1 OFFSET 9000").await;
    for (order, value, id) in [("-rank", json!(500.0), mid), ("rank", json!(500.0), mid), ("-rank", Value::Null, null_id), ("rank", Value::Null, null_id)] {
        let parsed = match query::parse(&hyper::Method::GET, t, &Target::Table, &format!("order={order}"), b"").unwrap() {
            Call::List { q } => q,
            _ => unreachable!(),
        };
        let cursor = query::encode_cursor("big", &parsed.order, std::slice::from_ref(&value), id);
        let q = match query::parse(&hyper::Method::GET, t, &Target::Table, &format!("order={order}&limit=50&cursor={cursor}"), b"").unwrap() {
            Call::List { q } => q,
            _ => unreachable!(),
        };
        let st = wasm_tables::sql::list(t, &q, Some(OWNER));
        for mode in ["auto", "force_generic_plan"] {
            let tx = format!(
                "BEGIN READ ONLY; SET LOCAL ROLE \"{DB}_tbl\"; SET LOCAL homeroom.\"user\" = '{OWNER}'; SET LOCAL homeroom.role = 'member'; SET LOCAL plan_cache_mode = {mode};"
            );
            env.su_exec(&tx).await;
            let params: Vec<Text> = st.params.iter().map(|p| Text(p.clone())).collect();
            let refs: Vec<&(dyn ToSql + Sync)> = params.iter().map(|p| p as &(dyn ToSql + Sync)).collect();
            let plan = env.su.prepare(&format!("EXPLAIN (ANALYZE) {}", st.sql)).await.unwrap();
            let rows = env.su.query(&plan, &refs).await.unwrap_or_else(|e| panic!("{}: {e:?}", st.sql));
            env.su_exec("ROLLBACK").await;
            let text: String = rows.iter().map(|r| r.get::<_, String>(0)).collect::<Vec<_>>().join("\n");
            assert!(text.contains("big_rank_id"), "{order} after {value} ({mode}): no index scan:\n{text}");
            assert!(!text.contains("Seq Scan"), "{order} after {value} ({mode}): a sequential scan:\n{text}");
            let (read, removed) = plan_rows(&text);
            assert!(read >= 50, "{order} after {value} ({mode}): the plan's rows were not read:\n{text}");
            assert!(removed <= 200 && read <= 400, "{order} after {value} ({mode}): {read} rows read, {removed} thrown away:\n{text}");
        }
        // And the table service answers the same page.
        let a = env.call(Who::Guest, "GET", &format!("/_homeroom/v1/t/big?order={order}&limit=50&cursor={cursor}"), None).await;
        expect(&a, 200, None, "a deep page");
        assert_eq!(a.body["rows"].as_array().unwrap().len(), 50);
    }
    // A count stops past 10,000.
    let a = env.call(Who::Guest, "GET", "/_homeroom/v1/t/big/count", None).await;
    assert_eq!(a.body, json!({ "count": 10000, "more": true }));
    let a = env.call(Who::Guest, "GET", "/_homeroom/v1/t/big/count?where=rank.eq.500", None).await;
    assert_eq!(a.body["more"], false);
    eprintln!("  deep pages start from the index (custom and generic plans)");
}

/// From an `EXPLAIN ANALYZE` text: the rows its scans returned (all
/// loops) and the rows its filters threw away.
fn plan_rows(text: &str) -> (u64, u64) {
    let num = |s: &str, key: &str| -> Option<f64> {
        let i = s.find(key)? + key.len();
        s[i..].split(|c: char| !(c.is_ascii_digit() || c == '.')).next()?.parse().ok()
    };
    let (mut read, mut removed) = (0u64, 0u64);
    for line in text.lines() {
        if line.contains("Scan") {
            if let Some(actual) = line.split("(actual").nth(1) {
                let rows = num(actual, "rows=").unwrap_or(0.0);
                let loops = num(actual, "loops=").unwrap_or(1.0);
                read += (rows * loops).round() as u64;
            }
        }
        if let Some(n) = num(line, "Rows Removed by Filter: ") {
            removed += n as u64;
        }
    }
    (read, removed)
}

/// Somebody outside the project reads the rows of an open table, never whose they are.
async fn visitors(env: &Env) {
    for (owner, title, host) in [(OWNER, "Chess", MEMBER), (OWNER, "Go", OWNER), (MEMBER, "Cards", ADMIN)] {
        env.su_exec(&format!("INSERT INTO public.games (owner_id, title, host) VALUES ({owner}, '{title}', {host})")).await;
    }
    env.su_exec("INSERT INTO public.games (owner_id, title, host) VALUES (NULL, 'Left behind', NULL)").await;
    let t = "/_homeroom/v1/t/games";
    let member = env.call(Who::Member, "GET", t, None).await.body;
    for who in [Who::Guest, Who::SignedIn, Who::Former] {
        assert_eq!(env.call(who, "GET", t, None).await.body, json!({ "rows": [], "next": null }), "nothing while the app is not shared with them");
    }
    env.shared.store(true, std::sync::atomic::Ordering::Relaxed);
    // What the same people read of a table kept to the members, shared or not.
    assert_eq!(env.call(Who::Guest, "GET", "/_homeroom/v1/t/p_members_members/count", None).await.body["count"], 0);
    let guest = env.call(Who::Guest, "GET", t, None).await.body;
    assert_eq!(guest, env.call(Who::SignedIn, "GET", t, None).await.body, "every visitor gets the same");
    assert_eq!(guest, env.call(Who::Former, "GET", t, None).await.body, "somebody who left is a visitor");
    let mut pairs = std::collections::HashMap::new();
    for (m, g) in member["rows"].as_array().unwrap().iter().zip(guest["rows"].as_array().unwrap()) {
        assert_eq!((&m["id"], &m["title"], &m["created_at"]), (&g["id"], &g["title"], &g["created_at"]));
        for col in ["owner_id", "host"] {
            match m[col].as_i64() {
                None => assert!(g[col].is_null()),
                Some(id) => {
                    let x = g[col].as_i64().unwrap();
                    assert!(x > 0 && ![OWNER, MEMBER, ADMIN].contains(&x), "{col}: {g}");
                    assert_eq!(*pairs.entry(id).or_insert(x), x, "one person, one stand-in, in every column");
                }
            }
        }
    }
    assert_eq!(pairs.values().collect::<HashSet<_>>().len(), 3, "and nobody else's");
    // A filter by a stand-in finds that person's rows; by their id, nothing.
    let x = pairs[&OWNER];
    let count = |q: String| async move {
        let a = env.call(Who::Guest, "GET", &format!("{t}/count?{q}"), None).await;
        assert_eq!(a.status, 200, "{q}: {}", a.body);
        a.body["count"].as_i64().unwrap()
    };
    assert_eq!(count(format!("where=owner_id.eq.{x}")).await, 2);
    assert_eq!(count(format!("where=owner_id.ne.{x}")).await, 2);
    assert_eq!(count(format!("where=host.in.%5B{x},{}%5D", pairs[&ADMIN])).await, 2);
    assert_eq!(count(format!("where=owner_id.eq.{OWNER}")).await, 0);
    assert_eq!(count(format!("where=owner_id.ne.{OWNER}")).await, 4);
    assert_eq!(count("where=host.null.true".into()).await, 1);
    assert_eq!(count("mine=1".into()).await, 0);
    // One of their own rows, for somebody who left: still not told whose.
    let mine = env.call(Who::Former, "GET", &format!("{t}?mine=1&select=title,owner_id"), None).await.body;
    assert_eq!((mine["rows"].as_array().unwrap().len(), mine["rows"][0]["owner_id"].as_i64()), (2, Some(x)));
    for q in ["order=owner_id", "order=title,-host", "where=owner_id.lt.102", "where=host.gte.1"] {
        let a = env.call(Who::Guest, "GET", &format!("{t}?{q}"), None).await;
        expect(&a, 400, Some("bad_request"), q);
        expect(&env.call(Who::Member, "GET", &format!("{t}?{q}"), None).await, 200, None, q);
    }
    // Paging: the cursor says nothing of them either.
    let mut titles = vec![];
    let mut cursor = String::new();
    loop {
        let a = env.call(Who::Guest, "GET", &format!("{t}?order=title&limit=1{cursor}"), None).await.body;
        titles.push(a["rows"][0]["title"].as_str().unwrap().to_string());
        assert!(a["rows"][0]["owner_id"].as_i64() != Some(OWNER));
        match a["next"].as_str() {
            Some(c) => cursor = format!("&cursor={c}"),
            None => break,
        }
    }
    assert_eq!(titles, ["Cards", "Chess", "Go", "Left behind"]);
    let id = guest["rows"][0]["id"].as_i64().unwrap();
    let a = env.call(Who::Guest, "GET", &format!("{t}/{id}"), None).await.body;
    assert_eq!(a["owner_id"].as_i64(), Some(x));
    env.shared.store(false, std::sync::atomic::Ordering::Relaxed);
    eprintln!("  visitors: ok");
}

/// The live stream: headers at once, `retry`, and a change after a write
/// that changed rows; none after a read or a change that touched no row.
async fn live(env: &Env) {
    let mut res = env.http.get(format!("{}/_homeroom/v1/live", env.base)).header("x-usernode-pass", env.pass(Who::Guest, Scope::Watch)).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    assert!(res.headers()["content-type"].to_str().unwrap().starts_with("text/event-stream"));
    let first = tokio::time::timeout(Duration::from_secs(2), res.chunk()).await.unwrap().unwrap().unwrap();
    assert_eq!(&first[..], b"retry: 3000\n\n");
    // Let the subscription settle (the connect itself sends one change).
    let settle = async {
        while let Ok(Ok(Some(_))) = tokio::time::timeout(Duration::from_millis(800), res.chunk()).await {}
    };
    settle.await;
    async fn next(res: &mut reqwest::Response, ms: u64) -> Option<String> {
        match tokio::time::timeout(Duration::from_millis(ms), res.chunk()).await {
            Ok(Ok(Some(b))) => Some(String::from_utf8_lossy(&b).to_string()),
            _ => None,
        }
    }
    // A read: nothing.
    env.call(Who::Member, "GET", "/_homeroom/v1/t/lists", None).await;
    assert_eq!(next(&mut res, 600).await, None, "a read signals nothing");
    // A change of a row: a change.
    let a = env.call(Who::Member, "POST", "/_homeroom/v1/t/lists", Some(json!({ "name": "Live" }))).await;
    expect(&a, 201, None, "a live write");
    let t0 = Instant::now();
    assert_eq!(next(&mut res, 3000).await.as_deref(), Some("event: change\ndata: {}\n\n"));
    eprintln!("  live: a change {} ms after the write's answer", t0.elapsed().as_millis());
    // A change refused (no row touched): nothing.
    let id = a.body["id"].as_i64().unwrap();
    let b = env.call(Who::Member, "PATCH", "/_homeroom/v1/t/p_anyone_owner/999999", Some(json!({ "n": 1 }))).await;
    expect(&b, 404, None, "a change of no row");
    assert_eq!(next(&mut res, 600).await, None, "a change of no row signals nothing");
    let c = env.call(Who::Member, "DELETE", &format!("/_homeroom/v1/t/lists/{id}"), None).await;
    expect(&c, 200, None, "a delete");
    assert_eq!(next(&mut res, 3000).await.as_deref(), Some("event: change\ndata: {}\n\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn against_postgres() {
    let Some((env, mut child)) = setup().await else { return };
    let version: String = env.su.query_one("SHOW server_version", &[]).await.unwrap().get(0);
    eprintln!("postgres {version}");
    presets(&env).await;
    rules(&env).await;
    paging(&env).await;
    deep_page(&env).await;
    visitors(&env).await;
    live(&env).await;
    let _ = child.kill().await;
}
