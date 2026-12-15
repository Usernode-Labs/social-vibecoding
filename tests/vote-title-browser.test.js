'use strict';

// test:changed: when frontend/src/lib/vote-title.ts (draws a vote's title from its facts)
// test:changed: when frontend/src/features/ai/desk.ts (the project Workshop's read of the Needs you feed)
// test:changed: when frontend/src/features/ai/index.tsx (All workshop threads' read of the feed)

// A VOTE TO CLOSE A REQUEST IS NAMED FROM ITS DATA (15 Dec 2026), in
// Chromium.
//
// Votes filed before 15 Dec 2026 were stored as `Close issue #N: "…"`,
// later ones as `Close request #N: "…"`, and the Needs you rows drew the
// stored title as it was. The feed now carries each such vote's facts (the
// request's number and title, src/services/vote-title.js) and the rows draw
// them with the catalog, so a vote stored in the older words reads
// "Close request #N: …" on All workshop threads and on its project's
// Workshop, at desktop and phone widths.
//
// The page is the shell as built, on the recorded answers of
// tests/lib/fixture-shell.js, with the Needs you feed answering one such
// vote. Skipped (with the reason) where Chromium cannot launch or the shell
// has not been built (npm run ensure:shell).
//
// Run with: node --test tests/vote-title-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');

const TITLE = 'A request whose vote to close was filed in older words';
const NUMBER = 9161;
const ITEM = {
  kind: 'governance', id: 77, title: `Close issue #${NUMBER}: "${TITLE}"`, summary: null,
  author: 'someone-else', number: null, epoch: null, at: new Date(Date.now() - 3_600_000).toISOString(),
  yes: 0, no: 0, decision: { kind: 'close_issue', issueNumber: NUMBER, issueTitle: TITLE, reason: 'Covered by search.' },
  voteTitle: { kind: 'close', number: NUMBER, title: TITLE }, threadId: 5,
  app: { slug: 'alpha', name: 'Alpha', icon_url: null, icon_emoji: null },
};

const CASES = [
  { name: 'All workshop threads, desktop', hash: '#workshop', context: { viewport: { width: 1440, height: 900 } } },
  { name: 'All workshop threads, phone', hash: '#workshop', context: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  { name: 'its project\'s Workshop, desktop', hash: '#app/alpha/workshop', context: { viewport: { width: 1440, height: 900 } } },
];

test('a vote to close stored in the older words is listed as "Close request #N" in Needs you', { timeout: 150000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const { srv, wss } = server(new Map(), [], []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  t.after(async () => { await browser.close(); wss.close(); srv.close(); });

  for (const c of CASES) {
    await t.test(c.name, async () => {
      const ctx = await browser.newContext({ ...c.context, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
      try {
        const page = await ctx.newPage();
        await page.route('**/api/workshop/needs-feed**', (route) => route.fulfill({
          contentType: 'application/json', body: JSON.stringify({ items: [ITEM], max: 50 }),
        }));
        await page.goto(`${base}/${c.hash}`);
        const want = `Close request #${NUMBER}: "${TITLE}"`;
        await page.waitForFunction((text) => document.body.innerText.includes(text), want, { timeout: 20000 })
          .catch(() => {});
        const body = await page.evaluate(() => document.body.innerText);
        assert.ok(body.includes(want), `${c.name}: the row reads "${want}"`);
        assert.ok(!body.includes(`Close issue #${NUMBER}`), `${c.name}: the stored older words are not shown`);
      } finally {
        await ctx.close();
      }
    });
  }
});
