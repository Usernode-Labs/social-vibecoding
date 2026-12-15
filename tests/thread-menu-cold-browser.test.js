'use strict';

// test:changed: when public/js/app-view.js (openTopicInPanel installs the head card's handlers; the rows' actions read the thread's project)
// test:changed: when frontend/src/features/dialogs/reopen-issue.tsx (Propose reopening files on the project it is given)
// test:changed: when frontend/src/features/dev-board/topic/governance-head.tsx (a decision's head card and its ⋯)
// test:changed: when frontend/src/features/side-panel/side-panel.tsx (the column steps aside for a decision's head)

// A THREAD'S ⋯ WORKS ON A COLD LOAD OF ALL WORKSHOP THREADS (14 Dec 2026),
// in Chromium.
//
// The ⋯ on a request's or a change's head card, its priority / category /
// assignee chips and "How voting works" are opened by document-level click
// handlers AppView installs once (_cardMenuInit, and _attrInit for the
// popover and its dismissers; #1324). They ran only at the top of
// renderDevView, a project's page. All workshop threads never draws one, so
// on a cold load of that page with a thread in its column, the ⋯ did nothing
// until a project's page had been drawn in the same tab (the owner hit it on
// /?side=app/usernode-2d5619/dev/changes/7778). They are installed when a
// thread host opens now (openTopicInPanel), in either view.
//
// Once the menu opened, several of its rows still did nothing there, or
// worked on no project: their actions read the project AppView holds
// (AppView.appData, App.currentApp), and on All workshop threads it holds
// none. They read the thread's own project now (`_topicApp`).
//
// So: every row the ⋯ offers is pressed, on All workshop threads loaded cold
// with the thread in its column and in the project's Workshop. Each row must
// do something, the same thing in both (a dialog, the popover, an editor, a
// write, a copy, a navigation), and whatever it names a project by names
// alpha, the thread's. Rows are matched by their place and words as the
// page draws them, not by words written here. The page is the shell as
// built, on the recorded answers of tests/lib/fixture-shell.js; a request
// the viewer wrote and works on, and a closed one, are those answers with
// the fields changed.
//
// A DECISION IS HEADED AS THEY ARE (15 Dec 2026). A decision's page (a
// rename, a secret change, a campaign, a new card picture) leads with the
// same head card, in either view, on a desktop and a phone: the project's
// tile and name, its kind and number with its pill, its title, ⋯ and ×, and
// the column no longer draws its own head over it. Its ⋯ offers the rows its
// card in the list offers, under Copy link, each pressed in both views on
// every kind and state the ⋯ differs by (one the viewer proposed, one
// somebody else did, one carried out, one being carried out), and Withdraw
// and Admin merge are filed and then the page reads its vote again from the
// vote's own project. Nothing the page showed is lost: who proposed it and
// when, its title, what it does, its Votes card and its replies.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell).
//
// Run with: node --test tests/thread-menu-cold-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { FIXTURE, launch, server, shellBuilt } = require('./lib/fixture-shell');
const { message } = require('./lib/platform-i18n');

const COLUMN = '#platform-side-panel #dev-topic-thread';
const PANEL = '.dev-ws-side #dev-topic-thread';

/** The request as the recorded answers hold it, changed by `edit`. */
function request(edit) {
  const one = JSON.parse(JSON.stringify(FIXTURE['/api/apps/SLUG/github-issues/900003']).replaceAll('SLUG', 'alpha'));
  edit(one.issue);
  return one;
}

const THREADS = [
  { name: 'a change', route: 'app/alpha/dev/proposals/9000043', shows: 'Imported-preview test' },
  { name: 'a request', route: 'app/alpha/dev/issues/900003', shows: 'Topic cards overflow' },
  {
    name: 'a request the viewer wrote and works on, with another person\'s claim',
    route: 'app/alpha/dev/issues/900003',
    shows: 'Topic cards overflow',
    onlyNew: true,
    answers: { '/api/apps/alpha/github-issues/900003': request((issue) => {
      issue.created_by_username = 'tester';
      issue.in_progress = { ...(issue.in_progress || {}), mine: true, claims: [
        { username: 'tester', userId: 7, mine: true, claimedAt: '2026-12-13T10:00:00.000Z', expiresAt: null },
        { username: 'other-person', userId: 99, mine: false, claimedAt: '2026-12-13T09:00:00.000Z', expiresAt: null },
      ] };
    }) },
  },
  {
    name: 'a closed request',
    route: 'app/alpha/dev/issues/900003',
    shows: 'Topic cards overflow',
    onlyNew: true,
    answers: { '/api/apps/alpha/github-issues/900003': request((issue) => { issue.state = 'closed'; }) },
  },
];

const VIEWS = [
  { name: 'All workshop threads, cold', host: COLUMN, address: (route) => `/?demo=1&side=${route}#workshop` },
  { name: 'its project\'s Workshop', host: PANEL, address: (route) => `/?demo=1#${route}` },
];

/** Load `view` on `thread`, cold, with the recorders the rows are judged by. */
async function load(page, base, view, thread) {
  // A fresh document each time: the same address again would only move to
  // its hash.
  await page.goto('about:blank');
  await page.goto(`${base}${view.address(thread.route)}`);
  await page.waitForFunction(([s, text]) => [...document.querySelectorAll(s)]
    .some((h) => h.getBoundingClientRect().width > 0 && (h.innerText || '').includes(text)), [view.host, thread.shows], { timeout: 30_000 });
  await page.waitForFunction((s) => [...document.querySelectorAll(`${s} [data-card-menu]`)].some((b) => b.getBoundingClientRect().width > 0), view.host, { timeout: 10_000 });
  await page.evaluate(() => {
    const rec = { copies: [], opens: [], events: [], shares: [] };
    window.__rec = rec;
    const dispatch = window.dispatchEvent.bind(window);
    window.dispatchEvent = (e) => { if (e instanceof CustomEvent) rec.events.push(e.type); return dispatch(e); };
    window.PlatformUI.copyText = (text) => { rec.copies.push(String(text)); return Promise.resolve(true); };
    window.open = (url) => { rec.opens.push(String(url)); return null; };
    const share = window.UsernodeReact?.dialogs?.shareTo;
    if (share && share.open) {
      const open = share.open.bind(share);
      share.open = (card) => { rec.shares.push(card); return open(card); };
    }
  });
}

/** The labels of the open ⋯ menu's rows, after pressing the head card's ⋯. */
async function openMenu(page, host) {
  await page.evaluate((s) => [...document.querySelectorAll(`${s} [data-card-menu]`)].find((b) => b.getBoundingClientRect().width > 0).click(), host);
  await page.waitForFunction(() => { const m = document.querySelector('.dev-card-menu'); return !!m && m.getBoundingClientRect().height > 0; }, null, { timeout: 3_000 }).catch(() => {});
  return page.evaluate(() => {
    const m = document.querySelector('.dev-card-menu');
    return m && m.getBoundingClientRect().height > 0 ? [...m.querySelectorAll('[data-menu-idx]')].map((r) => (r.innerText || '').trim()) : null;
  });
}

/** What is on screen that a row could have opened. */
const screen = (page) => page.evaluate(() => {
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], #attr-popover')]
    .filter(shown)
    .map((d) => d.id || d.getAttribute('aria-label') || (d.querySelector('h1, h2, h3')?.textContent || '').trim() || d.className);
  const a = document.activeElement;
  const editor = a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && !a.closest('[role="dialog"], [role="alertdialog"], #attr-popover') ? (a.id || a.name || a.tagName) : null;
  return { dialogs, editor, at: location.pathname + location.search.replace(/[?&]demo=1/, '') + location.hash, rec: JSON.parse(JSON.stringify(window.__rec)) };
});

/** Press row `label` of the ⋯ and say what it did. */
async function press(page, view, label, requests) {
  const before = await screen(page);
  const rows = await openMenu(page, view.host);
  assert.ok(rows, `${view.name}: the ⋯ opens its menu`);
  const idx = rows.indexOf(label);
  assert.ok(idx >= 0, `${view.name}: the menu still offers "${label}" (${rows.join(' | ')})`);
  const from = requests.length;
  await page.evaluate((i) => document.querySelector(`.dev-card-menu [data-menu-idx="${i}"]`).click(), idx);
  let after = null;
  const end = Date.now() + 2_000;
  for (;;) {
    after = await screen(page);
    const writes = requests.slice(from).filter((r) => r.method !== 'GET');
    const moved = after.dialogs.length > before.dialogs.length || after.editor !== before.editor || after.at !== before.at
      || writes.length || after.rec.copies.length > before.rec.copies.length || after.rec.opens.length > before.rec.opens.length
      || after.rec.events.length > before.rec.events.length || after.rec.shares.length > before.rec.shares.length;
    if (moved || Date.now() > end) break;
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(300);
  after = await screen(page);
  const asked = requests.slice(from);
  return {
    dialogs: after.dialogs.filter((d) => !before.dialogs.includes(d)),
    editor: after.editor !== before.editor ? after.editor : null,
    moved: after.at !== before.at ? after.at : null,
    writes: asked.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`),
    reads: asked.filter((r) => r.method === 'GET').map((r) => r.path),
    copies: after.rec.copies.slice(before.rec.copies.length),
    opens: after.rec.opens.slice(before.rec.opens.length),
    events: after.rec.events.slice(before.rec.events.length),
    shares: after.rec.shares.slice(before.rec.shares.length),
  };
}

/** The kind of thing a row did, for comparing the two views. */
function kind(did) {
  return {
    dialogs: did.dialogs,
    editor: did.editor,
    moved: did.moved ? did.moved.split(/[?#]/)[0] + (did.moved.includes('#') ? `#${did.moved.split('#')[1].split(/[/?]/)[0]}` : '') : null,
    writes: did.writes.length > 0,
    copies: did.copies.length,
    opens: did.opens.length,
    events: did.events,
    shares: did.shares.length,
  };
}

// The rows already pressed for a thread before, which a variant of it skips.
const covered = new Set();

for (const thread of THREADS) test(`every row of the ⋯ on ${thread.name} does on a cold All workshop threads what it does in its project's Workshop, on the thread's own project`, { timeout: 300_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const answers = new Map();
  const sockets = [];
  const { srv, wss } = server(answers, sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const [path, body] of Object.entries(thread.answers || {})) answers.set(path, body);
    const did = {};
    let offered = null;
    for (const view of VIEWS) {
      const at = `${thread.name}, ${view.name}`;
      const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { errors.push(`a native ${d.type()}`); d.dismiss().catch(() => {}); });
      const requests = [];
      page.on('request', (r) => {
        const u = new URL(r.url());
        if (!u.pathname.startsWith('/api/') || /^\/api\/(ui-telemetry|link-cards)\b/.test(u.pathname)) return;
        u.searchParams.delete('demo');
        requests.push({ method: r.method(), path: u.pathname + u.search, body: r.postData() || '' });
      });
      await load(page, base, view, thread);
      const rows = await openMenu(page, view.host);
      assert.ok(rows && rows.length, `${at}: the ⋯ opens its menu`);
      if (offered) assert.deepEqual(rows, offered, `${at}: the same rows as in the other view`);
      offered = rows;
      // Shut it as a second press of the ⋯ would (Escape would also close the column).
      await page.evaluate(() => window.AppView._closeCardMenu());

      for (const label of rows) {
        if (thread.onlyNew && covered.has(label)) continue;
        const row = `${at}, "${label}"`;
        const done = await press(page, view, label, requests);
        const k = kind(done);
        assert.ok(k.dialogs.length || k.editor || k.moved || k.writes || k.copies || k.opens || k.events.length || k.shares,
          `${row}: does something (${JSON.stringify(done)})`);
        // Whatever it names a project by is the thread's own: what it
        // writes, and the popover's read of its options. (A row that moves
        // to another page reads that page's lists, which the recorded
        // answers serve with any project in them.)
        for (const p of [...done.writes, ...done.reads.filter((r) => /\/topics\//.test(r))]) {
          const named = /\/api\/apps\/([^/?]+)/.exec(p);
          if (named) assert.equal(named[1], 'alpha', `${row}: asks the thread's project (${p})`);
        }
        for (const c of done.copies) assert.match(c, /[/#]app\/alpha\/dev\/(proposals|issues)\/\d+$/, `${row}: copies the thread's own address`);
        for (const s of done.shares) assert.equal(s.appSlug, 'alpha', `${row}: shares the thread with its project`);
        if (done.moved && /#workshop\/new/.test(done.moved)) assert.match(done.moved, /project=alpha/, `${row}: opens the bot on the thread's project`);
        // A popover a row opens stays open (the row's own click must not dismiss it).
        if (done.dialogs.includes('attr-popover')) {
          await page.waitForTimeout(400);
          assert.ok((await screen(page)).dialogs.includes('attr-popover'), `${row}: the popover stays open`);
        }
        // The dialogs and the editor that file something file it on the thread's project.
        const filed = requests.length;
        if (done.dialogs.includes('close-issue-modal') || done.dialogs.includes('reopen-issue-modal')) {
          const form = done.dialogs.includes('close-issue-modal') ? '#close-issue-form' : '#reopen-issue-form';
          await page.evaluate((f) => document.querySelector(f).requestSubmit(), form);
          await waitFor(() => requests.slice(filed).some((r) => r.method === 'POST'), `${row}: the vote is filed`);
          assert.ok(requests.slice(filed).some((r) => r.method === 'POST' && r.path === '/api/apps/alpha/issues'), `${row}: filed on the thread's project`);
        }
        if (done.editor === 'dev-issue-title-input') {
          await page.fill('#dev-issue-title-input', 'Topic cards overflow on narrow phones, again');
          await page.press('#dev-issue-title-input', 'Enter');
          await waitFor(() => requests.slice(filed).some((r) => r.method === 'PATCH'), `${row}: the title is saved`);
          assert.ok(requests.slice(filed).some((r) => r.method === 'PATCH' && r.path === '/api/apps/alpha/github-issues/900003/title'), `${row}: saved on the thread's project`);
        }
        (did[label] ||= []).push(k);
        // Back to the thread as it was: the menu and the popover shut, or
        // the page loaded again after anything else.
        await page.evaluate(() => { window.AppView._closeCardMenu(); window.AppView._closeAttrPopover(); });
        const now = await screen(page);
        if (now.dialogs.length || k.editor || k.moved || k.events.length || (k.dialogs.length && !k.dialogs.every((d) => d === 'attr-popover'))) {
          await load(page, base, view, thread);
        }
      }
      assert.deepEqual(errors, [], `${at}: nothing throws`);
      await ctx.close();
    }
    // The same thing in both views.
    for (const [label, kinds] of Object.entries(did)) {
      assert.equal(kinds.length, 2, `${thread.name}, "${label}": pressed in both views`);
      assert.deepEqual(kinds[0], kinds[1], `${thread.name}, "${label}": does the same on a cold All workshop threads as in the Workshop`);
      covered.add(label);
    }
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

/** A decision as its page reads it (`GET /api/apps/alpha/governance/<id>`). */
function decision(id, fields) {
  return {
    proposal: {
      id, row_type: fields.kind, status: 'open', created_at: '2026-12-10T10:00:00.000Z',
      up_count: 0, down_count: 0, votes_required: 1, my_vote: null, ...fields,
    },
  };
}

const ROW = {
  copy: message('changes:governance.menu.copyLink'),
  merge: message('changes:governance.menu.adminMerge'),
  campaign: message('changes:governance.menu.viewCampaign'),
  edit: message('changes:governance.menu.edit'),
  withdraw: message('changes:governance.menu.withdraw'),
};

// Every kind of decision that has a page of its own, in every state its ⋯
// differs by. The viewer (tester, id 7) is an admin. A vote to close a
// request opens on the request's page, and a reopen vote and a thread move
// on the page they are about, so none has a head of its own.
const DECISIONS = [
  {
    name: 'a secret change the viewer proposed',
    id: 9000088,
    row: () => decision(9000088, { kind: 'secret_change', title: 'Change DEMO_API_KEY', payload: { key: 'DEMO_API_KEY', action: 'set' }, created_by: 7, created_by_username: 'tester' }),
    kicker: 'project:topic.decision.bar.secret',
    title: 'DEMO_API_KEY',
    by: 'tester',
    rows: [ROW.copy, ROW.merge, ROW.withdraw],
    file: true,
  },
  {
    name: 'a new card picture the viewer proposed',
    id: 9000089,
    row: () => decision(9000089, { kind: 'featured_illustration', title: 'Change the featured illustration', payload: { proposed: { url: '/illustrations/starters/poll-dinner.png' }, current: null, remove: false }, created_by: 7, created_by_username: 'tester' }),
    kicker: 'project:topic.decision.bar.illustration',
    title: 'Change the featured illustration',
    by: 'tester',
    rows: [ROW.copy, ROW.merge, ROW.edit, ROW.withdraw],
  },
  {
    name: 'a rename somebody else proposed',
    id: 9000090,
    row: () => decision(9000090, { kind: 'rename', title: 'Alpha Notes', payload: { oldName: 'Alpha', newName: 'Alpha Notes' }, created_by: 99, created_by_username: 'other-person' }),
    kicker: 'project:topic.decision.bar.rename',
    title: 'Alpha Notes',
    by: 'other-person',
    rows: [ROW.copy],
  },
  {
    name: 'a maintenance campaign carried out',
    id: 9000091,
    row: () => decision(9000091, { kind: 'maintenance_campaign', status: 'closed', title: 'Bump the kit', payload: { campaignId: 3, instructions: 'Bump the kit in every project.', appliedAt: '2026-12-12T10:00:00.000Z', appliedBy: 'vote' }, up_count: 1, created_by: 99, created_by_username: 'other-person' }),
    kicker: 'project:topic.decision.bar.campaign',
    title: 'Bump the kit',
    by: 'other-person',
    rows: [ROW.copy, ROW.campaign],
  },
  {
    name: 'a maintenance campaign being carried out',
    id: 9000092,
    row: () => decision(9000092, { kind: 'maintenance_campaign', title: 'Bump the kit again', payload: { instructions: 'Bump it once more.' }, up_count: 1, qualified_yes_count: 1, votes_required: 1, merge_window_ends_at: new Date(Date.now() - 5_000).toISOString(), created_by: 99, created_by_username: 'other-person' }),
    kicker: 'project:topic.decision.bar.campaign',
    title: 'Bump the kit again',
    by: 'other-person',
    rows: [ROW.copy, ROW.merge],
    // Its apply is under way, so Admin merge is offered and cannot be pressed.
    disabled: [ROW.merge],
  },
];

/** The decision's head card and root post, as `host` draws them. */
const headOf = (page, host) => page.evaluate((h) => {
  const el = [...document.querySelectorAll(h)].find((x) => x.getBoundingClientRect().width > 0);
  const shown = (n) => !!n && n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0;
  const bar = el.querySelector('#gc-thread-bar');
  const text = (sel) => (bar.querySelector(sel)?.textContent || '').trim();
  const root = el.querySelector('#gc-thread-head [data-gov-root]');
  const panelHead = document.querySelector('#platform-side-panel > .side-panel-head');
  return {
    card: !!bar.querySelector('.messages-thread-header .dev-thread-bar-text'),
    tile: shown(bar.querySelector('.dev-thread-bar-tile[data-thread-hub-link]')),
    kicker: text('[data-gov-kicker]'),
    pill: shown(bar.querySelector('[data-gov-status]')),
    title: text('[data-gov-bar-title]'),
    project: text('.messages-thread-sub'),
    projectName: window.AppView._topicApp().name,
    menu: shown(bar.querySelector('[data-card-menu]')),
    close: shown(bar.querySelector('[data-thread-exit="close"]')),
    steps: !!bar.querySelector('.dev-thread-head-steps'),
    columnHead: shown(panelHead),
    rootCard: !!root && root.matches('.dev-thread-card[data-thread-card="decision"]'),
    by: root ? (root.querySelector('[data-thread-by="proposer"]')?.textContent || '').trim() : '',
    byTime: !!root?.querySelector('[data-thread-by="proposer"] time'),
    what: !!root?.querySelector('[data-gov-content]'),
    votes: !!root?.querySelector('[data-gov-vote]'),
    replies: !!el.querySelector('#gc-thread-messages'),
  };
}, host);

for (const d of DECISIONS) test(`a decision's head: ${d.name} is headed as a request and a change are, and every row of its ⋯ does the same in both views, on the vote's own project`, { timeout: 300_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const answers = new Map();
  const sockets = [];
  const { srv, wss } = server(answers, sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const read = `/api/apps/alpha/governance/${d.id}`;
  const thread = { route: `app/alpha/dev/governance/${d.id}`, shows: d.title };
  const kicker = message(d.kicker, { number: d.id });
  try {
    answers.set(read, d.row());
    const did = {};
    let offered = null;
    for (const size of [{ name: 'desktop', viewport: { width: 1600, height: 900 } }, { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]) {
      for (const view of VIEWS) {
        const at = `${d.name}, ${view.name}, ${size.name}`;
        const { name: _n, ...context } = size;
        const ctx = await browser.newContext({ ...context, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('dialog', (e) => { errors.push(`a native ${e.type()}`); e.dismiss().catch(() => {}); });
        const requests = [];
        page.on('request', (r) => {
          const u = new URL(r.url());
          if (!u.pathname.startsWith('/api/') || /^\/api\/(ui-telemetry|link-cards)\b/.test(u.pathname)) return;
          u.searchParams.delete('demo');
          requests.push({ method: r.method(), path: u.pathname + u.search, body: r.postData() || '' });
        });
        await load(page, base, view, thread);

        // The head card a request's and a change's page lead with, and
        // nothing the page said before is lost.
        const head = await headOf(page, view.host);
        assert.ok(head.card, `${at}: the head card`);
        assert.ok(head.tile, `${at}: the project's tile`);
        assert.equal(head.kicker, kicker, `${at}: its kind and number`);
        assert.ok(head.pill, `${at}: its status pill`);
        assert.equal(head.title, d.title, `${at}: its title`);
        assert.ok(head.menu, `${at}: its ⋯`);
        assert.ok(head.close, `${at}: its ×`);
        assert.equal(head.steps, false, `${at}: no five steps: a decision is never planned or built`);
        if (size.name === 'desktop') assert.equal(head.project, head.projectName, `${at}: its project's name`);
        if (view.host === COLUMN) assert.equal(head.columnHead, false, `${at}: the column draws no head of its own over it`);
        assert.ok(head.rootCard, `${at}: its root post is the card under the head`);
        assert.equal(head.by.startsWith(message('project:topic.decision.card.proposedBy', { name: d.by })), true, `${at}: who proposed it (${head.by})`);
        assert.ok(head.byTime, `${at}: and when`);
        assert.ok(head.what && head.votes && head.replies, `${at}: what it does, its Votes card and its replies`);

        const rows = await openMenu(page, view.host);
        assert.deepEqual(rows, d.rows, `${at}: the ⋯ offers its card's rows under Copy link`);
        if (offered) assert.deepEqual(rows, offered, `${at}: the same rows in every view`);
        offered = rows;
        const off = await page.evaluate(() => [...document.querySelectorAll('.dev-card-menu [data-menu-idx]')]
          .filter((r) => r.disabled || r.getAttribute('aria-disabled') === 'true').map((r) => (r.innerText || '').trim()));
        assert.deepEqual(off, d.disabled || [], `${at}: the rows it cannot do now are offered disabled`);
        await page.evaluate(() => window.AppView._closeCardMenu());

        // Every row it can do now, pressed, on a desktop (a phone draws the
        // same menu and its rows run the same code).
        if (size.name !== 'desktop') { assert.deepEqual(errors, [], `${at}: nothing throws`); await ctx.close(); continue; }
        for (const label of rows) {
          if ((d.disabled || []).includes(label)) continue;
          const row = `${at}, "${label}"`;
          const done = await press(page, view, label, requests);
          const k = kind(done);
          assert.ok(k.dialogs.length || k.editor || k.moved || k.writes || k.copies || k.opens || k.events.length || k.shares,
            `${row}: does something (${JSON.stringify(done)})`);
          for (const p of [...done.writes, ...done.reads]) {
            const named = /\/api\/apps\/([^/?]+)/.exec(p);
            if (named) assert.equal(named[1], 'alpha', `${row}: asks the vote's own project (${p})`);
          }
          if (label === ROW.copy) assert.deepEqual(done.copies.map((c) => c.replace(/^https?:\/\/[^/]+/, '')), [`/#app/alpha/dev/governance/${d.id}`], `${row}: copies the vote's own address`);
          if (label === ROW.campaign) assert.deepEqual(done.opens, ['/admin#campaign-3'], `${row}: opens the campaign's dashboard`);
          if ([ROW.merge, ROW.withdraw, ROW.edit].includes(label)) assert.ok(done.dialogs.length, `${row}: asks first (${JSON.stringify(done)})`);
          // Withdraw and Admin merge, filed: the write is the vote's own, and
          // the page reads the vote again from its project and says so.
          if (d.file && (label === ROW.withdraw || label === ROW.merge)) {
            const confirm = label === ROW.withdraw ? message('changes:governance.withdraw.confirm') : message('changes:governance.adminApply.applyConfirm');
            if (label === ROW.withdraw) answers.set(read, decision(d.id, { ...d.row().proposal, status: 'withdrawn', outcome: 'withdrawn' }));
            const filed = requests.length;
            await page.evaluate((words) => [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')]
              .find((b) => b.getBoundingClientRect().width > 0 && (b.textContent || '').trim() === words).click(), confirm);
            const write = label === ROW.withdraw ? `/api/issues/${d.id}/close` : `/api/issues/${d.id}/admin-apply`;
            await waitFor(() => requests.slice(filed).some((r) => r.method === 'POST' && r.path === write), `${row}: filed`, 5_000);
            await waitFor(() => requests.slice(filed).some((r) => r.method === 'GET' && r.path === read), `${row}: the vote read again from its own project`, 5_000);
            if (label === ROW.withdraw) {
              await page.waitForFunction((h) => !!document.querySelector(`${h} #gc-thread-bar [data-gov-status="withdrawn"]`), view.host, { timeout: 5_000 });
              answers.set(read, d.row());
            }
          }
          (did[label] ||= []).push(k);
          await page.evaluate(() => { window.AppView._closeCardMenu(); });
          const now = await screen(page);
          if (now.dialogs.length || k.editor || k.moved || k.events.length || k.dialogs.length || k.writes) await load(page, base, view, thread);
        }
        assert.deepEqual(errors, [], `${at}: nothing throws`);
        await ctx.close();
      }
    }
    for (const [label, kinds] of Object.entries(did)) {
      assert.equal(kinds.length, 2, `${d.name}, "${label}": pressed in both views`);
      assert.deepEqual(kinds[0], kinds[1], `${d.name}, "${label}": does the same on a cold All workshop threads as in the Workshop`);
    }
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

async function waitFor(ok, what, ms = 3_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
