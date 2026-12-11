'use strict';

// test:changed: when frontend/src/features/ai/model.ts frontend/src/features/ai/lists.tsx frontend/src/features/dev-board/list/task-cards.tsx (the held order of a thread list and its fold)

// A THREAD THAT ARRIVES WHILE THE LIST IS HELD GOES TO ITS PLACE (11 Dec
// 2026; frontend/src/features/ai/model.ts mergeHeld, lists.tsx useHeld).
//
// A thread list holds its order while the pointer is on a section, a row in
// it has keyboard focus, or one of its rows is open beside the list (#6245),
// so a live re-read cannot reorder the rows under the pointer. A row that
// arrived meanwhile was put after every drawn row: folded at the end of the
// section, or, when it was the thread open beside the list, lifted to just
// above Show more. On a project's Workshop the owner saw Needs you as three
// threads from Oct 28 and Nov 4, then "PR#7704 · 7m ago" (the open thread),
// then Show 11 more: the newest thread under the old ones, in a section
// ordered newest first.
//
// All workshop threads (features/ai/index.tsx AiScreen) draws its sections
// through the same cards as a project's Workshop list
// (dev-board/list/task-cards.tsx, useHeld). It is bundled with the
// frontend's own esbuild and its list is read from /api/ai/work: eight
// threads in Needs you, one hour apart, folded at six. Then a ninth thread,
// the newest, is filed, and the page is told its list moved (the event the
// socket's pushes become), in two ways:
//   - with the pointer resting on the third row, which holds the section;
//   - with that new thread already open beside the list (opened from a
//     notification before its row was listed): its row arrives lit, and
//     that alone holds the section, the owner's case.
// Either way the newest thread must be the first row of Needs you, the
// eight below it in their drawn order, the fold still at six rows (the
// sixth now under Show more, which says 3), and when the hold ends nothing
// must move again. Before the fix it was the last row, folded, in the
// first case, and the seventh row, under the six old ones, in the second.
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/held-list-arrival-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');
const PAGE = path.join(FRONTEND, 'src/features/ai/index.tsx');
const BOT_SHARED = path.join(FRONTEND, 'src/features/messages/bot-shared.ts');
const SIDE_PANEL = path.join(FRONTEND, 'src/features/side-panel/store.js');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));

const NOW = Date.now();
const ago = (minutes) => new Date(NOW - minutes * 60000).toISOString();
const app = { slug: 'sample-garden', name: 'Sample garden', icon_url: null, icon_emoji: '🌱' };
const row = (threadId, number, title, minutes) => ({
  threadId, number, kind: 'work', title, app, change: null, href: `#app/sample-garden/dev/issues/${number}`,
  group: 'sample-garden', what: 'Pick one', at: ago(minutes), lastAt: ago(minutes), work: { stage: 'review', line: null },
});
const EIGHT = Array.from({ length: 8 }, (_, i) => row(9001 + i, 21 + i, `Sample thread ${i + 1}`, 60 * (i + 1)));
const NEWEST_TITLE = 'Sample thread filed just now';
const NEWEST = row(9100, 77, NEWEST_TITLE, 1);
const NEWEST_ROUTE = 'app/sample-garden/dev/issues/77';
const list = (needs) => ({ private: [], needs, next: [], waiting: [], live: [] });
const titles = (n, from = 1) => Array.from({ length: n }, (_, i) => `Sample thread ${from + i}`);

function bundle() {
  const esbuild = require(require.resolve('esbuild', { paths: [FRONTEND] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-arrival-'));
  const entry = path.join(dir, 'entry.tsx');
  fs.writeFileSync(entry, `
    import { createRoot } from 'react-dom/client';
    import { AiScreen } from ${JSON.stringify(PAGE)};
    import { WORK_CHANGED_EVENT } from ${JSON.stringify(BOT_SHARED)};
    import { sidePanelStore } from ${JSON.stringify(SIDE_PANEL)};
    (window as any).mount = (el: Element) => createRoot(el).render(<AiScreen />);
    // What a push about the lists becomes: read them again.
    (window as any).moved = () => window.dispatchEvent(new Event(WORK_CHANGED_EVENT));
    // A page open beside the list, as the shell's side panel holds it.
    (window as any).openBeside = (route: string) => sidePanelStore.set({ open: true, route });
  `);
  try {
    const result = esbuild.buildSync({
      entryPoints: [entry], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2020',
      jsx: 'automatic', alias: { '@': path.join(FRONTEND, '@') }, nodePaths: [path.join(FRONTEND, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
    });
    return result.outputFiles[0].text;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

// The shell's frame, as the built document draws it (see
// tests/list-tray-dock-browser.test.js): the body a column the window's
// height, the screen the box that scrolls.
const PAGE_HTML = `<!doctype html><html lang="en" dir="ltr"><head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/app.css">
  <style>
    html, body { margin: 0; height: 100%; }
    body { display: flex; flex-direction: column; overflow: hidden; }
    .hidden { display: none; }
    .flex-1 { flex: 1 1 0%; }
    .overflow-y-auto { overflow-y: auto; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
  </style>
  <script src="/bundle.js"></script></head><body></body></html>`;

// In the page: sign in, open a page beside the list if asked, draw the
// screen and show it as the boot step does, then wait for Needs you to be read.
const SHOW = async (beside) => {
  const w = window;
  w.App = { user: { id: 7, username: 'ada' } };
  if (beside) w.openBeside(beside);
  w.mount(document.body);
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (!w.__usernodeVisibility) w.__usernodeVisibility = { visible: Object.create(null), listeners: new Set() };
  const s = w.__usernodeVisibility;
  s.visible['ai-screen'] = true;
  for (const listener of [...s.listeners]) listener();
  document.getElementById('ai-screen').classList.remove('hidden');
  const end = Date.now() + 5000;
  while (Date.now() < end && !document.querySelector('#ai-board-list [data-board-list-group="needs"] [data-ai-line-title]')) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await new Promise((resolve) => setTimeout(resolve, 600));
};

// Needs you as it is on screen: the rows above its Show more, the rows
// folded under it, what Show more says, and the row lit (open beside the list).
const NEEDS = () => {
  const section = document.querySelector('#ai-board-list [data-board-list-group="needs"]');
  if (!section) return null;
  const titles = (root) => [...root.querySelectorAll('[data-ai-line-title]')].map((el) => el.textContent.trim());
  const rest = section.querySelector('[data-ai-group-rest]');
  const all = titles(section);
  const folded = rest ? titles(rest) : [];
  const more = section.querySelector('[data-ai-group-more]');
  const lit = section.querySelector('[data-ai-lit] [data-ai-line-title]');
  return {
    shown: all.filter((t) => !folded.includes(t)),
    folded,
    more: more ? more.textContent.trim() : null,
    lit: lit ? lit.textContent.trim() : null,
  };
};

async function withPage(fn) {
  // Bundled first, so a bundle that fails leaves no browser running.
  const code = bundle();
  const { browser, skip } = await launch();
  if (skip) return skip;
  const state = { needs: EIGHT };
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
    if (url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE_HTML); return; }
    if (url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(APP_CSS); return; }
    if (url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(code); return; }
    if (url === '/api/ai/work') { json(200, list(state.needs)); return; }
    if (url === '/api/workshop/needs-feed') { json(200, { items: [], max: 50 }); return; }
    // The chat with the bot: known, so what is beside the list is the page's.
    if (req.method === 'POST' && url === '/api/conversations/homeroom-bot') { json(200, { conversationId: 42 }); return; }
    // Everything else the page reads answers nothing: the list is all this reads.
    json(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/`);
    await fn({ page, state, errors });
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  return null;
}

// The newest thread is filed and the page is told its list moved.
async function arrive(page, state) {
  state.needs = [NEWEST, ...EIGHT];
  // Reads are at least three seconds apart (features/ai/live.ts GAP_MS).
  await page.waitForTimeout(3200);
  await page.evaluate(() => window.moved());
  await page.waitForFunction((title) => document.body.textContent.includes(title), NEWEST_TITLE, { timeout: 8000 });
  await page.waitForTimeout(300);
}

test('a thread that arrives while the pointer holds Needs you is drawn at its place, at the top', async (t) => {
  const skip = await withPage(async ({ page, state, errors }) => {
    await page.evaluate(SHOW, null);
    const before = await page.evaluate(NEEDS);
    assert.ok(before, 'Needs you is drawn');
    assert.deepEqual(before.shown, titles(6), 'newest first, folded at six');
    assert.deepEqual(before.folded, titles(2, 7));

    // The pointer rests on the third row: Needs you holds its order.
    await page.locator('#ai-board-list [data-board-list-group="needs"] [data-ai-line-title]', { hasText: 'Sample thread 3' }).hover();
    await arrive(page, state);
    const held = await page.evaluate(NEEDS);
    assert.deepEqual(held.shown, [NEWEST_TITLE, ...titles(5)],
      'held, the newest thread is the first row, and the rows drawn before keep their order under it');
    assert.deepEqual(held.folded, titles(3, 6), 'the fold is still at six: the sixth row went under Show more');
    assert.match(held.more || '', /\b3\b/, 'and Show more counts it');
    assert.ok(await page.evaluate(() => !!document.querySelector('#ai-board-list [data-board-list-group="needs"] :hover')),
      'the pointer is still on Needs you');

    // Let go: the incoming order is the one already drawn, so nothing moves.
    await page.mouse.move(5, 5);
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(NEEDS), held, 'let go, the section stays as it was drawn: no second jump');
    assert.deepEqual(errors, [], 'no page errors');
  });
  if (skip) t.skip(skip);
});

test('a thread open beside the list whose row arrives is drawn at its place, not lifted under the old rows', async (t) => {
  const skip = await withPage(async ({ page, state, errors }) => {
    // Opened before its row is listed (a notification, a chat just started).
    await page.evaluate(SHOW, NEWEST_ROUTE);
    const before = await page.evaluate(NEEDS);
    assert.deepEqual(before.shown, titles(6), 'newest first, folded at six');
    assert.equal(before.lit, null, 'no row of it is open yet');

    // The pointer is away from the list: only the open row holds it.
    await page.mouse.move(5, 5);
    await arrive(page, state);
    const held = await page.evaluate(NEEDS);
    assert.equal(held.lit, NEWEST_TITLE, 'its row arrives lit, the thread open beside the list');
    assert.deepEqual(held.shown, [NEWEST_TITLE, ...titles(5)],
      'it is the first row, as the section is ordered, not under the six drawn before it');
    assert.deepEqual(held.folded, titles(3, 6), 'the fold is still at six');
    assert.match(held.more || '', /\b3\b/, 'and Show more counts the row it folded');

    // The panel shut: the section settles, and nothing moves.
    await page.evaluate(() => window.openBeside(null));
    await page.waitForTimeout(400);
    const settled = await page.evaluate(NEEDS);
    assert.deepEqual([settled.shown, settled.folded], [held.shown, held.folded], 'let go, nothing moves again');
    assert.deepEqual(errors, [], 'no page errors');
  });
  if (skip) t.skip(skip);
});
