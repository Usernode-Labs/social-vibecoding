'use strict';

// test:changed: when frontend/src/features/dev-board/list/task-model.ts frontend/src/features/dev-board/list/board-list.tsx frontend/src/features/ai/model.ts (Needs you's order on a project's Workshop list, loaded cold)

// NEEDS YOU IS NEWEST FIRST ON A COLD LOAD OF A PROJECT'S WORKSHOP (11 Dec
// 2026; frontend/src/features/dev-board/list/task-model.ts orderOf).
//
// The owner reloaded a project's Workshop with a change open beside the list
// (app/<slug>/dev/changes/7704) and Needs you read: R#6277 Nov 4, R#4678
// Oct 10, then PR#7704 12m ago, then Show 12 more. Both requests had been
// quiet for weeks with messages the owner had not read, so they were marked
// new, and Needs you put marked rows first; the change, opened, had no mark.
// The owner's pick: newest first, always, by the date the row shows; a mark
// is a dot and keeps its row above Show more, and settled rows (seen, quiet
// for a week) still go last.
//
// The project's list (dev-board/list/board-list.tsx BoardList) is bundled
// with the frontend's own esbuild and drawn in Chromium on public/css/
// app.css, from the board's rows (devKanbanStore, as AppView publishes
// them) and the tab's lists for the project (/api/ai/work, the Needs you
// feed). The visit is the server's (POST /api/ai/visit and /seen): the first
// load is a visit that records what the list holds, and the reload is the
// next one, measured from it, as a refresh is. The tab's lists answer
// slower than the visit, as the real read does, so the change, open beside
// the list from the first frame, holds Needs you while the rest arrive.
// After the reload, Needs you must read PR#7704, R#6277, R#4678 above its
// Show more, the two requests keeping their dots, and the quiet requests
// below it. Before the fix it read R#6277, R#4678, PR#7704.
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/workshop-needs-order-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');
const LIST = path.join(FRONTEND, 'src/features/dev-board/list/board-list.tsx');
const STORE = path.join(FRONTEND, 'src/features/dev-board/card/cards-store.ts');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));

const SLUG = 'sample-garden';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

// The board's rows, as AppView's brief has them (tests/board-list.test.js shapes).
const brief = (over) => ({
  kind: 'change', noun: 'change', n: null, by: 'ada', mine: true, requested: false, category: '', replies: 0,
  linked: [], closed: [], stage: 'worked', at: 0, ago: '', tags: [], vote: null, ...over,
});
const card = (key, attrs, title, b, more = {}) => ({ t: 'card', key, card: { key, attrs, title: { text: title }, actions: [], ...more }, brief: brief(b) });
// A request of the viewer's own, made `madeDays` ago and last active `activeDays` ago.
const REQUESTS = [
  { n: 6277, title: 'Sample: rework the challenges', made: 37, active: 19, unread: 1 },
  { n: 6005, title: 'Sample: a reply owed', made: 44, active: 43, unread: 0 },
  { n: 6004, title: 'Sample: another reply owed', made: 44.1, active: 43, unread: 0 },
  { n: 5595, title: 'Sample: an older one', made: 53, active: 52, unread: 0 },
  { n: 4678, title: 'Sample: a red-team bot', made: 62, active: 24, unread: 1 },
  { n: 3292, title: 'Sample: the oldest one', made: 75, active: 74, unread: 0 },
];
const request = (r) => card(`issue:${r.n}`, { 'data-issue-row': String(r.n) }, r.title, {
  kind: 'request', noun: 'request', n: r.n, stage: 'request',
  at: NOW - r.made * DAY, agoAt: NOW - r.made * DAY, ago: `${Math.round(r.made)}d ago`, active: NOW - r.active * DAY,
});
const CHANGE = { id: 16655, n: 7704, title: 'Sample: the change open beside the list' };
// Up for a vote, the viewer's still to cast: its card's Yes and No (the board's vote specs).
const change = card(`proposal:${CHANGE.id}`, { 'data-proposal-row': String(CHANGE.id) }, CHANGE.title, {
  n: CHANGE.n, stage: 'vote', vote: { yes: 0, need: 1, ask: true },
  at: NOW - 12 * MIN, agoAt: NOW - 12 * MIN, ago: '12m ago', active: NOW - 12 * MIN,
}, {
  actions: [
    { key: 'yes', label: 'Yes', cls: 'gc-vote-btn-yes', act: { fn: 'castVote', args: [CHANGE.id, 'yes', 1] } },
    { key: 'no', label: 'No', cls: 'gc-vote-btn-no', act: { fn: 'castVote', args: [CHANGE.id, 'no', 1] } },
  ],
  pill: { state: { key: 'approvals', yes: 0, no: 0, majority: 1, label: '0/1' } },
});
const COLS = [
  { key: 'issues', rows: REQUESTS.map(request) },
  { key: 'inprogress', rows: [] },
  { key: 'inreview', rows: [change] },
  { key: 'done', rows: [] },
];
// The tab's lists for the project: each request waits on its maker, the viewer.
const app = { slug: SLUG, name: 'Sample garden', icon_url: null, icon_emoji: '🌱' };
const WORK = {
  private: [],
  needs: REQUESTS.map((r) => ({
    threadId: 9000 + r.n, number: r.n, kind: 'work', title: r.title, app, change: null,
    href: `#app/${SLUG}/dev/issues/${r.n}`, group: SLUG, what: 'Stopped',
    at: iso(NOW - r.made * DAY), lastAt: iso(NOW - r.active * DAY), work: { stage: 'stopped', line: null },
    whoYou: true, unread: r.unread,
  })),
  next: [],
  waiting: [],
  live: [],
};

function bundle() {
  const esbuild = require(require.resolve('esbuild', { paths: [FRONTEND] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-needs-order-'));
  const entry = path.join(dir, 'entry.tsx');
  fs.writeFileSync(entry, `
    import { createRoot } from 'react-dom/client';
    import { BoardList } from ${JSON.stringify(LIST)};
    import { devKanbanStore } from ${JSON.stringify(STORE)};
    (window as any).mount = (cols: any, slug: string, openKey: string | null) => {
      devKanbanStore.set({ activeTab: 'issues', cols, loading: false, slug });
      const host = document.createElement('div');
      document.body.appendChild(host);
      createRoot(host).render(<BoardList slug={slug} openKey={openKey} shown />);
    };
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

const PAGE_HTML = `<!doctype html><html lang="en" dir="ltr"><head>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/app.css">
  <style>
    html, body { margin: 0; }
    .hidden { display: none; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
  </style>
  <script src="/bundle.js"></script></head><body></body></html>`;

// In the page: signed in, this project's record, the board published, the
// list drawn with the change open beside it; then wait for Needs you's rows.
const SHOW = async ({ cols, slug, openKey }) => {
  const w = window;
  w.App = { user: { id: 7, username: 'ada' } };
  w.AppView = { appData: { slug, name: 'Sample garden' } };
  w.mount(cols, slug, openKey);
  const end = Date.now() + 6000;
  const count = () => document.querySelectorAll('[data-board-list-group="needs"] [data-ai-line-title]').length;
  while (Date.now() < end && count() < 7) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 800));
};

// Needs you as it is on screen: the rows above its Show more, the folded ones, the dots.
const NEEDS = () => {
  const section = document.querySelector('[data-board-list-group="needs"]');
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
    errors: [],
  };
};

test('a cold load of a project\'s Workshop with a change open beside it lists Needs you newest first; marked rows keep their dots, not the top', async (t) => {
  // Bundled first, so a bundle that fails leaves no browser running.
  const code = bundle();
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  // The server's visit: the last one's record, answered when the next opens.
  const visits = { recorded: null, at: null, opened: 0 };
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const json = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
    if (url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE_HTML); return; }
    if (url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(APP_CSS); return; }
    if (url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(code); return; }
    // The tab's lists: the heavy read, answered after the visit.
    if (url === '/api/ai/work') { setTimeout(() => json(200, WORK), 700); return; }
    if (url === '/api/workshop/needs-feed') { setTimeout(() => json(200, { items: [], max: 50 }), 700); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const sent = body ? JSON.parse(body) : {};
      if (req.method === 'POST' && url === '/api/ai/visit') {
        visits.opened += 1;
        const last = visits.recorded;
        json(200, { visit: `t${visits.opened}`, since: last ? visits.at : null, seen: last });
        return;
      }
      if (req.method === 'POST' && url === '/api/ai/visit/seen') {
        if (sent && sent.seen && sent.app === SLUG) { visits.recorded = sent.seen; visits.at = visits.at || iso(Date.now()); }
        json(200, { ok: true });
        return;
      }
      // Everything else the list reads answers nothing: Needs you is all this reads.
      json(404, {});
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`${e.message} @ ${String(e.stack).split('\n').slice(1, 3).join(' | ')}`));
    const args = { cols: COLS, slug: SLUG, openKey: `proposal:${CHANGE.id}` };

    // A visit: the list is read, and what it holds is recorded as the page goes.
    await page.goto(`${base}/`);
    await page.evaluate(SHOW, args);
    const first = await page.evaluate(NEEDS);
    assert.equal(first.shown.length + first.folded.length, 7, 'every row is in Needs you');
    await page.reload();
    const end = Date.now() + 5000;
    while (!visits.recorded && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(visits.recorded, 'leaving, the visit recorded what the list held');

    // The refresh: the next visit, measured from that one, the change open beside the list.
    await page.evaluate(SHOW, args);
    const after = await page.evaluate(NEEDS);
    assert.equal(after.lit, CHANGE.title, 'the change open beside the list is lit');
    assert.deepEqual(after.shown, [CHANGE.title, 'Sample: rework the challenges', 'Sample: a red-team bot'],
      'newest first: the change of 12 minutes ago, then the two requests marked new, by date, above Show more');
    assert.deepEqual(after.folded, ['Sample: a reply owed', 'Sample: another reply owed', 'Sample: an older one', 'Sample: the oldest one'],
      'the seen, quiet requests below it, newest first');
    // The marks: the two unread requests keep their dot; the change, opened, and the quiet rows have none.
    const dotted = await page.evaluate(() => [...document.querySelectorAll('[data-board-list-group="needs"] [data-ai-line][data-ai-new]')]
      .map((el) => el.querySelector('[data-ai-line-title]')?.textContent.trim()));
    assert.deepEqual(dotted, ['Sample: rework the challenges', 'Sample: a red-team bot'], 'marked new, in their places by date');
    assert.deepEqual(errors, [], 'no page errors');
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
