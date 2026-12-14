'use strict';

// test:changed: when frontend/src/features/side-panel/controller.ts (open() lifts Fix it's ?fix= off the route and holds it)
// test:changed: when frontend/src/features/side-panel/routes.ts (workshopItemOf reads an item route without its query)
// test:changed: when frontend/src/lib/fix-flag.ts (holdFixFlag, which the column holds the flag with)
// test:changed: when frontend/src/features/dev-board/topic/failed-checks.ts (takes the held flag and writes the message)

// FIX IT ON ALL WORKSHOP THREADS STAYS IN THE COLUMN (14 Dec 2026), in
// Chromium.
//
// A Needs you row for the viewer's own change whose checks failed carries
// Fix it: pressing it opens the change with `?fix=<change id>` after its
// route (lib/fix-flag.ts), so its page writes a ready message to Homeroom
// bot in the reply box. The column did not know such a route as an item
// (`workshopItemOf` kept the query in the number), so it framed the page,
// the framed page took the item to its project's Workshop and the tab
// followed it there (#7745): the row left All workshop threads. The column
// now opens the item itself without the flag, holds the flag for the
// thread on a fresh open only, and keeps it out of `?side=`.
//
// So, on desktop and phone widths, with the viewer's own failing change:
//   - pressing the row keeps the tab on All workshop threads with the
//     change in its column, and its reply box holds the message, once;
//   - a reload (its draft removed, so only the flag could write it) keeps
//     the change in the column and writes nothing.
// And the addresses that carry the flag on their own: the item's own
// `#workshop/change/…?fix=` writes it once and drops it from the address;
// an old `?side=` that still carries it opens the item and writes nothing.
//
// The page is the shell as built, on the recorded answers of
// tests/lib/fixture-shell.js; the change is the recorded one, made the
// viewer's (tester, id 7) with a failing check.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell).
//
// Run with: node --test tests/fix-it-row-column-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { FIXTURE, launch, server, shellBuilt } = require('./lib/fixture-shell');
const { message } = require('./lib/platform-i18n');

const COLUMN = '#platform-side-panel #dev-topic-thread';
const TITLE = 'Imported-preview test';
const NUMBER = 900143;
const CHANGE_ID = 9000043;
const ROUTE = `app/alpha/dev/changes/${NUMBER}`;
const FAILED = 'Repo unit suite (npm test) passes';
const ASK = `@homeroom_bot ${message('project:topic.change.gate.fixAsk', { number: NUMBER, test: FAILED })}`;

const VIEWPORTS = [
  { name: 'desktop', context: { viewport: { width: 1600, height: 900 } } },
  { name: 'phone', context: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
];

/** The recorded change, made the viewer's own, with a check that failed. */
function theirs(proposal) {
  return {
    ...proposal,
    user_id: 7,
    status: 'promoted',
    check_state: 'failing',
    checks_checked_at: new Date(Date.now() - 600_000).toISOString(),
    staging_error: null,
    external_agent: 'claude-code',
    is_headless: false,
    test_results: [{ name: FAILED, status: 'fail', path: 'package.json', reason: 'tests/home.test.js (1): the home page loads' }],
  };
}

function recorded(path) {
  return JSON.parse(JSON.stringify(FIXTURE[path]).replaceAll('SLUG', 'alpha'));
}

function answers() {
  const map = new Map();
  map.set('/api/ai/work', {
    private: [], next: [], waiting: [], live: [],
    needs: [{
      threadId: 501, kind: 'change', number: NUMBER, title: TITLE,
      app: { slug: 'alpha', name: 'Alpha', icon_url: null, icon_emoji: null },
      change: { id: CHANGE_ID, number: NUMBER }, href: `#${ROUTE}`, group: 'needs',
      work: { stage: 'checking', line: { code: 'checks_failing' } }, fixYours: true,
      at: new Date(Date.now() - 3_600_000).toISOString(), whoYou: true,
    }],
  });
  const page = recorded(`/api/apps/SLUG/changes/${NUMBER}/page`);
  page.proposal = theirs(page.proposal);
  map.set(`/api/apps/alpha/changes/${NUMBER}/page`, page);
  const proposal = recorded(`/api/apps/SLUG/proposals/${CHANGE_ID}?results=failing`);
  proposal.proposal = theirs(proposal.proposal);
  map.set(`/api/apps/alpha/proposals/${CHANGE_ID}`, proposal);
  map.set(`/api/apps/alpha/proposals/${CHANGE_ID}?results=failing`, proposal);
  return map;
}

async function start(t) {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return null; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return null; }
  const { srv, wss } = server(answers(), [], []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { browser, base, close: async () => { await browser.close(); wss.close(); srv.close(); } };
}

async function open(browser, context) {
  const ctx = await browser.newContext({ ...context, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { page, errors };
}

/** Where the tab is, and what the change's reply box in the column holds. */
function state(page) {
  return page.evaluate(() => {
    const box = document.querySelector('#platform-side-panel #gc-thread-input');
    return {
      path: location.pathname,
      side: new URLSearchParams(location.search).get('side'),
      hash: location.hash,
      column: !!window.UsernodeReact?.sidePanel?.isOpen?.(),
      list: !!window.App?._isScreenVisible?.('ai-screen'),
      project: !!window.App?._isScreenVisible?.('app-view'),
      box: box ? box.value : null,
    };
  });
}

/**
 * Waits until the change is drawn in the column, or the tab has left All
 * workshop threads for a project's page (what the bug did), then gives its
 * Fix it its turn. The assertions after it say which.
 */
async function settle(page) {
  await page.waitForFunction((sel) => {
    const thread = document.querySelector(sel);
    const drawn = !!thread && thread.innerText.includes('Imported-preview test')
      && !!document.querySelector('#platform-side-panel #gc-thread-input');
    return drawn || !!window.App?._isScreenVisible?.('app-view');
  }, COLUMN, { timeout: 30_000 });
  // The message is written when the change's Fix it is drawn, after its
  // checks are read; nothing else is waited on.
  await page.waitForTimeout(2_500);
}

/** Removes the change's saved draft, so only the flag could write the message again. */
function dropDrafts(page) {
  return page.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith('usernode:messages-draft:')) localStorage.removeItem(k);
  });
}

for (const vp of VIEWPORTS) test(`${vp.name}: Fix it on the viewer's own failing change stays on All workshop threads, writes its message once, and a reload does not write it again`, { timeout: 180_000 }, async (t) => {
  const run = await start(t);
  if (!run) return;
  const { page, errors } = await open(run.browser, vp.context);
  try {
    await page.goto(`${run.base}/?demo=1#workshop`);
    await page.waitForFunction((title) => (document.querySelector('#ai-screen')?.innerText || '').includes(title), TITLE, { timeout: 30_000 });
    const pressed = await page.evaluate((title) => {
      const row = [...document.querySelectorAll('#ai-screen button')]
        .find((b) => b.getBoundingClientRect().width > 0 && (b.innerText || '').includes(title));
      if (!row) return false;
      row.click();
      return true;
    }, TITLE);
    assert.ok(pressed, 'the Fix it row is on All workshop threads');
    await settle(page);

    let now = await state(page);
    assert.equal(now.path, '/', `${vp.name}: still on the threads list (${JSON.stringify(now)})`);
    assert.equal(now.hash, '#workshop', `${vp.name}: still on All workshop threads (${JSON.stringify(now)})`);
    assert.equal(now.side, ROUTE, `${vp.name}: the column holds the change, without the flag (${JSON.stringify(now)})`);
    assert.ok(now.column, `${vp.name}: the column is open`);
    assert.ok(!now.project, `${vp.name}: the project's page was not drawn`);
    assert.equal(now.box, ASK, `${vp.name}: the reply box holds Homeroom bot's message`);
    assert.equal(now.box.split('@homeroom_bot').length - 1, 1, `${vp.name}: written once`);

    await dropDrafts(page);
    await page.reload();
    await settle(page);
    now = await state(page);
    assert.equal(now.path, '/', `${vp.name}, reloaded: still on the threads list (${JSON.stringify(now)})`);
    assert.equal(now.hash, '#workshop', `${vp.name}, reloaded: still on All workshop threads (${JSON.stringify(now)})`);
    assert.equal(now.side, ROUTE, `${vp.name}, reloaded: the column holds the change (${JSON.stringify(now)})`);
    assert.ok(now.column, `${vp.name}, reloaded: the column is open`);
    assert.ok(!now.project, `${vp.name}, reloaded: the project's page was not drawn`);
    assert.ok(!(now.box || '').includes('@homeroom_bot'), `${vp.name}, reloaded: the message was not written again (${JSON.stringify(now.box)})`);
    assert.deepEqual(errors, [], `${vp.name}: no page errors`);
  } finally {
    await run.close();
  }
});

test('the addresses that carry the flag: the item\'s own writes the message once and drops the flag, an old ?side= with it writes nothing', { timeout: 180_000 }, async (t) => {
  const run = await start(t);
  if (!run) return;
  const { page, errors } = await open(run.browser, VIEWPORTS[0].context);
  try {
    await page.goto(`${run.base}/?demo=1#workshop/change/alpha/${NUMBER}?fix=${CHANGE_ID}`);
    await settle(page);
    let now = await state(page);
    assert.ok(now.column, `the item's own address opens it in the column (${JSON.stringify(now)})`);
    assert.ok(!now.project, 'the project\'s page was not drawn');
    assert.ok(!/fix=/.test(now.hash) && !/fix/.test(now.side || ''), `the flag leaves the address (${JSON.stringify(now)})`);
    assert.equal(now.box, ASK, 'the reply box holds Homeroom bot\'s message, once');

    await dropDrafts(page);
    await page.goto('about:blank');
    await page.goto(`${run.base}/?demo=1&side=${encodeURIComponent(`${ROUTE}?fix=${CHANGE_ID}`)}#workshop`);
    await settle(page);
    now = await state(page);
    assert.equal(now.hash, '#workshop', `an old ?side= with the flag stays on All workshop threads (${JSON.stringify(now)})`);
    assert.equal(now.side, ROUTE, `and is rewritten without it (${JSON.stringify(now)})`);
    assert.ok(now.column && !now.project, 'the change is in the column');
    assert.ok(!(now.box || '').includes('@homeroom_bot'), `and nothing is written (${JSON.stringify(now.box)})`);
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await run.close();
  }
});
