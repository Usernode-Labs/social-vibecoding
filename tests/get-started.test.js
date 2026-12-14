// Get started: Home's two groups of first steps (src/services/get-started.js),
// the panel /api/home-panels serves for them, and the one write, the ✕.
//
// What this pins:
//
//   1. The two groups and their steps, in the order each lists them.
//   2. When the section shows (`decide`): closed stays closed until a step is
//      done after the close; a finished start leaves by itself after a week;
//      a start is finished with both groups done, or one done and the other
//      never touched.
//   3. The panel: the steps done, whether it is hidden, and the viewer's own
//      project, asked for only when it is needed.
//   4. The ✕ writes one key into users.getting_started_seen, where an
//      admin's "Reset first run" clears it.
//   5. The staging demo's states, which the declared checks and the before
//      and after shots open by address.
//   6. The route: Get started is one of Home's panels, and the close route is
//      a same-origin browser write that refuses a signed-out caller.
//
// The SQL itself is validated against the schema by tests/sql-validation
// (npm run lint:sql) and run against a database by
// tests/get-started-postgres.test.js.
//
// Run with: node --test tests/get-started.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const getStarted = require('../src/services/get-started');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const ROUTE = read('src/routes/home-panels.js');
const ONBOARDING_ROUTE = read('src/routes/onboarding.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T12:00:00Z');
const ago = (days) => new Date(NOW - days * DAY);
const all = (ids, days) => Object.fromEntries(ids.map((id) => [id, ago(days)]));

test('two groups: four steps to explore and contribute, three to build and collaborate', () => {
  assert.deepEqual([...getStarted.GROUPS.explore], ['try', 'join', 'vote', 'suggest']);
  assert.deepEqual([...getStarted.GROUPS.build], ['start', 'improve', 'invite']);
  assert.deepEqual([...getStarted.STEP_IDS], ['try', 'join', 'vote', 'suggest', 'start', 'improve', 'invite']);
  assert.equal(getStarted.DONE_LINE_MS, 7 * DAY);
});

test('nothing done: the section shows, with nothing ticked', () => {
  assert.deepEqual(getStarted.decide({ steps: {}, closedAt: null, now: NOW }),
    { done: [], hidden: false, finished: false });
});

test('part-way through both groups, however long ago: still shown, and not a finished start', () => {
  const steps = { try: ago(400), join: ago(399), start: ago(300) };
  assert.deepEqual(getStarted.decide({ steps, closedAt: null, now: NOW }),
    { done: ['try', 'join', 'start'], hidden: false, finished: false });
});

test('the steps done come back in the groups\' order, whatever order they were done in', () => {
  const steps = { invite: ago(3), try: ago(1), start: ago(2) };
  assert.deepEqual(getStarted.decide({ steps, closedAt: null, now: NOW }).done, ['try', 'start', 'invite']);
});

test('one group done and the other untouched is a finished start; the other started is not', () => {
  const explore = all(getStarted.GROUPS.explore, 1);
  assert.equal(getStarted.decide({ steps: explore, closedAt: null, now: NOW }).finished, true);
  assert.equal(getStarted.decide({ steps: { ...explore, start: ago(1) }, closedAt: null, now: NOW }).finished, false);
  const build = all(getStarted.GROUPS.build, 1);
  assert.equal(getStarted.decide({ steps: build, closedAt: null, now: NOW }).finished, true);
  assert.equal(getStarted.decide({ steps: { ...build, vote: ago(1) }, closedAt: null, now: NOW }).finished, false);
  assert.equal(getStarted.decide({ steps: all(getStarted.STEP_IDS, 1), closedAt: null, now: NOW }).finished, true);
});

test('a finished start is shown for a week after its last step, then leaves by itself', () => {
  const recent = { ...all(getStarted.STEP_IDS, 30), invite: ago(6) };
  assert.equal(getStarted.decide({ steps: recent, closedAt: null, now: NOW }).hidden, false);
  const old = { ...all(getStarted.STEP_IDS, 30), invite: ago(8) };
  assert.equal(getStarted.decide({ steps: old, closedAt: null, now: NOW }).hidden, true);
  // A member who finished long before the section existed never sees it.
  assert.equal(getStarted.decide({ steps: all(getStarted.GROUPS.explore, 500), closedAt: null, now: NOW }).hidden, true);
});

test('an unfinished start never leaves by itself', () => {
  const steps = { ...all(getStarted.GROUPS.explore, 500), start: ago(450) };
  assert.equal(getStarted.decide({ steps, closedAt: null, now: NOW }).hidden, false);
});

test('closed stays closed, until a step is done after the close', () => {
  const steps = { ...all(getStarted.GROUPS.explore, 20), start: ago(10) };
  assert.equal(getStarted.decide({ steps, closedAt: ago(5), now: NOW }).hidden, true);
  // Going on to the second group brings it back, ticked.
  const onward = { ...steps, improve: ago(1) };
  const back = getStarted.decide({ steps: onward, closedAt: ago(5), now: NOW });
  assert.equal(back.hidden, false);
  assert.ok(back.done.includes('improve'));
});

test('times arrive as Dates or ISO strings; anything unreadable is a step not done', () => {
  const steps = { try: ago(2).toISOString(), join: 'not a time', vote: undefined };
  assert.deepEqual(getStarted.decide({ steps, closedAt: 'nonsense', now: NOW }),
    { done: ['try'], hidden: false, finished: false });
});

// A pool that answers each query in turn and keeps what it was asked.
function recordingPool(answers) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: answers[calls.length - 1] || [] };
    },
  };
}

test('the panel: steps done, shown, and the viewer\'s own project for the Build steps', async () => {
  const pool = recordingPool([
    [{ try_at: ago(3), join_at: ago(3), vote_at: null, suggest_at: null, start_at: ago(2), improve_at: null, invite_at: null, closed_at: null }],
    [{ slug: 'trail-log', name: 'Trail log' }],
  ]);
  const panel = await getStarted.buildPanel(pool, { id: 42 }, { now: NOW });
  assert.deepEqual(panel, { done: ['try', 'join', 'start'], hidden: false, app: { slug: 'trail-log', name: 'Trail log' } });
  assert.equal(pool.calls.length, 2);
  assert.equal(pool.calls[0].sql, getStarted.STEPS_SQL);
  assert.equal(pool.calls[0].params[0], 42);
  assert.equal(pool.calls[0].params.length, 2, 'the viewer, and the seconds an app has to be used for');
  assert.ok(Number.isInteger(pool.calls[0].params[1]) && pool.calls[0].params[1] > 0);
  assert.equal(pool.calls[1].sql, getStarted.OWN_PROJECT_SQL);
  assert.deepEqual(pool.calls[1].params, [42]);
});

test('the panel asks for a project only when one was started and the section shows', async () => {
  const none = recordingPool([[{ try_at: ago(1) }]]);
  assert.deepEqual(await getStarted.buildPanel(none, { id: 7 }, { now: NOW }), { done: ['try'], hidden: false, app: null });
  assert.equal(none.calls.length, 1);

  const closed = recordingPool([[{ try_at: ago(9), start_at: ago(9), closed_at: ago(1) }]]);
  const panel = await getStarted.buildPanel(closed, { id: 7 }, { now: NOW });
  assert.equal(panel.hidden, true);
  assert.equal(panel.app, null);
  assert.equal(closed.calls.length, 1);
});

test('the panel survives a project deleted since: no app, the steps as they are', async () => {
  const pool = recordingPool([[{ start_at: ago(1) }], []]);
  assert.deepEqual(await getStarted.buildPanel(pool, { id: 7 }, { now: NOW }), { done: ['start'], hidden: false, app: null });
});

test('every step has its column in the read, named <step>_at, and the close its own', () => {
  for (const id of getStarted.STEP_IDS) {
    assert.match(getStarted.STEPS_SQL, new RegExp(`\\) AS ${id}_at[,\\s]`), `${id}_at`);
  }
  assert.match(getStarted.STEPS_SQL, /AS closed_at\s*$/);
  assert.ok(getStarted.STEPS_SQL.includes(`getting_started_seen->>'${getStarted.CLOSED_KEY}'`));
});

test('the read counts what the account did, and leaves out what was done for it', () => {
  const sql = getStarted.STEPS_SQL;
  // Being put in the platform's own community is not joining one.
  assert.ok(sql.includes("m.source <> 'auto'"));
  // The first version goes live for every maker; the improvement is the change after it.
  assert.ok(sql.includes('homeroom_bot_first_versions'));
  // A vote on your own change, or on the build of your own request, is not the step.
  assert.ok(sql.includes('cs.user_id IS DISTINCT FROM pv.user_id'));
  assert.ok(sql.includes('homeroom_bot_requesters'));
  // The steps are read with no season and no window: nothing reads the points ledger.
  assert.ok(!/challenge_scores|topochain_|season/i.test(sql));
});

test('the ✕ writes one key beside the first run\'s other marks, for this account only', async () => {
  const pool = recordingPool([[]]);
  assert.deepEqual(await getStarted.close(pool, 42), { ok: true });
  assert.equal(pool.calls.length, 1);
  const { sql, params } = pool.calls[0];
  assert.deepEqual(params, [42]);
  assert.match(sql, /UPDATE users\s+SET getting_started_seen = COALESCE\(getting_started_seen, '\{\}'::jsonb\)\s+\|\| jsonb_build_object\('get_started_closed', NOW\(\)\)\s+WHERE id = \$1/);
  assert.equal(getStarted.CLOSED_KEY, 'get_started_closed');
});

test('the staging demo: part-way by default, and each state by name', () => {
  const demo = (started) => getStarted.demoPanel({ started });
  assert.deepEqual(demo(undefined).done, ['try', 'join', 'start']);
  assert.deepEqual(demo('nonsense').done, ['try', 'join', 'start']);
  assert.deepEqual(demo('new'), { done: [], hidden: false, app: null, demo: true });
  assert.deepEqual(demo('explore').done, ['try', 'join', 'vote', 'suggest']);
  assert.equal(demo('explore').app, null);
  assert.deepEqual(demo('build').done, ['start', 'improve', 'invite']);
  assert.deepEqual(demo('onward').done, ['try', 'join', 'vote', 'suggest', 'start', 'improve']);
  assert.deepEqual(demo('both').done, [...getStarted.STEP_IDS]);
  assert.equal(demo('both').hidden, false);
  assert.equal(demo('closed').hidden, true);
  assert.deepEqual(demo('build').app, { slug: 'demo-trail-log', name: 'Trail log (demo)' });
  // Each answer is its own: one request's cannot change the next one's.
  demo('both').done.pop();
  demo('build').app.slug = 'changed';
  assert.equal(demo('both').done.length, 7);
  assert.equal(demo('build').app.slug, 'demo-trail-log');
  assert.doesNotThrow(() => getStarted.demoPanel());
});

test('Get started is one of Home\'s panels, served by the registry like the rest', () => {
  const from = ROUTE.indexOf('const PANEL_REGISTRY = [');
  const registry = ROUTE.slice(from, ROUTE.indexOf('\n];', from));
  // The newest entry is the last: the client places a block by its key.
  assert.deepEqual([...registry.matchAll(/key: '([a-z]+)'/g)].map((m) => m[1]),
    ['challenges', 'discover', 'create', 'started']);
  assert.ok(registry.includes('build: getStarted.buildPanel'));
  assert.ok(registry.includes('demo: getStarted.demoPanel'));
  // A private member's Home has Discover alone: no first steps they cannot take.
  assert.match(ROUTE, /const PRIVATE_MEMBER_PANELS = new Set\(\['discover'\]\);/);
  // The demo's state rides the request, staging only, beside the Challenges variant.
  assert.match(ROUTE, /const started = typeof req\.query\.started === 'string' \? req\.query\.started : '';/);
  assert.ok(ROUTE.includes('panel.demo({ expanded, variant, started, username: req.user.username })'));
});

test('the close route is a same-origin browser write that refuses a signed-out caller', () => {
  const at = ONBOARDING_ROUTE.indexOf("router.post('/api/me/get-started/close'");
  assert.ok(at > 0);
  const route = ONBOARDING_ROUTE.slice(at, ONBOARDING_ROUTE.indexOf('\n  });', at));
  assert.ok(route.startsWith("router.post('/api/me/get-started/close', drainGuard, sameOriginBrowserOnly,"));
  assert.ok(route.includes("if (!req.user) return res.status(401).json({ error: 'Not authenticated' });"));
  assert.ok(route.includes('getStarted.close(pool, req.user.id)'));
});
