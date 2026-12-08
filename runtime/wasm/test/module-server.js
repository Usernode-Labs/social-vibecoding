'use strict';
// The platform's module endpoint, for tests: GET /<sha256> answers the
// module stored under that name, with a runner token as bearer (any of the
// token files: the previews' runners' and production's own). A runner
// names its runtime in `x-wasm-runtime`: when <dir>/made/<sha256>.<runtime>
// is there (a module made from it for that runtime, as the platform keeps
// them), that is sent instead. Either way `x-module-sha256` names the bytes
// sent. A query string is refused (403), as the cluster's rule for this path
// refuses one. Each module request is logged as a JSON line.
//   node module-server.js <dir> <port> <token file>...
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const [dir, port, ...tokenFiles] = process.argv.slice(2);
const tokens = new Set(tokenFiles.map((f) => `Bearer ${fs.readFileSync(f, 'utf8').trim()}`));
http.createServer((req, res) => {
  // A slow outside service for the fetch test: answers after 300 ms.
  if (req.url.startsWith('/slow')) {
    const n = new URL(req.url, 'http://x').searchParams.get('n');
    return setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ n })); }, 300);
  }
  const runtime = String(req.headers['x-wasm-runtime'] || '');
  const log = (status, sent) => console.log(JSON.stringify({ url: req.url, runtime: runtime || null, status, sent: sent || null }));
  if (req.url.includes('?')) { log(403); res.writeHead(403); return res.end(); }
  const name = req.url.slice(1);
  if (!tokens.has(req.headers.authorization)) { log(401); res.writeHead(401); return res.end(); }
  if (!/^[0-9a-f]{64}$/.test(name) || !fs.existsSync(path.join(dir, name))) { log(404); res.writeHead(404); return res.end(); }
  const made = /^[0-9a-f]{16}$/.test(runtime) ? path.join(dir, 'made', `${name}.${runtime}`) : null;
  const b = fs.readFileSync(made && fs.existsSync(made) ? made : path.join(dir, name));
  const sha = crypto.createHash('sha256').update(b).digest('hex');
  log(200, sha);
  res.writeHead(200, { 'content-type': 'application/wasm', 'content-length': b.length, 'x-module-sha256': sha });
  res.end(b);
}).listen(Number(port), () => console.log(`module server on ${port}`));
