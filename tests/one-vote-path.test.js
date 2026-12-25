'use strict';

// ONE WAY TO VOTE (25 Dec 2026). Voting on closing a request had grown its
// own code beside voting on a change: its own request, its own bar with no
// way to take a vote back, its own waiting and its own words for a failure.
// Every fix to one left the other behind. They are one path now, and what
// differs is data:
//
//   public/js/app-view.js      `_VOTE_ON`, a row for each kind of thing voted
//                              on, and `_castOn` / `_takeBackOn` for both
//   card/model.ts              `VOTE_CALLS`, the same rows for the vote's Yes
//                              and No buttons
//   topic/status-parts.tsx     `voteCan` / `voteButtons`, the page's buttons
//   topic/status-card-model.ts the one card they are drawn in
//   services/vote-request.js   what both routes read and refuse
//
// This suite fails when the two split again:
//   1. The same steps on a change and on a decision do the same things: what
//      is sent, what the row and the buttons show meanwhile, what is said.
//   2. The two tables name the same calls, and nothing else sends a vote or
//      tells the two apart by the name of the call.
//   3. The page offers the same buttons, in the same order, with the same one
//      yellow, before a vote, after a Yes and after a No.
//   4. Both routes read a vote with the one reader, which still takes what a
//      tab opened before this sent.
//   5. No votes end a change and a vote to close a request by one rule, with
//      one countdown and the same reasons.
//
// A new kind of thing to vote on is a row in the two tables. If a kind really
// needs its own behaviour, make it a field of its row.
//
// Run with: node --test tests/one-vote-path.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const APP_VIEW = read('public/js/app-view.js');
const FEATURES = 'frontend/src/features';

const card = loadTsx(`${FEATURES}/dev-board/card/model.ts`);
const status = loadTsx(`${FEATURES}/dev-board/topic/status-card-model.ts`);
const parts = loadTsx(`${FEATURES}/dev-board/topic/status-parts.tsx`);
const votes = require('../src/services/vote-request');

// ── 1. The same steps do the same things ──────────────────────────────

const ID = 7;
/** Each kind's row as the page holds it, up for a vote with one Yes in. */
const ROWS = {
  change: { id: ID, status: 'promoted', my_vote: null, yes_count: 1, no_count: 0, approval_epoch: 3 },
  decision: { id: ID, status: 'open', kind: 'close_issue', my_vote: null, up_count: 1, down_count: 0, votes_required: 3, payload: { issueNumber: 12 } },
};
const KINDS = Object.keys(ROWS);

/** AppView in a page that remembers everything a vote does to it. */
function page(on, { mine = null, fetch, keeps = false } = {}) {
  const seen = [];
  const kept = [];
  const said = [];
  const sandbox = {
    PlatformI18n: englishPlatformI18n(),
    console,
    relTime: () => 'just now',
    escapeHtml: String, escapeAttr: String,
    App: { user: { id: 42 }, currentApp: 'demo', currentTab: 'dev', currentSubTab: 'topic' },
    document: {
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }), body: { appendChild() {} },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    dispatchEvent() {}, addEventListener() {}, removeEventListener() {},
    alert() {}, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem: () => null, setItem() {} },
    location: { search: '', hash: '', href: 'http://localhost/' },
    URLSearchParams, AbortController,
    PlatformUI: { toast: (t) => said.push(t) },
    Notifications: { refresh: () => seen.push('notifications') },
    Leaderboard: { invalidateHistory: () => seen.push('history') },
    UsernodeReact: { actionOutbox: keeps ? { queue: async (item) => { kept.push(item); return true; }, drop() {} } : null },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  legacyScript(APP_VIEW, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const av = sandbox.__AppView;
  const what = av._voteSubject(on, ID);
  const row = { ...ROWS[on] };
  if (mine) av._applyVoteToRow(row, mine, on);
  av._proposals = on === 'change' ? [row] : [];
  av._govProposals = on === 'decision' ? [row] : [];
  // What the row says, whichever words it says it in.
  const now = () => `${av._voteSideOf(row, on) || 'none'} ${row[what.count.yes]}/${row[what.count.no]}${row.status === what.open ? '' : ' over'}`;
  av._repaintDevBody = () => seen.push(`paint ${now()}`);
  av._renderTopicHead = () => {};
  av.refreshDevData = async () => { seen.push('read again'); };
  av._reactDevBoard = () => ({
    publishVoteSending: (key, side) => { assert.equal(key, `${what.cast}:${ID}`); seen.push(`sending ${side}`); },
    publishVoteSaved: (id, vote, epoch, kind) => { assert.deepEqual([id, kind], [ID, on]); seen.push(`saved ${vote}`); },
  });
  sandbox.fetch = async (url, init) => {
    assert.equal(url, what.path(ID), 'every request about its vote goes to its one address');
    const { expectedEpoch, ...body } = JSON.parse(init.body);
    seen.push(`${init.method} ${JSON.stringify(body)}`);
    // The one thing only a change's vote says: the version it is on (#2038).
    assert.equal(expectedEpoch === undefined ? null : expectedEpoch, on === 'change' ? 3 : null);
    return fetch(url, init);
  };
  const target = { on, id: ID, epoch: on === 'change' ? 3 : null };
  return { av, seen, said, now, target, kept };
}

const answer = (body, code = 200) => async () => ({ ok: code < 400, status: code, json: async () => body });
const settle = () => new Promise((r) => { setTimeout(r, 5); });

/** What a kind's page did over one run of steps, with nothing of the kind in it. */
async function run(on, opts, steps) {
  const p = page(on, opts);
  const got = await steps(p);
  await settle();
  // A decision's page reads its own row as well as the board's lists.
  const seen = p.seen.filter((s, i) => !(s === 'read again' && p.seen[i - 1] === 'read again'));
  return { got, seen, said: p.said, ends: p.now() };
}

const SCENARIOS = {
  'a Yes with a line': [{ fetch: answer({ ok: true }) }, ({ av, target }) => av.voteOn(target, 'yes', { reason: '  Small and right. ' })],
  'a No': [{ fetch: answer({ ok: true }) }, ({ av, target }) => av.voteOn(target, 'no', { reason: 'Not needed' })],
  'a changed mind': [{ mine: 'yes', fetch: answer({ ok: true }) }, ({ av, target }) => av.voteOn(target, 'no', { reason: 'Not needed' })],
  'a vote taken back': [{ mine: 'yes', fetch: answer({ ok: true, retracted: true, vote: 'yes' }) }, ({ av, target }) => av.voteOn(target, null)],
  'a refusal': [{ fetch: answer({ error: 'Only members vote here.' }, 403) }, ({ av, target }) => av.voteOn(target, 'yes', { reason: null })],
  'a take-back that is refused': [{ mine: 'no', fetch: answer({ error: 'Too late.', code: 'vote_locked' }, 409) }, ({ av, target }) => av.voteOn(target, null)],
  'a vote that had ended': [{ fetch: answer({ error: 'Over.', code: 'not_up_for_vote' }, 409) }, async ({ av, target }) => {
    const settled = [];
    const took = await av.voteOn(target, 'yes', { reason: null, onSettled: (s) => settled.push(s) });
    return { took, settled };
  }],
  'no connection, and nowhere to keep it': [{ fetch: async () => { throw new Error('offline'); } }, ({ av, target }) => av.voteOn(target, 'yes', { reason: null })],
  'no connection, kept for later': [{
    fetch: async () => { throw new Error('offline'); },
    keeps: true,
  }, async ({ av, target, kept }) => {
    const took = await av.voteOn(target, 'yes', { reason: null });
    const [{ key, kind, url, body }] = kept;
    assert.equal(av._voteSubjectOf(key).on, target.on, 'and is known again by its key when it is sent');
    assert.equal(url, av._voteSubject(target.on, ID).path(ID));
    return { took, kind, vote: body.vote };
  }],
  'a second press while the first is on its way': [{
    fetch: () => new Promise((r) => { setTimeout(() => r({ ok: true, status: 200, json: async () => ({ ok: true }) }), 2); }),
  }, async ({ av, target }) => {
    const first = av.voteOn(target, 'yes', { reason: null });
    const second = await av.voteOn(target, 'no', { reason: 'x' });
    const third = await av.voteOn(target, null);
    return [await first, second, third];
  }],
  'a read that lands while the vote is on its way': [{ fetch: answer({ ok: true }) }, async ({ av, target }) => {
    const out = av.voteOn(target, 'yes', { reason: null });
    const stale = { ...ROWS[target.on] };
    av._overlayPendingVote(stale, target.on);
    await out;
    return av._voteSideOf(stale, target.on);
  }],
};

for (const [name, [opts, steps]] of Object.entries(SCENARIOS)) {
  test(`the same on a change and on a decision: ${name}`, async () => {
    const [change, decision] = await Promise.all(KINDS.map((on) => run(on, opts, steps)));
    // The one line that names what was voted on.
    const over = { change: message('changes:vote.toast.noLongerUp'), decision: message('changes:vote.toast.decisionOver') };
    const unnamed = (r, on) => ({ ...r, said: r.said.map((s) => (s === over[on] ? '(it is over)' : s)) });
    assert.deepEqual(unnamed(decision, 'decision'), unnamed(change, 'change'));
    assert.ok(change.seen.length, 'the steps did something');
  });
}

test('what the steps do, said once, so both cannot lose a step together', async () => {
  const [opts, steps] = SCENARIOS['a Yes with a line'];
  const yes = await run('decision', opts, steps);
  assert.equal(yes.got, true);
  assert.equal(yes.ends, 'yes 2/0');
  assert.deepEqual(yes.seen.slice(0, 3), ['paint yes 2/0', 'sending yes', 'POST {"vote":"yes","reason":"Small and right."}'],
    'on screen before it is sent');
  const back = await run('decision', ...SCENARIOS['a vote taken back']);
  assert.equal(back.ends, 'none 1/0');
  assert.ok(back.seen.includes('DELETE {}'));
  const refused = await run('decision', ...SCENARIOS['a refusal']);
  assert.deepEqual([refused.got, refused.ends, refused.said], [false, 'none 1/0', ['Only members vote here.']]);
});

test('the page of a decision, or of the request it would close, names its voters again after a vote, its own or another\'s', async () => {
  const p = page('decision', { fetch: answer({ ok: true }) });
  const asked = [];
  p.av._loadGovVoteRoster = async (id, opts) => { asked.push([id, opts.fresh]); };
  p.av._govVoteRoster = { [ID]: { phase: 'hidden' } };
  p.av._devTopic = { kind: 'gov', id: ID };
  await p.av.voteOn(p.target, 'yes', { reason: null });
  await settle();
  assert.deepEqual(asked, [[ID, true]], 'read past the saved copy, once the vote is in');
  await p.av._rereadDecision(ID + 1);
  assert.equal(asked.length, 1, 'another decision\'s vote is not this page\'s');
  p.av._devTopic = { kind: 'issue', id: 12 };
  await p.av._rereadDecision(ID);
  assert.equal(asked.length, 2, 'a request\'s page names those voting on closing it');
});

// ── 2. One table each side, and nothing beside them ───────────────────

/** Source with its comments out: a rule about code is not broken by a sentence about it. */
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
function* sources(dir) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const at = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* sources(at);
    else if (/\.(js|ts|tsx)$/.test(entry.name) && !/\.generated\./.test(entry.name)) yield at;
  }
}

test('the page\'s table and the buttons\' name the same votes and the same way back', () => {
  const { av } = page('change', { fetch: answer({}) });
  const rows = Object.entries(av._VOTE_ON);
  assert.deepEqual(Object.keys(card.VOTE_CALLS).sort(), rows.map(([, r]) => r.cast).sort());
  for (const [on, row] of rows) {
    const call = card.VOTE_CALLS[row.cast];
    assert.equal(call.on, on);
    assert.equal(call.epoch != null, row.epoch, `${on}: both say whether a vote names a version`);
    assert.equal(typeof av[row.cast], 'function');
    assert.equal(typeof av[call.takeBack], 'function');
    for (const id of [call.approveTitle, call.advisory, row.words.over]) assert.ok(message(id), id);
  }
  // Every row answers every question, so a new one cannot leave a step out.
  const [first, ...rest] = rows.map(([, r]) => Object.keys(r).sort());
  for (const keys of rest) assert.deepEqual(keys, first);
});

test('the four presses only name what is voted on: the work is _castOn and _takeBackOn', () => {
  const { av } = page('change', { fetch: answer({}) });
  for (const [press, shared] of [['castVote', '_castOn'], ['castIssueVote', '_castOn'], ['retractVote', '_takeBackOn'], ['retractIssueVote', '_takeBackOn']]) {
    const calls = [];
    av[shared] = (what, ...args) => { calls.push([what.on, what.id]); return args; };
    av[press](ID, 'yes');
    assert.deepEqual(calls, [[/Issue/.test(press) ? 'decision' : 'change', ID]], press);
    assert.doesNotMatch(code(av[press].toString()), /fetch|toast|_voteInFlight/, `${press} has no steps of its own`);
  }
  const src = code(APP_VIEW);
  assert.equal(src.match(/^ {2}async _castOn\(/gm).length, 1, 'one cast');
  assert.equal(src.match(/^ {2}async _takeBackOn\(/gm).length, 1, 'one take-back');
});

test('nothing else in the client sends a vote', () => {
  const senders = [];
  for (const dir of ['public/js', 'frontend/src']) {
    for (const file of sources(dir)) {
      const n = (code(read(file)).match(/\/vote[`'"]/g) || []).length;
      if (n) senders.push(`${file} ×${n}`);
    }
  }
  // api.ts is Approve on Homeroom bot's ready card in a private chat, about a
  // change alone; it answers in that card rather than on a vote's screens.
  assert.deepEqual(senders.sort(), ['frontend/src/features/messages/api.ts ×1', `public/js/app-view.js ×${KINDS.length}`],
    'send it through AppView.voteOn');
});

test('no control tells the two apart by the name of the call', () => {
  const names = /['"](castVote|castIssueVote|retractVote|retractIssueVote)['"]/;
  const found = [...sources('frontend/src')].filter((f) => names.test(code(read(f))));
  assert.deepEqual(found.sort(), [
    `${FEATURES}/dev-board/card/model.ts`,
    // Its feed rows are of changes: the row's own specs.
    `${FEATURES}/workshop/needs-reel.tsx`,
  ], 'ask VOTE_CALLS (card/model.ts voteCallOf) instead');
});

// ── 3. The page offers the same vote ──────────────────────────────────

const spec = (fn, side, epoch) => ({ label: side, act: { fn, args: [ID, side, ...(epoch == null ? [] : [epoch])] } });
const PAIRS = {
  change: { yes: spec('castVote', 'yes', 3), no: spec('castVote', 'no', 3) },
  decision: { yes: spec('castIssueVote', 'up'), no: spec('castIssueVote', 'down') },
};

for (const mine of [null, 'yes', 'no']) {
  test(`the status card offers the same vote on both, ${mine ? `after a ${mine}` : 'before voting'}`, () => {
    const seen = KINDS.map((on) => {
      const vote = { ...PAIRS[on], mine };
      const view = status.statusView({
        kind: on === 'change' ? 'change' : 'request',
        row: null,
        phase: on === 'change' ? 'vote' : null,
        decision: on === 'decision' ? { about: 'close', outcome: 'open' } : null,
        tally: { yes: 1, needed: 3 },
        waiting: 2,
        myVote: mine,
        viewer: { signedIn: true, member: true },
        can: parts.voteCan(vote),
      });
      const buttons = parts.voteButtons(vote);
      return {
        key: view.key,
        icon: view.icon,
        fact: view.fact,
        vote: view.vote,
        primary: view.primary,
        buttons: view.actions.map((a) => [a.id, a.primary, buttons[a.id].label]),
        row: status.voteRow(view),
      };
    });
    assert.deepEqual(seen[1], seen[0]);
    assert.deepEqual(seen[0].buttons, mine
      ? [['takeBack', false, message('project:topic.status.action.takeBack')]]
      : [['approve', true, message('project:topic.status.action.vote')]]);
  });
}

test('a non-member is offered Join on both', () => {
  const [change, decision] = KINDS.map((on) => status.statusView({
    kind: on === 'change' ? 'change' : 'request', row: null, phase: on === 'change' ? 'vote' : null,
    decision: on === 'decision' ? { about: 'close', outcome: 'open' } : null,
    viewer: { signedIn: true, member: false }, can: { ...parts.voteCan({ ...PAIRS[on], mine: null }), join: true },
  }).actions);
  assert.deepEqual(decision, change);
  assert.deepEqual(change, [{ id: 'join', primary: true }]);
});

// What a vote to close has that a change's has not: how it ended. The page
// stands at that from the vote that decided it, though the request itself is
// closed a moment later, and never falls back to "Not started yet" between.
test('a vote to close that has passed says so, with nothing left to press, and the timeline stands at it while it is open', () => {
  const { decisionStatus, closePassedStatus } = loadTsx(`${FEATURES}/dev-board/topic/decision-vote.ts`);
  const page = (given, can = {}) => status.statusView({
    kind: 'request', row: null, viewer: { signedIn: true, member: true }, ...given, can: { next: true, ownAgent: true, ...can, ...given.can },
  });
  const passed = page(closePassedStatus({ id: 5, myVote: 'yes', outcome: 'closed' }));
  assert.equal(passed.title.id, 'project:topic.thread.close.closedByVote');
  assert.deepEqual([passed.key, passed.icon, passed.actions, passed.vote], ['closed', 'done', [], null], 'what nobody had started is not offered on it');
  // Before its first read: the vote is open, never what the request's own row says.
  const reading = page(decisionStatus(null, 'close', 'no'));
  assert.deepEqual([reading.title.id, reading.sentence.id], ['project:topic.thread.pill.close', 'project:topic.status.note.closeNo']);
  assert.deepEqual(reading.actions.filter((a) => a.primary), [], 'and no yellow button about something else');

  const rail = loadTsx(`${FEATURES}/dev-board/topic/rail-model.ts`);
  const last = (over) => rail.requestRail({ asker: 'maya', askedAt: '2026-12-20T09:00:00Z', specs: [], changes: [], standing: null, ...over }).at(-1);
  const step = last({ closing: { by: 'dewi', at: '2026-12-24T09:00:00Z' } });
  assert.deepEqual([step.key, step.title.id, step.note.values.by, step.now], ['now:close-vote', 'project:topic.thread.pill.close', 'dewi', true]);
  assert.equal(last({ closing: { by: 'dewi', at: null }, closed: { how: 'vote', at: null } }).key, 'now:closed', 'once closed, Closed');
});

test('each page draws its vote from the shared parts, and none has a bar of its own', () => {
  const at = (f) => code(read(`${FEATURES}/dev-board/topic/${f}`));
  for (const f of ['request-head.tsx', 'governance-head.tsx']) {
    const src = at(f);
    assert.match(src, /useDecisionVote\(/, f);
    assert.match(src, /decisionStatus\(/, f);
    assert.match(src, /voteButtons\(/, f);
    for (const piece of ['StatusCard', 'StatusHead', 'StatusVoteRow']) assert.match(src, new RegExp(`<${piece}\\b`), `${f} draws ${piece}`);
  }
  assert.match(at('decision-vote.ts'), /can: voteCan\(vote\)/);
  assert.match(at('status-parts.tsx'), /export function changeCan\([\s\S]*?voteCan\(/, 'a change\'s buttons are the same two');
  assert.match(at('status-parts.tsx'), /export function changeButtons\([\s\S]*?voteButtons\(/);
  assert.doesNotMatch(at('thread-changes.tsx'), /castIssueVote|retractIssueVote/, 'the request\'s section draws no vote to close of its own');
});

// ── 4. The two routes ─────────────────────────────────────────────────

test('a vote is read the same way on both routes, and an older tab is still understood', () => {
  for (const decision of [false, true]) {
    assert.deepEqual(votes.readVote({ vote: 'yes', reason: '  so  small ' }, { decision }), { vote: 'yes', reason: 'so small', toggles: false });
    assert.deepEqual(votes.readVote({ vote: 'no' }, { decision }), { vote: 'no', reason: null, toggles: false });
    assert.ok(votes.readVote({ vote: 'maybe' }, { decision }).error);
    assert.ok(votes.readVote({}, { decision }).error);
    assert.ok(votes.readVote({ vote: 'yes', reason: 'x'.repeat(votes.VOTE_REASON_MAX + 1) }, { decision }).error);
  }
  // Until 25 Dec 2026 a decision was voted on 'up' or 'down', and the same
  // side again took the vote back.
  assert.deepEqual(votes.readVote({ vote: 'up' }, { decision: true }), { vote: 'yes', reason: null, toggles: true });
  assert.deepEqual(votes.readVote({ vote: 'down', reason: 'why' }, { decision: true }), { vote: 'no', reason: 'why', toggles: true });
  assert.ok(votes.readVote({ vote: 'up' }).error, 'a change never took them');
});

test('both routes read, refuse and take back through the shared module', () => {
  for (const file of ['src/routes/votes.js', 'src/routes/issues.js']) {
    const src = code(read(file));
    for (const fn of ['readVote', 'voteRefusal', 'notUpForVote', 'voteLocked']) {
      assert.match(src, new RegExp(`\\b${fn}\\(`), `${file} asks ${fn}`);
    }
    assert.match(src, /router\.post\('\/api\/(sessions|issues)\/:id\/vote'/, file);
    assert.match(src, /router\.delete\('\/api\/(sessions|issues)\/:id\/vote'/, file);
  }
});

// ── 5. No votes end both ──────────────────────────────────────────────
//
// Until 25 Dec 2026 No votes set a change aside and never ended a vote to
// close. tests/close-vote-ended-by-no-postgres.test.js casts the same ballots
// on both and compares the two machines' reads; this is the rest.

const gate = require('../src/workflow/rules/governance-gate.ts');
const decided = require('../src/workflow/governance-proposal/gate.ts');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('the wait and the reason are the same numbers on both, a minute either side of each limit', () => {
  const NOW = Date.UTC(2026, 11, 25, 12);
  const GOVS = {
    group: { approverPolicy: 'anyone', approvalsRequired: null },
    twoYes: { approverPolicy: 'anyone', approvalsRequired: 2 },
    approvers: { approverPolicy: 'invited', approvalsRequired: 1 },
  };
  // yes, no, and how long ago an admin's and an approver's newest No was cast.
  const VOTES = [
    [0, 0], [0, 1], [1, 1], [0, 2], [1, 2], [1, 3], [2, 2], [3, 2], [6, 2],
    [0, 1, gate.ADMIN_NO_WINDOW_MS], [0, 1, null, gate.APPROVER_NO_WINDOW_MS], [1, 1, gate.ADMIN_NO_WINDOW_MS, gate.APPROVER_NO_WINDOW_MS],
  ];
  const reasons = new Set();
  for (const [name, gov] of Object.entries(GOVS)) {
    for (const [yes, no, admin = null, approver = null] of VOTES) {
      const wait = gate.oppositionWindowMs(yes, no);
      for (const open of [HOUR, 40 * DAY, ...(wait ? [wait] : [])]) {
        for (const nudge of [-60_000, 60_000]) {
          const openedAt = new Date(NOW - open - nudge).toISOString();
          const at = (ago) => (ago == null ? null : new Date(NOW - ago - nudge).toISOString());
          const change = gate.computeGate(gov, 10, yes, no, openedAt, NOW, { adminNoAt: at(admin), approverNoAt: at(approver) });
          const inputs = {
            gov, active: 10, yes, no, otherYes: yes, explicitApproval: false, memberCount: null, authorId: 1, openedAt,
            locked: false, adminUpVoters: [], endedByNo: true,
            loneNos: [[admin, true, false], [approver, false, true]].filter(([ago]) => ago != null)
              .map(([ago, isAdmin, isApprover], i) => ({ userId: 50 + i, at: at(ago), admin: isAdmin, approver: isApprover })),
          };
          const vote = decided.evaluate(inputs, new Date(NOW));
          const told = `${name}: ${yes} yes, ${no} no, open ${open / HOUR} h`;
          assert.deepEqual([vote.rejected, vote.rejectionEndsAt], [gate.rejectionReason(change), change.rejectionEndsAt], told);
          assert.ok(!(vote.rejected && change.mergeable), told);
          if (vote.rejected) reasons.add(vote.rejected);
          // It is looked at again when the wait ends, not at the backstop after it.
          const next = decided.nextCheck(vote, new Date(NOW), 60 * DAY).getTime();
          if (vote.rejectionEndsAt && !vote.rejected) assert.ok(next <= Date.parse(vote.rejectionEndsAt), told);
          // Any other decision is as it was: its No votes end nothing.
          const other = decided.evaluate({ ...inputs, endedByNo: false }, new Date(NOW));
          assert.deepEqual([other.rejected, other.rejectionEndsAt, other.mergeable, other.waiting], [null, null, vote.mergeable, vote.waiting], told);
        }
      }
    }
  }
  assert.deepEqual([...reasons].sort(), Object.keys(gate.REJECTION_WORDS).sort(), 'every reason was reached');
});

test('a vote being cast is in the count and starts or stops a lone No\'s clock, as it will once it is stored', () => {
  const now = new Date(Date.UTC(2026, 11, 25, 12));
  const nobody = { userId: 9, existing: null, reason: null, qualifies: true, isAdmin: false, counts: true, projectAdmin: false, approver: false };
  const g = {
    gov: { approverPolicy: 'anyone', approvalsRequired: null }, active: 10, yes: 0, no: 0, otherYes: 0, explicitApproval: false,
    memberCount: null, authorId: 1, openedAt: now.toISOString(), locked: false, adminUpVoters: [], endedByNo: true, loneNos: [],
  };
  const ends = (inputs) => decided.evaluate(inputs, now).rejectionEndsAt;
  const week = new Date(now.getTime() + gate.ADMIN_NO_WINDOW_MS).toISOString();
  const admin = { ...nobody, projectAdmin: true };
  const cast = decided.withVote(g, admin, 'down', now);
  assert.equal(ends(cast), week);
  assert.equal(ends(decided.withVote(g, nobody, 'down', now)), null, 'somebody else\'s one No starts nothing');
  assert.equal(ends(decided.withVote(g, { ...admin, counts: false, qualifies: false }, 'down', now)), null, 'nor a vote that does not count');
  // An admin who is not an approver, on an invited project: not in the tally, and still the admin's No.
  const outside = decided.withVote({ ...g, gov: { approverPolicy: 'invited', approvalsRequired: 1 } }, { ...admin, qualifies: false }, 'down', now);
  assert.deepEqual([outside.no, ends(outside)], [0, week]);
  for (const next of [null, 'up']) {
    const moved = decided.withVote(cast, { ...admin, existing: 'down' }, next, now);
    assert.deepEqual([moved.loneNos, ends(moved)], [[], null], `the No ${next ? 'changed to a Yes' : 'taken back'}`);
  }
  assert.equal(ends(decided.withVote(cast, nobody, 'up', now)), null, 'and anybody\'s Yes stops it');
});

test('the page counts down to it on both, in the same words, and says when', () => {
  const soon = new Date(Date.now() + 6 * DAY + 2 * HOUR).toISOString();
  const seen = KINDS.map((on) => {
    const { av } = page(on, { fetch: answer({}) });
    av._voteRoster = {};
    const tally = { votes_required: 4, electorate: 6, reject_window_ends_at: soon, rejection_armed: true };
    const row = on === 'change'
      ? { ...ROWS.change, yes_count: 1, no_count: 2, ...tally }
      : { ...ROWS.decision, up_count: 1, down_count: 2, ...tally };
    const view = on === 'change' ? av._changeVotesView(row, {}) : av._decisionVoteView(row);
    const pill = av.statusPillState(on === 'change' ? row : av._decisionVoteRow(row), on === 'change' ? {} : { kind: 'gov' });
    assert.ok([...view.note].includes(message(on === 'change'
      ? 'changes:page.votes.note.rejectCountdown' : 'changes:page.votes.note.closeVoteRejectCountdown')), `${on}: what happens then`);
    return { key: pill.key, label: pill.label, tone: pill.tone, facts: JSON.parse(JSON.stringify(view.facts)) };
  });
  assert.deepEqual(seen[1], seen[0]);
  assert.equal(seen[0].key, 'reject_countdown');
  assert.ok(seen[0].facts.some((f) => f.key === 'ends'), 'and the time it ends');
});

test('an ended vote to close says it was kept open and why, in the page and in the bell, for every reason there is', () => {
  const { closeVoteWhy, governanceOutcome } = loadTsx(`${FEATURES}/dev-board/topic/governance-model.ts`);
  const { decisionVoteOf, decisionStatus } = loadTsx(`${FEATURES}/dev-board/topic/decision-vote.ts`);
  const { av } = page('decision', { fetch: answer({}) });
  const bell = read(`${FEATURES}/notifications/notifications.js`);
  for (const code of Object.keys(gate.REJECTION_WORDS)) {
    const id = closeVoteWhy(code);
    assert.match(message(id), /^The vote to close it ended: /, code);
    const row = { ...ROWS.decision, status: 'closed', payload: { issueNumber: 12, rejectedAt: '2026-12-25T12:00:00Z', closeReason: code } };
    assert.equal(governanceOutcome(row), 'refused', 'never "Closed by vote"');
    const vote = decisionVoteOf(row, av);
    const view = status.statusView({ kind: 'request', row: null, viewer: { signedIn: true, member: true }, ...decisionStatus(vote, 'close') });
    assert.deepEqual([view.title.id, view.sentence.id, view.actions], ['project:topic.thread.close.keptOpen', id, []]);
    assert.ok(bell.includes(`'${code}': '${id}'`), `the bell words ${code} the same`);
    // A change's page words every one of the same codes.
    assert.ok(av.CLOSE_REASON_IDS[code], code);
  }
  assert.equal(closeVoteWhy('a-code-from-a-newer-build'), null);
  assert.equal(closeVoteWhy(null), null, 'a vote that was withdrawn gives no reason');
});

test('one rule, one reason and one set of words: neither machine has its own', () => {
  for (const file of ['src/workflow/proposal/machine.ts', 'src/workflow/governance-proposal/machine.ts', 'src/workflow/governance-proposal/gate.ts']) {
    const src = code(read(file));
    assert.doesNotMatch(src, /'(auto-rejected|admin-no|approver-no)'(?!:)\s*[?:]|_MIN_NO|WINDOW_(MAX|MS|DAYS)|more No than Yes/, file);
  }
  assert.match(code(read('src/workflow/proposal/machine.ts')), /rejectionReason\(f\.gate\)/);
  assert.match(code(read('src/workflow/governance-proposal/gate.ts')), /rejectionReason\(gate\)/);
  // The lists and the page read the lone No with the one read, for both.
  for (const [file, call] of [['src/routes/votes.js', /loneNoTimes\(pool, [^)]*\)/], ['src/routes/issues.js', /loneNoTimes\(pool, .*'issue'\)/]]) {
    assert.match(code(read(file)), call, file);
  }
});
