//! The runner's side of the data service: pooled TCP connections carrying
//! frames, and connections pinned to a client (a transaction's statements
//! must all reach the replica that holds it).
//!
//! ONE REPLICA PER DATABASE. The address names every replica of the data
//! service (a headless Service). A database's frames go to one of them,
//! picked by rendezvous hashing of its name over the replicas, so its
//! Postgres connections are kept by one replica instead of by each: the
//! replicas' caps together hold that many busy apps without a login per
//! request (27 Nov: 200 busy apps spread over two replicas of 20 logged in
//! for almost every statement). When a replica comes or goes, only its share
//! of the databases moves. One that cannot be reached is passed over for
//! 10 s, its databases going to their next choice.
//!
//! A statement is tried again on another connection when it never reached
//! the service, or when running it twice is harmless: a read outside a
//! transaction, or anything carrying an operation ID (the service replays).
//! The replicas are looked up again every 10 s in the background (a lookup
//! can take 35 ms across sites), and after a connection fails.

use anyhow::{anyhow, Result};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
/// The service's own statement timeout is 30 s; past this the answer is not coming.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(35);
/// A pooled connection unused this long is closed rather than trusted.
const POOLED_MAX_IDLE: Duration = Duration::from_secs(30);
/// Pooled connections kept per replica.
const POOLED_PER_REPLICA: usize = 256;
/// The replicas are looked up again this often.
const LOOKUP_EVERY: Duration = Duration::from_secs(10);
/// A replica that could not be reached is passed over this long.
const PASS_OVER: Duration = Duration::from_secs(10);

pub struct Pooled {
    stream: TcpStream,
    last: Instant,
}

struct Replicas {
    addrs: Vec<SocketAddr>,
    at: Instant,
}

pub struct DataClient {
    addr: String,
    replicas: Arc<Mutex<Option<Replicas>>>,
    looking_up: Arc<AtomicBool>,
    unreachable: Mutex<HashMap<SocketAddr, Instant>>,
    free: Mutex<HashMap<SocketAddr, Vec<Pooled>>>,
    pub retries: AtomicU64,
    pub connect_failures: AtomicU64,
}

/// A replica's weight for a database (rendezvous hashing): FNV-1a over both,
/// then mixed, so every runner of every version picks the same replica.
fn weight(db: &str, a: &SocketAddr) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in db.bytes().chain([0u8]).chain(a.to_string().bytes()) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^ (h >> 33)
}

/// The replicas in the order `db` tries them: reachable ones first, each
/// group by weight.
fn order(addrs: &[SocketAddr], db: &str, passed_over: impl Fn(&SocketAddr) -> bool) -> Vec<SocketAddr> {
    let mut v: Vec<(bool, u64, SocketAddr)> = addrs.iter().map(|a| (passed_over(a), weight(db, a), *a)).collect();
    v.sort_by(|x, y| x.0.cmp(&y.0).then(y.1.cmp(&x.1)));
    v.into_iter().map(|x| x.2).collect()
}

impl DataClient {
    pub fn new(addr: String) -> Self {
        DataClient {
            addr,
            replicas: Arc::new(Mutex::new(None)),
            looking_up: Arc::new(AtomicBool::new(false)),
            unreachable: Mutex::new(HashMap::new()),
            free: Mutex::new(HashMap::new()),
            retries: AtomicU64::new(0),
            connect_failures: AtomicU64::new(0),
        }
    }

    async fn lookup(addr: &str) -> Result<Vec<SocketAddr>> {
        let mut a: Vec<SocketAddr> = tokio::net::lookup_host(addr).await?.collect();
        a.sort();
        a.dedup();
        if a.is_empty() {
            return Err(anyhow!("{addr} has no address"));
        }
        Ok(a)
    }

    /// The replicas: looked up the first time; after that the known list,
    /// looked up again in the background once it is LOOKUP_EVERY old.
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
                let addrs = Self::lookup(&self.addr).await?;
                *self.replicas.lock().unwrap() = Some(Replicas { addrs: addrs.clone(), at: Instant::now() });
                Ok(addrs)
            }
        }
    }

    fn look_up_later(&self) {
        if self.looking_up.swap(true, Relaxed) {
            return;
        }
        let (addr, replicas, flag) = (self.addr.clone(), self.replicas.clone(), self.looking_up.clone());
        tokio::spawn(async move {
            // On a failure the list is kept as it was; the next call looks up again.
            if let Ok(addrs) = Self::lookup(&addr).await {
                *replicas.lock().unwrap() = Some(Replicas { addrs, at: Instant::now() });
            }
            flag.store(false, Relaxed);
        });
    }

    /// The replicas in the order `db` tries them.
    async fn replicas_for(&self, db: &str) -> Result<Vec<SocketAddr>> {
        let addrs = self.addresses().await?;
        // Pooled connections to a replica that has left the list would never
        // be taken again: closed here rather than held.
        self.free.lock().unwrap().retain(|a, _| addrs.contains(a));
        let mut un = self.unreachable.lock().unwrap();
        un.retain(|_, t| t.elapsed() < PASS_OVER);
        Ok(order(&addrs, db, |a| un.contains_key(a)))
    }

    /// A new connection to `db`'s replica, or to the next one that answers.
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
            self.connect_failures.fetch_add(1, Relaxed);
            self.unreachable.lock().unwrap().insert(a, Instant::now());
            self.look_up_later();
        }
        Err(last)
    }

    /// A pooled connection to `db`'s replica that still looks open, or a new one.
    async fn take(&self, db: &str) -> Result<TcpStream> {
        let first = self.replicas_for(db).await?.into_iter().next();
        if let Some(a) = first {
            loop {
                let p = self.free.lock().unwrap().get_mut(&a).and_then(|v| v.pop());
                let Some(p) = p else { break };
                if p.last.elapsed() > POOLED_MAX_IDLE {
                    continue;
                }
                // A closed peer reads as end of file at once; an open one would block.
                let mut probe = [0u8; 1];
                match p.stream.try_read(&mut probe) {
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(p.stream),
                    _ => continue,
                }
            }
        }
        self.connect(db).await
    }

    pub fn put_back(&self, stream: TcpStream) {
        let Ok(a) = stream.peer_addr() else { return };
        let mut f = self.free.lock().unwrap();
        let v = f.entry(a).or_default();
        if v.len() < POOLED_PER_REPLICA {
            v.push(Pooled { stream, last: Instant::now() });
        }
    }

    /// One exchange; on failure, whether the frame may have reached the service.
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

    /// A frame for `db` on a connection to its replica; tried up to three
    /// times as the rules above allow.
    pub async fn call(&self, db: &str, body: &[u8], retry_ok: bool) -> Result<String> {
        let frame = wasm_common::frame::encode(body);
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
                    return String::from_utf8(b).map_err(|_| anyhow!("the data service answered with bad UTF-8"));
                }
                Err((sent, e)) => {
                    last = e;
                    if sent && !retry_ok {
                        return Err(last);
                    }
                }
            }
        }
        Err(last)
    }

    /// A frame on a client's own connection (opened to `db`'s replica for
    /// its first statement). No retry: the transaction lives on that
    /// connection. The connection comes back unless it failed.
    pub async fn call_pinned(&self, db: &str, pinned: Option<TcpStream>, body: &[u8]) -> (Result<String>, Option<TcpStream>) {
        let frame = wasm_common::frame::encode(body);
        let mut s = match pinned {
            Some(s) => s,
            None => match self.connect(db).await {
                Ok(s) => s,
                Err(e) => return (Err(e), None),
            },
        };
        match Self::once(&mut s, &frame).await {
            Ok(b) => (String::from_utf8(b).map_err(|_| anyhow!("the data service answered with bad UTF-8")), Some(s)),
            Err((_, e)) => (Err(e), None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addrs(n: u8) -> Vec<SocketAddr> {
        (1..=n).map(|i| SocketAddr::from(([10, 0, 0, i], 3000))).collect()
    }

    #[test]
    fn a_database_keeps_its_replica_and_the_databases_are_shared_out() {
        let two = addrs(2);
        let mut counts = HashMap::new();
        for i in 0..1000 {
            let db = format!("app_x_staging_s{i}_000000_w");
            let first = order(&two, &db, |_| false)[0];
            assert_eq!(first, order(&two, &db, |_| false)[0]);
            *counts.entry(first).or_insert(0) += 1;
        }
        for c in counts.values() {
            assert!((420..=580).contains(c), "uneven: {counts:?}");
        }
    }

    #[test]
    fn a_replica_coming_or_going_moves_only_its_share() {
        let (two, three) = (addrs(2), addrs(3));
        let mut moved = 0;
        for i in 0..1000 {
            let db = format!("app_y_staging_s{i}_000000_w");
            let (before, after) = (order(&two, &db, |_| false)[0], order(&three, &db, |_| false)[0]);
            if before != after {
                // Only to the new replica, never between the two that stayed.
                assert_eq!(after, three[2]);
                moved += 1;
            }
        }
        assert!((250..=420).contains(&moved), "moved {moved}");
    }

    #[test]
    fn an_unreachable_replica_is_tried_last() {
        let two = addrs(2);
        for i in 0..50 {
            let db = format!("app_z_staging_s{i}_000000_w");
            let first = order(&two, &db, |_| false)[0];
            let o = order(&two, &db, |a| *a == first);
            assert_ne!(o[0], first);
            assert_eq!(o[1], first);
        }
    }
}
