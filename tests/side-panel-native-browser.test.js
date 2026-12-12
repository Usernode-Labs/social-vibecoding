'use strict';

// ALL WORKSHOP THREADS' COLUMN, FRAMED AND NATIVE, PAGE FOR PAGE (12 Dec 2026;
// stage 4a of one thread host, in Chromium; stage 4b made native the default
// and compares the look too).
//
// The column framed a second copy of the platform for every page it showed
// (`/?panel=1#<route>`). It now draws a request's, a change's or a
// decision's page itself, in the shared thread host
// (frontend/src/features/side-panel/column-thread.tsx); `?thread-host=framed`
// frames it as before. This opens each item the recorded answers hold
// (tests/lib/fixture-shell.js) both ways, beside the same list, and compares
// the page each draws: `#dev-topic-thread`, in the frame's document and in
// this one, normalised, and then every part's computed look.
//
// The normalising leaves out only what is not the page: React's generated
// ids, inline styles, times, the order attributes were written in, and the
// page's "‹ Workshop" chip, which the framed page draws and hides beside this
// list (side-panel-beside-ai) and a host never draws.
//
// The look is compared on a window wide enough that the column is 768px or
// more: narrower, the framed page's own document is a phone's width and its
// phone rules apply (its text sizes, for one), where the page drawn in the
// column keeps the window's, as the project Workshop's panel does.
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

/** `#dev-topic-thread`'s page, normalised; runs in the page. */
function snapshot(host) {
  if (!host) return null;
  const clone = host.cloneNode(true);
  for (const el of clone.querySelectorAll('.app-icon-wait, a.dev-topic-back')) el.remove();
  for (const el of clone.querySelectorAll('*')) {
    const kept = [];
    for (const a of [...el.attributes]) {
      if (a.name === 'style' || /^:r|«r/.test(a.value) || /^(datetime|data-at|data-ts|data-window-ends)$/.test(a.name)) continue;
      if (a.name === 'title' && /\d{1,2}:\d{2}|\b20\d\d\b/.test(a.value)) continue;
      kept.push([a.name, /^(id|for|aria-controls|aria-labelledby|aria-describedby)$/.test(a.name) && /[:«»]/.test(a.value) ? 'R' : a.value]);
    }
    for (const a of [...el.attributes]) el.removeAttribute(a.name);
    kept.sort((x, y) => (x[0] < y[0] ? -1 : 1));
    for (const [n, v] of kept) el.setAttribute(n, v);
  }
  return clone.innerHTML
    .replace(/\b\d+\s?(s|m|h|d|w|mo|y)\s+ago\b/g, 'N ago')
    .replace(/\b(Just now|Yesterday|Today)\b/g, 'T')
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(,\s+\d{4})?(,?\s+\d{1,2}:\d{2}\s?(AM|PM)?)?/g, 'DATE')
    .replace(/\b\d{1,2}:\d{2}\s?(AM|PM)\b/g, 'TIME')
    .replace(/></g, '>\n<');
}

/**
 * Each part's look under `#dev-topic-thread`, in document order, its box
 * placed from the page's corner; runs in the page. What a host leaves out
 * (the hidden back chip's slot, the host's own scroll) is not compared.
 */
function looks(host) {
  if (!host) return null;
  const PROPS = ['display', 'position', 'visibility', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
    'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'background-color', 'background-image',
    'border-top-width', 'border-left-width', 'border-top-color', 'border-top-left-radius', 'border-bottom-left-radius',
    'box-shadow', 'color', 'font-size', 'font-weight', 'line-height', 'gap', 'max-width', 'grid-template-columns'];
  const base = host.getBoundingClientRect();
  const out = [];
  const walk = (el, path) => {
    if (el.matches('.dev-request-back, .app-icon-wait')) return;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const box = cs.display === 'none' ? 'none' : cs.display === 'contents' ? 'contents'
      : `${Math.round(r.x - base.x)},${Math.round(r.y - base.y)} ${Math.round(r.width)}x${Math.round(r.height)}`;
    const props = PROPS.filter((p) => !(el === host && p === 'overflow-y')).map((p) => `${p}=${cs.getPropertyValue(p)}`);
    out.push(`${path} ${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} ${box} ${props.join(' ')}`);
    if (cs.display === 'none') return;
    let i = 0;
    for (const c of el.children) walk(c, `${path}/${i++}`);
  };
  walk(host, '0');
  return out;
}

/** Open `route` in the column beside All workshop threads and read the page it draws. */
async function columnPage(browser, base, query, item) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${base}/?demo=1${query}#workshop`);
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('app/alpha/dev/issues/1'), null, { timeout: 30_000 });
    assert.equal(await page.evaluate((r) => window.UsernodeReact.sidePanel.take(r), item.route), true, `the column takes ${item.name}`);
    const native = !/thread-host=framed/.test(query);
    const doc = async () => (native ? page.mainFrame() : page.frames().find((f) => /[?&]panel=1/.test(f.url())));
    const sel = native ? '#platform-side-panel #dev-topic-thread' : '#dev-topic-thread';
    const end = Date.now() + 30_000;
    let frame = null;
    while (Date.now() < end) {
      frame = await doc();
      const text = frame ? await frame.evaluate((s) => document.querySelector(s)?.innerText || '', sel).catch(() => '') : '';
      if (item.shows.test(text) && /\d+ repl(y|ies)|Reply/.test(text)) break;
      await page.waitForTimeout(200);
    }
    assert.ok(frame, `${item.name}: ${native ? 'the column' : 'the frame'} is there`);
    // Its reads settle: replies, the head's reads, the rail.
    await page.waitForTimeout(2500);
    const html = await frame.evaluate(`(${snapshot.toString()})(document.querySelector(${JSON.stringify(sel)}))`);
    const look = await frame.evaluate(`(${looks.toString()})(document.querySelector(${JSON.stringify(sel)}))`);
    const state = await page.evaluate(() => ({
      frame: !!document.querySelector('#side-panel-frame'),
      native: !!document.querySelector('#platform-side-panel #dev-topic-thread'),
    }));
    return { html, look, state, errors };
  } finally {
    await ctx.close();
  }
}

test('the column draws each item natively exactly as its frame draws it, and it looks the same', { timeout: 300_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const item of ITEMS) {
      const framed = await columnPage(browser, base, '&thread-host=framed', item);
      const native = await columnPage(browser, base, '', item);
      assert.deepEqual(framed.state, { frame: true, native: false }, `${item.name}: with ?thread-host=framed, framed`);
      assert.deepEqual(native.state, { frame: false, native: true }, `${item.name}: by default, in the column itself`);
      assert.ok(framed.html && framed.html.length > 1000, `${item.name}: the framed page drew`);
      assert.equal(native.html, framed.html, `${item.name}: the same page`);
      assert.ok(framed.look.length > 100, `${item.name}: the framed page's parts were read`);
      const differ = native.look.filter((line, i) => line !== framed.look[i]);
      assert.deepEqual(differ, [], `${item.name}: every part looks as it does framed (first: ${framed.look[native.look.indexOf(differ[0])] || ''})`);
      assert.deepEqual(native.errors, [], `${item.name}: nothing throws natively`);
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
