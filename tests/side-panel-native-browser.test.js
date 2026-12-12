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

// A FRAMED CONVERSATION'S LINK TO AN ITEM, AND BACK (stage 5). A conversation
// is still framed in the column; an item is not, so a link to one inside it
// is handed up (frontend/src/features/side-panel/embedded.ts `forward`), and
// the column draws the item itself, the conversation kept behind it. The
// column's Back (the controller's `back`) brings the conversation back,
// framed again. Beside All workshop threads the column draws no Back of its
// own (only the hub link, ⋯ and ×, which closes it and forgets what was
// behind): there a person's Back is the browser's, which leaves the column
// as it did before stage 5.
test('a link to an item in a framed conversation opens the item in the column itself, and Back returns to the conversation', { timeout: 120_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/?demo=1#workshop`);
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('messages/4242'), null, { timeout: 30_000 });
    assert.equal(await page.evaluate(() => window.UsernodeReact.sidePanel.take('messages/4242')), true, 'the column takes a conversation');
    const conversation = async () => {
      await page.waitForFunction(() => {
        // Ready: the frame has routed its first page and told the column so.
        const f = document.querySelector('#side-panel-frame.side-panel-frame-ready');
        try { return !!f && /[?&]panel=1/.test(f.getAttribute('src') || '') && /^#messages\b/.test(f.contentWindow.location.hash); } catch { return false; }
      }, null, { timeout: 30_000 });
      return page.frames().find((f) => /[?&]panel=1/.test(f.url()));
    };
    let frame = await conversation();
    assert.equal(await page.evaluate(() => !!document.querySelector('#platform-side-panel #dev-topic-thread')), false, 'a conversation is framed, nothing drawn beside it');

    // A link to a request inside the conversation, followed with a plain click.
    await frame.evaluate(() => {
      const a = document.createElement('a');
      a.href = '#app/alpha/dev/issues/900003';
      a.textContent = 'Request #900003';
      document.body.appendChild(a);
      a.click();
    });
    const SEL = '#platform-side-panel .side-panel-thread > #dev-topic-thread';
    await page.waitForFunction((sel) => /Topic cards overflow/.test(document.querySelector(sel)?.innerText || ''), SEL, { timeout: 30_000 });
    let s = await page.evaluate(() => ({ frame: !!document.querySelector('#side-panel-frame'), route: window.UsernodeReact.sidePanel.isOpen() }));
    assert.deepEqual(s, { frame: false, route: true }, 'the request is drawn in the column itself, the frame gone');
    assert.match(await page.evaluate(() => location.search), /[?&]side=app\/alpha\/dev\/issues\/900003\b/, 'the address names the request');

    // Back: the conversation, framed again, and the request gone.
    await page.evaluate(() => window.UsernodeReact.sidePanel.back());
    frame = await conversation();
    s = await page.evaluate(() => ({ thread: !!document.querySelector('#platform-side-panel #dev-topic-thread'), side: new URLSearchParams(location.search).get('side') }));
    assert.equal(s.thread, false, 'the request goes with Back');
    assert.match(s.side || '', /^messages\//, 'the address names the conversation again');

    // And the same link again: the request again, each time.
    await frame.evaluate(() => { const a = document.createElement('a'); a.href = '#app/alpha/dev/issues/900003'; document.body.appendChild(a); a.click(); });
    await page.waitForFunction((sel) => /Topic cards overflow/.test(document.querySelector(sel)?.innerText || ''), SEL, { timeout: 30_000 });
    assert.deepEqual(errors, [], 'nothing on the page throws');
    await ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

// AN ITEM THE COLUMN CANNOT OPEN (stage 5): a change by a number no change
// has. The column says so in the page's place, with the way back to the
// list, and nothing is left empty elsewhere.
test('a change the column cannot open says so in the column, and its way back leaves the list', { timeout: 120_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/?demo=1#workshop`);
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('app/alpha/dev/changes/1'), null, { timeout: 30_000 });
    const before = await page.evaluate(() => location.pathname + location.hash);
    // The recorded answers know no change #424242: its page answers {}.
    assert.equal(await page.evaluate(() => window.UsernodeReact.sidePanel.take('app/alpha/dev/changes/424242')), true);
    const FAILED = '#platform-side-panel .side-panel-thread-failed[data-thread-failed="gone"]';
    await page.waitForSelector(FAILED, { timeout: 30_000 });
    const shown = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      const panel = document.querySelector('#platform-side-panel').getBoundingClientRect();
      return { text: el.innerText, inside: r.left >= panel.left - 1 && r.right <= panel.right + 1, frame: !!document.querySelector('#side-panel-frame'), where: location.pathname + location.hash };
    }, FAILED);
    assert.match(shown.text, /Couldn.t open this thread/);
    assert.match(shown.text, /may have been removed, or it.s in a project you can.t see/);
    assert.match(shown.text, /Back to All workshop threads/);
    assert.equal(shown.inside, true, 'in the column');
    assert.equal(shown.frame, false, 'nothing framed');
    assert.equal(shown.where, before, 'still on All workshop threads: not sent to an empty Workshop');
    await page.click(`${FAILED} [data-thread-failed-back]`);
    await page.waitForFunction(() => !window.UsernodeReact.sidePanel.isOpen() && !document.querySelector('.side-panel-thread-failed'), null, { timeout: 10_000 });
    assert.equal(await page.evaluate(() => location.pathname + location.hash), before, 'the list, with nothing beside it');
    assert.doesNotMatch(await page.evaluate(() => location.search), /[?&]side=/);
    assert.deepEqual(errors, [], 'nothing on the page throws');
    await ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
