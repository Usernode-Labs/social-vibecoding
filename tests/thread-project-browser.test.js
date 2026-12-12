// A THREAD ON SCREEN STAYS CURRENT WHILE APPVIEW HOLDS ANOTHER PROJECT
// (11 Dec 2026; stage 2 of one thread host, in Chromium).
//
// tests/thread-project-live.test.js runs the methods. This runs the whole
// shell: public/index.html as built, every script it loads, against the API
// answers a local staging build gave for a request's and a change's link
// (tests/fixtures/thread-project-browser.json, served as project "alpha"),
// and a WebSocket server of its own. It opens alpha's request, then alpha's
// change, on the item's own page (the `?panel=1` document), then has AppView
// hold project "beta" while the thread stays open: the state All workshop
// threads will be in once it draws a thread itself (stage 4), which no
// screen reaches yet. Then it pushes news over the sockets, as the server
// would, and reads the screen and the requests the page made:
//   - a reply posted on the request (chat socket, `chat`),
//   - the request edited (events socket, `issue_update`),
//   - a vote on the change (`vote_update`) and its checks finishing
//     (`session_event` checks_ready),
// and that beta's news (the same request number, another change's vote and
// checks) reads nothing of alpha's again.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/thread-project-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { answer, launch, push, server, shellBuilt, until } = require('./lib/fixture-shell');

// The item's own page document (`?panel=1`, the page All workshop threads
// frames today): the thread drawn outside any Workshop, so nothing closes it
// when AppView's project changes, as stage 4's host will draw it.
const PAGE = '#dev-topic-thread';

/** Hold project "beta" in AppView while the thread stays open, as stage 4 will. */
async function holdBeta(page) {
  await page.evaluate(() => {
    const alpha = window.AppView.appData;
    window.AppView.appData = { ...alpha, slug: 'beta', name: 'Beta', id: Number(alpha.id) + 1000 };
    window.App.currentApp = 'beta';
  });
}


async function pageText(page) {
  return page.evaluate((sel) => document.querySelector(sel)?.innerText || '', PAGE);
}

async function shows(page, re, what) {
  try {
    await page.waitForFunction(({ sel, src }) => new RegExp(src).test(document.querySelector(sel)?.innerText || ''), { sel: PAGE, src: re.source }, { timeout: 15_000 });
  } catch (err) {
    throw new Error(`${what}: ${re} never showed (${String(err.message || err).slice(0, 120)})`);
  }
}

test('a thread of project alpha stays current on screen while AppView holds project beta', { timeout: 150_000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const overrides = new Map();
  const sockets = [];
  const log = [];
  const { srv, wss } = server(overrides, sockets, log);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const readsOf = (prefix) => log.filter((u) => u.startsWith(prefix));
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    // ── The request ──────────────────────────────────────────────────────
    await page.goto(`${base}/?panel=1&demo=1#app/alpha/dev/issues/900003`);
    await shows(page, /Topic cards overflow/, 'alpha\'s request opens');
    await until(() => sockets.some((s) => s.name === '/ws/chat/alpha' && s.ws.readyState === 1), 'alpha\'s chat socket opens');
    await until(() => sockets.some((s) => s.name === '/ws/events' && s.ws.readyState === 1), 'the events socket opens');
    await holdBeta(page);
    assert.equal(await page.evaluate(() => window.AppView._topicApp().slug), 'alpha', 'the open thread keeps its own project');

    // A reply posted on alpha's request, over alpha's chat socket.
    assert.ok(push(sockets, '/ws/chat/alpha', {
      type: 'chat', id: 9999001, user_id: 42, username: 'someone', msg_type: 'message', app_id: 1,
      content: 'A reply that arrived while beta was loaded', thread: { type: 'issue', ref: 900003 },
      created_at: new Date().toISOString(), reactions: [],
    }) > 0, 'the thread\'s chat socket is alpha\'s');
    await shows(page, /A reply that arrived while beta was loaded/, 'the reply');

    // Beta's request #900003 edited: nothing of alpha's is read again.
    const issueKey = '/api/apps/alpha/github-issues/900003';
    const issue = answer(issueKey, new Map());
    overrides.set(issueKey, { ...issue, issue: { ...issue.issue, title: 'Topic cards fit on narrow phones now' } });
    log.length = 0;
    push(sockets, '/ws/events', { type: 'issue_update', appSlug: 'beta', issueNumber: 900003 });
    await page.waitForTimeout(1000);
    // (Its chat may still read its own; what the burst moves is the row and
    // the thread.)
    assert.deepEqual([...readsOf(issueKey), ...readsOf('/api/apps/alpha/threads/')], [], 'beta\'s #900003 is not alpha\'s');
    assert.doesNotMatch(await pageText(page), /fit on narrow phones now/);
    // Alpha's: its row and its thread are read again and the page shows the new title.
    push(sockets, '/ws/events', { type: 'issue_update', appSlug: 'alpha', issueNumber: 900003 });
    await shows(page, /fit on narrow phones now/, 'alpha\'s request edited');
    assert.ok(readsOf(issueKey).length >= 1, 'its row is read again');
    await until(() => readsOf('/api/apps/alpha/threads/900003').length >= 1, 'its thread is read again');
    assert.deepEqual(readsOf('/api/apps/beta/'), [], 'nothing of beta\'s is read for it');

    // ── The change ───────────────────────────────────────────────────────
    await page.goto(`${base}/?panel=1&demo=1#app/alpha/dev/proposals/9000043`);
    await page.reload();
    await shows(page, /Imported-preview test/, 'alpha\'s change opens');
    // #7725 (12 Dec 2026): a change whose preview did not start says so in
    // the page's own words, not the error's.
    await shows(page, /Preview didn.t start/, 'its checks failed to start');
    await until(() => sockets.some((s) => s.name === '/ws/events' && s.ws.readyState === 1), 'the events socket opens');
    await holdBeta(page);
    const changeKey = '/api/apps/alpha/proposals/9000043';

    // A vote on one of beta's changes: nothing of alpha's is read again.
    log.length = 0;
    push(sockets, '/ws/events', { type: 'vote_update', appSlug: 'beta', sessionId: 9000099 });
    await page.waitForTimeout(1000);
    assert.deepEqual([...readsOf(changeKey), ...readsOf('/api/apps/alpha/threads/'), ...readsOf('/api/sessions/9000043/')], [], 'beta\'s vote is not alpha\'s');

    // A vote on alpha's change: its page reads the change again and shows the tally.
    const rowKey = `${changeKey}?results=failing`;
    const change = answer(rowKey, new Map());
    assert.match(await pageText(page), /Vote · 1\/3/);
    overrides.set(rowKey, { ...change, proposal: { ...change.proposal, yes_count: 2 } });
    push(sockets, '/ws/events', { type: 'vote_update', appSlug: 'alpha', sessionId: 9000043 });
    await shows(page, /Vote · 2\/3/, 'the vote on alpha\'s change');
    assert.ok(readsOf(changeKey).length >= 1, 'its row is read again');

    // One of beta's changes finishes its checks: nothing of alpha's is read.
    log.length = 0;
    push(sockets, '/ws/events', { type: 'session_event', event: 'checks_ready', sessionId: 9000099, checkState: 'passing' });
    await page.waitForTimeout(1000);
    assert.deepEqual(readsOf(changeKey), [], 'beta\'s checks are not alpha\'s');

    // Its own checks finish (the event names the change, not the app): the
    // page reads it again and shows the new verdict.
    const gates = change.proposal.mergeRequirements.gates.map((g) => (g.key === 'checks' ? { ...g, state: 'done', detail: null } : g));
    overrides.set(rowKey, {
      ...change,
      proposal: {
        ...change.proposal, yes_count: 2, check_state: 'passing', check_error_detail: null, staging_error: null,
        mergeRequirements: { ...change.proposal.mergeRequirements, gates },
      },
    });
    push(sockets, '/ws/events', { type: 'session_event', event: 'checks_ready', sessionId: 9000043, checkState: 'passing' });
    await shows(page, /All checks passed/, 'the checks on alpha\'s change');
    assert.doesNotMatch(await pageText(page), /Preview didn.t start/, 'the failed start is gone');
    assert.ok(readsOf(changeKey).length >= 1, 'its row is read again');
    assert.deepEqual(readsOf('/api/apps/beta/'), [], 'nothing of beta\'s is read for it');

    assert.deepEqual(errors, [], 'nothing on the page throws');
    await ctx.close();
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});
