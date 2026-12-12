'use strict';

// ALL WORKSHOP THREADS' COLUMN DRAWS ITS ITEM ITSELF (12 Dec 2026; one thread
// host, in Chromium: stage 4a drew it behind a flag, 4b made it the default
// and compared it with the framed page style for style, 5 retired the framed
// page).
//
// The column framed a second copy of the platform for every page it showed
// (`/?panel=1#<route>`). It draws a request's, a change's or a decision's
// page itself, in the shared thread host
// (frontend/src/features/side-panel/column-thread.tsx), and since stage 5
// nothing frames one: not the old `?thread-host=framed` switch, not a
// framed conversation's link (tests/side-panel.test.js). This opens each
// item the recorded answers hold (tests/lib/fixture-shell.js) beside the
// list, with and without that old switch, and reads where it is drawn.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/side-panel-native-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { answer, launch, push, server, shellBuilt, until } = require('./lib/fixture-shell');

const ITEMS = [
  { name: 'a request', route: 'app/alpha/dev/issues/900003', shows: /Topic cards overflow/ },
  { name: 'a change, by its id', route: 'app/alpha/dev/proposals/9000043', shows: /Imported-preview test/ },
  { name: 'a change, by its pull request number', route: 'app/alpha/dev/changes/900143', shows: /Imported-preview test/ },
];

/** Open `route` in the column beside All workshop threads and say where it is drawn. */
async function columnPage(browser, base, query, item) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${base}/?demo=1${query}#workshop`);
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('app/alpha/dev/issues/1'), null, { timeout: 30_000 });
    assert.equal(await page.evaluate((r) => window.UsernodeReact.sidePanel.take(r), item.route), true, `the column takes ${item.name}`);
    const sel = '#platform-side-panel .side-panel-thread > #dev-topic-thread';
    await page.waitForFunction(([s, re]) => new RegExp(re).test(document.querySelector(s)?.innerText || ''), [sel, item.shows.source], { timeout: 30_000 });
    // Its reads settle: replies, the head's reads, the rail.
    await page.waitForTimeout(1500);
    const state = await page.evaluate(() => ({
      frame: !!document.querySelector('#side-panel-frame'),
      native: !!document.querySelector('#platform-side-panel .side-panel-thread > #dev-topic-thread'),
      card: !!document.querySelector('#platform-side-panel .dev-thread-card'),
    }));
    return { state, errors };
  } finally {
    await ctx.close();
  }
}

test('the column draws each item itself, and nothing frames one, the old switch included', { timeout: 300_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const item of ITEMS) {
      for (const query of ['', '&thread-host=framed']) {
        const { state, errors } = await columnPage(browser, base, query, item);
        assert.deepEqual(state, { frame: false, native: true, card: true }, `${item.name}${query ? ' (?thread-host=framed)' : ''}: in the column itself`);
        assert.deepEqual(errors, [], `${item.name}: nothing throws`);
      }
    }
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('a request drawn in the column stays current, with no project loaded in AppView', { timeout: 120_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const overrides = new Map();
  const sockets = [];
  const log = [];
  const { srv, wss } = server(overrides, sockets, log);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/?demo=1#workshop`);
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('app/alpha/dev/issues/1'), null, { timeout: 30_000 });
    await page.evaluate(() => window.UsernodeReact.sidePanel.take('app/alpha/dev/issues/900003'));
    const SEL = '#platform-side-panel #dev-topic-thread';
    await page.waitForFunction((sel) => /Topic cards overflow/.test(document.querySelector(sel)?.innerText || ''), SEL, { timeout: 30_000 });
    const held = await page.evaluate(() => ({ app: window.AppView.appData && window.AppView.appData.slug, thread: window.AppView._topicApp().slug }));
    assert.deepEqual(held, { app: null, thread: 'alpha' }, 'AppView holds no project; the thread holds its own');
    await until(() => sockets.some((s) => s.name === '/ws/events' && s.ws.readyState === 1), 'the events socket opens');
    await until(() => sockets.some((s) => s.name === '/ws/chat/alpha' && s.ws.readyState === 1), 'alpha\'s chat socket opens');

    // A reply on its own project's chat socket.
    push(sockets, '/ws/chat/alpha', {
      type: 'chat', id: 9999002, user_id: 42, username: 'someone', msg_type: 'message', app_id: 1,
      content: 'A reply in the column itself', thread: { type: 'issue', ref: 900003 },
      created_at: new Date().toISOString(), reactions: [],
    });
    await page.waitForFunction((sel) => /A reply in the column itself/.test(document.querySelector(sel)?.innerText || ''), SEL, { timeout: 15_000 });

    // Edited: its row is read again from its own project, and the page shows it.
    const key = '/api/apps/alpha/github-issues/900003';
    const issue = answer(key, new Map());
    overrides.set(key, { ...issue, issue: { ...issue.issue, title: 'Topic cards fit on narrow phones now' } });
    push(sockets, '/ws/events', { type: 'issue_update', appSlug: 'alpha', issueNumber: 900003 });
    await page.waitForFunction((sel) => /fit on narrow phones now/.test(document.querySelector(sel)?.innerText || ''), SEL, { timeout: 15_000 });

    // Its × closes the column, and the thread goes with it.
    await page.click(`${SEL} [data-thread-exit="close"]`);
    await page.waitForFunction(() => !document.querySelector('#platform-side-panel #dev-topic-thread'), null, { timeout: 10_000 });
    assert.deepEqual(await page.evaluate(() => ({ topic: window.AppView._devTopic, open: window.UsernodeReact.sidePanel.isOpen() })), { topic: null, open: false });
    assert.deepEqual(errors, [], 'nothing on the page throws');
    await ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
