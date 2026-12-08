'use strict';

// 4 Dec 2026 (one thread, every step): the lines a private thread's head
// draws, one for each change still going in it. What is pure is pinned here
// (src/services/private-thread-changes.js): the step a request is at and
// whose turn it is, when a live change's line goes, the thread's live draft
// as a change, and the lines the bot's own turn is told. The reads against
// PostgreSQL are tests/private-thread-changes-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const changes = require('../src/services/private-thread-changes');

const { standOf, liveLineGone, promptLines, draftChange, approvalOf } = changes;

const at = (stage, more = {}, code = null) => ({ work: { stage, ...(code ? { line: { code } } : {}) }, ...more });

test('a request with no track is posted, and nobody is building it', () => {
  assert.deepEqual(standOf(null), { step: 'plan', turn: 'posted', busy: false });
  assert.deepEqual(standOf(undefined, { held: true }), { step: 'plan', turn: 'posted', busy: false });
});

test('each stage of a request reads as one step and one turn', () => {
  const cases = [
    // The plan step.
    [at('reading', { busy: true }), {}, 'plan', 'planning', true],
    [at('planning', { busy: true }), {}, 'plan', 'planning', true],
    [at('planning', {}, 'planning_with_you'), {}, 'plan', 'you', false],
    [at('waiting_for_you'), {}, 'plan', 'you', false],
    [at('reading', { queue: { position: 2 } }, 'waiting'), {}, 'plan', 'line', false],
    [at('reading', {}, 'waiting'), {}, 'plan', 'posted', false],
    [at('reading', {}, 'on_hold'), {}, 'plan', 'paused', false],
    [at('planning', { held: { limit: 'allowance' } }), {}, 'plan', 'paused', false],
    [at('stopped'), {}, 'plan', 'you', false],
    // The build step.
    [at('building', { busy: true }), {}, 'build', 'building', true],
    [at('building'), {}, 'build', 'building', false],
    [at('building', {}, 'queued'), {}, 'build', 'line', false],
    [at('building', { held: { limit: 'project' } }), {}, 'build', 'line', false],
    [at('building', { held: { limit: 'allowance' } }), {}, 'build', 'paused', false],
    [at('building', {}, 'claimed'), {}, 'build', 'waiting', false],
    [at('checking'), {}, 'build', 'building', true],
    [at('stopped', { proposalId: 9 }), {}, 'build', 'you', false],
    // The vote step.
    [at('up_for_vote', { waitingOn: 'you' }), {}, 'vote', 'you', false],
    [at('up_for_vote', { waitingOn: 'others' }), {}, 'vote', 'waiting', false],
    // Live.
    [at('going_live'), {}, 'live', 'live', true],
    [at('live'), {}, 'live', 'live', false],
  ];
  for (const [track, opts, step, turn, busy] of cases) {
    assert.deepEqual(standOf(track, opts), { step, turn, busy }, JSON.stringify(track));
  }
});

test('posted and held for their word reads as posted, whatever the stored state says of its plan', () => {
  // work-state.js reads a held request as "planning with you"; here it is
  // posted and not started, until they say Build it.
  assert.deepEqual(standOf(at('planning', {}, 'planning_with_you'), { held: true }), { step: 'plan', turn: 'posted', busy: false });
  assert.deepEqual(standOf(at('reading', { busy: true }), { held: true }), { step: 'plan', turn: 'posted', busy: false });
  // A hold never hides what came after the plan: a build already going, a vote, live.
  assert.equal(standOf(at('building', { busy: true }), { held: true }).turn, 'building');
  assert.equal(standOf(at('up_for_vote', { waitingOn: 'you' }), { held: true }).turn, 'you');
  assert.equal(standOf(at('live'), { held: true }).turn, 'live');
});

test('a live change keeps its line until they next write in the thread, and never past a week', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const wentLive = now - 60 * 60 * 1000;
  assert.equal(liveLineGone(new Date(wentLive), 0, now), false, 'they never wrote: it stays');
  assert.equal(liveLineGone(new Date(wentLive), wentLive - 1000, now), false, 'written before it went live');
  assert.equal(liveLineGone(new Date(wentLive), wentLive + changes.LIVE_GRACE_MS, now), false, 'written as it went live is not after');
  assert.equal(liveLineGone(new Date(wentLive), wentLive + changes.LIVE_GRACE_MS + 1, now), true, 'a newer message of theirs: it goes');
  const longAgo = now - (changes.LIVE_LINE_DAYS * 24 * 60 * 60 * 1000) - 1;
  assert.equal(liveLineGone(new Date(longAgo), 0, now), true, 'nobody wrote, and a week went by');
  assert.equal(liveLineGone(null, 0, now), true, 'no time to go by: no line');
  assert.equal(liveLineGone('not a date', 0, now), true);
});

test('the lines for the bot\'s turn name each change, its step and whose turn, and ask rather than guess between several', () => {
  assert.deepEqual(promptLines([]), []);
  assert.deepEqual(promptLines(null), []);
  assert.deepEqual(promptLines([{ kind: 'plan', title: '', step: 'plan', turn: 'you' }]), [], 'a change with no title is not told');
  const one = promptLines([
    { kind: 'request', title: 'Add a search box', app: { slug: 'note-board', name: 'Note board' }, number: 41, step: 'build', turn: 'building' },
  ]);
  assert.deepEqual(one, [
    'One change is going in this thread:',
    '- "Add a search box" on Note board (request #41): at the build step, being built.',
  ]);
  const several = promptLines([
    { kind: 'plan', title: 'Sort by colour', app: { name: 'Note board' }, step: 'plan', turn: 'you' },
    { kind: 'request', title: 'Tags', app: { name: 'Note board' }, number: 42, step: 'plan', turn: 'posted' },
    { kind: 'draft', title: 'Bigger title', app: { name: 'Note board' }, step: 'build', turn: 'editing' },
    { kind: 'draft', title: 'Rounder corners', app: { name: 'Note board' }, step: 'vote', turn: 'waiting' },
    { kind: 'request', title: 'Dark notes', number: 43, step: 'live', turn: 'live' },
  ]);
  assert.deepEqual(several.slice(0, 6), [
    '5 changes are going in this thread:',
    '- "Sort by colour" on Note board (a plan you showed, not answered yet): at the plan step, waiting for them.',
    '- "Tags" on Note board (request #42): at the plan step, posted, and nobody is building it.',
    '- "Bigger title" on Note board (this thread\'s draft in the editor): at the build step, being changed in the editor.',
    '- "Rounder corners" on Note board (this thread\'s draft, up for a vote): at the vote step, waiting for other people\'s votes.',
    '- "Dark notes" on its project (request #43): at the live step, live.',
  ]);
  assert.equal(several.length, 7);
  assert.match(several[6], /do not guess: ask "Which change is that for\?" with ask_questions, one answer for each change by its title and one more, "Something new"\./);
  // Plain words for the model too: nothing it could repeat to a person.
  for (const line of [...one, ...several]) assert.doesNotMatch(line, /\u2014|\bPR\b|\bcommit\b|\bbranch\b/);
});

test('the thread\'s live draft is a change once it has an edit, a title or a proposal', async () => {
  const drafts = (draft, edits = []) => ({
    async forThread() { return draft; },
    editable: (d) => d.status !== 'discarded',
    proposalOpen: (d) => d.proposal_state === 'open',
    async editsOf() { return edits; },
  });
  const base = { id: 7, app_slug: 'note-board', app_name: 'Note board', status: 'open', edits: 0 };
  const read = (draft, edits, more = {}) => draftChange(null, { userId: 2, root: 50, deps: { liveDrafts: drafts(draft, edits), ...more } });

  assert.equal(await read(null), null, 'no draft: no line');
  assert.equal(await read(base), null, 'nothing changed, nothing named: no line');
  assert.equal(await read({ ...base, status: 'discarded', edits: 3 }), null, 'a draft put away is no change');
  // Opened from a plan card (Work on it in the editor first): its title, before any edit.
  assert.deepEqual(await read({ ...base, title: ' Add a search box ' }), {
    key: 'draft:7', kind: 'draft', title: 'Add a search box', app: { slug: 'note-board', name: 'Note board' },
    draftId: 7, changes: 0, step: 'build', turn: 'editing', busy: false,
  });
  // Unnamed: its first edit's own words, else the project's.
  assert.equal((await read({ ...base, edits: 2 }, [{ summary: 'Bigger title' }, { summary: 'Later' }])).title, 'Bigger title');
  assert.equal((await read({ ...base, edits: 2 }, [])).title, 'Changes to Note board');
  assert.equal((await read({ ...base, edits: 2 }, [])).changes, 2);

  // Put up for a vote: its proposal is its public thread, and whose turn it
  // is comes from where approval stands.
  const proposed = { ...base, edits: 2, title: 'Bigger title', proposal_session_id: 31, proposal_state: 'open', pending_edits: 1 };
  const waiting = await read(proposed, [], { dm: { async readyApproval() { return { approval: { waitingOn: ['jo', 'sam'], more: 1, needed: 3, missing: 2, approved: true } }; } } });
  assert.deepEqual(waiting, {
    key: 'draft:7', kind: 'draft', title: 'Bigger title', app: { slug: 'note-board', name: 'Note board' },
    draftId: 7, changes: 2, step: 'vote', turn: 'waiting', busy: false,
    sessionId: 31, href: '#app/note-board/dev/proposals/31', pending: 1,
    waitingOn: ['jo', 'sam'], more: 1, needed: 3, missing: 2,
  });
  const theirs = await read(proposed, [], { dm: { async readyApproval() { return { approval: { waitingOn: [], more: 0, needed: 1, missing: 1, approved: false } }; } } });
  assert.equal(theirs.turn, 'you', 'their own approval is still wanted');
  // Somebody voted against it: it waits on nobody, and it is theirs to
  // answer or change, though their own Yes is in.
  const against = await read(proposed, [], { dm: { async readyApproval() { return { approval: { waitingOn: [], more: 0, needed: 2, missing: 1, approved: true, against: true } }; } } });
  assert.deepEqual([against.turn, against.waitingOn], ['you', []], 'a vote against is their move');
  const unread = await read(proposed, [], { dm: { async readyApproval() { throw new Error('down'); } } });
  assert.deepEqual([unread.step, unread.turn, unread.waitingOn], ['vote', 'waiting', undefined], 'approval that cannot be read leaves the line');
  // A proposal that closed leaves the draft where it was: in the editor.
  assert.equal((await read({ ...proposed, proposal_state: 'merged' })).step, 'build');
});

test('approval is read for the head: three names at most, counts never negative, null when it cannot be read', async () => {
  const dm = (approval) => ({ async readyApproval() { return approval === undefined ? null : { approval }; } });
  assert.deepEqual(
    await approvalOf(null, { sessionId: 3, userId: 2, deps: { dm: dm({ waitingOn: ['a', 'b', 'c', 'd'], more: -2, needed: 4, missing: 3, approved: 1, last: 0 }) } }),
    { waitingOn: ['a', 'b', 'c'], more: 0, needed: 4, missing: 3, approved: true, last: false, against: false },
  );
  assert.equal((await approvalOf(null, { sessionId: 3, userId: 2, deps: { dm: dm({ missing: 1, against: true }) } })).against, true);
  assert.equal(await approvalOf(null, { sessionId: 3, userId: 2, deps: { dm: dm(undefined) } }), null);
  assert.equal(await approvalOf(null, { sessionId: 3, userId: 2, deps: { dm: {} } }), null, 'a DM service that cannot read it');
});

test('a change\'s public thread is its request\'s page, or its proposal\'s', () => {
  assert.equal(changes.requestHref('note-board', 41), '#app/note-board/dev/issues/41');
  assert.equal(changes.proposalHref('note-board', 31), '#app/note-board/dev/proposals/31');
});

// 4 Dec 2026: All workshop threads placed every open private thread under
// Needs you. The list now reads where each thread's head stands (headsFor),
// and Homeroom bot's my_work answer places it the same way (headAsks).
test('the list reads a thread\'s head as where it stands, the newest threads that hold a change only', async () => {
  assert.deepEqual(changes.headLine({
    key: 'request:note-board#41', kind: 'request', title: 'Search bar', app: { slug: 'note-board', name: 'Note board' },
    step: 'vote', turn: 'waiting', busy: false, number: 41, href: '#app/note-board/dev/issues/41', sessionId: 31,
    waitingOn: ['maya'], more: 0, needed: 2, missing: 1,
  }), { kind: 'request', step: 'vote', turn: 'waiting', needed: 2, missing: 1, waitingOn: ['maya'] }, 'no title, number or link');
  assert.deepEqual(changes.headLine({ kind: 'plan', step: 'plan', turn: 'you', busy: false }), { kind: 'plan', step: 'plan', turn: 'you' });

  const asked = [];
  const pool = { async query(sql, params) { asked.push(params); return { rows: [{ root: 5 }, { root: 9 }] }; } };
  const lines = { 5: [{ kind: 'plan', step: 'plan', turn: 'you' }], 9: [] };
  const heads = await changes.headsFor(pool, {
    user: { id: 2 }, rootIds: [9, 7, 5, 5],
    deps: { async changesFor(_pool, { rootId }) { return lines[rootId] || []; } },
  });
  assert.deepEqual(asked, [[2, [9, 7, 5]]]);
  assert.deepEqual([...heads.entries()], [[5, [{ kind: 'plan', step: 'plan', turn: 'you' }]]], 'a thread with nothing going has none');

  // At most HEAD_MAX threads are read, the newest first.
  const many = Array.from({ length: changes.HEAD_MAX + 5 }, (_, i) => i + 1);
  const read = [];
  await changes.headsFor({ async query() { return { rows: many.map((root) => ({ root })) }; } }, {
    user: { id: 2 }, rootIds: many, deps: { async changesFor(_pool, { rootId }) { read.push(rootId); return []; } },
  });
  assert.deepEqual(read, many.slice(0, changes.HEAD_MAX));

  const broken = await changes.headsFor({ async query() { throw new Error('down'); } }, { user: { id: 2 }, rootIds: [1] });
  assert.equal(broken.size, 0, 'a read that fails leaves every row as it was');
  assert.equal((await changes.headsFor(pool, { user: { id: 0 }, rootIds: [1] })).size, 0);
});

test('a thread asks for its person when a change is theirs, live or posted and not started; else it is under way', () => {
  assert.equal(changes.headAsks(undefined), true, 'nothing going: Read, as it was');
  assert.equal(changes.headAsks([]), true);
  assert.equal(changes.headAsks([{ turn: 'waiting' }, { turn: 'you' }]), true);
  assert.equal(changes.headAsks([{ turn: 'live' }]), true);
  assert.equal(changes.headAsks([{ turn: 'posted' }]), true);
  assert.equal(changes.headAsks([{ turn: 'waiting' }, { turn: 'building' }, { turn: 'line' }]), false);
  assert.equal(changes.headAsks([{ turn: 'editing' }]), false);
  assert.equal(changes.headSays([{ turn: 'waiting' }, { turn: 'building' }, { turn: 'waiting' }]),
    'waiting for other people\'s votes; being built');
  assert.equal(changes.headSays([]), null);
});

test('Homeroom bot\'s my_work answer places a private thread as the tab does', () => {
  const { listsOf } = require('../src/services/ai-work');
  const app = { slug: 'note-board', name: 'Note board' };
  const lists = listsOf([], {
    needs: [], next: [], waiting: [], live: [],
    private: [
      { rootId: 1, title: 'Search bar', app, state: 'open', head: [{ kind: 'request', step: 'vote', turn: 'waiting', needed: 2, missing: 1 }] },
      { rootId: 2, title: 'Tip jar', app, state: 'open', head: [{ kind: 'plan', step: 'plan', turn: 'you' }, { kind: 'request', step: 'build', turn: 'building' }] },
      { rootId: 3, title: 'Just a question', app: null, state: 'open' },
    ],
  });
  assert.deepEqual(lists.needsYou.map((r) => r.title), ['Tip jar', 'Just a question']);
  assert.deepEqual(lists.inProgress.map((r) => [r.title, r.says]), [['Search bar', 'their private thread with Homeroom bot: waiting for other people\'s votes']]);
  assert.equal(lists.counts.needsYou, 0, 'a private thread asks nothing that the heading counts');
  assert.equal(lists.counts.inProgress, 1);
});

// 8 Dec 2026 (#7529, a change's card in its part of the thread): each line
// says where its part of the thread begins, and a change the bot is building
// says when this try began and, for the thread's own read, how long the
// bot's builds usually take.
test('a line says where its part of the thread begins, and a build its clock', async () => {
  const root = 100;
  const building = { work: { stage: 'building', since: '2026-12-08T10:00:00.000Z' }, busy: true, tryStartedAt: '2026-12-08T10:02:00.000Z' };
  const checking = { work: { stage: 'checking', since: '2026-12-08T09:00:00.000Z' }, busy: true, tryStartedAt: null };
  const tracks = { 41: building, 42: checking };
  const pool = {
    async query(sql) {
      if (/FROM bot_cards c/.test(sql)) {
        return { rows: [
          { id: 7, status: 'done', title: 'Night theme', issue_number: 41, app_id: 3, message_id: 120, slug: 'plant-pal', name: 'Plant Pal' },
          { id: 8, status: 'done', title: 'Bigger buttons', issue_number: 42, app_id: 3, message_id: 140, slug: 'plant-pal', name: 'Plant Pal' },
          { id: 9, status: 'open', title: 'Snooze for a day', issue_number: null, app_id: 3, message_id: 160, slug: 'plant-pal', name: 'Plant Pal' },
        ] };
      }
      if (/MAX\(created_at\)/.test(sql)) return { rows: [{ at: null }] };
      if (/unnest\(\$2::int\[\]\) AS k\(n\)/.test(sql)) return { rows: [{ n: 41, title: 'Night theme', state: 'open' }, { n: 42, title: 'Bigger buttons', state: 'open' }] };
      if (/bot_request_holds/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  let typicalReads = 0;
  const deps = {
    track: { async tracksForRequests(_pool, { numbers }) { return new Map(numbers.filter((n) => tracks[n]).map((n) => [n, tracks[n]])); } },
    liveDrafts: { async forThread() { return null; }, editable: () => false },
    dm: { async typicalMinutes() { typicalReads += 1; return 12; } },
  };
  const thread = { about_kind: 'request', about_number: 40, app_id: 3, slug: 'plant-pal', name: 'Plant Pal' };
  tracks[40] = { work: { stage: 'up_for_vote' }, waitingOn: 'others', busy: false };

  const lines = await changes.changesFor(pool, { user: { id: 2 }, rootId: root, thread, timing: true, deps });
  const byKey = Object.fromEntries(lines.map((l) => [l.key, l]));
  assert.equal(byKey['request:plant-pal#40'].startId, root, 'the request the thread was opened about begins at its root');
  assert.equal(byKey['request:plant-pal#41'].startId, 120, 'a posted request begins at its plan card');
  assert.equal(byKey['plan:9'].startId, 160, 'a plan begins at its own card');
  assert.equal(byKey['request:plant-pal#41'].startedAt, '2026-12-08T10:02:00.000Z', 'this try\'s clock, not the stage\'s');
  assert.equal(byKey['request:plant-pal#41'].typicalMinutes, 12);
  assert.equal(byKey['request:plant-pal#41'].checking, undefined);
  assert.equal(byKey['request:plant-pal#42'].checking, true, 'its checks run');
  assert.equal(byKey['request:plant-pal#42'].startedAt, '2026-12-08T09:00:00.000Z', 'no try clock: when the stage began');
  assert.equal(byKey['request:plant-pal#40'].startedAt, undefined, 'only a change being built has a clock');
  assert.equal(byKey['request:plant-pal#40'].typicalMinutes, undefined);
  assert.equal(typicalReads, 1, 'read once for the thread');

  // The lists and the bot's prompt read without the usual time.
  typicalReads = 0;
  const quiet = await changes.changesFor(pool, { user: { id: 2 }, rootId: root, thread, deps });
  assert.equal(typicalReads, 0);
  assert.equal(quiet.find((l) => l.key === 'request:plant-pal#41').typicalMinutes, undefined);
  assert.equal(quiet.find((l) => l.key === 'request:plant-pal#41').startId, 120);
});

test('a build\'s clock and the usual time are read safely', async () => {
  const { buildClockOf, typicalBuildMinutes } = changes;
  assert.deepEqual(buildClockOf(null, { turn: 'building' }), {});
  assert.deepEqual(buildClockOf({ work: { stage: 'building', since: 'x' } }, { turn: 'line' }), {}, 'not being built: no clock');
  assert.deepEqual(buildClockOf({ work: { stage: 'building', since: 'not a date' } }, { turn: 'building' }), {});
  assert.deepEqual(buildClockOf({ work: { stage: 'checking' } }, { turn: 'building' }), { checking: true });
  assert.equal(await typicalBuildMinutes({}, { dm: { async typicalMinutes() { return 7.4; } } }), 7);
  assert.equal(await typicalBuildMinutes({}, { dm: { async typicalMinutes() { throw new Error('down'); } } }), null);
  assert.equal(await typicalBuildMinutes({}, { dm: {} }), null);
  assert.equal(await typicalBuildMinutes({}, { dm: { async typicalMinutes() { return 0; } } }), null);
});
