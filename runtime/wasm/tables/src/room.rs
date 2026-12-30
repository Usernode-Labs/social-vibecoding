//! A room's rules, for the runner that holds it (runner/src/rooms.rs): the
//! read that says whether a person sees the room's row and what they are to
//! it, whether that lets them take part, and what a live value may be. It
//! lives here because a live value is declared as a column is, and the read
//! is built from the declarations alone, as every read of this crate.

use crate::decl::{Decls, Room};
use crate::reply::ApiError;
use crate::values;
use serde_json::{Map, Value};
use wasm_common::pass::{Pass, Role};

/// The most one person's live values may be, as they are sent.
pub const MAX_LIVE: usize = 4 << 10;
const PREFIX: &str = "/_homeroom/v1/r/";

/// The room and row a path names: `/_homeroom/v1/r/<room>/<id>`, nothing after them.
pub fn name_of(path: &str) -> Option<(&str, i64)> {
    let (name, id) = path.strip_prefix(PREFIX)?.split_once('/')?;
    let digits = !id.is_empty() && id.len() <= 18 && id.bytes().all(|b| b.is_ascii_digit()) && !id.starts_with('0');
    (crate::decl::valid_function_name(name) && digits).then(|| Some((name, id.parse().ok()?)))?
}

/// The row `t` as JSON text, its declared columns alone: a dropped one is kept a while, and nobody may read it.
fn row_text(room: &Room, decls: &Decls) -> String {
    let columns = decls.tables[&room.on].columns.iter().map(|c| format!("t.\"{}\"", c.name)).collect::<Vec<_>>().join(", ");
    format!("(SELECT pg_catalog.to_jsonb(r)::text FROM (SELECT {columns}) r)")
}

/// The row as this person sees it, whose it is, and their role among its
/// people: `$1` the row, `$2` the person. No row: they do not see it. It runs
/// under their own settings, so the policies decide.
pub fn sees_sql(room: &Room, decls: &Decls) -> String {
    let role = match &room.shared {
        None => "NULL::text".to_string(),
        Some((through, table)) => {
            let row = through.as_deref().unwrap_or("id");
            format!("(SELECT p.\"role\" FROM public.\"{table}_people\" p WHERE p.\"row\" = t.\"{row}\" AND p.\"person\" = $2::bigint)")
        }
    };
    format!("SELECT {}, (t.\"owner_id\" = $2::bigint)::text, {role} FROM public.\"{}\" t WHERE t.\"id\" = $1::bigint", row_text(room, decls), room.on)
}

/// Whether somebody who sees the row may take part in its room; if not, the
/// answer an action of theirs gets, worded as for a table write.
pub fn may_act(room: &Room, pass: &Pass, owns: bool, role: Option<&str>) -> Result<(), ApiError> {
    match pass.role.unwrap_or(Role::Guest) {
        Role::Guest => return Err(ApiError::new(401, "account_required", "sign in to do this")),
        Role::SignedIn => return Err(ApiError::new(403, "join_required", "join this community to do this")),
        Role::Member | Role::Admin => {}
    }
    let is = |who: &str| match who {
        "members" => true,
        // The owner of a shared row is on its people as such.
        "owner" if room.shared.is_none() => owns,
        who => role == Some(who),
    };
    if room.act.iter().any(|w| is(w)) {
        return Ok(());
    }
    Err(ApiError::forbidden("you may only watch here"))
}

/// The live values a person sent, checked: some of those declared, null to
/// clear one.
pub fn check_live(room: &Room, sent: &str) -> Result<Map<String, Value>, ApiError> {
    if sent.len() > MAX_LIVE {
        return Err(ApiError::new(413, "too_large", format!("live values are at most {} KB", MAX_LIVE >> 10)));
    }
    let Ok(Value::Object(given)) = serde_json::from_str(sent) else { return Err(ApiError::bad_request("live values are an object", None)) };
    for (k, v) in &given {
        let c = room.live.iter().find(|c| c.name == *k).ok_or_else(|| ApiError::bad_request(format!("unknown live value {k:?}"), Some(k)))?;
        values::from_json(c, v).map_err(|why| ApiError::bad_request(format!("{k} {why}"), Some(k)))?;
    }
    Ok(given)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decls() -> Decls {
        crate::decl::parse(
            br#"{ "v": 1, "tables": {
              "matches": { "read": "members", "write": "owner", "columns": { "name": { "type": "text" } } },
              "boards": { "read": "shared", "write": "shared", "shared": { "table": "boards", "through": null, "roles": ["viewer", "editor"] }, "columns": {} },
              "pages": { "read": "shared", "write": "shared", "shared": { "table": "boards", "through": "board" }, "columns": { "board": { "type": "ref", "to": "boards", "required": true } } } },
             "rooms": {
              "match": { "on": "matches", "act": ["members"], "ticksPerSecond": 20, "view": true, "version": 2, "upgrade": true,
                         "live": { "left": { "type": "bool", "required": true }, "turn": { "type": "int", "min": -1, "max": 1 } },
                         "actions": { "finish": { "input": { "points": { "type": "int", "required": true } }, "allow": { "matches": ["edit"] } } } },
              "board": { "on": "boards", "act": ["owner", "editor"], "ticksPerSecond": 0, "view": false, "version": 1, "live": {}, "actions": {} },
              "page": { "on": "pages", "act": ["owner"], "version": 1 },
              "mine": { "on": "matches", "act": ["owner"], "version": 1 } } }"#,
        )
        .unwrap()
    }

    #[test]
    fn a_path_names_a_room_and_a_row() {
        assert_eq!(name_of("/_homeroom/v1/r/match/12"), Some(("match", 12)));
        for bad in ["/_homeroom/v1/r/match", "/_homeroom/v1/r/match/", "/_homeroom/v1/r/match/0", "/_homeroom/v1/r/match/01", "/_homeroom/v1/r/match/-1", "/_homeroom/v1/r/match/1/2", "/_homeroom/v1/r/M/1", "/_homeroom/v1/f/match/1", "/_homeroom/v1/r/match/9999999999999999999"] {
            assert_eq!(name_of(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_room_is_read_from_the_declarations() {
        let d = decls();
        let m = &d.rooms["match"];
        assert_eq!((m.ticks, m.view, m.version, m.on.as_str(), &m.shared), (20, true, 2, "matches", &None));
        assert_eq!(m.actions["finish"].input[0].name, "points");
        assert_eq!(d.rooms["page"].shared, Some((Some("board".into()), "boards".into())));
        assert!(crate::decl::parse(br#"{"tables":{},"rooms":{"a":{"on":"b","act":["members"]}}}"#).unwrap_err().contains("names no table"));
    }

    #[test]
    fn what_a_person_is_to_the_row_is_read_as_them() {
        let d = decls();
        let sql = |r: &str| sees_sql(&d.rooms[r], &d);
        assert!(sql("match").contains("t.\"updated_at\", t.\"name\") r)") && sql("match").contains("NULL::text FROM public.\"matches\" t"));
        assert!(sql("board").contains("\"boards_people\" p WHERE p.\"row\" = t.\"id\""));
        assert!(sql("page").contains("\"boards_people\" p WHERE p.\"row\" = t.\"board\""));
    }

    #[test]
    fn who_takes_part() {
        let d = decls();
        let pass = |role| Pass { role: Some(role), ..Default::default() };
        let may = |r: &str, role, owns, on: Option<&str>| may_act(&d.rooms[r], &pass(role), owns, on).err().map(|e| e.code);
        assert_eq!(may("match", Role::Member, false, None), None);
        assert_eq!(may("match", Role::Guest, false, None), Some("account_required"));
        assert_eq!(may("match", Role::SignedIn, false, None), Some("join_required"));
        assert_eq!(may("mine", Role::Member, true, None), None);
        assert_eq!(may("mine", Role::Admin, false, None), Some("forbidden"));
        assert_eq!(may("board", Role::Member, false, Some("editor")), None);
        assert_eq!(may("board", Role::Member, true, Some("owner")), None);
        assert_eq!(may("board", Role::Member, false, Some("viewer")), Some("forbidden"));
        assert_eq!(may("page", Role::Member, true, Some("editor")), Some("forbidden"), "who added the page does not own the board");
    }

    #[test]
    fn live_values_follow_their_declaration() {
        let d = decls();
        let live = |s: &str| check_live(&d.rooms["match"], s).map(|m| Value::Object(m).to_string()).map_err(|e| (e.status, e.field));
        assert_eq!(live(r#"{"left":true}"#), Ok(r#"{"left":true}"#.into()));
        assert_eq!(live(r#"{"left":null,"turn":-1}"#), Ok(r#"{"left":null,"turn":-1}"#.into()), "a required one may be cleared too");
        assert_eq!(live(r#"{"turn":2}"#), Err((400, Some("turn".into()))));
        assert_eq!(live(r#"{"up":true}"#), Err((400, Some("up".into()))));
        assert_eq!(live("[]"), Err((400, None)));
        assert_eq!(live(&format!("{{\"left\":{}true}}", " ".repeat(MAX_LIVE))), Err((413, None)));
    }
}
