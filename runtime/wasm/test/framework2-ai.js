'use strict';
// The platform's AI proxy, stood in for at its own address
// (framework2-stack.sh): `${PLATFORM_INTERNAL_URL}/api/app-llm/v1/messages`,
// which is where a production app's pass sends ctx.ai (wasm-production.js
// platformEnv). The runner's call reaches it as it reaches the platform
// (WASM_PLATFORM_URL); it counts each call, keeps what it was sent with,
// waits as told, and answers in the Messages API's shape. What the real
// proxy adds (the grant, the budget, the ledger, OpenRouter) is not here.
// Anything else is passed to the platform (PLATFORM_URL) unchanged.
//
//   GET  /_ai/stats    { calls, log: [{ at, model, appToken, userToken, pass }] }
//   POST /_ai/config   { delayMs?, titles?, reset? }
const http = require('node:http');

const PLATFORM = new URL(process.env.PLATFORM_URL || 'http://platform:3000');
let delayMs = 0;
let titles = ['Bananas', 'Oat milk', 'Coffee', 'Bread', 'Tomatoes'];
let calls = 0;
let log = [];

function read(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function json(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length });
  res.end(bytes);
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/_ai/stats') return json(res, 200, { calls, log });
    if (url.pathname === '/_ai/config' && req.method === 'POST') {
      const c = JSON.parse((await read(req)).toString() || '{}');
      if (Number.isFinite(c.delayMs)) delayMs = c.delayMs;
      if (Array.isArray(c.titles)) titles = c.titles;
      if (c.reset) { calls = 0; log = []; }
      return json(res, 200, { delayMs, titles, calls });
    }
    if (url.pathname === '/api/app-llm/v1/messages' && req.method === 'POST') {
      const body = await read(req);
      calls++;
      let model = null;
      try { model = JSON.parse(body.toString()).model || null; } catch { model = null; }
      log.push({
        at: new Date().toISOString(), model,
        appToken: !!req.headers['x-usernode-app-token'], userToken: !!req.headers['x-usernode-user-token'],
        pass: !!req.headers['x-usernode-pass'],
      });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return json(res, 200, {
        id: `msg_standin_${calls}`, type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: JSON.stringify(titles) }],
        stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 },
      });
    }
    // Everything else: the platform.
    const body = await read(req);
    const up = http.request({ host: PLATFORM.hostname, port: PLATFORM.port || 80, method: req.method, path: req.url,
      headers: { ...req.headers, host: PLATFORM.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'platform unreachable' }); else res.destroy(); });
    up.end(body);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: String(err.message || err) });
  }
}).listen(3000, () => console.log('AI stand-in on :3000'));
