'use strict';

// #7397: a request closed on its page (requests.state) leaves every open list
// of All workshop threads. The thread itself is still open and the stored
// work state has not caught up (its request_closed fact reads the legacy
// `issues` twin and homeroom_bot_closed_requests, never requests.state), so
// #1548 sat under Needs you with "Take a look" long after it was closed.
// History still lists it (services/ai-history.js reads requests by state),
// and a change of it still up for a vote, merging or merged keeps its row.

const test = require('node:test');
const assert = require('node:assert/strict');

const { standing, arrange } = require('../src/services/ai-work');
const { derive } = require('../src/services/work-state');

const NOW = new Date('2026-12-03T12:00:00Z');
const VIEWER = 7;
const BOT = 99;

// The #1548 shape: the viewer's own request, its thread still open, its
// request closed, and a stored state of reading/waiting (what the bot's
// facts give when nothing in requests.state reaches them).
const row = (extra = {}) => ({
  state: 'open', kind: 'request', slug: 'homeroom', number: 1548, request_id: 1,
  request_state: 'open', own: true,
  request_at: '2026-09-04T10:00:00Z', created_at: '2026-09-04T10:00:00Z',
  ...extra,
});
const facts = (extra = {}) => ({
  app_id: 1, issue_number: 1548, request_closed: false, request_at: '2026-09-04T10:00:00Z', ...extra,
});
const stored = (extra) => ({ ...derive(facts(extra), { now: NOW }), requesterId: VIEWER });
const reading = () => stored({});

test('#7397: a closed request with no change is not listed, whatever its stored stage', () => {
  const closed = row({ request_state: 'closed' });
  const states = {
    read: reading(),
    handBack: stored({ mode: 'live', verdict: 'person', run_at: '2026-12-01T10:00:00Z' }),
    stopped: stored({ mode: 'live', verdict: 'ready', build_ok: false, build_error: 'turn timed out', run_at: '2026-12-01T10:00:00Z' }),
  };
  assert.deepEqual([states.read.stage, states.read.line], ['reading', { code: 'waiting' }], 'the #1548 shape');
  assert.deepEqual([states.handBack.stage, states.handBack.why], ['waiting_for_you', 'decide']);
  assert.equal(states.stopped.stage, 'stopped');
  for (const [name, state] of Object.entries(states)) {
    assert.equal(standing(closed, VIEWER, NOW, BOT, state), null, `${name} leaves the open lists`);
  }
});

test('#7397: the same row stays listed while its request is open', () => {
  const open = row({ request_state: 'open' });
  const placed = standing(open, VIEWER, NOW, BOT, reading());
  assert.ok(placed, 'an open request is listed as today');
  assert.ok(['needs', 'next', 'waiting'].includes(placed.group), placed.group);
  // The guard, not some other branch, is what hides the closed one.
  assert.equal(standing(row({ request_state: 'closed' }), VIEWER, NOW, BOT, reading()), null);
});

test('#7397: a closed request whose change is up for a vote, merging or merged keeps its row', () => {
  const upForVote = { stage: 'up_for_vote', since: '2026-12-01T10:00:00Z', line: null, voteOpen: true, requesterId: VIEWER };
  const promoted = row({ request_state: 'closed', change_id: 501, change_status: 'promoted', voted: true });
  assert.ok(standing(promoted, VIEWER, NOW, BOT, upForVote), 'up for a vote is never hidden');

  const goingLive = { stage: 'going_live', since: '2026-12-01T10:00:00Z', line: null, requesterId: VIEWER };
  for (const status of ['merging', 'merged']) {
    const placed = standing(row({ request_state: 'closed', change_id: 502, change_status: status }), VIEWER, NOW, BOT, goingLive);
    assert.ok(placed, `${status} keeps its Going live row`);
    assert.equal(placed.group, 'next');
  }
});

test('#7397: a closed request whose change is a draft (not proposed) is dropped', () => {
  const draft = { stage: 'building', since: '2026-12-01T10:00:00Z', line: null, requesterId: VIEWER };
  for (const status of ['active', 'paused']) {
    const closed = row({ request_state: 'closed', change_id: 503, change_status: status });
    assert.equal(standing(closed, VIEWER, NOW, BOT, draft), null, `${status} is a draft, the request is finished`);
  }
});

test('#7397: arrange puts a closed request in none of the open lists, and keeps the open one', () => {
  const closedRow = row({ request_state: 'closed', request_id: 1, number: 1548 });
  const openRow = row({ request_state: 'open', request_id: 2, number: 1549 });
  const liveRow = row({
    request_state: 'closed', request_id: 3, number: 1550, change_id: 504, change_status: 'merged',
  });
  const states = new Map([
    ['homeroom#1548', reading()],
    ['homeroom#1549', reading()],
    ['homeroom#1550', { stage: 'going_live', since: '2026-12-01T10:00:00Z', line: null, requesterId: VIEWER }],
  ]);
  const lists = arrange([closedRow, openRow, liveRow], VIEWER, NOW, BOT, states, null);
  const numbers = (list) => list.map((t) => t.number);
  assert.deepEqual(numbers(lists.needs), []);
  assert.equal(numbers(lists.waiting).includes(1548), false, 'the closed request is not waiting');
  assert.equal(numbers(lists.next).includes(1548), false, 'nor in progress');
  assert.ok(numbers(lists.waiting).includes(1549), 'the open request is listed');
  assert.ok(numbers(lists.next).includes(1550), 'a merged change still on its way live keeps its row');
});
