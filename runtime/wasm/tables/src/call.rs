//! A function call's request, for the runner: who may make it and what its
//! input may be. It lives here because a parameter is declared as a column
//! is, and is held to the same rules (`values.rs`).

use crate::decl::{Caller, Function};
use crate::reply::ApiError;
use crate::values;
use serde_json::{Map, Value};
use wasm_common::pass::Role;

/// The most a call's input may be.
pub const MAX_INPUT: usize = 1 << 20;
const PREFIX: &str = "/_homeroom/v1/f/";

/// The function a path names: `/_homeroom/v1/f/<name>`, nothing after it.
pub fn name_of(path: &str) -> Option<&str> {
    path.strip_prefix(PREFIX).filter(|n| crate::decl::valid_function_name(n))
}

/// Guests and people who have not joined are answered as for a table write.
pub fn may_call(call: Caller, role: Role) -> Result<(), ApiError> {
    match (call, role) {
        (_, Role::Guest) => Err(ApiError::new(401, "account_required", "sign in to do this")),
        (_, Role::SignedIn) => Err(ApiError::new(403, "join_required", "join this community to do this")),
        (Caller::Admin, Role::Member) => Err(ApiError::forbidden("only the project's admins may do this")),
        (_, Role::Member | Role::Admin) => Ok(()),
    }
}

/// The input as the function gets it: every parameter checked, and an
/// optional one left out given as null. An empty body is no parameters.
pub fn check_input(f: &Function, body: &[u8]) -> Result<Value, ApiError> {
    if body.len() > MAX_INPUT {
        return Err(too_large());
    }
    let v: Value = if body.iter().all(u8::is_ascii_whitespace) {
        Value::Object(Map::new())
    } else {
        serde_json::from_slice(body).map_err(|_| ApiError::bad_request("the body is not JSON", None))?
    };
    let Value::Object(mut given) = v else { return Err(ApiError::bad_request("the input is an object of the function's parameters", None)) };
    if let Some(k) = given.keys().find(|k| !f.input.iter().any(|c| c.name == **k)) {
        return Err(ApiError::bad_request(format!("unknown parameter {k:?}"), Some(k)));
    }
    let mut out = Map::new();
    for c in &f.input {
        let v = given.remove(&c.name).unwrap_or(Value::Null);
        let text = values::from_json(c, &v).map_err(|why| ApiError::bad_request(format!("{} {why}", c.name), Some(&c.name)))?;
        // 12.0 is 12: the integer the rule read.
        let whole = text.filter(|_| c.ty.is_integer()).and_then(|t| t.parse::<i64>().ok());
        out.insert(c.name.clone(), whole.map_or(v, Value::from));
    }
    Ok(Value::Object(out))
}

pub fn too_large() -> ApiError {
    ApiError::new(413, "too_large", format!("a function's input is at most {} MiB", MAX_INPUT >> 20))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn function() -> Function {
        let d = crate::decl::parse(
            br#"{ "v": 1, "tables": { "shifts": { "read": "members", "write": "owner", "columns": {} } },
                 "functions": {
                   "claimPlace": { "call": "members", "allow": { "shifts": ["edit"] }, "input": {
                     "shift": { "type": "ref", "to": "shifts", "required": true },
                     "note": { "type": "text", "maxLength": 5 },
                     "size": { "type": "int", "min": 1, "max": 3 },
                     "at": { "type": "timestamp" }, "more": { "type": "json" } } },
                   "closeAll": { "call": "admin", "input": {} } } }"#,
        )
        .unwrap();
        assert_eq!(d.functions["closeAll"], Function { call: Caller::Admin, input: vec![] });
        d.functions["claimPlace"].clone()
    }

    #[test]
    fn paths_name_functions() {
        assert_eq!(name_of("/_homeroom/v1/f/claimPlace"), Some("claimPlace"));
        for bad in ["/_homeroom/v1/f/", "/_homeroom/v1/f/a/b", "/_homeroom/v1/f/Claim", "/_homeroom/v1/f/a-b", "/_homeroom/v1/t/a"] {
            assert_eq!(name_of(bad), None, "{bad}");
        }
    }

    #[test]
    fn who_may_call() {
        let s = |c, r| may_call(c, r).err().map(|e| (e.status, e.code));
        assert_eq!(s(Caller::Members, Role::Guest), Some((401, "account_required")));
        assert_eq!(s(Caller::Admin, Role::SignedIn), Some((403, "join_required")));
        assert_eq!(s(Caller::Admin, Role::Member), Some((403, "forbidden")));
        assert_eq!(s(Caller::Members, Role::Member), None);
        assert_eq!(s(Caller::Admin, Role::Admin), None);
    }

    #[test]
    fn input_follows_its_declaration() {
        let f = function();
        let ok = |b: &str| check_input(&f, b.as_bytes()).unwrap();
        let no = |b: &str| check_input(&f, b.as_bytes()).map(|v| v.to_string()).unwrap_err();
        assert_eq!(ok(r#"{"shift":12.0,"note":"hi","more":{"a":[1]}}"#), json!({ "shift": 12, "note": "hi", "size": null, "at": null, "more": { "a": [1] } }));
        assert_eq!(no("").field.as_deref(), Some("shift"));
        assert_eq!(no(r#"{"shift":null}"#).field.as_deref(), Some("shift"));
        assert_eq!(no(r#"{"shift":"12"}"#).message, "shift must be an integer");
        assert_eq!(no(r#"{"shift":1,"note":"too long"}"#).field.as_deref(), Some("note"));
        assert_eq!(no(r#"{"shift":1,"size":4}"#).field.as_deref(), Some("size"));
        assert_eq!(no(r#"{"shift":1,"at":"tomorrow"}"#).field.as_deref(), Some("at"));
        assert_eq!(no(r#"{"shift":1,"user":7}"#).field.as_deref(), Some("user"));
        assert_eq!((no("[1]").status, no("{").status), (400, 400));
        assert_eq!(check_input(&f, &vec![b' '; MAX_INPUT + 1]).unwrap_err().status, 413);
    }
}
