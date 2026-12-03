'use strict';
// The stylesheet build's guest: the project's Tailwind stylesheet, made in
// Wasm as its image build makes it with Node (../README.md, "The
// stylesheet"). The runner runs it in an app process of its own for one
// build, with no host calls: a fresh instance, one request frame in, one
// answer frame out, as guest/runtime.js speaks with the runner.
//
//   runner -> guest  'Q' {"m":"STYLESHEET"} + the job (JSON, compiler.js)
//   guest -> runner  'R' {"s":200,...} + the stylesheet, or {"s":422} + why

const { runJobs } = require('./promise.js'); // first: Promise before anything holds the plugin's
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

// The console goes to stderr, which the runner keeps for its log: stdout carries frames only.
const say = (...a) => { try { writeAll(2, enc.encode(a.map((x) => (typeof x === 'string' ? x : String(x && x.stack || x))).join(' ') + '\n')); } catch (_) { /* nothing to tell */ } };
globalThis.console = { log: say, info: say, warn: say, error: say, debug: say, trace: say, time() {}, timeEnd() {} };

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
  const head = enc.encode(JSON.stringify({ s: status, h: [['content-type', status === 200 ? 'text/css; charset=utf-8' : 'text/plain; charset=utf-8']] }));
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
const { compile } = require('./compiler.js');
let css = null;
let failure = null;
try {
  compile(JSON.parse(dec.decode(q.body))).then((v) => { css = v; }, (e) => { failure = e; });
  runJobs();
} catch (e) {
  failure = e;
}
if (typeof css === 'string') reply(200, css);
else reply(422, failure ? String(failure && failure.message || failure).slice(0, 2000) : 'the stylesheet build did not finish');
