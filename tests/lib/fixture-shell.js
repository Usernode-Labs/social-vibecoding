'use strict';

// A LOCAL SHELL ON RECORDED ANSWERS, for the Chromium tests of one thread
// host (tests/thread-project-browser.test.js, tests/side-panel-native-browser.test.js).
//
// It serves public/ as built (npm run ensure:shell; npm test builds it), the
// API from the answers a local staging build gave for a request's and a
// change's link (tests/fixtures/thread-project-browser.json, its project's
// slug written SLUG and served as whatever slug is asked), and a WebSocket
// server of its own that records each socket by path so a test can push
// frames on it as the server would. Requests the fixture does not hold are
// answered `{}`; writes are answered `{}` and change nothing.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PUBLIC = path.join(ROOT, 'public');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures/thread-project-browser.json'), 'utf8'));

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

/** Whether the shell has been built (public/index.html). */
function shellBuilt() {
  return fs.existsSync(path.join(PUBLIC, 'index.html'));
}

/** Chromium, or the reason it cannot run here. */
async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

/** The recorded answer for an API path, served as its slug; `overrides` win. */
function answer(url, overrides) {
  const u = new URL(url, 'http://x');
  u.searchParams.delete('demo');
  const asked = u.pathname + (u.search || '');
  if (overrides.has(asked)) return overrides.get(asked);
  const m = /^\/api\/apps\/([a-z0-9-]+)(.*)$/.exec(u.pathname);
  const slug = m ? m[1] : null;
  const key = slug ? `/api/apps/SLUG${m[2]}${u.search || ''}` : asked;
  if (slug === 'beta' && m[2] === '') {
    const app = JSON.parse(JSON.stringify(FIXTURE['/api/apps/SLUG?manifest=summary']));
    Object.assign(app.app, { slug: 'beta', name: 'Beta', id: Number(app.app.id) + 1000 });
    return app;
  }
  // The same path asked with another query (or none): its recorded answer.
  const body = FIXTURE[key] !== undefined ? FIXTURE[key]
    : FIXTURE[Object.keys(FIXTURE).find((k) => k.split('?')[0] === key.split('?')[0])];
  if (body === undefined) return null;
  return slug ? JSON.parse(JSON.stringify(body).replaceAll('SLUG', slug)) : body;
}

/**
 * The server: `overrides` (path to answer) win over the fixture, every open
 * socket is pushed onto `sockets` as `{ name, ws }`, and every API read's
 * path (less `demo=1`) onto `log`.
 */
function server(overrides, sockets, log) {
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((req, res) => {
    const url = req.url;
    if (url.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      if (req.method !== 'GET') { res.end('{}'); return; }
      log.push(url.replace(/[?&]demo=1/, '').replace(/^([^?]*)&/, '$1?'));
      const body = answer(url, overrides);
      res.end(JSON.stringify(body === null ? {} : body));
      return;
    }
    let file = decodeURIComponent(url.split('?')[0]);
    if (file === '/' || !path.extname(file)) file = '/index.html';
    const full = path.join(PUBLIC, path.normalize(file));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.statusCode = 404; res.end(''); return;
    }
    res.setHeader('Content-Type', TYPES[path.extname(full)] || 'application/octet-stream');
    fs.createReadStream(full).pipe(res);
  });
  srv.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const name = req.url.split('?')[0];
      sockets.push({ name, ws });
      ws.on('message', () => {});
    });
  });
  return { srv, wss };
}

/** Push `frame` on every open socket named `name` (`/ws/events`, `/ws/chat/<slug>`). */
function push(sockets, name, frame) {
  let sent = 0;
  for (const s of sockets) {
    if (s.name === name && s.ws.readyState === 1) { s.ws.send(JSON.stringify(frame)); sent += 1; }
  }
  return sent;
}

/** Wait for `ok()`, failing with `what` after `ms`. */
async function until(ok, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

module.exports = { FIXTURE, answer, launch, push, server, shellBuilt, until };
