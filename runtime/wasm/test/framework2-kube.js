'use strict';
// A stand-in for the Kubernetes API the platform talks to with
// APP_RUNTIME=kubernetes (framework2-stack.sh): the platform's own boot
// checks and loops list and read objects there. Nothing is made: a list is
// empty, a read of one object is 404, a namespace exists, a write is
// answered as if accepted and recorded. The stack's services are started by
// the script itself, with the env the platform's manifests give them.
//
//   GET /_kube/log   every request it was sent: [{ method, path }]
const http = require('node:http');

const log = [];

function send(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length });
  res.end(bytes);
}

const notFound = (path) => ({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message: `${path} not found (stand-in)`, reason: 'NotFound', code: 404 });

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/_kube/log') return send(res, 200, log);
  const parts = [];
  for await (const c of req) parts.push(c);
  const body = Buffer.concat(parts).toString();
  if (log.length < 5000) log.push({ at: new Date().toISOString(), method: req.method, path: u.pathname + (u.search || '') });
  // /api/v1/… or /apis/<group>/<version>/…
  const segs = u.pathname.split('/').filter(Boolean);
  let rest;
  if (segs[0] === 'api') rest = segs.slice(2);
  else if (segs[0] === 'apis') rest = segs.slice(3);
  else if (u.pathname === '/version') return send(res, 200, { major: '1', minor: '33', gitVersion: 'v1.33.0-standin' });
  else return send(res, 404, notFound(u.pathname));
  if (rest[0] === 'namespaces' && rest.length === 2 && req.method === 'GET') {
    return send(res, 200, { kind: 'Namespace', apiVersion: 'v1', metadata: { name: rest[1] }, status: { phase: 'Active' } });
  }
  const r = rest[0] === 'namespaces' ? rest.slice(2) : rest;
  if (req.method === 'GET') {
    if (r.length <= 1) return send(res, 200, { kind: 'List', apiVersion: 'v1', metadata: { resourceVersion: '1' }, items: [] });
    return send(res, 404, notFound(u.pathname));
  }
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    let obj = {};
    try { obj = JSON.parse(body); } catch { obj = {}; }
    obj.metadata = { ...(obj.metadata || {}), resourceVersion: '1', uid: 'standin' };
    return send(res, req.method === 'POST' ? 201 : 200, obj);
  }
  if (req.method === 'DELETE') return send(res, 404, notFound(u.pathname));
  return send(res, 405, notFound(u.pathname));
}).listen(3000, () => console.log('Kubernetes stand-in on :3000'));
