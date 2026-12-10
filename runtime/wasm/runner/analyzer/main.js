'use strict';
// The functions guard's guest (../src/analyzer.rs): a new-framework app's
// function files, read with acorn as the platform's state guard reads code
// (src/services/wasm-state-guard.js), for two or more writes outside
// `db.tx` in one function. The runner runs it in an app process of its own
// for one build, with no host calls: one request frame in, one answer out,
// as guest/runtime.js speaks with the runner.
//
//   runner -> guest  'Q' {"m":"STYLESHEET"} + {"files": {"functions/x.js": "<source>", ...}}
//   guest -> runner  'R' {"s":200,...} + {"warnings": ["...", ...]}, or {"s":422} + why
//
// What it reads for: analyze.js.

const { analyze } = require('./analyze.js');
const enc = new TextEncoder();
const dec = new TextDecoder();

function writeAll(fd, bytes) {
  let off = 0;
  while (off < bytes.length) {
    const n = Javy.IO.writeSync(fd, off ? bytes.subarray(off) : bytes);
    if (!(n > 0)) throw new Error('could not write to fd ' + fd);
    off += n;
  }
}

function readExact(n) {
  const buf = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    const r = Javy.IO.readSync(0, buf.subarray(got));
    if (r <= 0) throw new Error('the runner closed the conversation');
    got += r;
  }
  return buf;
}

function readFrame() {
  const h = readExact(4);
  const len = (h[0] | (h[1] << 8) | (h[2] << 16) | (h[3] << 24)) >>> 0;
  const payload = readExact(len);
  const nl = payload.indexOf(10);
  return { kind: String.fromCharCode(payload[0]), body: nl < 0 ? new Uint8Array(0) : payload.subarray(nl + 1) };
}

function reply(status, text) {
  const head = enc.encode(JSON.stringify({ s: status, h: [['content-type', 'application/json']] }));
  const body = enc.encode(text);
  const len = 1 + head.length + 1 + body.length;
  const f = new Uint8Array(4 + len);
  f[0] = len & 255; f[1] = (len >>> 8) & 255; f[2] = (len >>> 16) & 255; f[3] = (len >>> 24) & 255;
  f[4] = 82; // 'R'
  f.set(head, 5);
  f[5 + head.length] = 10;
  f.set(body, 6 + head.length);
  writeAll(1, f);
}

const q = readFrame();
if (q.kind !== 'Q') throw new Error('expected a request frame, got ' + q.kind);
try {
  reply(200, JSON.stringify(analyze(JSON.parse(dec.decode(q.body)))));
} catch (e) {
  reply(422, String((e && e.message) || e).slice(0, 2000));
}
