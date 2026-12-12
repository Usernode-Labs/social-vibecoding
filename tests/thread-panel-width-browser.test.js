'use strict';

// A THREAD IN A PANEL TAKES THE PANEL'S WIDTH (12 Dec 2026, in Chromium).
//
// The owner, on a project's Workshop panel and with its list put away:
// "issue with timeline not being on the side, when it could be?", "even
// making the screen super wide doesn't fix it". The panel's thread was one
// column capped at 880px and centred, under the page's 888px, so "How it got
// here" never stood beside the card. Now the page runs the panel's width and
// goes two-column at 888px of page, as the page of its own does
// (public/css/app.css, A THREAD IN A PANEL TAKES THE PANEL'S WIDTH).
//
// This opens a change in the Workshop's panel on the built shell (recorded
// answers, tests/lib/fixture-shell.js) and reads the page's boxes: at a panel
// just under 888px and just over it, with the window resized across it, and
// with the list put away on a wide window. tests/thread-panel-alignment.test.js
// pins the rules.
//
// A SHORT THREAD'S DISCUSSION RUNS TO THE PANEL'S FOOT (12 Dec 2026, the
// owner: "reply box sitting part way up the page again... discussion bx not
// taking the full height"). With the timeline beside the card, a change
// with no replies had its reply box about 260px above the panel's foot on a
// window 1000px tall, the panel bare under it. The second test opens such a
// thread (two system lines) one-column, two-column and on a phone, and reads
// where the reply box and the discussion card end (public/css/app.css, THE
// DISCUSSION RUNS TO THE FOOT, THE REPLY BOX AT IT).
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/thread-panel-width-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { FIXTURE, launch, server, shellBuilt } = require('./lib/fixture-shell');

const ROUTE = '/?demo=1#app/alpha/dev/proposals/9000043';

/** The page's boxes in the Workshop's panel. */
function boxes() {
  const r = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { left: b.left, right: b.right, top: b.top, width: b.width };
  };
  const host = document.querySelector('.dev-ws-side #dev-topic-thread');
  const scroll = host && host.querySelector('.dev-request-scroll');
  return {
    host: r('.dev-ws-side #dev-topic-thread'),
    head: r('.dev-ws-side #dev-topic-thread .dev-request-bar .messages-thread-header'),
    card: r('.dev-ws-side #dev-topic-thread .dev-thread-card'),
    rail: r('.dev-ws-side #dev-topic-thread .dev-request-rail'),
    composer: r('.dev-ws-side #dev-topic-thread .messages-composer'),
    divider: (() => { const d = host && host.querySelector('.dev-request-rail-divider'); return d ? getComputedStyle(d).display : null; })(),
    columns: scroll ? getComputedStyle(scroll).display : null,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      || (host ? host.scrollWidth > host.clientWidth + 1 : false),
  };
}

/** One column: the timeline under the card, the card filling the panel. */
function assertOneColumn(b, why) {
  assert.notEqual(b.columns, 'grid', `${why}: one column`);
  assert.ok(b.rail.top > b.card.top, `${why}: the timeline under the card`);
  assert.ok(b.card.width >= b.host.width - 48, `${why}: the card fills the panel (${b.card.width} of ${b.host.width})`);
  assert.equal(b.divider, 'none', `${why}: no divider`);
  assert.equal(b.overflow, false, `${why}: nothing runs past the panel`);
}

/** Two columns: the timeline beside the card from the head's line, the box ending with the card. */
function assertTwoColumns(b, why) {
  assert.equal(b.columns, 'grid', `${why}: two columns`);
  assert.ok(Math.abs(b.rail.width - 332) <= 1, `${why}: the timeline's column (${b.rail.width})`);
  assert.ok(b.rail.left >= b.card.right + 19, `${why}: the timeline beside the card, past the gap`);
  assert.ok(Math.abs(b.rail.top - b.head.top) <= 1, `${why}: from the head's top line (${b.rail.top} vs ${b.head.top})`);
  assert.ok(b.composer.right <= b.card.right + 1, `${why}: the reply box ends where the card does`);
  assert.ok(b.rail.right <= b.host.right + 1 && b.rail.right >= b.host.right - 40, `${why}: the timeline at the panel's end, no cap leaving a strip`);
  assert.equal(b.divider, 'block', `${why}: the divider between them`);
  assert.equal(b.overflow, false, `${why}: nothing runs past the panel`);
}

test('a thread in the Workshop\'s panel takes its width, and goes two-column at 888px of page', { timeout: 240_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const open = async (width, { listClosed = false } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    if (listClosed) await ctx.addInitScript(() => { try { localStorage.setItem('homeroom:ws-side-list-closed', '1'); } catch (_) { /* fine */ } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}${ROUTE}`);
    await page.waitForFunction(() => {
      const host = document.querySelector('.dev-ws-side #dev-topic-thread');
      return !!host && /Imported-preview test/.test(host.innerText || '') && !!host.querySelector('.dev-thread-card')
        && !!host.querySelector('.dev-request-rail:not(:empty)');
    }, null, { timeout: 30_000 });
    await page.waitForTimeout(800);
    return { ctx, page, errors };
  };
  try {
    // Where the panel starts at this window, so its width can be set just
    // under and just over 888px.
    const first = await open(1500);
    const start = (await first.page.evaluate(boxes)).host.left;
    const at = (panel) => Math.round(start + panel + 1);

    await first.page.setViewportSize({ width: at(872), height: 900 });
    await first.page.waitForTimeout(400);
    let b = await first.page.evaluate(boxes);
    assert.ok(b.host.width < 888, `the panel just under 888px (${b.host.width})`);
    assertOneColumn(b, 'a panel just under 888px');

    // Widened across it (the window, as the divider or the list would):
    // the timeline goes beside the card at once, and back again.
    await first.page.setViewportSize({ width: at(904), height: 900 });
    await first.page.waitForTimeout(400);
    b = await first.page.evaluate(boxes);
    assert.ok(b.host.width >= 888, `the panel just over 888px (${b.host.width})`);
    assertTwoColumns(b, 'a panel just over 888px');
    await first.page.setViewportSize({ width: at(872), height: 900 });
    await first.page.waitForTimeout(400);
    assertOneColumn(await first.page.evaluate(boxes), 'narrowed back under it');
    assert.deepEqual(first.errors, []);
    await first.ctx.close();

    // The list put away on a wide window: the page runs the whole panel.
    const wide = await open(1900, { listClosed: true });
    b = await wide.page.evaluate(boxes);
    assert.ok(b.host.width > 1400, `the panel has the window (${b.host.width})`);
    assertTwoColumns(b, 'the list put away at 1900px');
    assert.ok(b.card.width > 1000, `the card takes the room there is (${b.card.width}), no centred column`);
    assert.ok(b.card.left - b.host.left <= 24, 'from the panel\'s own padding');
    assert.deepEqual(wide.errors, []);
    await wide.ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

/** A short thread's foot: where the reply box, the discussion card and its first line are. */
function foot() {
  const host = document.querySelector('.dev-ws-side #dev-topic-thread');
  const q = (sel) => host.querySelector(sel);
  const box = (el) => el.getBoundingClientRect();
  // The discussion card is the replies, then what follows them in it (a
  // request's next step, the status card); the reply box is its foot.
  const parts = ['#gc-thread-messages', '#gc-thread-next', '#gc-thread-status'].map(q)
    .filter((el) => el && el.childElementCount && box(el).height > 0);
  const scroll = q('.dev-request-scroll');
  const composer = box(q('.dev-request-sheet > .messages-composer'));
  return {
    panel: box(host).bottom,
    composerTop: composer.top,
    composerBottom: composer.bottom,
    cardTop: box(parts[0]).top,
    cardBottom: box(parts[parts.length - 1]).bottom,
    firstLine: box(q('#gc-thread-messages').firstElementChild).top,
    // What it starts under: the description card beside the timeline, the
    // timeline under the card in one column.
    above: getComputedStyle(scroll).display === 'grid' ? box(q('.dev-thread-card')).bottom : box(q('.dev-request-rail')).bottom,
    columns: getComputedStyle(scroll).display === 'grid' ? 2 : 1,
    scrolls: scroll.scrollHeight > scroll.clientHeight + 1,
  };
}

/** The reply box at the panel's foot, and the discussion card running down to it. */
function assertAtFoot(f, why) {
  // The foot's own margin (12px) is all there is under the box.
  assert.ok(f.panel - f.composerBottom >= 0 && f.panel - f.composerBottom <= 16, `${why}: the reply box at the panel's foot (${f.composerBottom} of ${f.panel})`);
  // The card runs on under the box's top edge (the tuck), so no strip of panel shows between them.
  assert.ok(f.cardBottom >= f.composerTop - 1, `${why}: the discussion card reaches the reply box (${f.cardBottom} vs ${f.composerTop})`);
  // Its lines stay at its top, under what is above it.
  assert.ok(f.cardTop - f.above >= 0 && f.cardTop - f.above <= 24, `${why}: the discussion card starts under the card (or the timeline) (${f.cardTop} vs ${f.above})`);
  assert.ok(f.firstLine - f.cardTop <= 24, `${why}: its first line at its top (${f.firstLine} vs ${f.cardTop})`);
}

test('a short thread\'s discussion runs to the panel\'s foot, its reply box there, one column, two and on a phone', { timeout: 240_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  // The change with no replies: its two system lines, nothing else.
  const key = Object.keys(FIXTURE).find((k) => k.startsWith('/api/apps/SLUG/messages?thread_type=session&thread_ref=9000043'));
  const all = FIXTURE[key];
  const short = all.messages.filter((m) => /synced with main/.test(m.content)).slice(0, 2);
  assert.equal(short.length, 2, 'two system lines in the recorded thread');
  const sockets = [];
  const { srv, wss } = server(new Map([[key.replace('SLUG', 'alpha'), { ...all, messages: short }]]), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const open = async (viewport, extra = {}) => {
    const ctx = await browser.newContext({ viewport, serviceWorkers: 'block', ...extra });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}${ROUTE}`);
    await page.waitForFunction(() => {
      const host = document.querySelector('.dev-ws-side #dev-topic-thread');
      return !!host && !!host.querySelector('.dev-thread-card') && !!host.querySelector('.dev-request-rail:not(:empty)')
        && !!host.querySelector('#gc-thread-status:not(:empty)') && !!host.querySelector('#gc-thread-messages [data-change-replies], #gc-thread-messages .messages-message');
    }, null, { timeout: 30_000 });
    await page.waitForTimeout(800);
    return { ctx, page, errors };
  };
  try {
    // A window 1000px tall, the list beside the panel: two columns (the
    // owner's ~1670px), then one (the panel under 888px).
    const two = await open({ width: 1670, height: 1000 });
    let f = await two.page.evaluate(foot);
    assert.equal(f.columns, 2, 'two columns at 1670px');
    assert.equal(f.scrolls, false, 'the thread is short: nothing to scroll');
    assertAtFoot(f, 'two columns');
    await two.page.setViewportSize({ width: 1300, height: 1000 });
    await two.page.waitForTimeout(400);
    f = await two.page.evaluate(foot);
    assert.equal(f.columns, 1, 'one column at 1300px');
    assertAtFoot(f, 'one column');
    // Taller again, the card follows the foot down.
    await two.page.setViewportSize({ width: 1670, height: 1200 });
    await two.page.waitForTimeout(400);
    assertAtFoot(await two.page.evaluate(foot), 'two columns on a taller window');
    assert.deepEqual(two.errors, []);
    await two.ctx.close();

    // A phone: the panel over the list, to the tab bar.
    const phone = await open({ width: 390, height: 844 }, { isMobile: true, hasTouch: true });
    f = await phone.page.evaluate(foot);
    assert.equal(f.columns, 1);
    assert.ok(f.panel - f.composerBottom >= 0 && f.panel - f.composerBottom <= 16, `phone: the reply box at the panel's foot (${f.composerBottom} of ${f.panel})`);
    assert.ok(f.cardBottom >= f.composerTop - 1, `phone: the discussion card reaches the reply box (${f.cardBottom} vs ${f.composerTop})`);
    assert.deepEqual(phone.errors, []);
    await phone.ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
