//! The table service's side of the data service: one `tables` frame per
//! statement (build contract, section 5), sent to the replica that holds
//! the database's connections, chosen as the runners choose it
//! (`wasm_common::rank`, rendezvous hashing of the database's name over the
//! replicas), so a database's Postgres connections stay on one replica
//! whichever client sends its statements.
//!
//! `DSVC_URLS` names the replicas: `host:port` entries (a headless Service
//! name stands for every replica it resolves to), separated by commas or
//! spaces, an optional `tcp://` before each. They are looked up again every
//! 5 s in the background, and after a connection fails; one that cannot be
//! reached is passed over for 10 s.
//!
//! A frame is sent again on another connection when it never reached the
//! service, or when running it twice is harmless: a read, or a write
//! carrying its operation ID (the data service answers a repeat with the
//! stored answer, B5). So every table frame may be sent again.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
/// The data service's own statement limit is 30 s; past this no answer is coming.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(35);
const POOLED_MAX_IDLE: Duration = Duration::from_secs(30);
const POOLED_PER_REPLICA: usize = 256;
/// The replicas are looked up again this often (B7: "every 5 s").
pub const LOOKUP_EVERY: Duration = Duration::from_secs(5);
const PASS_OVER: Duration = Duration::from_secs(10);

/// `DSVC_URLS` as a list of `host:port` to look up.
pub fn parse_urls(s: &str) -> Vec<String> {
    s.split(|c: char| c == ',' || c.is_whitespace())
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(|e| e.strip_prefix("tcp://").unwrap_or(e).trim_end_matches('/').to_string())
        .collect()
}

/// Every replica `urls` name, sorted.
pub async fn lookup(urls: &[String]) -> Result<Vec<SocketAddr>> {
    let mut all = vec![];
    let mut last = None;
    for u in urls {
        match tokio::net::lookup_host(u.as_str()).await {
            Ok(a) => all.extend(a),
            Err(e) => last = Some(anyhow!("{u}: {e}")),
        }
    }
    all.sort();
    all.dedup();
    if all.is_empty() {
        return Err(last.unwrap_or_else(|| anyhow!("DSVC_URLS names no address")));
    }
    Ok(all)
}

struct Replicas {
    addrs: Vec<SocketAddr>,
    at: Instant,
}

pub struct DataClient {
    urls: Vec<String>,
    replicas: Arc<Mutex<Option<Replicas>>>,
    looking_up: Arc<AtomicBool>,
    unreachable: Mutex<HashMap<SocketAddr, Instant>>,
    free: Mutex<HashMap<SocketAddr, Vec<(TcpStream, Instant)>>>,
    next_r: AtomicU64,
    pub retries: AtomicU64,
}

/// One statement for the data service.
pub struct Frame<'a> {
    pub pass: &'a str,
    pub sql: &'a str,
    pub params: &'a [Option<String>],
    /// The operation ID of a write (`x-usernode-op`); None for a read.
    pub op: Option<&'a str>,
    /// The app is shared with the asker, who is outside the project and gets
    /// stand-ins for people (visitors.rs). Without this the data service reads
    /// nothing for them.
    pub visitor: bool,
}

impl Frame<'_> {
    /// `{pass, r, s, p, op?, ro, visitor?}` (contract, section 5): `ro` for a read.
    pub fn encode(&self, r: u64) -> Vec<u8> {
        let mut v = json!({ "pass": self.pass, "r": r, "s": self.sql, "p": self.params, "ro": self.op.is_none() });
        if let Some(op) = self.op {
            v["op"] = json!(op);
        }
        if self.visitor {
            v["visitor"] = json!(true);
        }
        v.to_string().into_bytes()
    }
}

impl DataClient {
    pub fn new(urls: Vec<String>) -> Self {
        DataClient {
            urls,
            replicas: Arc::new(Mutex::new(None)),
            looking_up: Arc::new(AtomicBool::new(false)),
            unreachable: Mutex::new(HashMap::new()),
            free: Mutex::new(HashMap::new()),
            next_r: AtomicU64::new(1),
            retries: AtomicU64::new(0),
        }
    }

    pub fn urls(&self) -> &[String] {
        &self.urls
    }

    async fn addresses(&self) -> Result<Vec<SocketAddr>> {
        let known = self.replicas.lock().unwrap().as_ref().map(|r| (r.addrs.clone(), r.at.elapsed() >= LOOKUP_EVERY));
        match known {
            Some((addrs, stale)) => {
                if stale {
                    self.look_up_later();
                }
                Ok(addrs)
            }
            None => {
                let addrs = lookup(&self.urls).await?;
                *self.replicas.lock().unwrap() = Some(Replicas { addrs: addrs.clone(), at: Instant::now() });
                Ok(addrs)
            }
        }
    }

    fn look_up_later(&self) {
        if self.looking_up.swap(true, Relaxed) {
            return;
        }
        let (urls, replicas, flag) = (self.urls.clone(), self.replicas.clone(), self.looking_up.clone());
        tokio::spawn(async move {
            if let Ok(addrs) = lookup(&urls).await {
                *replicas.lock().unwrap() = Some(Replicas { addrs, at: Instant::now() });
            }
            flag.store(false, Relaxed);
        });
    }

    async fn replicas_for(&self, db: &str) -> Result<Vec<SocketAddr>> {
        let addrs = self.addresses().await?;
        self.free.lock().unwrap().retain(|a, _| addrs.contains(a));
        let mut un = self.unreachable.lock().unwrap();
        un.retain(|_, t| t.elapsed() < PASS_OVER);
        Ok(wasm_common::rank::order(&addrs, db, |a| un.contains_key(a)))
    }

    async fn connect(&self, db: &str) -> Result<TcpStream> {
        let mut last = anyhow!("no address");
        for a in self.replicas_for(db).await? {
            match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(a)).await {
                Ok(Ok(s)) => {
                    let _ = s.set_nodelay(true);
                    return Ok(s);
                }
                Ok(Err(e)) => last = e.into(),
                Err(_) => last = anyhow!("connecting to the data service timed out"),
            }
            self.unreachable.lock().unwrap().insert(a, Instant::now());
            self.look_up_later();
        }
        Err(last)
    }

    async fn take(&self, db: &str) -> Result<TcpStream> {
        if let Some(a) = self.replicas_for(db).await?.into_iter().next() {
            loop {
                let p = self.free.lock().unwrap().get_mut(&a).and_then(Vec::pop);
                let Some((s, last)) = p else { break };
                if last.elapsed() > POOLED_MAX_IDLE {
                    continue;
                }
                // A closed peer reads as end of file at once; an open one would block.
                let mut probe = [0u8; 1];
                if let Err(e) = s.try_read(&mut probe) {
                    if e.kind() == std::io::ErrorKind::WouldBlock {
                        return Ok(s);
                    }
                }
            }
        }
        self.connect(db).await
    }

    fn put_back(&self, s: TcpStream) {
        let Ok(a) = s.peer_addr() else { return };
        let mut f = self.free.lock().unwrap();
        let v = f.entry(a).or_default();
        if v.len() < POOLED_PER_REPLICA {
            v.push((s, Instant::now()));
        }
    }

    async fn once(s: &mut TcpStream, frame: &[u8]) -> Result<Vec<u8>, (bool, anyhow::Error)> {
        if let Err(e) = s.write_all(frame).await {
            return Err((false, e.into()));
        }
        let read = async {
            let mut h = [0u8; 4];
            s.read_exact(&mut h).await?;
            let n = u32::from_le_bytes(h) as usize;
            if n > wasm_common::frame::MAX_FRAME {
                return Err(std::io::Error::other("answer over the frame limit"));
            }
            let mut b = vec![0u8; n];
            s.read_exact(&mut b).await?;
            Ok::<_, std::io::Error>(b)
        };
        match tokio::time::timeout(ANSWER_TIMEOUT, read).await {
            Ok(Ok(b)) => Ok(b),
            Ok(Err(e)) => Err((true, e.into())),
            Err(_) => Err((true, anyhow!("the data service did not answer in {} s", ANSWER_TIMEOUT.as_secs()))),
        }
    }

    /// Sends one statement for `db` and reads the answer: a result
    /// (`{"f","t","n","cmd","rows"}`) or an error (`{"e","code",…}`). An
    /// error means the data service could not be reached or did not answer.
    pub async fn call(&self, db: &str, f: &Frame<'_>) -> Result<Value> {
        let r = self.next_r.fetch_add(1, Relaxed);
        let frame = wasm_common::frame::encode(&f.encode(r));
        let mut last = anyhow!("no attempt");
        for attempt in 0..3 {
            if attempt > 0 {
                self.retries.fetch_add(1, Relaxed);
            }
            let mut s = match self.take(db).await {
                Ok(s) => s,
                Err(e) => {
                    last = e;
                    continue;
                }
            };
            match Self::once(&mut s, &frame).await {
                Ok(b) => {
                    self.put_back(s);
                    return serde_json::from_slice(&b).map_err(|_| anyhow!("the data service answered something other than JSON"));
                }
                // Read or write with its op: safe to send again (above).
                Err((_, e)) => last = e,
            }
        }
        Err(last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(parse_urls("a:3000, tcp://b:3000\nc:1/"), vec!["a:3000", "b:3000", "c:1"]);
        assert!(parse_urls(" , ").is_empty());
    }

    #[test]
    fn frames() {
        let p = vec![Some("1".to_string()), None];
        let read = Frame { pass: "P", sql: "SELECT 1", params: &p, op: None, visitor: false };
        assert_eq!(String::from_utf8(read.encode(7)).unwrap(), r#"{"p":["1",null],"pass":"P","r":7,"ro":true,"s":"SELECT 1"}"#);
        let visitor = Frame { visitor: true, ..read };
        assert_eq!(String::from_utf8(visitor.encode(7)).unwrap(), r#"{"p":["1",null],"pass":"P","r":7,"ro":true,"s":"SELECT 1","visitor":true}"#);
        let write = Frame { pass: "P", sql: "DELETE", params: &[], op: Some("abc"), visitor: false };
        assert_eq!(String::from_utf8(write.encode(8)).unwrap(), r#"{"op":"abc","p":[],"pass":"P","r":8,"ro":false,"s":"DELETE"}"#);
    }

    #[tokio::test]
    async fn looks_up_every_entry() {
        let a = lookup(&["127.0.0.1:3000".into(), "127.0.0.1:3000".into(), "127.0.0.2:3001".into()]).await.unwrap();
        assert_eq!(a.len(), 2);
        assert!(lookup(&[]).await.is_err());
    }
}
