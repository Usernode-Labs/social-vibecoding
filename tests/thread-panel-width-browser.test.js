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
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/thread-panel-width-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');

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
