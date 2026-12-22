//! What the runner and the data service share: the pass, the twin database's
//! and the production database's names, their logins' password, the frames
//! between them, and log lines.

pub mod frame;
pub mod log;
pub mod pass;
pub mod rank;

use ring::hmac;

/// The password of a twin database's owner login (`<db>_owner`), or of a
/// production database's Wasm login (`<db>_wasm`, with the production
/// secret): `hex(HMAC-SHA256(WASM_DB_SECRET, db))`. The platform sets it when
/// it makes the login; the data service derives it again when it connects.
pub fn db_password(secret: &str, db: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hex(hmac::sign(&key, db.as_bytes()).as_ref())
}

/// Lowercase hex.
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}

/// SHA-256 of `bytes`, in lowercase hex: a module's name.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
}

/// Whether `db` names a twin database: `^app_[a-z0-9_]+_staging_s[0-9]+_[0-9a-f]{6}_w$`
/// (the platform's `TWIN_DB_RE`, src/services/wasm-previews.js). Matched
/// from the right, which leaves exactly one way to read each part.
pub fn is_twin_db(db: &str) -> bool {
    let Some(rest) = db.strip_suffix("_w") else { return false };
    if rest.len() < 7 {
        return false;
    }
    let (rest, hex6) = rest.split_at(rest.len() - 6);
    if !hex6.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return false;
    }
    let Some(rest) = rest.strip_suffix('_') else { return false };
    let digits = rest.bytes().rev().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return false;
    }
    let rest = &rest[..rest.len() - digits];
    let Some(rest) = rest.strip_suffix("_staging_s") else { return false };
    let Some(middle) = rest.strip_prefix("app_") else { return false };
    !middle.is_empty() && middle.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// The longest production database name a production pass may name, in
/// bytes. Its Wasm login, `<db>_wasm`, and its owner, `<db>_owner`, must fit
/// Postgres's 63-byte identifiers: at 57 the owner is 63. The platform's
/// `isProductionDb` (src/services/wasm-production.js) holds the same limit.
pub const PRODUCTION_DB_MAX: usize = 57;

/// Whether `db` names an app's production database, the only kind a
/// production pass may name. The platform's `isProductionDb`
/// (src/services/wasm-production.js), ported rule for rule
/// (`production_db_rule` in the tests holds the two to one table):
/// `^app_[a-z0-9_]+$`, at most 57 bytes, and none of the names the preview
/// side builds, each matched as the platform's expression would:
/// - a twin, `^app_[a-z0-9_]+_staging_s\d+_[0-9a-f]{6}_w$`;
/// - a preview's clone, `_staging_[a-z0-9_]+_(?:[0-9a-f]{6}|latest)(?:_w)?$`;
/// - a shots or evidence clone, `_(?:shots|evidence)_[0-9a-f]{12}_[bh]$`;
/// - their frozen source, `_evsrc_[0-9a-f]{12}$`;
/// - a staging template, `_stgtmpl(?:_next)?$`.
pub fn is_production_db(db: &str) -> bool {
    let Some(rest) = db.strip_prefix("app_") else { return false };
    let shaped = !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    shaped
        && db.len() <= PRODUCTION_DB_MAX
        && !is_twin_db(db)
        && !is_preview_clone(db)
        && !is_shots_or_evidence(db)
        && !is_evidence_source(db)
        && !is_staging_template(db)
}

/// A production database's own login for the data service: `<db>_wasm`. It
/// may log in and become the database's owner (`SET ROLE`), and nothing
/// else (NOINHERIT): the container's `<db>_owner` login, and its password,
/// are left as they are.
pub fn production_login(db: &str) -> String {
    format!("{db}_wasm")
}

/// The role that owns a database the platform made: `<db>_owner`.
pub fn owner_role(db: &str) -> String {
    format!("{db}_owner")
}

/// A new-framework database's login for the data service, in previews and
/// production alike: `<db>_wasm` (B3). It becomes `<db>_fn` as it connects,
/// `<db>_tbl` for a table call and `<db>_mig` for a data migration, never
/// the owner.
pub fn wasm_login(db: &str) -> String {
    format!("{db}_wasm")
}

/// A new-framework database's role for erasure and the data service's own
/// records: every app table's rows, BYPASSRLS, owns nothing (B3).
pub fn fn_role(db: &str) -> String {
    format!("{db}_fn")
}

/// A new-framework database's role for table calls: the presets' grants,
/// under the row policies (B3).
pub fn tbl_role(db: &str) -> String {
    format!("{db}_tbl")
}

/// A new-framework database's role for a server function's own SQL: what
/// `<db>_tbl` may do, and what the running function is lent
/// (`src/framework2/schema/model.js`).
pub fn call_role(db: &str) -> String {
    format!("{db}_call")
}

/// A new-framework database's role for data migrations: what `<db>_fn`
/// holds, and the migration records in `_homeroom_schema`, which a
/// function cannot write (B3, B8).
pub fn mig_role(db: &str) -> String {
    format!("{db}_mig")
}

fn is_hex(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `s` ends with `_<hex of n>`; what comes before it.
fn strip_hex_tail(s: &str, n: usize) -> Option<&str> {
    let head = s.len().checked_sub(n)?;
    let (rest, tail) = s.split_at(head);
    (is_hex(tail)).then_some(rest)?.strip_suffix('_')
}

/// `_staging_[a-z0-9_]+_(?:[0-9a-f]{6}|latest)(?:_w)?$`, unanchored at its
/// start: after any `_staging_`, one name character or more, then the tail.
/// (`db` is already all name characters.)
fn is_preview_clone(db: &str) -> bool {
    db.match_indices("_staging_").any(|(i, m)| {
        let after = &db[i + m.len()..];
        [after.strip_suffix("_w"), Some(after)].into_iter().flatten().any(|a| {
            let middle = a.strip_suffix("_latest").or_else(|| strip_hex_tail(a, 6));
            middle.is_some_and(|m| !m.is_empty())
        })
    })
}

/// `_(?:shots|evidence)_[0-9a-f]{12}_[bh]$`.
fn is_shots_or_evidence(db: &str) -> bool {
    let Some(rest) = db.strip_suffix("_b").or_else(|| db.strip_suffix("_h")) else { return false };
    strip_hex_tail(rest, 12).is_some_and(|r| r.ends_with("_shots") || r.ends_with("_evidence"))
}

/// `_evsrc_[0-9a-f]{12}$`.
fn is_evidence_source(db: &str) -> bool {
    strip_hex_tail(db, 12).is_some_and(|r| r.ends_with("_evsrc"))
}

/// `_stgtmpl(?:_next)?$`.
fn is_staging_template(db: &str) -> bool {
    db.ends_with("_stgtmpl") || db.ends_with("_stgtmpl_next")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_is_hmac_sha256_hex() {
        // RFC 4231 test case 2: key "Jefe", data "what do ya want for nothing?".
        assert_eq!(
            db_password("Jefe", "what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(db_password("s", "app_x_staging_s1_abcdef_w").len(), 64);
    }

    #[test]
    fn twin_database_names() {
        for ok in [
            "app_grocery_staging_s101_abc123_w",
            "app_my_app_2_staging_s9_000000_w",
            "app_x_staging_s12345_ffffff_w",
            "app_a_staging_s1_staging_s2_abcdef_w",
        ] {
            assert!(is_twin_db(ok), "{ok}");
        }
        for bad in [
            "",
            "app_grocery",
            "app_grocery_w",
            "app__staging_s1_abcdef_w",
            "app_Grocery_staging_s1_abcdef_w",
            "app_grocery_staging_s1_abcdeg_w",
            "app_grocery_staging_s1_abcde_w",
            "app_grocery_staging_s_abcdef_w",
            "app_grocery_staging_sx1_abcdef_w",
            "app_grocery_staging_s1_abcdef",
            "app_grocery_staging_s1_abcdef_w_",
            "postgres",
            "app_grocery_staging_s1_ABCDEF_w",
            "app-grocery_staging_s1_abcdef_w",
            "xapp_grocery_staging_s1_abcdef_w",
            "app_grocery;drop_staging_s1_abcdef_w",
        ] {
            assert!(!is_twin_db(bad), "{bad}");
        }
    }

    /// One table for the two languages: the platform's `isProductionDb`
    /// cases (tests/wasm-production.test.js) with what it answers for each.
    #[test]
    fn production_db_rule() {
        let longest = format!("app_{}", "x".repeat(PRODUCTION_DB_MAX - 4));
        let one_over = format!("app_{}", "x".repeat(PRODUCTION_DB_MAX - 3));
        let h12 = "a".repeat(12);
        let cases: Vec<(String, bool)> = vec![
            // Production databases.
            ("app_grocery".into(), true),
            ("app_plant_pal".into(), true),
            ("app_my_app_2".into(), true),
            ("app_x".into(), true),
            (longest.clone(), true),
            // Real slugs that only contain a preview word.
            ("app_staging_tools".into(), true),
            ("app_photo_shots_app".into(), true),
            ("app_evidence_board".into(), true),
            ("app_my_staging_area".into(), true),
            ("app_grocery_staging_s1_abc123_w_v2".into(), true),
            ("app_stgtmpl_notes".into(), true),
            ("app_grocery_staging_abc123x".into(), true),
            ("app_grocery_staging__abc123".into(), true),
            (format!("app_grocery_shots_{h12}_c"), true),
            (format!("app_grocery_evsrc_{}", "a".repeat(11)), true),
            // A twin, a preview's clone, an older one, the latest template copy.
            ("app_grocery_staging_s101_abc123_w".into(), false),
            ("app_grocery_staging_s101_abc123".into(), false),
            ("app_grocery_staging_jo_abc123".into(), false),
            ("app_grocery_staging_jo_latest".into(), false),
            ("app_grocery_staging_jo_latest_w".into(), false),
            ("app_staging_x_abc123".into(), false),
            ("app_x_staging_s12345_ffffff_w".into(), false),
            ("app_a_staging_s1_staging_s2_abcdef_w".into(), false),
            // Shots and evidence clones, their frozen source, staging templates.
            (format!("app_grocery_shots_{h12}_b"), false),
            (format!("app_grocery_evidence_{h12}_h"), false),
            (format!("app_grocery_shots_{h12}_h"), false),
            (format!("app_grocery_evsrc_{h12}"), false),
            ("app_foo_evsrc_0123456789ab".into(), false),
            ("app_grocery_stgtmpl".into(), false),
            ("app_foo_stgtmpl".into(), false),
            ("app_foo_stgtmpl_next".into(), false),
            // Not an app's database at all.
            ("usernode".into(), false),
            ("postgres".into(), false),
            ("template1".into(), false),
            ("".into(), false),
            ("app".into(), false),
            ("app_".into(), false),
            ("xapp_grocery".into(), false),
            ("app-grocery".into(), false),
            ("app_Grocery".into(), false),
            ("app_grocery;drop".into(), false),
            ("app_grocery ".into(), false),
            ("app_gr\u{f6}cery".into(), false),
            // Too long for its owner role to fit 63 bytes.
            (one_over.clone(), false),
            (format!("app_{}", "x".repeat(55)), false),
        ];
        for (db, want) in &cases {
            assert_eq!(is_production_db(db), *want, "{db:?}");
        }
        assert_eq!(longest.len(), 57);
        assert_eq!(owner_role(&longest).len(), 63);
        assert_eq!(production_login(&longest).len(), 62);
        assert_eq!(one_over.len(), 58);
        // No name is both kinds: a preview pass and a production pass never share a database.
        for (db, _) in &cases {
            assert!(!(is_production_db(db) && is_twin_db(db)), "{db:?}");
        }
        assert_eq!(production_login("app_grocery"), "app_grocery_wasm");
        assert_eq!(owner_role("app_grocery"), "app_grocery_owner");
        // The new framework's roles fit too: suffixes of at most 6 bytes.
        assert_eq!(wasm_login(&longest).len(), 62);
        assert_eq!(fn_role(&longest).len(), 60);
        assert_eq!(tbl_role(&longest).len(), 61);
        assert_eq!(mig_role(&longest).len(), 61);
        assert_eq!(
            (fn_role("app_x"), tbl_role("app_x"), mig_role("app_x"), wasm_login("app_x")),
            ("app_x_fn".into(), "app_x_tbl".into(), "app_x_mig".into(), "app_x_wasm".into())
        );
    }

    #[test]
    fn sha256() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
