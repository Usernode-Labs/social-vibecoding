//! Values in and out.
//!
//! IN: a request's values become text parameters (the data service sends
//! every parameter as text and Postgres reads it as the type the statement
//! casts it to), checked here against the column first, so a wrong type is
//! a 400 naming the column rather than a Postgres error: `int`, `ref` and
//! `user` are integers within ±(2^53−1), `number` a finite number, `bool`
//! true or false, `timestamp` ISO 8601 with its offset (`Z` or `±hh:mm`),
//! `date` `YYYY-MM-DD`, `json` any JSON, `text` and `zone` strings within
//! their length and without NUL. A body's values are JSON; a filter's are
//! the text after `col.op.` (B4), read by the column's type.
//!
//! OUT: the data service answers values as node-pg would (README, "Data
//! service"): int8 as a string, timestamps as epoch milliseconds, dates as
//! text, json as JSON. A row is written as B4 says: `int` (and `id`, `ref`,
//! `user`) as a JSON number, `timestamp` as ISO 8601 in UTC with
//! milliseconds, `date` as `YYYY-MM-DD`, `json` as JSON.

use crate::decl::{ColType, Column};
use serde_json::Value;
use std::fmt::Write as _;

/// ±(2^53−1): what a JSON number holds exactly (B4); the schema checks it too.
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;

/// Why a value was refused, for a 400 naming its column.
pub type Refusal = String;

fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        _ => 0,
    }
}

fn digits(s: &[u8]) -> Option<u32> {
    if s.is_empty() || !s.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(s).ok()?.parse().ok()
}

/// `YYYY-MM-DD`, a real day of a year 1 to 9999.
pub fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let (Some(y), Some(m), Some(d)) = (digits(&b[0..4]), digits(&b[5..7]), digits(&b[8..10])) else { return false };
    y >= 1 && (1..=12).contains(&m) && d >= 1 && d <= days_in_month(y as i64, m)
}

/// ISO 8601 with an offset: `YYYY-MM-DD(T| )HH:MM[:SS[.f{1,9}]](Z|±HH[:MM])`.
/// Without an offset the time would be read in the session's zone.
pub fn valid_timestamp(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 17 || !valid_date(&s[..10]) || !matches!(b[10], b'T' | b't' | b' ') {
        return false;
    }
    let rest = &b[11..];
    let (Some(h), Some(mi)) = (digits(rest.get(0..2).unwrap_or_default()), digits(rest.get(3..5).unwrap_or_default())) else { return false };
    if rest.get(2) != Some(&b':') || h > 23 || mi > 59 {
        return false;
    }
    let mut i = 5;
    if rest.get(i) == Some(&b':') {
        let Some(sec) = digits(rest.get(i + 1..i + 3).unwrap_or_default()) else { return false };
        if sec > 59 {
            return false;
        }
        i += 3;
        if rest.get(i) == Some(&b'.') {
            let n = rest[i + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
            if !(1..=9).contains(&n) {
                return false;
            }
            i += 1 + n;
        }
    }
    match &rest[i..] {
        [b'Z' | b'z'] => true,
        [b'+' | b'-', tail @ ..] => {
            let (hh, mm) = match tail {
                [a, b2] => (digits(&[*a, *b2]), Some(0)),
                [a, b2, b':', c, d] => (digits(&[*a, *b2]), digits(&[*c, *d])),
                [a, b2, c, d] => (digits(&[*a, *b2]), digits(&[*c, *d])),
                _ => (None, None),
            };
            matches!((hh, mm), (Some(hh), Some(mm)) if hh <= 15 && mm <= 59)
        }
        _ => false,
    }
}

fn integer_of(v: &Value) -> Option<i64> {
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    let f = v.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= MAX_SAFE as f64).then_some(f as i64)
}

/// A finite number as its shortest text: a whole number without `.0`.
fn number_text(f: f64) -> String {
    if f.fract() == 0.0 && f.abs() < 1e15 {
        return format!("{}", f as i64);
    }
    serde_json::Number::from_f64(f).map(|n| n.to_string()).unwrap_or_else(|| "0".into())
}

fn text_ok(c: &Column, s: &str) -> Result<(), Refusal> {
    if s.contains('\0') {
        return Err("may not hold a NUL character".into());
    }
    if let Some(max) = c.max_length {
        // Characters as Postgres counts them (code points).
        if s.chars().count() as u64 > max {
            return Err(format!("is longer than {max} characters"));
        }
    }
    Ok(())
}

fn range_ok(c: &Column, f: f64) -> Result<(), Refusal> {
    if let Some(min) = c.min {
        if f < min {
            return Err(format!("is below its minimum, {}", number_text(min)));
        }
    }
    if let Some(max) = c.max {
        if f > max {
            return Err(format!("is above its maximum, {}", number_text(max)));
        }
    }
    Ok(())
}

fn one_of_ok(c: &Column, v: &Value) -> Result<(), Refusal> {
    let Some(list) = &c.one_of else { return Ok(()) };
    let same = |a: &Value| match (a.as_f64(), v.as_f64()) {
        (Some(x), Some(y)) => x == y,
        _ => a == v,
    };
    if list.iter().any(same) {
        Ok(())
    } else {
        Err("is not one of the values the column allows".into())
    }
}

/// A body's value for `c` as a text parameter (None for null). `null` on a
/// required column is refused; the caller decides whether a column may be
/// written at all.
pub fn from_json(c: &Column, v: &Value) -> Result<Option<String>, Refusal> {
    if v.is_null() {
        return if c.required { Err("is required".into()) } else { Ok(None) };
    }
    let text = match c.ty {
        ColType::Text | ColType::Zone => {
            let s = v.as_str().ok_or("must be a string")?;
            text_ok(c, s)?;
            s.to_string()
        }
        ColType::Int | ColType::Ref | ColType::User => {
            let i = integer_of(v).ok_or("must be an integer")?;
            if i.abs() > MAX_SAFE {
                return Err("is outside ±9007199254740991".into());
            }
            range_ok(c, i as f64)?;
            i.to_string()
        }
        ColType::Number => {
            let f = v.as_f64().filter(|f| f.is_finite()).ok_or("must be a number")?;
            range_ok(c, f)?;
            number_text(f)
        }
        ColType::Bool => v.as_bool().ok_or("must be true or false")?.to_string(),
        ColType::Timestamp => {
            let s = v.as_str().filter(|s| valid_timestamp(s)).ok_or("must be an ISO 8601 time with its offset, as 2026-12-09T10:00:00Z")?;
            s.to_string()
        }
        ColType::Date => {
            let s = v.as_str().filter(|s| valid_date(s)).ok_or("must be a date, YYYY-MM-DD")?;
            s.to_string()
        }
        ColType::Json => {
            let s = v.to_string();
            if s.contains("\\u0000") {
                return Err("may not hold a NUL character".into());
            }
            s
        }
    };
    one_of_ok(c, v)?;
    Ok(Some(text))
}

/// A filter's value for `c`, written as text after `col.op.` (B4).
pub fn from_filter_text(c: &Column, s: &str) -> Result<String, Refusal> {
    match c.ty {
        ColType::Text | ColType::Zone => {
            if s.contains('\0') {
                return Err("may not hold a NUL character".into());
            }
            if s.chars().count() as u64 > crate::decl::DEFAULT_MAX_LENGTH {
                return Err("is too long".into());
            }
            Ok(s.to_string())
        }
        ColType::Int | ColType::Ref | ColType::User => {
            let i: i64 = s.parse().map_err(|_| "must be an integer")?;
            if i.abs() > MAX_SAFE {
                return Err("is outside ±9007199254740991".into());
            }
            Ok(i.to_string())
        }
        ColType::Number => {
            let f: f64 = s.parse().ok().filter(|f: &f64| f.is_finite()).ok_or("must be a number")?;
            Ok(number_text(f))
        }
        ColType::Bool => match s {
            "true" | "false" => Ok(s.to_string()),
            _ => Err("must be true or false".into()),
        },
        ColType::Timestamp if valid_timestamp(s) => Ok(s.to_string()),
        ColType::Timestamp => Err("must be an ISO 8601 time with its offset".into()),
        ColType::Date if valid_date(s) => Ok(s.to_string()),
        ColType::Date => Err("must be a date, YYYY-MM-DD".into()),
        ColType::Json => Err("cannot be filtered on".into()),
    }
}

/// An `in` list's value: JSON, as in a body (null is refused: `null.true` says that).
pub fn from_filter_json(c: &Column, v: &Value) -> Result<String, Refusal> {
    if v.is_null() {
        return Err("lists null in `in`; use `null.true`".into());
    }
    let probe = Column { required: false, one_of: None, min: None, max: None, max_length: c.max_length.map(|_| crate::decl::DEFAULT_MAX_LENGTH), ..c.clone() };
    from_json(&probe, v).map(|t| t.unwrap_or_default())
}

/// Epoch milliseconds as ISO 8601 in UTC, `2026-12-09T10:00:00.000Z`.
pub fn iso_of_ms(ms: i64) -> String {
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (s, milli) = (rem / 1000, rem % 1000);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", s / 3600, (s / 60) % 60, s % 60)
}

/// Writes one value the data service answered, shaped for `ty`.
pub fn write_out(o: &mut String, ty: ColType, v: &Value) {
    match (ty, v) {
        (_, Value::Null) => o.push_str("null"),
        // int8 arrives as a string of digits: a JSON number (within ±2^53−1 by the schema).
        (ColType::Int | ColType::Ref | ColType::User, Value::String(s)) if s.parse::<i64>().is_ok() => o.push_str(s),
        (ColType::Timestamp, Value::Number(n)) => match n.as_i64() {
            Some(ms) => {
                let _ = write!(o, "\"{}\"", iso_of_ms(ms));
            }
            None => o.push_str(&v.to_string()),
        },
        _ => o.push_str(&v.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decl::tests::sample;
    use serde_json::json;

    fn col(name: &str) -> Column {
        sample().tables["items"].column(name).unwrap().clone()
    }

    #[test]
    fn dates_and_times() {
        for ok in ["2026-12-09", "2024-02-29", "0001-01-01", "9999-12-31"] {
            assert!(valid_date(ok), "{ok}");
        }
        for bad in ["2026-2-09", "2026-02-30", "2023-02-29", "2026-13-01", "0000-01-01", "2026-12-09T", "20261209", "2026-12-0x", "2100-02-29"] {
            assert!(!valid_date(bad), "{bad}");
        }
        for ok in [
            "2026-12-09T10:00Z",
            "2026-12-09T10:00:00Z",
            "2026-12-09T10:00:00.123Z",
            "2026-12-09T10:00:00.123456789Z",
            "2026-12-09 10:00:00+01:00",
            "2026-12-09T23:59:59-03",
            "2026-12-09T10:00:00+0530",
            "2026-12-09t10:00:00z",
        ] {
            assert!(valid_timestamp(ok), "{ok}");
        }
        for bad in [
            "2026-12-09T10:00:00",
            "2026-12-09",
            "2026-12-09T24:00:00Z",
            "2026-12-09T10:60:00Z",
            "2026-12-09T10:00:61Z",
            "2026-12-09T10:00:00.Z",
            "2026-12-09T10:00:00.1234567890Z",
            "2026-12-09T10:00:00+16:00",
            "2026-12-09T10:00:00+01:0",
            "2026-12-09T10:00:00 Z",
            "2026-12-09T10:00:00Z; DROP",
            "2026-02-30T10:00:00Z",
        ] {
            assert!(!valid_timestamp(bad), "{bad}");
        }
    }

    #[test]
    fn body_values_by_type() {
        assert_eq!(from_json(&col("title"), &json!("Milk")).unwrap().as_deref(), Some("Milk"));
        assert_eq!(from_json(&col("title"), &json!(null)).unwrap_err(), "is required");
        assert_eq!(from_json(&col("title"), &json!(3)).unwrap_err(), "must be a string");
        assert!(from_json(&col("title"), &json!("a\u{0}b")).unwrap_err().contains("NUL"));
        assert!(from_json(&col("title"), &json!("x".repeat(10_001))).unwrap_err().contains("longer than 10000"));
        assert!(from_json(&col("title"), &json!("é".repeat(10_000))).is_ok(), "characters, not bytes");
        assert_eq!(from_json(&col("list"), &json!(12)).unwrap().as_deref(), Some("12"));
        assert_eq!(from_json(&col("list"), &json!(12.0)).unwrap().as_deref(), Some("12"));
        assert_eq!(from_json(&col("list"), &json!(1.5)).unwrap_err(), "must be an integer");
        assert_eq!(from_json(&col("list"), &json!("12")).unwrap_err(), "must be an integer");
        assert!(from_json(&col("who"), &json!(9_007_199_254_740_992i64)).unwrap_err().contains("outside"));
        assert_eq!(from_json(&col("who"), &json!(-9_007_199_254_740_991i64)).unwrap().as_deref(), Some("-9007199254740991"));
        assert_eq!(from_json(&col("done"), &json!(null)).unwrap(), None);
        assert_eq!(from_json(&col("done"), &json!(true)).unwrap().as_deref(), Some("true"));
        assert_eq!(from_json(&col("done"), &json!("true")).unwrap_err(), "must be true or false");
        assert_eq!(from_json(&col("rank"), &json!(2.5)).unwrap().as_deref(), Some("2.5"));
        assert!(from_json(&col("rank"), &json!(-1)).unwrap_err().contains("minimum"));
        assert!(from_json(&col("rank"), &json!(101)).unwrap_err().contains("maximum"));
        assert_eq!(from_json(&col("size"), &json!(2)).unwrap().as_deref(), Some("2"));
        assert!(from_json(&col("size"), &json!(4)).unwrap_err().contains("one of"));
        assert_eq!(from_json(&col("due"), &json!("2026-12-09T10:00:00.000Z")).unwrap().as_deref(), Some("2026-12-09T10:00:00.000Z"));
        assert!(from_json(&col("due"), &json!("2026-12-09T10:00:00")).is_err(), "no offset");
        assert!(from_json(&col("due"), &json!(1_800_000_000_000i64)).is_err(), "not epoch numbers");
        assert_eq!(from_json(&col("day"), &json!("2026-12-09")).unwrap().as_deref(), Some("2026-12-09"));
        assert!(from_json(&col("day"), &json!("09/12/2026")).is_err());
        assert_eq!(from_json(&col("meta"), &json!({"a": [1, "x"]})).unwrap().as_deref(), Some(r#"{"a":[1,"x"]}"#));
        assert!(from_json(&col("meta"), &json!({"a": "\u{0}"})).is_err(), "jsonb refuses \\u0000");
        assert_eq!(from_json(&col("tz"), &json!("Asia/Calcutta")).unwrap().as_deref(), Some("Asia/Calcutta"));
        assert!(from_json(&col("tz"), &json!("x".repeat(65))).is_err());
    }

    #[test]
    fn filter_values_by_type() {
        assert_eq!(from_filter_text(&col("title"), "a.b,c").unwrap(), "a.b,c");
        assert_eq!(from_filter_text(&col("title"), "").unwrap(), "");
        assert_eq!(from_filter_text(&col("list"), "12").unwrap(), "12");
        assert!(from_filter_text(&col("list"), "12.5").is_err());
        assert!(from_filter_text(&col("list"), "").is_err());
        assert_eq!(from_filter_text(&col("rank"), "1.50").unwrap(), "1.5");
        assert!(from_filter_text(&col("rank"), "NaN").is_err());
        assert!(from_filter_text(&col("rank"), "inf").is_err());
        assert_eq!(from_filter_text(&col("done"), "false").unwrap(), "false");
        assert!(from_filter_text(&col("done"), "0").is_err());
        assert!(from_filter_text(&col("due"), "2026-12-09T10:00:00Z").is_ok());
        assert!(from_filter_text(&col("day"), "2026-12-32").is_err());
        assert!(from_filter_text(&col("meta"), "{}").is_err());
        // `in` values are JSON; a filter is not held to a column's own rules (a long
        // title can be looked for, a value outside oneOf matches nothing).
        assert_eq!(from_filter_json(&col("title"), &json!("x".repeat(90))).unwrap().len(), 90);
        assert_eq!(from_filter_json(&col("size"), &json!(7)).unwrap(), "7");
        assert!(from_filter_json(&col("list"), &json!(null)).is_err());
        assert!(from_filter_json(&col("list"), &json!("1")).is_err());
    }

    #[test]
    fn values_out() {
        let out = |ty, v: Value| {
            let mut o = String::new();
            write_out(&mut o, ty, &v);
            o
        };
        assert_eq!(out(ColType::Int, json!("42")), "42");
        assert_eq!(out(ColType::Ref, json!("-9007199254740991")), "-9007199254740991");
        assert_eq!(out(ColType::User, json!(null)), "null");
        assert_eq!(out(ColType::Timestamp, json!(0)), "\"1970-01-01T00:00:00.000Z\"");
        assert_eq!(out(ColType::Timestamp, json!(1_796_820_812_345i64)), "\"2026-12-09T12:53:32.345Z\"");
        assert_eq!(out(ColType::Timestamp, json!(-1)), "\"1969-12-31T23:59:59.999Z\"");
        assert_eq!(out(ColType::Timestamp, json!(951_782_400_000i64)), "\"2000-02-29T00:00:00.000Z\"");
        assert_eq!(out(ColType::Timestamp, json!("infinity")), "\"infinity\"");
        assert_eq!(out(ColType::Date, json!("2026-12-09")), "\"2026-12-09\"");
        assert_eq!(out(ColType::Json, json!({"a": [1]})), r#"{"a":[1]}"#);
        assert_eq!(out(ColType::Number, json!(1.5)), "1.5");
        assert_eq!(out(ColType::Bool, json!(false)), "false");
        assert_eq!(out(ColType::Text, json!("a\"b")), r#""a\"b""#);
    }
}
