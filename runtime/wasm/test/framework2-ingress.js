'use strict';
// The Ingress in front of an app's address (framework2-stack.sh), as the
// cluster's is made for it (services/kubernetes.js): the platform's asset
// paths (/usernode-bridge/, /usernode-native/, /usernode-tailwind/) to the
// assets server, everything else to the app gate. Streams both ways (a live
// list's stream stays open), keeps the Host, and adds the forwarded headers
// an Ingress adds. Plain HTTP: no TLS here.
const http = require('node:http');

const GATE = new URL(process.env.GATE_URL || 'http://gate:3000');
const ASSETS = new URL(process.env.ASSETS_URL || 'http://assets:3000');
const ASSET_PREFIXES = ['/usernode-bridge/', '/usernode-native/', '/usernode-tailwind/'];
// No limit of its own: the Ingress in front of the gate holds as many
// connections as come (a stream is one each).
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });

http.createServer((req, res) => {
  if (req.url === '/_ingress/health') { res.writeHead(200); return res.end('ok'); }
  const to = ASSET_PREFIXES.some((p) => req.url.startsWith(p)) ? ASSETS : GATE;
  const prior = req.headers['x-forwarded-for'];
  const peer = req.socket.remoteAddress || '';
  const headers = {
    ...req.headers,
    'x-forwarded-for': prior ? `${prior}, ${peer}` : peer,
    'x-forwarded-proto': 'http',
    'x-forwarded-host': req.headers.host || '',
    'x-real-ip': peer,
  };
  const up = http.request({ host: to.hostname, port: to.port || 80, method: req.method, path: req.url, headers, agent }, (r) => {
    res.writeHead(r.statusCode, r.rawHeaders);
    r.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('Bad gateway'); } else res.destroy();
  });
  res.on('close', () => { if (!res.writableEnded) up.destroy(); });
  req.pipe(up);
}).listen(80, () => console.log('ingress on :80'));
