'use strict';

// A THREAD WHOSE READ HAD NO ANSWER OPENS BY ITSELF WHEN IT DOES (14 Dec
// 2026, after stage 7 of one thread host), in Chromium.
//
// A request's own read fails (the server answers 503) as it opens, in both
// views a thread is opened in beside a list: All workshop threads' column
// and a project's Workshop panel. Until now the open stopped there and the
// panel was left with an empty head. Now each view shows "Couldn't open this
// thread" in the page's place, with Try again (and, in the column, the way
// back to the list); once Homeroom answers again the thread opens there by
// itself, with no further press (features/thread-host/read-failure.ts,
// thread-failed.tsx). A request Homeroom says is not there shows that, with
// nothing to try again.
//
// The open and its words: tests/thread-open-failed.test.js,
// tests/thread-read-failure.test.js. Skipped (with the reason) where Chromium
// cannot launch or the shell has not been built (npm run ensure:shell).
//
// Run with: node --test tests/thread-open-retry-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');

const ITEM = '/api/apps/alpha/github-issues/900003';
const SHOWS = /Topic cards overflow/;

/** Fail the request's own read with `status` while `gate.down`, counting each read. */
async function gateItemRead(page, gate, status = 503) {
  await page.route((url) => url.pathname === ITEM, async (route) => {
    gate.reads += 1;
    if (gate.down) await route.fulfill({ status, contentType: 'application/json', body: '{}' });
    else await route.continue();
  });
}

const VIEWS = [
  {
    name: 'All workshop threads\' column',
    address: '#workshop',
    open: async (page) => {
      await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('app/alpha/dev/issues/1'), null, { timeout: 30_000 });
      assert.equal(await page.evaluate(() => window.UsernodeReact.sidePanel.take('app/alpha/dev/issues/900003')), true);
    },
    place: '#platform-side-panel',
    back: true,
  },
  {
    name: 'a project\'s Workshop panel',
    address: '#app/alpha/dev/issues/900003',
    open: async () => {},
    place: '.dev-ws-side',
    back: false,
  },
];

test('a request whose read had no answer says so in its place, in both views, and opens there by itself once Homeroom answers', { timeout: 300_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(new Map(), sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const view of VIEWS) {
      const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const gate = { down: true, reads: 0 };
      await gateItemRead(page, gate);
      await page.goto(`${base}/?demo=1${view.address}`);
      await view.open(page);

      const BLOCK = `${view.place} .thread-host-failed[data-thread-failed="offline"]`;
      await page.waitForSelector(BLOCK, { timeout: 30_000 });
      const shown = await page.evaluate(([sel, place]) => {
        const el = document.querySelector(sel);
        const host = document.querySelector(`${place} #dev-topic-thread`);
        const r = el.getBoundingClientRect();
        const box = document.querySelector(place).getBoundingClientRect();
        return {
          text: el.innerText,
          retry: !!el.querySelector('[data-thread-failed-retry]'),
          back: !!el.querySelector('[data-thread-failed-back]'),
          hostHidden: !!host && host.hidden && host.getClientRects().length === 0,
          inside: r.left >= box.left - 1 && r.right <= box.right + 1 && r.height > 40,
        };
      }, [BLOCK, view.place]);
      assert.match(shown.text, /Couldn.t open this thread/, `${view.name}: says so`);
      assert.match(shown.text, /Homeroom didn.t answer in time/, `${view.name}: online, so not "check your connection"`);
      assert.equal(shown.retry, true, `${view.name}: Try again`);
      assert.equal(shown.back, view.back, `${view.name}: ${view.back ? 'the way back to the list' : 'its own ✕ is the way back'}`);
      assert.equal(shown.hostHidden, true, `${view.name}: in the page's place, the empty page hidden`);
      assert.equal(shown.inside, true, `${view.name}: drawn in the view`);

      // Try again while Homeroom still does not answer: asked, still the block.
      const before = gate.reads;
      await page.click(`${BLOCK} [data-thread-failed-retry]`);
      const asked = Date.now();
      while (gate.reads === before && Date.now() - asked < 5_000) await new Promise((r) => setTimeout(r, 50));
      assert.ok(gate.reads > before, `${view.name}: Try again reads it again`);
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate((sel) => !!document.querySelector(sel), BLOCK), true, `${view.name}: still no answer, still the block`);

      // Homeroom answers again: it opens by itself, with no press.
      gate.down = false;
      await page.waitForFunction(([place, re]) => {
        const host = document.querySelector(`${place} #dev-topic-thread`);
        return !!host && !host.hidden && new RegExp(re).test(host.innerText || '')
          && !document.querySelector(`${place} .thread-host-failed`);
      }, [view.place, SHOWS.source], { timeout: 30_000 });
      assert.deepEqual(errors, [], `${view.name}: nothing throws`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('a request Homeroom says is not there says so, with nothing to try again', { timeout: 120_000 }, async (t) => {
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
    const gate = { down: true, reads: 0 };
    await gateItemRead(page, gate, 404);
    await page.goto(`${base}/?demo=1#app/alpha/dev/issues/900003`);
    const BLOCK = '.dev-ws-side .thread-host-failed[data-thread-failed="gone"]';
    await page.waitForSelector(BLOCK, { timeout: 30_000 });
    const shown = await page.evaluate((sel) => ({ text: document.querySelector(sel).innerText, buttons: document.querySelectorAll(`${sel} button`).length }), BLOCK);
    assert.match(shown.text, /may have been removed, or it.s in a project you can.t see/);
    assert.equal(shown.buttons, 0, 'nothing to try again; the panel\'s ✕ is the way back');
    const reads = gate.reads;
    await page.waitForTimeout(3_500);
    assert.equal(gate.reads, reads, 'not asked again');
    assert.deepEqual(errors, [], 'nothing throws');
    await ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
