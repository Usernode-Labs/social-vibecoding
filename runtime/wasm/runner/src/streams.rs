//! Live updates: the event streams the runner keeps open.
//!
//! An app built on Homeroom says "something changed" to every open screen
//! through `live-updates.js`: `GET /api/changes` is an event stream, and
//! after every write to `/api/*` that succeeds, each open stream gets
//! `event: change`, a few close together sent as one. On Node the app's one
//! process holds the streams. A Wasm instance runs nothing after its answer
//! (a warm one only waits for its next request), so it cannot: it answers
//! the stream's head and stops. Until this module, the runner then
//! closed the stream, and every open page reconnected after its 3-second
//! retry and fetched its whole screen again, about 40 requests a minute per
//! open page whether anything changed or not (seen on the pilot, 1 Dec 2026).
//!
//! So the runner keeps the stream itself: what the app wrote goes out first,
//! a comment line every `heartbeat` keeps the proxies in front from closing
//! it as idle (Homeroom's close an idle connection at 60 seconds), and the
//! runner sends `event: change` after every successful write it answers for
//! the same app database, batched as `live-updates.js` batches. It needs every
//! write of an app database to reach the runner that holds its streams: the
//! app gate sends each twin to one runner (scripts/app-gate.js, pickRunner).
//!
//! Limits: at most `max` streams on the runner and `per_app` for one app
//! database; past either, the stream is answered and closed as before, and
//! that page reconnects as it always did. A stream closes after `max_age`,
//! when its page goes, and with the runner; the page then reconnects.

use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

/// An app database: the app and its database, as the pass names them.
pub type Key = (u64, String);
pub type Body = UnsyncBoxBody<Bytes, Infallible>;

/// What `live-updates.js` sends: only that something changed.
pub const CHANGE: &[u8] = b"event: change\ndata: {}\n\n";
/// A comment line: nothing for the page, traffic for the proxies.
pub const HEARTBEAT: &[u8] = b": keep-alive\n\n";
/// Messages a slow page may have waiting before more are skipped.
const QUEUE: usize = 16;

#[derive(Clone, Debug)]
pub struct Config {
    pub max: usize,
    pub per_app: usize,
    pub heartbeat: Duration,
    pub max_age: Duration,
    pub batch: Duration,
}

#[derive(Default)]
struct Inner {
    listeners: HashMap<Key, Vec<(u64, mpsc::Sender<Bytes>)>>,
    pending: HashSet<Key>,
    next: u64,
    total: usize,
}

pub struct Streams {
    cfg: Config,
    inner: Mutex<Inner>,
}

/// Whether an answer is an event stream the runner should keep open.
pub fn is_event_stream(method: &hyper::Method, status: u16, headers: &[(String, String)]) -> bool {
    method == hyper::Method::GET
        && status == 200
        && headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v.trim_start().to_ascii_lowercase().starts_with("text/event-stream"))
}

/// Whether a request is a write `live-updates.js` would announce: a POST,
/// PUT, PATCH or DELETE to `/api/*` answered 2xx.
pub fn is_announced_write(method: &hyper::Method, path: &str, status: u16) -> bool {
    matches!(*method, hyper::Method::POST | hyper::Method::PUT | hyper::Method::PATCH | hyper::Method::DELETE)
        && path.starts_with("/api/")
        && (200..300).contains(&status)
}

impl Streams {
    pub fn new(cfg: Config) -> Arc<Self> {
        Arc::new(Streams { cfg, inner: Mutex::new(Inner::default()) })
    }

    /// Open streams on this runner.
    pub fn count(&self) -> usize {
        self.inner.lock().unwrap().total
    }

    /// A stream for `key` that starts with what the app wrote, kept open; or
    /// None when the runner or the app database is at its limit (the caller
    /// then answers `first` and closes, as without this module).
    pub fn open(self: &Arc<Self>, key: Key, first: Bytes) -> Option<Body> {
        let (tx, mut rx) = mpsc::channel::<Bytes>(QUEUE);
        let id = {
            let mut g = self.inner.lock().unwrap();
            let here = g.listeners.get(&key).map_or(0, |v| v.len());
            if g.total >= self.cfg.max || here >= self.cfg.per_app {
                return None;
            }
            g.next += 1;
            g.total += 1;
            let id = g.next;
            g.listeners.entry(key.clone()).or_default().push((id, tx.clone()));
            id
        };
        if !first.is_empty() {
            let _ = tx.try_send(first);
        }
        // The stream's keeper: heartbeats until the page goes or its age is up.
        let me = self.clone();
        let (beat, age) = (self.cfg.heartbeat, self.cfg.max_age);
        tokio::spawn(async move {
            let until = tokio::time::Instant::now() + age;
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + beat, beat);
            loop {
                tokio::select! {
                    _ = ticks.tick() => {
                        // A full queue skips a heartbeat: the page has traffic waiting anyway.
                        if let Err(mpsc::error::TrySendError::Closed(_)) = tx.try_send(Bytes::from_static(HEARTBEAT)) {
                            break;
                        }
                    }
                    _ = tokio::time::sleep_until(until) => break,
                    _ = tx.closed() => break,
                }
            }
            // Its last sender goes with it, which ends the body: the page reconnects.
            me.remove(&key, id);
        });
        let body = StreamBody::new(futures::stream::poll_fn(move |cx| rx.poll_recv(cx).map(|b| b.map(|b| Ok::<_, Infallible>(Frame::data(b))))));
        Some(body.boxed_unsync())
    }

    /// Something changed in `key`'s app database: every stream open for it
    /// gets `event: change` once `batch` has passed, a few writes close
    /// together sent as one. Nothing happens while nobody is listening.
    pub fn changed(self: &Arc<Self>, key: &Key) {
        {
            let mut g = self.inner.lock().unwrap();
            if !g.listeners.get(key).is_some_and(|v| !v.is_empty()) || !g.pending.insert(key.clone()) {
                return;
            }
        }
        let me = self.clone();
        let key = key.clone();
        let batch = self.cfg.batch;
        tokio::spawn(async move {
            tokio::time::sleep(batch).await;
            let senders: Vec<mpsc::Sender<Bytes>> = {
                let mut g = me.inner.lock().unwrap();
                g.pending.remove(&key);
                g.listeners.get(&key).map(|v| v.iter().map(|(_, s)| s.clone()).collect()).unwrap_or_default()
            };
            for s in senders {
                // A page with a full queue has a change waiting already.
                let _ = s.try_send(Bytes::from_static(CHANGE));
            }
        });
    }

    fn remove(&self, key: &Key, id: u64) {
        let mut g = self.inner.lock().unwrap();
        let mut gone = false;
        if let Some(v) = g.listeners.get_mut(key) {
            let before = v.len();
            v.retain(|(i, _)| *i != id);
            gone = v.len() < before;
            if v.is_empty() {
                g.listeners.remove(key);
            }
        }
        if gone {
            g.total -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn streams(max: usize, per_app: usize) -> Arc<Streams> {
        Streams::new(Config {
            max,
            per_app,
            heartbeat: Duration::from_millis(80),
            max_age: Duration::from_millis(600),
            batch: Duration::from_millis(20),
        })
    }
    fn key(app: u64) -> Key {
        (app, format!("app_db_{app}"))
    }
    async fn next(body: &mut Body) -> Option<Bytes> {
        match tokio::time::timeout(Duration::from_millis(400), body.frame()).await {
            Ok(Some(Ok(f))) => f.into_data().ok(),
            _ => None,
        }
    }

    #[test]
    fn which_answers_and_requests_count() {
        let sse = vec![("Content-Type".to_string(), "text/event-stream; charset=utf-8".to_string())];
        let json = vec![("content-type".to_string(), "application/json".to_string())];
        assert!(is_event_stream(&hyper::Method::GET, 200, &sse));
        assert!(!is_event_stream(&hyper::Method::GET, 401, &sse), "a refused stream closes");
        assert!(!is_event_stream(&hyper::Method::GET, 200, &json));
        assert!(!is_event_stream(&hyper::Method::POST, 200, &sse));
        assert!(is_announced_write(&hyper::Method::POST, "/api/items", 200));
        assert!(is_announced_write(&hyper::Method::DELETE, "/api/items/3", 204));
        assert!(!is_announced_write(&hyper::Method::GET, "/api/list", 200), "a read changes nothing");
        assert!(!is_announced_write(&hyper::Method::POST, "/api/items", 400), "a refused write changes nothing");
        assert!(!is_announced_write(&hyper::Method::POST, "/login", 200), "outside /api/, as live-updates.js");
    }

    #[tokio::test]
    async fn a_stream_starts_with_the_apps_words_and_hears_writes_of_its_app_only() {
        let s = streams(10, 10);
        let mut a = s.open(key(1), Bytes::from_static(b"retry: 3000\n:ok\n\n")).expect("room");
        let mut b = s.open(key(2), Bytes::new()).expect("room");
        assert_eq!(next(&mut a).await.as_deref(), Some(&b"retry: 3000\n:ok\n\n"[..]));
        // Three writes close together: one event.
        s.changed(&key(1));
        s.changed(&key(1));
        s.changed(&key(1));
        assert_eq!(next(&mut a).await.as_deref(), Some(CHANGE));
        let after = next(&mut a).await;
        assert!(after.is_none() || after.as_deref() == Some(HEARTBEAT), "one event for the batch, then only heartbeats: {after:?}");
        // The other app's stream heard nothing but its heartbeat.
        let other = next(&mut b).await;
        assert!(other.is_none() || other.as_deref() == Some(HEARTBEAT), "{other:?}");
        assert_eq!(s.count(), 2);
    }

    #[tokio::test]
    async fn heartbeats_keep_it_open_until_its_age_is_up() {
        let s = streams(10, 10);
        let mut a = s.open(key(1), Bytes::new()).expect("room");
        assert_eq!(next(&mut a).await.as_deref(), Some(HEARTBEAT));
        // Past max_age the body ends and the stream is no longer counted.
        let mut ended = false;
        for _ in 0..20 {
            match tokio::time::timeout(Duration::from_millis(400), a.frame()).await {
                Ok(None) => {
                    ended = true;
                    break;
                }
                Ok(Some(_)) => continue,
                Err(_) => break,
            }
        }
        assert!(ended, "the stream ends after its age");
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(s.count(), 0);
    }

    #[tokio::test]
    async fn a_page_that_goes_is_forgotten() {
        let s = streams(10, 10);
        let a = s.open(key(1), Bytes::new()).expect("room");
        assert_eq!(s.count(), 1);
        drop(a);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(s.count(), 0, "its keeper sees the page gone");
        // A write with nobody listening does nothing.
        s.changed(&key(1));
        assert!(s.inner.lock().unwrap().pending.is_empty());
    }

    #[tokio::test]
    async fn past_its_limits_a_stream_is_answered_and_closed_as_before() {
        let s = streams(3, 2);
        let _a1 = s.open(key(1), Bytes::new()).expect("room");
        let _a2 = s.open(key(1), Bytes::new()).expect("room");
        assert!(s.open(key(1), Bytes::new()).is_none(), "the app database's limit");
        let _b1 = s.open(key(2), Bytes::new()).expect("room");
        assert!(s.open(key(3), Bytes::new()).is_none(), "the runner's limit");
        assert_eq!(s.count(), 3);
    }
}
