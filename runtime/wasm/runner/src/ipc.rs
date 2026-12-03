//! The frames between the runner and an app's process (worker.rs), over the
//! socket pair they share: a `u32` LE length, then `kind` (one byte), `id`
//! (`u64` LE) and the payload. The runner reads a worker's frames as it
//! reads anything an app sends: with a size limit, and a worker that sends
//! something it should not is stopped.

use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

/// A socket's reading side, buffered: a frame's parts come in one read.
pub fn buffered<R: AsyncRead>(r: R) -> tokio::io::BufReader<R> {
    tokio::io::BufReader::with_capacity(64 << 10, r)
}

/// Writes the frames queued on `rx` until it closes or the socket fails;
/// frames queued together go in one write.
pub async fn write_queued<W: AsyncWrite + Unpin>(mut wr: W, mut rx: mpsc::UnboundedReceiver<Vec<u8>>) {
    while let Some(mut buf) = rx.recv().await {
        while buf.len() < (256 << 10) {
            match rx.try_recv() {
                Ok(f) => buf.extend_from_slice(&f),
                Err(_) => break,
            }
        }
        if wr.write_all(&buf).await.is_err() {
            return;
        }
    }
}

// The runner to a worker.
/// Load a module: payload = the SHA-256 (64 hex) then the compiled module.
pub const LOAD: u8 = b'L';
/// Let go of a module: payload = the SHA-256.
pub const UNLOAD: u8 = b'U';
/// Run a request (id = the run): payload = a JSON line (RunHead), then the guest's 'Q' frame.
pub const RUN: u8 = b'Q';
/// The answer to a run's host calls: payload = the guest's 'A' frame.
pub const ANSWER: u8 = b'A';
/// Stop a run (the runner stopped waiting for it).
pub const CANCEL: u8 = b'X';
/// Let a warm instance go (id = the instance).
pub const RETIRE: u8 = b'T';
/// Exit now (the app has been idle).
pub const SHUTDOWN: u8 = b'Z';

// A worker to the runner.
/// Ready for work: locked down, the engine loaded.
pub const READY: u8 = b'H';
/// A run's host calls: payload = the guest's 'C' frame.
pub const CALL: u8 = b'C';
/// A run's answer: payload = the guest's 'R' frame.
pub const REPLY: u8 = b'R';
/// A run is over: payload = JSON (Ended).
pub const DONE: u8 = b'D';

/// The most a worker may send in one frame (an answer's body is in it).
pub const MAX_FROM_WORKER: usize = 80 << 20;
/// The most the runner sends in one frame (a compiled module, a request body).
pub const MAX_TO_WORKER: usize = 256 << 20;

#[derive(Debug)]
pub struct Msg {
    pub kind: u8,
    pub id: u64,
    pub payload: Vec<u8>,
}

/// One frame, ready to write.
pub fn encode(kind: u8, id: u64, payload: &[u8]) -> Vec<u8> {
    let n = 9 + payload.len();
    let mut f = Vec::with_capacity(4 + n);
    f.extend_from_slice(&(n as u32).to_le_bytes());
    f.push(kind);
    f.extend_from_slice(&id.to_le_bytes());
    f.extend_from_slice(payload);
    f
}

/// The next frame, or None at the end of the stream.
pub async fn read<R: AsyncRead + Unpin>(r: &mut R, max: usize) -> io::Result<Option<Msg>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len).await {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let n = u32::from_le_bytes(len) as usize;
    if !(9..=max).contains(&n) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("a frame of {n} bytes")));
    }
    let mut head = [0u8; 9];
    r.read_exact(&mut head).await?;
    let mut payload = vec![0u8; n - 9];
    r.read_exact(&mut payload).await?;
    Ok(Some(Msg { kind: head[0], id: u64::from_le_bytes(head[1..9].try_into().unwrap()), payload }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn round_trip_and_limits() {
        let mut bytes = encode(RUN, 7, b"hello");
        bytes.extend(encode(DONE, u64::MAX, b""));
        let mut r = &bytes[..];
        let a = read(&mut r, 100).await.unwrap().unwrap();
        assert_eq!((a.kind, a.id, a.payload.as_slice()), (RUN, 7, &b"hello"[..]));
        let b = read(&mut r, 100).await.unwrap().unwrap();
        assert_eq!((b.kind, b.id, b.payload.len()), (DONE, u64::MAX, 0));
        assert!(read(&mut r, 100).await.unwrap().is_none(), "the end of the stream");

        let big = encode(REPLY, 1, &[0u8; 200]);
        assert!(read(&mut &big[..], 100).await.is_err(), "over the limit");
        let short = 3u32.to_le_bytes();
        assert!(read(&mut &short[..], 100).await.is_err(), "shorter than a head");
        let cut = &encode(REPLY, 1, b"abcdef")[..10];
        assert!(read(&mut &cut[..], 100).await.is_err(), "cut off");
    }
}
