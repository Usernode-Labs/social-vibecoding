'use strict';

// Send the data service a signed account-erasure transaction. Rank replicas
// the same way as the Rust services so each database reuses its connections.
const dns = require('node:dns');

const PORT = 3000;
const MAX_FRAME = 64 << 20;
const CONNECT_TIMEOUT_MS = 10 * 1000;
const ANSWER_TIMEOUT_MS = 330 * 1000;

const MASK = (1n << 64n) - 1n;

/** A replica's address as Rust's SocketAddr writes it: `ip:port`, `[v6]:port`. */
function addrString(ip, port = PORT) {
  return String(ip).includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** The runners' rendezvous weight of `db` on a replica (rank.rs `weight`), as a BigInt. */
function weight(db, addr) {
  let h = 0xcbf29ce484222325n;
  const bytes = Buffer.concat([Buffer.from(String(db), 'utf8'), Buffer.from([0]), Buffer.from(String(addr), 'utf8')]);
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & MASK;
  }
  h ^= h >> 33n;
  h = (h * 0xff51afd7ed558ccdn) & MASK;
  h ^= h >> 33n;
  h = (h * 0xc4ceb9fe1a85ec53n) & MASK;
  return h ^ (h >> 33n);
}

/** The replicas in the order `db` tries them, heaviest first. */
function order(addrs, db) {
  return [...addrs]
    .map((a) => ({ a, w: weight(db, a) }))
    .sort((x, y) => (x.w > y.w ? -1 : x.w < y.w ? 1 : 0))
    .map((x) => x.a);
}

function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > MAX_FRAME) throw new Error('A data service frame is at most 64 MiB');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/**
 * One frame to `addr` (`host:port`) and its one answer, on a connection of
 * its own. Rejects with `transport: true` when nothing came back (the frame
 * may or may not have run: sending it again is safe, see the header).
 */
function exchange(addr, frame, { signal = null, connectTimeoutMs = CONNECT_TIMEOUT_MS, answerTimeoutMs = ANSWER_TIMEOUT_MS } = {}) {
  const m = /^\[?([^\]]+)\]?:(\d+)$/.exec(String(addr));
  if (!m) return Promise.reject(new Error(`Not a data service address: ${addr}`));
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: m[1], port: Number(m[2]) });
    const frames = Array.isArray(frame) ? frame : [frame];
    let index = 0;
    let got = Buffer.alloc(0);
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) reject(err); else resolve(value);
    };
    const transport = (why) => Object.assign(new Error(`The data service at ${addr} ${why}`), { transport: true });
    let timer = setTimeout(() => finish(transport('could not be reached')), connectTimeoutMs);
    const onAbort = () => finish(Object.assign(new Error('Stopped'), { name: 'AbortError', transport: true }));
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const sendNext = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(transport('did not answer in time')), answerTimeoutMs);
      socket.write(frames[index]);
    };
    socket.on('connect', sendNext);
    socket.on('data', (chunk) => {
      got = Buffer.concat([got, chunk]);
      if (got.length < 4) return;
      const n = got.readUInt32LE(0);
      if (n > MAX_FRAME) return finish(transport('answered a frame that is too large'));
      if (got.length < 4 + n) return;
      let value;
      try { value = JSON.parse(got.subarray(4, 4 + n).toString('utf8')); } catch { return finish(transport('answered a frame that is not JSON')); }
      if (value.e || ++index === frames.length) return finish(null, value);
      got = Buffer.alloc(0);
      sendNext();
    });
    socket.on('error', (err) => finish(transport(`failed: ${err.code || err.message}`)));
    socket.on('close', () => finish(transport('closed the connection before answering')));
  });
}

/** The replicas behind a name: every address it resolves to, as `ip:port`. */
async function replicas(host, port = PORT) {
  const found = await dns.promises.lookup(host, { all: true });
  return [...new Set(found.map((a) => addrString(a.address, port)))];
}

/** Where the data service is, for previews or production (the runners' own WASM_DATA_ADDR). */
function serviceHost(config, { production = false } = {}) {
  const name = production ? require('../services/wasm-production').DATA_NAME : require('../services/wasm-previews').DATA_NAME;
  const namespace = config?.kubernetes?.appNamespace || process.env.APP_NAMESPACE || 'social-apps';
  return `${name}-pods.${namespace}.svc`;
}

// A held client and its transaction live on one replica connection. Losing it
// rolls back uncommitted work; replaying a committed erasure is idempotent.
async function erase(config, target, statements, userId, declHash, { resolve = replicas } = {}) {
  const { appId, sessionId, db } = target;
  const production = sessionId == null;
  const signer = production ? require('../services/wasm-production') : require('../services/wasm-previews');
  const replicasInOrder = order(await resolve(serviceHost(config, { production })), db);
  let last = new Error('No data service replica for account erasure');
  for (const addr of replicasInOrder) {
    const pass = signer.signPass({ appId, sessionId, db, scope: 'erase', userId, declHash });
    const frame = (request) => encodeFrame({ pass, r: 1, c: 1, ...request });
    const frames = [frame({ tx: 'begin' }), ...statements.map(({ sql }) => frame({ s: sql, p: [String(userId)] })), frame({ tx: 'commit' })];
    try {
      const answer = await exchange(addr, frames);
      if (answer.e) throw new Error(`Data service erasure failed (${answer.code || 'unknown'})`);
      return;
    } catch (err) {
      if (!err.transport) throw err;
      last = err;
    }
  }
  throw last;
}

module.exports = {
  PORT, MAX_FRAME, addrString, weight, order, encodeFrame, exchange, replicas, serviceHost, erase,
};
