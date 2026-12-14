'use strict';

// test:changed: when public/js/app-view.js (openTopicInPanel installs the head card's handlers)

// A THREAD'S ⋯ WORKS ON A COLD LOAD OF ALL WORKSHOP THREADS (14 Dec 2026),
// in Chromium.
//
// The ⋯ on a request's, a change's or a decision's head card, its
// priority / category / assignee chips and "How voting works" are opened by
// document-level click handlers AppView installs once (_cardMenuInit, and
// _attrInit for the popover and its dismissers; #1324). They ran only at the
// top of renderDevView, a project's page. All workshop threads never draws
// one, so on a cold load of that page with a thread in its column, the ⋯
// did nothing until a project's page had been drawn in the same tab (the
// owner hit it on /?side=app/usernode-2d5619/dev/changes/7778). They are
// installed when a thread host opens now (openTopicInPanel), in either view.
//
// The page here is the shell as built, on the recorded answers of
// tests/lib/fixture-shell.js. Skipped (with the reason) where Chromium
// cannot launch or the shell has not been built (npm run ensure:shell).
//
// Run with: node --test tests/thread-menu-cold-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');

const VIEWS = [
  { name: 'All workshop threads\' column, cold', address: '#workshop/change/alpha/900143', host: '#platform-side-panel #dev-topic-thread' },
  { name: 'a project\'s Workshop panel', address: '#app/alpha/dev/proposals/9000043', host: '.dev-ws-side #dev-topic-thread' },
];

test('the ⋯ on a change\'s head card opens its menu on a cold load, in the column and in a Workshop, and its category row opens the popover, which stays', { timeout: 300_000 }, async (t) => {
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
      // A cold load: this tab has drawn no project's page before.
      await page.goto(`${base}/?demo=1${view.address}`);
      await page.waitForFunction((s) => /Imported-preview test/.test(document.querySelector(s)?.innerText || ''), view.host, { timeout: 30_000 });
      await page.waitForTimeout(1000);

      // ⋯: the menu, with its rows.
      const trigger = `${view.host} [data-card-menu]`;
      assert.equal(await page.evaluate((s) => [...document.querySelectorAll(s)].filter((b) => b.getBoundingClientRect().width > 0).length, trigger), 1, `${view.name}: one ⋯ on the head card`);
      await page.evaluate((s) => [...document.querySelectorAll(s)].find((b) => b.getBoundingClientRect().width > 0).click(), trigger);
      await page.waitForFunction(() => {
        const m = document.querySelector('.dev-card-menu');
        return !!m && m.getBoundingClientRect().height > 0;
      }, null, { timeout: 5_000 }).catch(() => {});
      const menu = await page.evaluate(() => {
        const m = document.querySelector('.dev-card-menu');
        return m && m.getBoundingClientRect().height > 0
          ? [...m.querySelectorAll('[role="menuitem"], button')].map((r) => (r.innerText || '').trim()).filter(Boolean) : null;
      });
      assert.ok(menu, `${view.name}: the ⋯ opens its menu`);
      assert.ok(menu.includes('Change category…'), `${view.name}: with its rows (${menu.join(', ')})`);

      // A row that opens the attribute popover: it opens, and stays open.
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('.dev-card-menu [role="menuitem"], .dev-card-menu button')].find((r) => (r.innerText || '').trim() === 'Change category…');
        row.click();
      });
      await page.waitForFunction(() => { const p = document.getElementById('attr-popover'); return !!p && p.getBoundingClientRect().height > 0; }, null, { timeout: 5_000 });
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => { const p = document.getElementById('attr-popover'); return !!p && p.getBoundingClientRect().height > 0; }), true, `${view.name}: the category popover stays open`);
      // And a click outside it dismisses it, as its handlers do.
      await page.mouse.click(5, 450);
      await page.waitForFunction(() => { const p = document.getElementById('attr-popover'); return !p || p.getBoundingClientRect().height === 0; }, null, { timeout: 5_000 });

      // Copy link copies the change's own project's address (it copied
      // `/app/null/…` where no project is loaded).
      await page.evaluate(() => { window.__copied = []; window.PlatformUI.copyText = (text) => { window.__copied.push(text); return true; }; });
      await page.evaluate((s) => [...document.querySelectorAll(s)].find((b) => b.getBoundingClientRect().width > 0).click(), trigger);
      await page.waitForTimeout(400);
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('.dev-card-menu [role="menuitem"], .dev-card-menu button')].find((r) => (r.innerText || '').trim() === 'Copy link');
        row.click();
      });
      await page.waitForTimeout(300);
      const copied = await page.evaluate(() => window.__copied);
      assert.equal(copied.length, 1, `${view.name}: Copy link copies`);
      assert.match(copied[0], /\/app\/alpha\/dev\/proposals\/9000043$/, `${view.name}: the change's own address`);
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
