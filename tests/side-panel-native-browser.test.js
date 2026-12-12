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

// A RELOAD KEEPS WHAT STANDS BESIDE THE LIST (12 Dec 2026). The column's
// address is `side=<route>` on All workshop threads' own (`#workshop`,
// features/side-panel/controller.ts writeAddress), and a reload or the link
// opened in a new tab reopens it (restoreFromAddress). From #7624 (10 Dec)
// the router's bare `#workshop` closed the column on that first route too,
// taking `side=` away before the column read it: the request, the change or
// the conversation was gone after a reload, on a laptop and on a phone
// (public/js/app.js, the `workshop` route). This opens each in the column
// (a phone's takes no conversation), reloads, and opens the same address in
// a fresh tab; then takes the router's own way to the bare tab, which still
// closes it.
test('a reload, or the address in a new tab, keeps the request, the change or the conversation beside the list', { timeout: 300_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const PAGES = [
    { name: 'a request', route: 'app/alpha/dev/issues/900003', shows: 'Topic cards overflow' },
    { name: 'a change', route: 'app/alpha/dev/proposals/9000043', shows: 'Imported-preview test' },
    { name: 'a conversation', route: 'messages/4242', framed: true },
  ];
  /** What the column shows: the page it draws, or the conversation it frames. */
  const shown = (page) => page.evaluate(() => {
    const host = document.querySelector('#platform-side-panel #dev-topic-thread');
    const frame = document.querySelector('#side-panel-frame');
    return {
      open: !!window.UsernodeReact?.sidePanel?.isOpen?.(),
      text: host ? host.innerText || '' : '',
      frame: frame ? frame.getAttribute('src') || '' : '',
      side: new URLSearchParams(location.search).get('side'),
      hash: location.hash,
    };
  });
  /** A browser that has been here: the scope cookie its saved session is kept against (App.saveSessionSnapshot). */
  const returning = async (ctx) => {
    await ctx.addCookies([{ name: 'usernode_api_scope', value: 'ab'.repeat(32), url: base }]);
    await ctx.addInitScript(() => {
      window.__standinSeen = false;
      const look = () => { if (document.querySelector('body > [data-boot-standin]')) window.__standinSeen = true; else if (!window.__standinSeen) setTimeout(look, 5); };
      look();
    });
  };
  /** Whether `sel` is on screen and on top at its own centre, or what covers it. */
  const onTop = (page, sel) => page.evaluate((q) => {
    const el = document.querySelector(q);
    if (!el) return 'missing';
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return 'off screen';
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 120));
    if (at && (el === at || el.contains(at))) return 'on top';
    return `covered by ${at ? `${at.tagName.toLowerCase()}.${[...at.classList].join('.')}${at.closest('[data-boot-standin]') ? ' (the boot stand-in)' : ''}` : 'nothing'}`;
  }, sel);
  const waitShown = (page, p) => (p.framed
    ? page.waitForFunction(() => /[?&]panel=1#messages\//.test(document.querySelector('#side-panel-frame')?.getAttribute('src') || '') && window.UsernodeReact?.sidePanel?.isOpen?.(), null, { timeout: 30_000 })
    : page.waitForFunction((text) => (document.querySelector('#platform-side-panel #dev-topic-thread')?.innerText || '').includes(text), p.shows, { timeout: 30_000 }));
  try {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844, phone: true }]) {
      for (const p of PAGES) {
        // A phone's column takes no conversation: it opens in Messages.
        if (p.framed && viewport.phone) continue;
        const at = `${p.name} at ${viewport.width}px`;
        const options = { viewport: { width: viewport.width, height: viewport.height }, serviceWorkers: 'block', ...(viewport.phone ? { isMobile: true, hasTouch: true } : {}) };
        const ctx = await browser.newContext(options);
        await returning(ctx);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`${base}/?demo=1#workshop`);
        await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('app/alpha/dev/issues/1'), null, { timeout: 30_000 });
        await page.waitForFunction(() => { try { return !!localStorage.getItem('usernode.session.v1'); } catch { return false; } }, null, { timeout: 30_000 });
        assert.equal(await page.evaluate((r) => window.UsernodeReact.sidePanel.take(r), p.route), true, `${at}: the column takes it`);
        await waitShown(page, p);
        const address = page.url();
        assert.match(address, /[?&]side=/, `${at}: the address names it`);
        // On a laptop the address is the tab's own, `side=` alone naming the
        // page; on a phone a request or a change also has its `#workshop/…`.
        if (!viewport.phone) assert.equal(new URL(address).hash, '#workshop', `${at}: on the tab's own address`);

        // A reload: the same thing beside the list, the address kept, and on
        // screen, not under the boot step's stand-in for the chat's column.
        await page.reload();
        await waitShown(page, p);
        let s = await shown(page);
        assert.equal(s.open, true, `${at}: open after a reload`);
        await page.waitForTimeout(300);
        assert.equal(await onTop(page, p.framed ? '#side-panel-frame' : '#platform-side-panel #dev-topic-thread .dev-thread-card'), 'on top', `${at}: on screen after a reload`);
        if (!viewport.phone) assert.equal(await page.evaluate(() => window.__standinSeen), true, `${at}: the reload drew the stand-in (a returning browser's first paint)`);
        // (The recorded answers hold no conversation, so the framed page names
        // `messages/0` once it has looked: a conversation is kept as one.)
        if (p.framed) assert.match(s.side || '', /^messages\//, `${at}: the address kept after a reload`);
        else assert.equal(s.side, new URL(address).searchParams.get('side'), `${at}: the address kept after a reload`);

        // The router's own way to the bare tab (the tab pressed): it closes, as before.
        await page.evaluate(() => { location.hash = '#workshop/progress'; });
        await page.waitForFunction(() => location.hash === '#workshop/progress', null, { timeout: 10_000 });
        await page.evaluate(() => { location.hash = '#workshop'; });
        await page.waitForFunction(() => !window.UsernodeReact.sidePanel.isOpen() && !new URLSearchParams(location.search).get('side'), null, { timeout: 15_000 });
        assert.deepEqual(errors, [], `${at}: nothing throws`);
        await ctx.close();

        // The address opened in a new tab.
        const fresh = await browser.newContext(options);
        await returning(fresh);
        const tab = await fresh.newPage();
        const tabErrors = [];
        tab.on('pageerror', (e) => tabErrors.push(e.message));
        await tab.goto(address);
        await waitShown(tab, p);
        s = await shown(tab);
        assert.equal(s.open, true, `${at}: open in a new tab`);
        await tab.waitForTimeout(300);
        assert.equal(await onTop(tab, p.framed ? '#side-panel-frame' : '#platform-side-panel #dev-topic-thread .dev-thread-card'), 'on top', `${at}: on screen in a new tab`);
        if (!p.framed) assert.ok(s.text.includes(p.shows), `${at}: the same page in a new tab`);
        assert.deepEqual(tabErrors, [], `${at}: nothing throws in the new tab`);
        await fresh.close();
      }
    }
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
