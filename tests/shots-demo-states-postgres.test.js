'use strict';
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const demoStates = require('../src/services/shots-demo-states');
const { pairOfCopies, cleanupPair, tableRows, SLUG } = require('./lib/shots-demo-pair');

// The before & after shots demo states (src/services/shots-demo-states.js)
// against the REAL schema in two throwaway PostgreSQL databases, named as a
// shots pair's base and head are. Pinned here: every state goes into both
// copies or neither (a column one side lacks, or a state that fails on one
// side, leaves it out of both); a second install finds nothing to add; and
// both copies hold the same rows, stamped at the pair's one moment. The
// states' readings back through the platform's own code live in
// tests/shots-demo-states-readback-postgres.test.js, and the chat and
// existing-screen cases in tests/shots-demo-states-chat-postgres.test.js.
// Skipped when no server is reachable, and required when TEST_DATABASE_URL
// is set, the same contract as tests/communities-postgres.test.js.

after(cleanupPair);

test('demo states go into both shots copies or neither, once', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;

  assert.deepEqual(await demoStates.inspectDemoStates(base.input), demoStates.STATE_IDS,
    'a copy with the staging seeds can hold every state');
  // A revision whose schema lacks what a state writes cannot hold it, nor
  // one that does not know the kind of row a state writes: the voted-live
  // bell row's kind is in each revision's own push categories.
  await head.pool.query('DROP TABLE friendships CASCADE');
  await head.pool.query(`DELETE FROM mobile_push_kind_categories WHERE kind = 'voted_change_merged'`);
  const headReady = await demoStates.inspectDemoStates(head.input);
  assert.ok(!headReady.includes('shots-demo-member-friend-request-v1'));
  assert.ok(!headReady.includes('shots-demo-member-voted-change-live-v1'));
  const both = demoStates.STATE_IDS.filter((id) => headReady.includes(id));
  assert.equal(both.length, demoStates.STATE_IDS.length - 2);

  // A state that fails on one side while being written is left out of both.
  await head.pool.query(
    `ALTER TABLE homeroom_bot_runs ADD CONSTRAINT head_refuses_fixture CHECK (build_branch NOT LIKE '%shots-fixture%')`);
  const result = await demoStates.installDemoStates({ base: base.input, head: head.input }, both);
  assert.deepEqual(result.skipped.map((state) => state.id), ['shots-demo-homeroom-bot-verdict-v1']);
  assert.deepEqual(result.installed.map((state) => state.id),
    both.filter((id) => id !== 'shots-demo-homeroom-bot-verdict-v1'));
  // The verdict's run is the one with a build; the other states' runs have none.
  for (const { pool } of [base, head]) {
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM homeroom_bot_runs WHERE build_branch IS NOT NULL'))
      .rows[0].n, 0);
  }
  assert.equal((await base.pool.query('SELECT COUNT(*)::int AS n FROM friendships')).rows[0].n, 0,
    'base could hold the friend request; head could not, so neither has it');
  assert.equal((await base.pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE kind = 'voted_change_merged'`)).rows[0].n, 0,
    'nor the bell row head does not know');
  // Homeroom bot's rings are a kind both know: the same three on each side.
  const rings = async (pool) => (await pool.query(
    `SELECT detail, read_at IS NOT NULL AS read FROM notifications WHERE kind = 'build_needs_you' ORDER BY created_at DESC`)).rows;
  assert.equal((await rings(base.pool)).length, 3);
  assert.deepEqual(await rings(base.pool), await rings(head.pool));
  assert.ok((await rings(base.pool)).every((row) => row.read), 'read: the bell\'s count stays as it was');

  // The same rows on both sides, and nothing left to add a second time.
  const shape = async (pool) => (await pool.query(
    `SELECT (SELECT array_agg(id ORDER BY id) FROM chat_sessions) AS changes,
            (SELECT array_agg(id ORDER BY id) FROM challenges) AS challenges,
            (SELECT array_agg(measure ORDER BY measure) FROM challenge_scoring_rules) AS rules,
            (SELECT array_agg(slug ORDER BY slug) FROM apps) AS apps,
            (SELECT array_agg(id ORDER BY id) FROM conversations WHERE kind = 'direct') AS chats,
            (SELECT COUNT(*)::int FROM homeroom_bot_dm_messages) AS cards,
            (SELECT COUNT(*)::int FROM user_activities) AS credits,
            (SELECT COUNT(*)::int FROM pr_votes) AS votes`)).rows[0];
  assert.deepEqual(await shape(base.pool), await shape(head.pool));
  // Only what was left out is still free: the friend request and the
  // voted-live row base could hold and head could not, and the verdict head
  // refused.
  assert.deepEqual(await demoStates.inspectDemoStates(base.input),
    ['shots-demo-homeroom-bot-verdict-v1', 'shots-demo-member-friend-request-v1',
      'shots-demo-member-voted-change-live-v1']);
  assert.deepEqual(await demoStates.inspectDemoStates(head.input), ['shots-demo-homeroom-bot-verdict-v1']);

  // Every row is in the reserved block or marked as the fixture's. The
  // boot seed's row-pictures fixture (#7441) sits at 999999950 on every
  // copy, as src/db/migrate.js writes it, and is not a demo-state row.
  const [low, high] = demoStates.RESERVED_RANGE;
  const seededFixtureSession = 999_999_950;
  for (const table of ['chat_sessions', 'challenges', 'challenge_templates', 'apps', 'conversations',
    'conversation_messages']) {
    const { rows } = await base.pool.query(`SELECT id FROM ${table} WHERE id >= 990000`);
    assert.ok(rows.every((row) => (Number(row.id) >= low && Number(row.id) <= high)
      || (table === 'chat_sessions' && Number(row.id) === seededFixtureSession)), table);
  }

  // The brief tells the agent who each state is for and where it is.
  for (const state of result.installed) {
    assert.ok(['member', 'read_only_admin', 'full_admin', 'guest', 'caught_up_member'].includes(state.persona), state.id);
    assert.ok(state.shows.length && state.shows.every((item) => item.state && item.path.startsWith('/')), state.id);
  }
});

test('every demo state shows the same paths on both copies when their sequences differ', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  // Each copy seeds itself, so an id it takes from its own sequence names a
  // different row on the other copy, or none. Move every sequence on the head
  // copy forward, as two copies that booted separately hold different values:
  // a state whose link is built from a sequence id then writes a different
  // path on each side, the way it breaks a shots run.
  const { rows: sequences } = await head.pool.query(
    `SELECT format('%I.%I', schemaname, sequencename) AS name, COALESCE(last_value, 0) + 5000 AS next
       FROM pg_sequences WHERE schemaname = current_schema()`);
  for (const { name, next } of sequences) {
    await head.pool.query('SELECT setval($1::regclass, $2)', [name, next]);
  }
  // installInStep writes the base side first and the head second, so a
  // state's two returns come in a pair.
  const recorded = [];
  const wrapped = demoStates.STATES.map((state) => ({
    ...state,
    async install(client, ctx) {
      const result = await state.install(client, ctx);
      recorded.push({ id: state.id, shows: result.shows });
      return result;
    },
  }));
  const result = await demoStates._installInStepForTest({ base: base.input, head: head.input }, wrapped);
  assert.deepEqual(result.skipped, []);
  assert.equal(recorded.length, demoStates.STATES.length * 2);
  for (const [index, state] of demoStates.STATES.entries()) {
    const baseShows = recorded[index * 2];
    const headShows = recorded[index * 2 + 1];
    assert.equal(baseShows.id, state.id);
    assert.equal(headShows.id, state.id);
    assert.deepEqual(headShows.shows, baseShows.shows, state.id);
  }
});

test('both copies hold the same demo-state rows, every time in them from the pair\'s one moment', { timeout: 180000 }, async (t) => {
  const copies = await pairOfCopies(t);
  if (!copies) return;
  const { base, head } = copies;
  // A moment a month back, so a time read off either side's own clock
  // instead of the pair's stands out.
  const at = new Date(Date.now() - 30 * 86400000).toISOString();
  const tables = [...new Set([...demoStates.STATES.flatMap((state) => Object.keys(state.needs)),
    'app_collaborators', 'users'])].sort();
  const snapshot = async (pool) => Object.fromEntries(await Promise.all(
    tables.map(async (table) => [table, await tableRows(pool, table)])));
  const before = { base: await snapshot(base.pool), head: await snapshot(head.pool) };
  const result = await demoStates.installDemoStates(
    { base: { ...base.input, at }, head: { ...head.input, at } }, demoStates.STATE_IDS);
  assert.deepEqual(result.skipped, []);
  // What the states wrote on one side: each row they added, and of a row
  // they changed, the columns they changed.
  const written = async (side, pool) => {
    const out = {};
    for (const table of tables) {
      const rows = [];
      for (const [key, row] of await tableRows(pool, table)) {
        const was = before[side][table].get(key);
        if (!was) { rows.push([key, row]); continue; }
        const changed = Object.fromEntries(Object.entries(row)
          .filter(([column, value]) => JSON.stringify(value) !== JSON.stringify(was[column])));
        if (Object.keys(changed).length) rows.push([key, changed]);
      }
      out[table] = rows.sort(([a], [b]) => a.localeCompare(b));
    }
    return out;
  };
  const sides = { base: await written('base', base.pool), head: await written('head', head.pool) };
  // Postgres's own stamps, a column's DEFAULT now(), are each side's own
  // transaction clock: allowed only in such a column, near the real clock,
  // and under a second apart. Everything else is the same on both sides.
  const { rows: defaulted } = await base.pool.query(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_default ILIKE '%now()%'`);
  // A trigger's NOW() is Postgres's own stamp too: a thread closes when its
  // last open item does (threads_refresh_state), as a state's merged change
  // closes its thread on each side's clock.
  const stampedByPostgres = new Set([...defaulted.map((row) => row.name), 'threads.closed_at']);
  const nearNow = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value)
    && Math.abs(Date.parse(value) - Date.now()) < 3600000;
  let compared = 0;
  for (const table of tables) {
    assert.deepEqual(sides.head[table].map(([key]) => key), sides.base[table].map(([key]) => key), table);
    for (const [index, [key, row]] of sides.base[table].entries()) {
      const other = sides.head[table][index][1];
      assert.deepEqual(Object.keys(other), Object.keys(row), `${table} ${key}`);
      for (const [column, value] of Object.entries(row)) {
        compared += 1;
        if (JSON.stringify(value) === JSON.stringify(other[column])) continue;
        assert.ok(stampedByPostgres.has(`${table}.${column}`) && nearNow(value) && nearNow(other[column])
          && Math.abs(Date.parse(value) - Date.parse(other[column])) < 1000,
        `${table}.${column} of ${key} differs between the sides: `
          + `${JSON.stringify(value)} / ${JSON.stringify(other[column])}`);
      }
    }
  }
  assert.ok(compared > 200, `the states wrote what was compared (${compared} values)`);
  // And the times the screens order by are the moment's, not either clock's.
  const { rows: [remix] } = await base.pool.query('SELECT forked_from FROM apps WHERE id = $1', [demoStates.IDS.memberRemix]);
  assert.equal(remix.forked_from.forkedAt, new Date(Date.parse(at) - 2 * 86400000).toISOString());
  // Two moments for one pair are refused.
  await assert.rejects(demoStates.installDemoStates(
    { base: { ...base.input, at }, head: { ...head.input, at: new Date().toISOString() } }, demoStates.STATE_IDS),
  /one moment/);
});

test('the demo states refuse a database that is not the run\'s own', async () => {
  const input = {
    databaseUrl: 'postgres://fixture@db/app_usernode_2d5619', slug: SLUG,
    runId: 'b'.repeat(32), side: 'base', selfAppSlug: SLUG,
  };
  await assert.rejects(demoStates.inspectDemoStates(input), /isolated shots database/);
  await assert.rejects(demoStates.installDemoStates({ base: input, head: { ...input, side: 'head' } },
    demoStates.STATE_IDS), /isolated shots database/);
});
