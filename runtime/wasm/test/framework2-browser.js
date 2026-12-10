'use strict';
// A headless Chromium the stack's checks drive (framework2-stack.sh, in the
// Playwright image, on the stack's network, where the app hosts resolve to
// the ingress). A small HTTP API on :3000, one JSON body a call:
//
//   POST /open   { id, url, waitFor?, timeoutMs? }   a page of its own context
//   POST /wait   { id, selector?, text?, fn?, timeoutMs? }
//   POST /eval   { id, expr }                        page.evaluate(expr), awaited
//   POST /lose   { id, method, path, mode, count?, abortAfterMs? }
//                the next `count` requests whose method and path (prefix)
//                match lose their answer: mode 'after' lets the request reach
//                the server and answer, then drops the answer before the page
//                sees it; mode 'while' drops the connection `abortAfterMs`
//                after sending, while the server is still working on it
//   GET  /log?id=  what the page sent and got: { requests, navigations, console }
//   POST /close  { id }
//
// Every request of the page is recorded with its method, path, status, the
// X-Homeroom-Op and X-Usernode-Api-Version it carried, and whether its
// answer was lost here.
const http = require('node:http');
const { chromium } = require('playwright');

const pages = new Map();
let browser;

function json(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length });
  res.end(bytes);
}

async function body(req) {
  const parts = [];
  for await (const c of req) parts.push(c);
  const text = Buffer.concat(parts).toString();
  return text ? JSON.parse(text) : {};
}

async function open({ id, url, waitFor, timeoutMs = 20000 }) {
  if (pages.has(id)) await close({ id });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const entry = { context, page, requests: [], navigations: [], console: [], rules: [], t0: Date.now() };
  pages.set(id, entry);
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') entry.console.push({ t: Date.now() - entry.t0, type: m.type(), text: m.text().slice(0, 300) }); });
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) entry.navigations.push({ t: Date.now() - entry.t0, url: f.url() }); });
  // The answer's head as it arrives: a request the page's own reload cuts
  // (a 426, then location.reload()) never finishes, and would otherwise be
  // recorded with no status. A refusal's body is read here too, for the log.
  const heads = new WeakMap();
  page.on('response', (res) => {
    const r = res.request();
    const head = { status: res.status(), at: Date.now() - entry.t0, said: null, retryAfter: res.headers()['retry-after'] || null };
    heads.set(r, head);
    if (res.status() >= 400 && new URL(r.url()).pathname.startsWith('/_homeroom/')) {
      head.reading = res.text().then((x) => { head.said = x.slice(0, 300); }).catch(() => {});
    }
  });
  const withHead = async (rec, r) => {
    const head = heads.get(r);
    if (!head) return rec;
    // A body the page's own reload cut may never finish: wait 2 s at most.
    if (head.reading) await Promise.race([head.reading, new Promise((r) => setTimeout(r, 2000))]);
    if (rec.status == null) rec.status = head.status;
    rec.headAt = head.at;
    if (head.said != null) rec.said = head.said;
    if (head.retryAfter) rec.retryAfter = head.retryAfter;
    return rec;
  };
  page.on('requestfinished', async (r) => {
    const res = await r.response().catch(() => null);
    entry.requests.push(await withHead(record(entry, r, res ? res.status() : null, false), r));
  });
  page.on('requestfailed', async (r) => {
    if (r.__lost) return;
    entry.requests.push(await withHead(record(entry, r, null, false, r.failure() && r.failure().errorText), r));
  });
  await context.route('**/*', async (route) => {
    const r = route.request();
    const u = new URL(r.url());
    const rule = entry.rules.find((x) => x.count > 0 && x.method === r.method() && u.pathname.startsWith(x.path));
    if (!rule) return route.continue();
    rule.count--;
    r.__lost = true;
    const sent = Date.now();
    if (rule.mode === 'after') {
      // The request reaches the server and its answer comes back to here;
      // the page never gets it.
      let status = null;
      try { status = (await route.fetch({ timeout: 60000 })).status(); } catch (e) { status = `fetch failed: ${e.message}`; }
      rule.lost.push({ method: r.method(), path: u.pathname, op: r.headers()['x-homeroom-op'] || null, status, ms: Date.now() - sent });
      entry.requests.push(record(entry, r, status, true));
      return route.abort('connectionreset');
    }
    // 'while': sent, then the connection drops while the server works on it.
    const pending = route.fetch({ timeout: 120000 }).then((x) => x.status(), (e) => `fetch failed: ${e.message}`);
    await new Promise((resolve) => setTimeout(resolve, rule.abortAfterMs || 300));
    rule.lost.push({ method: r.method(), path: u.pathname, op: r.headers()['x-homeroom-op'] || null, status: 'dropped while waiting', ms: Date.now() - sent });
    entry.requests.push(record(entry, r, 'dropped', true));
    pending.then((status) => { rule.lostLater = status; });
    return route.abort('connectionreset');
  });
  const started = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: timeoutMs, state: 'attached' });
  return { ms: Date.now() - started, url: page.url() };
}

function record(entry, r, status, lost, error) {
  const u = new URL(r.url());
  const h = r.headers();
  return {
    t: Date.now() - entry.t0, method: r.method(), host: u.host, path: u.pathname, query: u.search.length > 200 ? '(long)' : u.search,
    status, lost, error: error || null, op: h['x-homeroom-op'] || null, apiVersion: h['x-usernode-api-version'] || null,
    type: r.resourceType(),
  };
}

async function wait({ id, selector, text, fn, timeoutMs = 20000 }) {
  const { page } = pages.get(id);
  const started = Date.now();
  if (selector && text != null) {
    await page.waitForFunction(([s, t]) => [...document.querySelectorAll(s)].some((e) => e.textContent.includes(t)), [selector, text], { timeout: timeoutMs });
  } else if (selector) {
    await page.waitForSelector(selector, { timeout: timeoutMs, state: 'attached' });
  } else if (fn) {
    // `fn` is a function's source ('() => …'): called on each poll. Passed
    // as it is, Playwright evaluates the string as an expression, whose
    // value (the function itself) is truthy at once.
    await page.waitForFunction(`(${fn})()`, null, { timeout: timeoutMs, polling: 50 });
  }
  return { ms: Date.now() - started };
}

async function evaluate({ id, expr }) {
  const { page } = pages.get(id);
  return { value: await page.evaluate(expr) };
}

async function lose({ id, method, path, mode = 'after', count = 1, abortAfterMs }) {
  const entry = pages.get(id);
  const rule = { method, path, mode, count, abortAfterMs, lost: [] };
  entry.rules.push(rule);
  return { rules: entry.rules.length };
}

function log(id) {
  const e = pages.get(id);
  if (!e) return null;
  return { t0: e.t0, requests: e.requests, navigations: e.navigations, console: e.console,
    lost: e.rules.map((r) => ({ method: r.method, path: r.path, mode: r.mode, left: r.count, lost: r.lost, lostLater: r.lostLater ?? null })) };
}

async function close({ id }) {
  const e = pages.get(id);
  if (!e) return {};
  pages.delete(id);
  await e.context.close().catch(() => {});
  return {};
}

async function main() {
  browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/health') return json(res, 200, { ok: true });
      if (u.pathname === '/log') return json(res, 200, log(u.searchParams.get('id')));
      const b = await body(req);
      const fn = { '/open': open, '/wait': wait, '/eval': evaluate, '/lose': lose, '/close': close }[u.pathname];
      if (!fn) return json(res, 404, { error: 'no such call' });
      return json(res, 200, await fn(b));
    } catch (err) {
      return json(res, 500, { error: String(err && err.message || err).slice(0, 2000) });
    }
  }).listen(3000, () => console.log('browser on :3000'));
}

main().catch((err) => { console.error(err); process.exit(1); });
