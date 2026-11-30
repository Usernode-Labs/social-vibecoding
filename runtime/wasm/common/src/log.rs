//! Structured logs: one JSON object per line on stderr, with a UTC time.

use serde_json::{Map, Value};
use std::io::Write;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// `2026-11-27T14:55:01.123Z`
pub fn utc_now() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem / 60) % 60,
        rem % 60,
        d.subsec_millis()
    )
}

/// Lines waiting to be written, when batching is on (`batch`).
static BATCH: Mutex<Option<Vec<u8>>> = Mutex::new(None);
/// A batch is written at once past this size.
const BATCH_MAX: usize = 64 << 10;

/// From now on, lines are written in batches: every `every`, or sooner once
/// 64 KiB are waiting; an error line is written at once with what waits.
/// Every line is kept. In a Kata microVM each write to stderr leaves the VM
/// through the agent and the host's shim, and one write per request cost
/// the runner's VM about a millisecond of CPU per request (measured on the
/// cluster, 30 Nov 2026).
pub fn batch(every: Duration) {
    *BATCH.lock().unwrap() = Some(Vec::with_capacity(BATCH_MAX));
    std::thread::Builder::new()
        .name("log".into())
        .spawn(move || loop {
            std::thread::sleep(every);
            flush();
        })
        .expect("the log thread");
}

/// Writes what waits.
pub fn flush() {
    let out = BATCH.lock().unwrap().as_mut().map(std::mem::take);
    if let Some(out) = out.filter(|o| !o.is_empty()) {
        let _ = std::io::stderr().lock().write_all(&out);
    }
}

/// Writes `{"t":…,"lvl":…,"msg":…, ...fields}` as one line.
pub fn line(level: &str, msg: &str, fields: Value) {
    let mut m = Map::new();
    m.insert("t".into(), Value::String(utc_now()));
    m.insert("lvl".into(), Value::String(level.into()));
    m.insert("msg".into(), Value::String(msg.into()));
    if let Value::Object(f) = fields {
        for (k, v) in f {
            m.insert(k, v);
        }
    }
    let mut s = Value::Object(m).to_string();
    s.push('\n');
    {
        let mut b = BATCH.lock().unwrap();
        if let Some(buf) = b.as_mut() {
            buf.extend_from_slice(s.as_bytes());
            let full = buf.len() >= BATCH_MAX;
            drop(b);
            if full || level == "error" {
                flush();
            }
            return;
        }
    }
    let _ = std::io::stderr().lock().write_all(s.as_bytes());
}

pub fn info(msg: &str, fields: Value) {
    line("info", msg, fields)
}
pub fn warn(msg: &str, fields: Value) {
    line("warn", msg, fields)
}
pub fn error(msg: &str, fields: Value) {
    line("error", msg, fields)
}

#[cfg(test)]
mod tests {
    #[test]
    fn batched_lines_wait_for_a_flush() {
        super::BATCH.lock().unwrap().replace(Vec::new());
        super::info("one", serde_json::json!({ "a": 1 }));
        super::info("two", serde_json::json!({}));
        let waiting = String::from_utf8(super::BATCH.lock().unwrap().clone().unwrap()).unwrap();
        assert_eq!(waiting.lines().count(), 2);
        assert!(waiting.contains("\"msg\":\"one\"") && waiting.contains("\"a\":1"));
        super::flush();
        assert!(super::BATCH.lock().unwrap().as_ref().unwrap().is_empty());
        *super::BATCH.lock().unwrap() = None;
    }

    #[test]
    fn time_shape() {
        let t = super::utc_now();
        assert_eq!(t.len(), 24);
        assert!(t.ends_with('Z') && &t[4..5] == "-" && &t[10..11] == "T");
    }
}
