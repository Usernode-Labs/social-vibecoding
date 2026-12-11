// A THREAD ON SCREEN STAYS CURRENT WHILE APPVIEW HOLDS ANOTHER PROJECT
// (11 Dec 2026; stage 2 of one thread host, in Chromium).
//
// tests/thread-project-live.test.js runs the methods. This runs the whole
// shell: public/index.html as built, every script it loads, against the API
// answers a local staging build gave for a request's and a change's link
// (tests/fixtures/thread-project-browser.json, served as project "alpha"),
// and a WebSocket server of its own. It opens alpha's request, then alpha's
// change, on the item's own page (the `?panel=1` document), then has AppView
// hold project "beta" while the thread stays open: the state All workshop
// threads will be in once it draws a thread itself (stage 4), which no
// screen reaches yet. Then it pushes news over the sockets, as the server
// would, and reads the screen and the requests the page made:
//   - a reply posted on the request (chat socket, `chat`),
//   - the request edited (events socket, `issue_update`),
//   - a vote on the change (`vote_update`) and its checks finishing
//     (`session_event` checks_ready),
// and that beta's news (the same request number, another change's vote and
// checks) reads nothing of alpha's again.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/thread-project-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/thread-project-browser.json'), 'utf8'));

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

/** The recorded answer for an API path, served as `slug`; `overrides` win. */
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

// The item's own page document (`?panel=1`, the page All workshop threads
// frames today): the thread drawn outside any Workshop, so nothing closes it
// when AppView's project changes, as stage 4's host will draw it.
const PAGE = '#dev-topic-thread';

/** Hold project "beta" in AppView while the thread stays open, as stage 4 will. */
async function holdBeta(page) {
  await page.evaluate(() => {
    const alpha = window.AppView.appData;
    window.AppView.appData = { ...alpha, slug: 'beta', name: 'Beta', id: Number(alpha.id) + 1000 };
    window.App.currentApp = 'beta';
  });
}

async function until(ok, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function pageText(page) {
  return page.evaluate((sel) => document.querySelector(sel)?.innerText || '', PAGE);
}

async function shows(page, re, what) {
  try {
    await page.waitForFunction(({ sel, src }) => new RegExp(src).test(document.querySelector(sel)?.innerText || ''), { sel: PAGE, src: re.source }, { timeout: 15_000 });
  } catch (err) {
    throw new Error(`${what}: ${re} never showed (${String(err.message || err).slice(0, 120)})`);
  }
}

test('a thread of project alpha stays current on screen while AppView holds project beta', { timeout: 150_000 }, async (t) => {
  if (!fs.existsSync(path.join(PUBLIC, 'index.html'))) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const overrides = new Map();
  const sockets = [];
  const log = [];
  const { srv, wss } = server(overrides, sockets, log);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const readsOf = (prefix) => log.filter((u) => u.startsWith(prefix));
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    // ── The request ──────────────────────────────────────────────────────
    await page.goto(`${base}/?panel=1&demo=1#app/alpha/dev/issues/900003`);
    await shows(page, /Topic cards overflow/, 'alpha\'s request opens');
    await until(() => sockets.some((s) => s.name === '/ws/chat/alpha' && s.ws.readyState === 1), 'alpha\'s chat socket opens');
    await until(() => sockets.some((s) => s.name === '/ws/events' && s.ws.readyState === 1), 'the events socket opens');
    await holdBeta(page);
    assert.equal(await page.evaluate(() => window.AppView._topicApp().slug), 'alpha', 'the open thread keeps its own project');

    // A reply posted on alpha's request, over alpha's chat socket.
    assert.ok(push(sockets, '/ws/chat/alpha', {
      type: 'chat', id: 9999001, user_id: 42, username: 'someone', msg_type: 'message', app_id: 1,
      content: 'A reply that arrived while beta was loaded', thread: { type: 'issue', ref: 900003 },
      created_at: new Date().toISOString(), reactions: [],
    }) > 0, 'the thread\'s chat socket is alpha\'s');
    await shows(page, /A reply that arrived while beta was loaded/, 'the reply');

    // Beta's request #900003 edited: nothing of alpha's is read again.
    const issueKey = '/api/apps/alpha/github-issues/900003';
    const issue = answer(issueKey, new Map());
    overrides.set(issueKey, { ...issue, issue: { ...issue.issue, title: 'Topic cards fit on narrow phones now' } });
    log.length = 0;
    push(sockets, '/ws/events', { type: 'issue_update', appSlug: 'beta', issueNumber: 900003 });
    await page.waitForTimeout(1000);
    // (Its chat may still read its own; what the burst moves is the row and
    // the thread.)
    assert.deepEqual([...readsOf(issueKey), ...readsOf('/api/apps/alpha/threads/')], [], 'beta\'s #900003 is not alpha\'s');
    assert.doesNotMatch(await pageText(page), /fit on narrow phones now/);
    // Alpha's: its row and its thread are read again and the page shows the new title.
    push(sockets, '/ws/events', { type: 'issue_update', appSlug: 'alpha', issueNumber: 900003 });
    await shows(page, /fit on narrow phones now/, 'alpha\'s request edited');
    assert.ok(readsOf(issueKey).length >= 1, 'its row is read again');
    await until(() => readsOf('/api/apps/alpha/threads/900003').length >= 1, 'its thread is read again');
    assert.deepEqual(readsOf('/api/apps/beta/'), [], 'nothing of beta\'s is read for it');

    // ── The change ───────────────────────────────────────────────────────
    await page.goto(`${base}/?panel=1&demo=1#app/alpha/dev/proposals/9000043`);
    await page.reload();
    await shows(page, /Imported-preview test/, 'alpha\'s change opens');
    await shows(page, /DEMO_API_KEY/, 'its checks failed to start');
    await until(() => sockets.some((s) => s.name === '/ws/events' && s.ws.readyState === 1), 'the events socket opens');
    await holdBeta(page);
    const changeKey = '/api/apps/alpha/proposals/9000043';

    // A vote on one of beta's changes: nothing of alpha's is read again.
    log.length = 0;
    push(sockets, '/ws/events', { type: 'vote_update', appSlug: 'beta', sessionId: 9000099 });
    await page.waitForTimeout(1000);
    assert.deepEqual([...readsOf(changeKey), ...readsOf('/api/apps/alpha/threads/'), ...readsOf('/api/sessions/9000043/')], [], 'beta\'s vote is not alpha\'s');

    // A vote on alpha's change: its page reads the change again and shows the tally.
    const rowKey = `${changeKey}?results=failing`;
    const change = answer(rowKey, new Map());
    assert.match(await pageText(page), /1 of 3 yes/);
    overrides.set(rowKey, { ...change, proposal: { ...change.proposal, yes_count: 2 } });
    push(sockets, '/ws/events', { type: 'vote_update', appSlug: 'alpha', sessionId: 9000043 });
    await shows(page, /2 of 3 yes/, 'the vote on alpha\'s change');
    assert.ok(readsOf(changeKey).length >= 1, 'its row is read again');

    // One of beta's changes finishes its checks: nothing of alpha's is read.
    log.length = 0;
    push(sockets, '/ws/events', { type: 'session_event', event: 'checks_ready', sessionId: 9000099, checkState: 'passing' });
    await page.waitForTimeout(1000);
    assert.deepEqual(readsOf(changeKey), [], 'beta\'s checks are not alpha\'s');

    // Its own checks finish (the event names the change, not the app): the
    // page reads it again and shows the new verdict.
    const gates = change.proposal.mergeRequirements.gates.map((g) => (g.key === 'checks' ? { ...g, state: 'done', detail: null } : g));
    overrides.set(rowKey, {
      ...change,
      proposal: {
        ...change.proposal, yes_count: 2, check_state: 'passing', check_error_detail: null, staging_error: null,
        mergeRequirements: { ...change.proposal.mergeRequirements, gates },
      },
    });
    push(sockets, '/ws/events', { type: 'session_event', event: 'checks_ready', sessionId: 9000043, checkState: 'passing' });
    await shows(page, /All checks passed/, 'the checks on alpha\'s change');
    assert.doesNotMatch(await pageText(page), /DEMO_API_KEY/, 'the failed start is gone');
    assert.ok(readsOf(changeKey).length >= 1, 'its row is read again');
    assert.deepEqual(readsOf('/api/apps/beta/'), [], 'nothing of beta\'s is read for it');

    assert.deepEqual(errors, [], 'nothing on the page throws');
    await ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
