//! The pass (version 1): `base64url(JSON) "." base64url(Ed25519 signature over
//! the first part)`, signed by the platform with WASM_PASS_KEY and checked
//! here with WASM_PASS_PUBKEY (the raw 32-byte public key, base64).
//!
//! Version 1 has two kinds of holder. An old app's Wasm twin (or a switched
//! app's production) gets `req` and `setup` passes, as before. A
//! new-framework app (`apps.framework = 2`) gets `tables`, `fn`, `watch`,
//! `erase`, `room` and `migrate` passes, which also say who is asking (`role`,
//! `username`) and which declarations the release holds (`decl`). The new
//! fields are optional, so a pass the platform signed before them still
//! reads; which of them a scope needs is checked here (`verify`), so every
//! holder relies on the same shape.

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use ring::signature::{self, Ed25519KeyPair, KeyPair};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

/// What a pass says. `user` is null for a guest. `env` is optional: extra
/// environment the app sees (USERNODE_APP_NAME, USERNODE_APP_SLUG, …).
///
/// `module` is the module's hash for `req`, `setup` and `fn`, and empty for
/// the other scopes, whose passes carry no `mod` (a table-only app has no
/// module): `module()` reads it as an option. It stays a string so holders
/// that only take `req` and `setup` read it as before.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Pass {
    pub v: u32,
    pub app: u64,
    pub ses: u64,
    #[serde(rename = "mod", default, skip_serializing_if = "String::is_empty")]
    pub module: String,
    pub db: String,
    #[serde(default)]
    pub user: Option<i64>,
    /// The person's username; absent for a guest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Who the person is to the app (B3); required for `tables`, `fn`, `watch` and `room`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<Role>,
    /// `tables` and `room`, for somebody outside the project: the app is shared with
    /// them, so they may read what every member reads.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub visitor: bool,
    /// SHA-256 (lowercase hex) of the release's normalized declarations;
    /// required for `tables`, `fn`, `room` and `migrate`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decl: Option<String>,
    /// The release's number, for `room`: of two passes, the newer release's is higher.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel: Option<u64>,
    pub scope: Scope,
    pub exp: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

impl Pass {
    /// The module's hash, for the scopes that carry one.
    pub fn module(&self) -> Option<&str> {
        (!self.module.is_empty()).then_some(self.module.as_str())
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// One request of an old app's Wasm twin or switched production (300 s).
    #[default]
    Req,
    /// The release's setup run (300 s).
    Setup,
    /// A new-framework app's table call (60 s): the table service's, run by
    /// the data service as `<db>_tbl` under the person's settings.
    Tables,
    /// A new-framework app's function call (300 s: a function may wait on
    /// an AI call): the runner's, its statements run as `<db>_call`, with
    /// the caller's rights and what the function is lent.
    Fn,
    /// A live-update stream (1,800 s): the database's change signals only.
    Watch,
    /// One person's connection to a room of a new-framework app (120 s, and
    /// renewed while it is open): the runner's.
    Room,
    /// A person's data exported or erased by the platform (300 s), as `<db>_fn`.
    Erase,
    /// A release's data migrations (600 s), as `<db>_fn`, each statement
    /// committed on its own.
    Migrate,
}

impl Scope {
    pub fn name(self) -> &'static str {
        match self {
            Scope::Req => "req",
            Scope::Setup => "setup",
            Scope::Tables => "tables",
            Scope::Fn => "fn",
            Scope::Watch => "watch",
            Scope::Room => "room",
            Scope::Erase => "erase",
            Scope::Migrate => "migrate",
        }
    }

    /// How long the platform signs a pass of this scope for, in seconds.
    pub fn lifetime_s(self) -> u64 {
        match self {
            Scope::Req | Scope::Setup | Scope::Fn | Scope::Erase => 300,
            Scope::Tables => 60,
            Scope::Room => 120,
            Scope::Watch => 1_800,
            Scope::Migrate => 600,
        }
    }

    /// A new-framework app's scope (anything but `req` and `setup`).
    pub fn is_new_framework(self) -> bool {
        !matches!(self, Scope::Req | Scope::Setup)
    }

    /// Whether its pass names the module (`mod`): required then, absent otherwise.
    pub fn has_module(self) -> bool {
        matches!(self, Scope::Req | Scope::Setup | Scope::Fn | Scope::Room)
    }

    /// Whether its pass must carry the declarations' hash (`decl`).
    pub fn needs_decl(self) -> bool {
        matches!(self, Scope::Tables | Scope::Fn | Scope::Room | Scope::Migrate)
    }

    /// Whether its pass must say who is asking (`role`).
    pub fn needs_role(self) -> bool {
        matches!(self, Scope::Tables | Scope::Fn | Scope::Watch | Scope::Room)
    }
}

/// Who the person is to the app (B3): no account, an account outside the
/// community, a member, a member who is an app admin.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Guest,
    SignedIn,
    Member,
    Admin,
}

impl Role {
    /// The word the pass and `homeroom.role` use.
    pub fn name(self) -> &'static str {
        match self {
            Role::Guest => "guest",
            Role::SignedIn => "signed_in",
            Role::Member => "member",
            Role::Admin => "admin",
        }
    }
}

/// Why a pass was refused, worded for a 502 body or a log line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PassError {
    Missing,
    Malformed,
    BadSignature,
    Expired,
    Unsupported(String),
}

impl std::fmt::Display for PassError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PassError::Missing => write!(f, "no pass"),
            PassError::Malformed => write!(f, "malformed pass"),
            PassError::BadSignature => write!(f, "bad pass signature"),
            PassError::Expired => write!(f, "pass expired"),
            PassError::Unsupported(why) => write!(f, "pass refused: {why}"),
        }
    }
}
impl std::error::Error for PassError {}

pub fn now_s() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Base64 as people write it: standard or URL-safe, padded or not.
pub fn decode_b64(s: &str) -> Result<Vec<u8>> {
    let t = s.trim();
    STANDARD
        .decode(t)
        .or_else(|_| URL_SAFE.decode(t))
        .or_else(|_| URL_SAFE_NO_PAD.decode(t.trim_end_matches('=')))
        .map_err(|_| anyhow!("not base64"))
}

/// The public half that checks passes.
#[derive(Clone)]
pub struct PassKey {
    public: Vec<u8>,
}

impl PassKey {
    /// From WASM_PASS_PUBKEY: the raw 32-byte Ed25519 public key in base64.
    pub fn from_base64(s: &str) -> Result<Self> {
        let public = decode_b64(s).context("WASM_PASS_PUBKEY is not base64")?;
        if public.len() != 32 {
            bail!("WASM_PASS_PUBKEY must be 32 bytes (raw Ed25519 public key), got {}", public.len());
        }
        Ok(PassKey { public })
    }

    /// Checks the signature, the version, the expiry and the shape of the
    /// fields every holder relies on: the module's hash where the scope has
    /// one (and none where it has not), the declarations' hash and the role
    /// where the scope needs them, and a user exactly when the role is not
    /// `guest`.
    pub fn verify(&self, pass: &str, now: u64) -> Result<Pass, PassError> {
        let pass = pass.trim();
        if pass.is_empty() {
            return Err(PassError::Missing);
        }
        let (body, sig) = pass.split_once('.').ok_or(PassError::Malformed)?;
        let sig = URL_SAFE_NO_PAD.decode(sig.trim_end_matches('=')).map_err(|_| PassError::Malformed)?;
        signature::UnparsedPublicKey::new(&signature::ED25519, &self.public)
            .verify(body.as_bytes(), &sig)
            .map_err(|_| PassError::BadSignature)?;
        let json = URL_SAFE_NO_PAD.decode(body.trim_end_matches('=')).map_err(|_| PassError::Malformed)?;
        let w: Wire = serde_json::from_slice(&json).map_err(|_| PassError::Malformed)?;
        if w.v != 1 {
            return Err(PassError::Unsupported(format!("version {}", w.v)));
        }
        if w.exp < now {
            return Err(PassError::Expired);
        }
        shape(&w)?;
        Ok(Pass {
            v: w.v,
            app: w.app,
            ses: w.ses,
            module: w.module.unwrap_or_default(),
            db: w.db,
            user: w.user,
            username: w.username,
            role: w.role,
            visitor: w.visitor,
            decl: w.decl,
            rel: w.rel,
            scope: w.scope,
            exp: w.exp,
            env: w.env,
        })
    }
}

/// A pass as it is read: `mod` as an option, so a pass that leaves it out
/// and one that sends it empty are told apart.
#[derive(Deserialize)]
struct Wire {
    v: u32,
    app: u64,
    ses: u64,
    #[serde(rename = "mod", default)]
    module: Option<String>,
    db: String,
    #[serde(default)]
    user: Option<i64>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    role: Option<Role>,
    #[serde(default)]
    visitor: bool,
    #[serde(default)]
    decl: Option<String>,
    #[serde(default)]
    rel: Option<u64>,
    scope: Scope,
    exp: u64,
    #[serde(default)]
    env: Option<BTreeMap<String, String>>,
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The rules of the build contract's section 2, per scope.
fn shape(w: &Wire) -> Result<(), PassError> {
    let refuse = |why: String| Err(PassError::Unsupported(why));
    let scope = w.scope.name();
    match (&w.module, w.scope.has_module()) {
        (Some(m), true) if is_sha256_hex(m) => {}
        (Some(_), true) => return refuse("mod is not a lowercase sha256 hex".into()),
        (None, true) => return refuse(format!("a {scope} pass names its module")),
        (Some(_), false) => return refuse(format!("a {scope} pass names no module")),
        (None, false) => {}
    }
    match (&w.decl, w.scope.needs_decl()) {
        (Some(d), _) if !is_sha256_hex(d) => return refuse("decl is not a lowercase sha256 hex".into()),
        (None, true) => return refuse(format!("a {scope} pass names its declarations")),
        _ => {}
    }
    if w.role.is_none() && w.scope.needs_role() {
        return refuse(format!("a {scope} pass says who is asking"));
    }
    if let Some(role) = w.role {
        if (role == Role::Guest) != w.user.is_none() {
            return refuse("user is null exactly when role is guest".into());
        }
    }
    if (w.scope == Scope::Room) != w.rel.is_some() {
        return refuse("a room pass, and no other, says its release".into());
    }
    if w.visitor && !(matches!(w.scope, Scope::Tables | Scope::Room) && matches!(w.role, Some(Role::Guest | Role::SignedIn))) {
        return refuse("only a table or room pass of somebody outside the project is a visitor's".into());
    }
    if let Some(name) = &w.username {
        if w.user.is_none() {
            return refuse("a guest has no username".into());
        }
        if name.is_empty() || name.len() > 128 {
            return refuse("username is empty or too long".into());
        }
    }
    Ok(())
}

/// Signs a pass with a PKCS#8 Ed25519 key (WASM_PASS_KEY's format; v1 or
/// v2 PKCS#8). The platform signs its own; this is for tests and tools.
pub fn sign(pkcs8: &[u8], pass: &Pass) -> Result<String> {
    let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(pkcs8).map_err(|e| anyhow!("bad PKCS#8 Ed25519 key: {e}"))?;
    let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(pass)?);
    let sig = key.sign(body.as_bytes());
    Ok(format!("{body}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref())))
}

/// A fresh key pair: (PKCS#8 v2, raw public key). For tests.
pub fn generate() -> Result<(Vec<u8>, Vec<u8>)> {
    let rng = ring::rand::SystemRandom::new();
    let pk8 = Ed25519KeyPair::generate_pkcs8(&rng).map_err(|_| anyhow!("keygen failed"))?;
    let kp = Ed25519KeyPair::from_pkcs8(pk8.as_ref()).map_err(|_| anyhow!("keygen failed"))?;
    Ok((pk8.as_ref().to_vec(), kp.public_key().as_ref().to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(exp: u64) -> Pass {
        Pass {
            v: 1,
            app: 123,
            ses: 456,
            module: "a".repeat(64),
            db: "app_slug_staging_s456_ab12cd_w".into(),
            user: Some(789),
            scope: Scope::Req,
            exp,
            ..Default::default()
        }
    }

    fn token(pk8: &[u8], json: &str) -> String {
        let body = URL_SAFE_NO_PAD.encode(json.as_bytes());
        let kp = Ed25519KeyPair::from_pkcs8(pk8).unwrap();
        format!("{body}.{}", URL_SAFE_NO_PAD.encode(kp.sign(body.as_bytes()).as_ref()))
    }

    #[test]
    fn round_trip_and_refusals() {
        let (pk8, public) = generate().unwrap();
        let key = PassKey::from_base64(&STANDARD.encode(&public)).unwrap();
        let now = 1_800_000_000;
        let token = sign(&pk8, &sample(now + 60)).unwrap();
        assert_eq!(key.verify(&token, now).unwrap(), sample(now + 60));

        // Expired.
        assert_eq!(key.verify(&token, now + 61), Err(PassError::Expired));
        // An edited body keeps the old signature.
        let (body, sig) = token.split_once('.').unwrap();
        let mut forged = sample(now + 60);
        forged.app = 124;
        let forged_body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged).unwrap());
        assert_eq!(key.verify(&format!("{forged_body}.{sig}"), now), Err(PassError::BadSignature));
        // Another key's signature.
        let (other, _) = generate().unwrap();
        assert_eq!(key.verify(&sign(&other, &sample(now + 60)).unwrap(), now), Err(PassError::BadSignature));
        // Not a pass at all.
        assert_eq!(key.verify("", now), Err(PassError::Missing));
        assert_eq!(key.verify("abc", now), Err(PassError::Malformed));
        assert_eq!(key.verify(&format!("{body}.!!"), now), Err(PassError::Malformed));
    }

    #[test]
    fn fields_and_versions() {
        let (pk8, public) = generate().unwrap();
        let key = PassKey::from_base64(&URL_SAFE_NO_PAD.encode(&public)).unwrap();
        let now = 1_800_000_000;
        let mut p = sample(now + 60);
        p.v = 2;
        assert!(matches!(key.verify(&sign(&pk8, &p).unwrap(), now), Err(PassError::Unsupported(_))));
        let mut p = sample(now + 60);
        p.module = "A".repeat(64);
        assert!(matches!(key.verify(&sign(&pk8, &p).unwrap(), now), Err(PassError::Unsupported(_))));
        // The platform's own shape: user null, setup scope, env.
        let json = format!(
            r#"{{"v":1,"app":1,"ses":2,"mod":"{}","db":"app_x_staging_s2_abcdef_w","user":null,"scope":"setup","exp":{},"env":{{"USERNODE_APP_NAME":"X"}}}}"#,
            "0".repeat(64),
            now + 300
        );
        let body = URL_SAFE_NO_PAD.encode(json.as_bytes());
        let kp = Ed25519KeyPair::from_pkcs8(&pk8).unwrap();
        let token = format!("{body}.{}", URL_SAFE_NO_PAD.encode(kp.sign(body.as_bytes()).as_ref()));
        let got = key.verify(&token, now).unwrap();
        assert_eq!(got.scope, Scope::Setup);
        assert_eq!(got.user, None);
        assert_eq!(got.env.unwrap()["USERNODE_APP_NAME"], "X");
    }

    /// An old pass, signed before the new fields, reads as it did and
    /// signs back to the same bytes: nothing new is written for it.
    #[test]
    fn old_passes_read_and_write_as_before() {
        let (pk8, public) = generate().unwrap();
        let key = PassKey::from_base64(&STANDARD.encode(&public)).unwrap();
        let now = 1_800_000_000;
        let p = sample(now + 60);
        let json = serde_json::to_string(&p).unwrap();
        assert_eq!(
            json,
            format!(r#"{{"v":1,"app":123,"ses":456,"mod":"{}","db":"app_slug_staging_s456_ab12cd_w","user":789,"scope":"req","exp":{}}}"#, "a".repeat(64), now + 60)
        );
        let got = key.verify(&sign(&pk8, &p).unwrap(), now).unwrap();
        assert_eq!((got.role, got.username.as_deref(), got.decl.as_deref(), got.module()), (None, None, None, Some("a".repeat(64).as_str())));
        // A guest's req pass: user null and no role, as today.
        let mut g = sample(now + 60);
        g.user = None;
        assert_eq!(key.verify(&sign(&pk8, &g).unwrap(), now).unwrap().user, None);
    }

    /// The build contract's section 2, scope by scope.
    #[test]
    fn new_scopes_and_their_fields() {
        let (pk8, public) = generate().unwrap();
        let key = PassKey::from_base64(&STANDARD.encode(&public)).unwrap();
        let now = 1_800_000_000;
        let (m, d) = ("1".repeat(64), "2".repeat(64));
        let pass = |fields: &str| token(&pk8, &format!(r#"{{"v":1,"app":9,"ses":0,"db":"app_x","exp":{},{fields}}}"#, now + 60));
        let ok = |fields: &str| key.verify(&pass(fields), now).unwrap_or_else(|e| panic!("{fields}: {e}"));
        let refused = |fields: &str| match key.verify(&pass(fields), now) {
            Err(PassError::Unsupported(why)) => why,
            other => panic!("{fields}: {other:?}"),
        };

        // tables: decl and role, no module.
        let t = ok(&format!(r#""scope":"tables","decl":"{d}","role":"member","user":42,"username":"jo""#));
        assert_eq!((t.scope, t.role, t.user, t.username.as_deref(), t.decl.as_deref(), t.module()), (Scope::Tables, Some(Role::Member), Some(42), Some("jo"), Some(d.as_str()), None));
        let g = ok(&format!(r#""scope":"tables","decl":"{d}","role":"guest","user":null"#));
        assert_eq!((g.role, g.user), (Some(Role::Guest), None));
        ok(&format!(r#""scope":"tables","decl":"{d}","role":"guest""#));
        ok(&format!(r#""scope":"tables","decl":"{d}","role":"signed_in","user":7"#));
        ok(&format!(r#""scope":"tables","decl":"{d}","role":"admin","user":7"#));
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","role":"member","user":1,"mod":"{m}""#)).contains("names no module"));
        assert!(refused(&format!(r#""scope":"tables","role":"member","user":1"#)).contains("declarations"));
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","user":1"#)).contains("who is asking"));
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","role":"member""#)).contains("exactly when"));
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","role":"guest","user":3"#)).contains("exactly when"));
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","role":"guest","username":"jo""#)).contains("no username"));
        assert!(refused(&format!(r#""scope":"tables","decl":"{}","role":"member","user":1"#, "A".repeat(64))).contains("decl"));
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","role":"member","user":1,"username":"""#)).contains("username"));
        let v = ok(&format!(r#""scope":"tables","decl":"{d}","role":"signed_in","user":7,"visitor":true"#));
        assert!(v.visitor && !t.visitor && !g.visitor);
        assert!(refused(&format!(r#""scope":"tables","decl":"{d}","role":"member","user":7,"visitor":true"#)).contains("visitor"));
        assert!(refused(r#""scope":"watch","role":"guest","visitor":true"#).contains("visitor"));
        // An unknown role or scope is not a pass at all.
        assert_eq!(key.verify(&pass(&format!(r#""scope":"tables","decl":"{d}","role":"owner","user":1"#)), now), Err(PassError::Malformed));
        assert_eq!(key.verify(&pass(r#""scope":"admin""#), now), Err(PassError::Malformed));

        // fn: module, decl and role.
        let f = ok(&format!(r#""scope":"fn","mod":"{m}","decl":"{d}","role":"member","user":5"#));
        assert_eq!((f.scope, f.module()), (Scope::Fn, Some(m.as_str())));
        assert!(refused(&format!(r#""scope":"fn","decl":"{d}","role":"member","user":5"#)).contains("names its module"));
        assert!(refused(&format!(r#""scope":"fn","mod":"","decl":"{d}","role":"member","user":5"#)).contains("sha256"));
        assert!(refused(&format!(r#""scope":"fn","mod":"{m}","role":"member","user":5"#)).contains("declarations"));
        assert!(refused(&format!(r#""scope":"fn","mod":"{m}","decl":"{d}","user":5"#)).contains("who is asking"));

        // watch: role only.
        let w = ok(r#""scope":"watch","role":"guest","user":null"#);
        assert_eq!((w.scope, w.decl.as_deref(), w.module()), (Scope::Watch, None, None));
        assert!(refused(r#""scope":"watch","user":null"#).contains("who is asking"));
        assert!(refused(&format!(r#""scope":"watch","role":"member","user":2,"mod":"{m}""#)).contains("names no module"));

        // room: as fn, with the release, and for a visitor too.
        let r = ok(&format!(r#""scope":"room","mod":"{m}","decl":"{d}","role":"signed_in","user":5,"visitor":true,"rel":3"#));
        assert_eq!((r.scope, r.module(), r.rel, r.visitor), (Scope::Room, Some(m.as_str()), Some(3), true));
        assert!(refused(&format!(r#""scope":"room","mod":"{m}","decl":"{d}","role":"member","user":5"#)).contains("release"));
        assert!(refused(&format!(r#""scope":"fn","mod":"{m}","decl":"{d}","role":"member","user":5,"rel":3"#)).contains("release"));

        // erase: neither module nor declarations nor role.
        let e = ok(r#""scope":"erase","user":42"#);
        assert_eq!((e.scope, e.user), (Scope::Erase, Some(42)));
        assert!(refused(&format!(r#""scope":"erase","user":42,"mod":"{m}""#)).contains("names no module"));

        // migrate: the declarations.
        let g = ok(&format!(r#""scope":"migrate","decl":"{d}","user":null"#));
        assert_eq!(g.scope, Scope::Migrate);
        assert!(refused(r#""scope":"migrate","user":null"#).contains("declarations"));

        // req and setup still need their module.
        assert!(refused(r#""scope":"req","user":null"#).contains("names its module"));
        assert!(refused(r#""scope":"setup","user":null"#).contains("names its module"));

        // A new pass signed here reads back the same, and writes no empty module nor an absent mark.
        let p = Pass { v: 1, app: 9, db: "app_x".into(), user: Some(4), username: Some("jo".into()), role: Some(Role::Admin), decl: Some(d.clone()), scope: Scope::Tables, exp: now + 60, ..Default::default() };
        let tok = sign(&pk8, &p).unwrap();
        assert!(!String::from_utf8(URL_SAFE_NO_PAD.decode(tok.split('.').next().unwrap()).unwrap()).unwrap().contains("\"mod\""));
        assert_eq!(key.verify(&tok, now).unwrap(), p);
        assert!(!serde_json::to_string(&p).unwrap().contains("visitor"));
    }

    #[test]
    fn scope_rules() {
        let all = [Scope::Req, Scope::Setup, Scope::Tables, Scope::Fn, Scope::Watch, Scope::Room, Scope::Erase, Scope::Migrate];
        let names: Vec<_> = all.iter().map(|s| s.name()).collect();
        assert_eq!(names, ["req", "setup", "tables", "fn", "watch", "room", "erase", "migrate"]);
        for s in all {
            assert_eq!(serde_json::to_string(&s).unwrap(), format!("\"{}\"", s.name()));
        }
        let life: Vec<_> = all.iter().map(|s| s.lifetime_s()).collect();
        assert_eq!(life, [300, 300, 60, 300, 1_800, 120, 300, 600]);
        let new: Vec<_> = all.iter().filter(|s| s.is_new_framework()).map(|s| s.name()).collect();
        assert_eq!(new, ["tables", "fn", "watch", "room", "erase", "migrate"]);
        for r in [Role::Guest, Role::SignedIn, Role::Member, Role::Admin] {
            assert_eq!(serde_json::to_string(&r).unwrap(), format!("\"{}\"", r.name()));
        }
    }

    #[test]
    fn public_key_shapes() {
        assert!(PassKey::from_base64("AAAA").is_err());
        assert!(PassKey::from_base64("not base64 at all!").is_err());
    }
}
