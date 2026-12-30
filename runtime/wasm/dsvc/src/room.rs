//! Rooms (`_homeroom_rooms`, src/framework2/schema/platform.js): what a
//! runner holding one keeps in the database, with a `room` pass.
//!
//!   `{pass, r, room: {do: "take", name, row}}`                 a runner opens the room: `{gen, version, state}`
//!   `{pass, r, room: {do: "save", name, row, gen, version, state}}`
//!   `{pass, r, room: {do: "check", name, row, gen}}`           is it still this runner's?
//!   `{pass, r, room: {do: "key", name, row}}`                  the person's key in it: `{key}`
//!   `{pass, r, s, p, ro: true, visitor?}`                      a read as the person, as `tables` has it
//!   the frames of FN (fw.rs)                                   an action, `fn` its name `<room>.<action>`;
//!                                                              its `commit` carries `room` as `save` does
//!
//! ONE OWNER. `take` raises the room's `gen`, and `save` and an action's
//! commit write only where `gen` is still theirs. A runner that lost the
//! room is answered `code: "moved"`: it can keep nothing and confirm
//! nothing, whatever it believes. Two runners may both think they have a
//! room for a moment; only the later one can save.
//!
//! AN ACTION's rows, the room's state after it and its answer commit
//! together, or none does. Its answer is kept even when no row changed, so
//! that one sent again is answered with the first's.
//!
//! These are the service's own statements, run as `<db>_fn`, the only role
//! that reaches the two tables. None of them counts as a change to an app
//! table, so a room that saves once a second wakes no list.

use crate::fw::{self, STATEMENT_LIMIT};
use crate::pool::{Conn, Held, Target};
use crate::service::{Req, Service};
use crate::sql::{self, Text};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use tokio_postgres::types::ToSql;
use tokio_postgres::Row;
use wasm_common::pass::{Pass, Role};

/// A room's saved state, at most, in bytes of JSON.
const STATE_MAX: usize = 64 << 10;

const TAKE: &str = "INSERT INTO public._homeroom_rooms AS r (room, \"row\", gen) VALUES ($1, $2, 1) \
  ON CONFLICT (room, \"row\") DO UPDATE SET gen = r.gen + 1, at = pg_catalog.now() RETURNING gen::text, version::text, state";
const SAVE: &str = "UPDATE public._homeroom_rooms SET state = $4, version = $5, at = pg_catalog.now() WHERE room = $1 AND \"row\" = $2 AND gen = $3 RETURNING gen::text";
const CHECK: &str = "SELECT gen::text FROM public._homeroom_rooms WHERE room = $1 AND \"row\" = $2 AND gen = $3";
const THERE: &str = "SELECT gen::text FROM public._homeroom_rooms WHERE room = $1 AND \"row\" = $2";
const KEY: &str = "INSERT INTO public._homeroom_room_people AS p (room, \"row\", user_id, key) \
  VALUES ($1, $2, $3, 'p' || pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 12)) \
  ON CONFLICT (room, \"row\", user_id) DO UPDATE SET key = p.key RETURNING key";
/// The plan by the key, whatever the table's size: a serializable
/// transaction that read all of it would clash with every other room's.
const BY_KEY: &str = "SET LOCAL enable_seqscan = off";

#[derive(Deserialize)]
pub struct RoomFrame {
    #[serde(default, rename = "do")]
    pub what: String,
    pub name: String,
    pub row: i64,
    #[serde(default)]
    pub gen: i64,
    #[serde(default)]
    pub version: i32,
    #[serde(default)]
    pub state: Option<String>,
}

/// How an action's save went.
pub enum Kept {
    Yes,
    /// The action deleted the room's row, and the room with it.
    Gone,
    Moved,
}

/// `declarations.js` ROOM_NAME_RE, for a room's name and an action's.
fn is_room_name(s: &str) -> bool {
    s.len() <= 31 && s.starts_with(|c: char| c.is_ascii_lowercase()) && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// `<room>.<action>`, which no function's name can be. It holds no quote.
pub fn is_action_name(s: &str) -> bool {
    s.split_once('.').is_some_and(|(room, action)| is_room_name(room) && is_room_name(action))
}

pub fn moved() -> String {
    json!({ "e": "the room is another runner's now", "code": "moved" }).to_string()
}

impl RoomFrame {
    pub fn wrong(&self) -> Option<String> {
        if !is_room_name(&self.name) || self.row < 1 {
            return Some(fw::refused("a room is named by its name and its row"));
        }
        if self.state.as_ref().is_some_and(|s| s.len() > STATE_MAX) {
            return Some(json!({ "e": format!("a room's state is at most {} KB", STATE_MAX >> 10), "code": "too_large" }).to_string());
        }
        None
    }

    /// `$1` and `$2` of every statement, then `more`.
    fn args(&self, more: Vec<Option<String>>) -> Vec<Text> {
        [Some(self.name.clone()), Some(self.row.to_string())].into_iter().chain(more).map(Text).collect()
    }

    fn saved(&self) -> Vec<Text> {
        self.args(vec![Some(self.gen.to_string()), Some(self.state.clone().unwrap_or_else(|| "null".into())), Some(self.version.to_string())])
    }
}

async fn one(conn: &mut Conn, sql_text: &str, args: &[Text]) -> Result<Option<Row>, tokio_postgres::Error> {
    let st = conn.prepare(sql_text).await?;
    let token = conn.cancel_token();
    let args: Vec<&(dyn ToSql + Sync)> = args.iter().map(|a| a as &(dyn ToSql + Sync)).collect();
    sql::limited(token, STATEMENT_LIMIT, conn.client.query_opt(&st, &args)).await
}

/// The room's state, in the action's transaction (as `<db>_fn`).
pub async fn keep(conn: &mut Conn, room: &RoomFrame) -> Result<Kept, tokio_postgres::Error> {
    conn.client.batch_execute(BY_KEY).await?;
    if one(conn, SAVE, &room.saved()).await?.is_some() {
        return Ok(Kept::Yes);
    }
    Ok(if one(conn, THERE, &room.args(vec![])).await?.is_some() { Kept::Moved } else { Kept::Gone })
}

impl Service {
    /// A frame with a `room` pass.
    pub async fn room(&self, pass: &Pass, mut q: Req, held: &mut HashMap<(u64, u32), Held>) -> String {
        if q.tx.is_none() && q.c == 0 {
            if let Some(room) = q.room.take() {
                if q.s.is_some() || q.b.is_some() {
                    return fw::refused("a room's frame carries no statement");
                }
                return self.room_frame(pass, &room).await;
            }
            if q.ro {
                return self.tables(pass, q).await;
            }
        }
        self.call(pass, q, held).await
    }

    async fn room_frame(&self, pass: &Pass, room: &RoomFrame) -> String {
        if let Some(e) = room.wrong() {
            return e;
        }
        let (sql_text, args) = match room.what.as_str() {
            "take" => (TAKE, room.args(vec![])),
            "save" => (SAVE, room.saved()),
            "check" => (CHECK, room.args(vec![Some(room.gen.to_string())])),
            "key" => match (pass.role, pass.user) {
                (Some(Role::Member | Role::Admin), Some(user)) => (KEY, room.args(vec![Some(user.to_string())])),
                _ => return fw::refused("only the project's members take part in a room"),
            },
            other => return fw::refused(format!("a room's frame is take, save, check or key, not {other:?}")),
        };
        let mut h = match self.pools.get(&Target::new(&pass.db)).await {
            Ok(h) => h,
            Err(e) => {
                self.pools.log_failure(&pass.db, &e);
                return json!({ "e": e.to_string() }).to_string();
            }
        };
        match one(h.conn(), sql_text, &args).await {
            Ok(None) => moved(),
            Ok(Some(row)) => {
                let cell = |i: usize| row.get::<_, Option<String>>(i);
                let number = |i: usize| cell(i).and_then(|n| n.parse::<i64>().ok());
                match room.what.as_str() {
                    "take" => json!({ "gen": number(0), "version": number(1), "state": cell(2) }).to_string(),
                    "key" => json!({ "key": cell(0) }).to_string(),
                    _ => "{\"ok\":true}".into(),
                }
            }
            Err(e) => {
                if sql::is_stale_plan_error(&e) {
                    h.conn().forget(sql_text);
                }
                sql::error_json(&e).to_string()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_action_is_named_with_its_room() {
        for ok in ["match.finish", "m.a", "aB1.cD2"] {
            assert!(is_action_name(ok), "{ok}");
        }
        let long = format!("{}.a", "a".repeat(32));
        for bad in ["match", "match.", ".finish", "a.b.c", "Match.a", "a.B", "a_b.c", "a.b'", "a. b", long.as_str()] {
            assert!(!is_action_name(bad), "{bad}");
        }
    }

    #[test]
    fn a_frame_names_its_room_and_keeps_to_the_size() {
        let f = |v: serde_json::Value| serde_json::from_value::<RoomFrame>(v).unwrap();
        assert!(f(json!({ "do": "take", "name": "match", "row": 5 })).wrong().is_none());
        assert!(f(json!({ "name": "Match", "row": 5 })).wrong().unwrap().contains("named by"));
        assert!(f(json!({ "name": "match", "row": 0 })).wrong().is_some());
        let state = |n: usize| f(json!({ "name": "match", "row": 5, "state": "x".repeat(n) })).wrong();
        assert!(state(STATE_MAX).is_none());
        assert!(state(STATE_MAX + 1).unwrap().contains("too_large"));
    }
}
