'use strict';

// NO VOTES END A VOTE TO CLOSE A REQUEST BY THE RULE THAT SETS A CHANGE ASIDE
// (25 Dec 2026). Until then a change enough people voted No on was set aside,
// and a vote to close a request stayed open whatever its No votes were.
//
//   1. The same ballot, cast at the same times on a change and on a vote to
//      close in the same project, is read the same way by the gate each
//      machine decides with, at every moment around each limit, under each
//      kind of project rule. So is the countdown its page shows.
//   2. The governance machine ends the vote then, and only then: one No, a
//      tie, a Yes or a No taken back during the wait, an admin's and an
//      approver's lone No, a vote with its Yes votes, a vote of another kind.
//   3. It ends by its own timer, with nobody looking; a vote that was already
//      open before this shipped ends the same way.
//   4. What is left: the request is open, the threads say why, whoever started
//      the vote is told once, and a new vote can be started.
//
// tests/one-vote-path.test.js holds the page's half. Run with
// TEST_DATABASE_URL set: node --test tests/close-vote-ended-by-no-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const { createRuntime } = require('../src/workflow/kernel/index.ts');
const { governanceProposal, issueKey, MACHINE } = require('../src/workflow/governance-proposal/machine.ts');
const { readFacts } = require('../src/workflow/governance-proposal/facts.ts');
const { evaluate } = require('../src/workflow/governance-proposal/gate.ts');
const { readPrGate } = require('../src/workflow/rules/pr-gate.ts');
const {
  ADMIN_NO_WINDOW_MS, APPROVER_NO_WINDOW_MS, REJECTION_WORDS, oppositionWindowMs, rejectionReason,
} = require('../src/workflow/rules/governance-gate.ts');
const { createCloseVoteEndedNotification } = require('../src/workflow/rules/change-notifications.ts');
const { categoryForKind } = require('../src/workflow/rules/notification-preferences.ts');
const { GOVERNANCE_KINDS, endedByNo } = require('../src/services/governance-kinds');
const governance = require('../src/services/governance');
const notifications = require('../src/services/notifications');
const { waitFor } = require('./lib/wait-for');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MINUTE = 60 * 1000;

test('No votes end a vote to close a request, as they set a change aside', { timeout: 170000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 10000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const name = `close_vote_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 8, connectionTimeoutMillis: 10000 });
  const machine = governanceProposal({ dataKey: 'synthetic-key' });
  const ran = [];
  const service = (kind, result) => ({ maxAttempts: 1, backoffMs: () => 0, async run({ input }) { ran.push({ kind, input }); return result; } });
  const pushed = [];
  const rt = createRuntime({
    pool, machines: [machine], pollMs: 50, publish: async (q, list) => { pushed.push(...list); },
    services: Object.fromEntries(['github.closeIssue', 'github.reopenIssue', 'governance.checkTarget', 'bot.requestsClosed',
      'threads.closeChanges'].map((kind) => [kind, service(kind, { open: true })])),
  });
  t.after(async () => {
    await rt.stop();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await pool.query(`INSERT INTO wf_settings (key, value) VALUES ('enabled:governance-proposal', '1') ON CONFLICT DO NOTHING`);

  // ── A project, the people in it, and a ballot ───────────────────────
  let seq = 0;
  const user = async ({ synthetic = false } = {}) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access, is_synthetic) VALUES ($1, 'x', TRUE, $2) RETURNING id, username`,
    [`voter_${++seq}`, synthetic])).rows[0];
  /** `active` members who used it today, with whatever rule and standing is asked for. */
  async function project({ active = 6, atLeast = null, invited = false, preset = null } = {}) {
    const people = [];
    for (let i = 0; i < active; i++) people.push(await user());
    const { rows: [a] } = await pool.query(
      `INSERT INTO apps (name, slug, created_by, approvals_required, approver_policy, governance_rules, repo_url)
       VALUES ($1::text, $1::text, $2, $3, $4, $5::jsonb, 'https://github.com/acme/' || $1::text) RETURNING *`,
      [`close-vote-${++seq}`, people[0].id, atLeast, invited ? 'invited' : 'anyone', preset ? JSON.stringify(preset) : null]);
    const { community_id: community } = (await pool.query('SELECT community_id FROM apps WHERE id = $1', [a.id])).rows[0];
    for (const p of people) {
      await pool.query(`INSERT INTO community_members (community_id, user_id, source) VALUES ($1, $2, 'joined') ON CONFLICT DO NOTHING`, [community, p.id]);
      await pool.query(`INSERT INTO app_activity (app_id, user_id, date, seconds_spent) VALUES ($1, $2, CURRENT_DATE, 120)`, [a.id, p.id]);
    }
    // The creator is one of its admins by a trigger; here an admin is only who
    // a test says is one.
    await pool.query('DELETE FROM app_admins WHERE app_id = $1', [a.id]);
    return { ...a, people, admin: (p) => pool.query('INSERT INTO app_admins (app_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [a.id, p.id]),
      approver: (p) => pool.query(`INSERT INTO app_approvers (app_id, user_id, status) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`, [a.id, p.id]) };
  }
  let requests = 100;
  const decision = async (a, author, { kind = 'close_issue', payload = null, at = new Date() } = {}) => {
    const number = ++requests;
    const { rows: [i] } = await pool.query(
      `INSERT INTO issues (app_id, title, kind, payload, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [a.id, `Close request #${number}`, kind, JSON.stringify(payload || { issueNumber: number, issueTitle: `Request ${number}` }), author.id, at]);
    return { ...i, number };
  };

  // ── 1. One rule ─────────────────────────────────────────────────────
  //
  // A ballot is [who, side, how long after it opened]. `who` counts the
  // project's people from 0: 0 is an admin where the ballot says so, and 1 and
  // 2 are the approvers of an invited project.
  const OPENED = new Date(Date.UTC(2026, 11, 1, 12));
  const BALLOTS = {
    'nobody has voted': [],
    'one No': [[3, 'no', HOUR]],
    'a tie': [[3, 'no', HOUR], [4, 'yes', HOUR]],
    'two No and no Yes': [[3, 'no', HOUR], [4, 'no', 2 * HOUR]],
    'two No and one Yes': [[3, 'no', HOUR], [4, 'no', 2 * HOUR], [5, 'yes', 3 * HOUR]],
    'three No and one Yes': [[2, 'no', HOUR], [3, 'no', HOUR], [4, 'no', 2 * HOUR], [5, 'yes', 3 * HOUR]],
    'two No and two Yes': [[1, 'yes', HOUR], [2, 'yes', HOUR], [3, 'no', HOUR], [4, 'no', 2 * HOUR]],
    'an admin\'s No': [[0, 'no', 5 * HOUR]],
    'an admin\'s No and another\'s Yes': [[0, 'no', 5 * HOUR], [5, 'yes', 6 * HOUR]],
    'an admin\'s No and an approver\'s Yes': [[0, 'no', 5 * HOUR], [1, 'yes', 6 * HOUR]],
    'an approver\'s No': [[1, 'no', 30 * HOUR]],
    'two approvers\' No': [[1, 'no', HOUR], [2, 'no', 30 * HOUR]],
    'an approver\'s No and another\'s Yes': [[1, 'no', HOUR], [5, 'yes', 2 * HOUR]],
    'an approver\'s No and an approver\'s Yes': [[1, 'no', HOUR], [2, 'yes', 2 * HOUR]],
    'an admin\'s No, then an approver\'s': [[0, 'no', HOUR], [1, 'no', 6 * DAY]],
    'four Yes': [[1, 'yes', HOUR], [2, 'yes', HOUR], [3, 'yes', HOUR], [4, 'yes', HOUR]],
  };
  const RULES = {
    'the group\'s time and majority': {},
    'at least two yes votes': { atLeast: 2 },
    'one yes from an invited approver (Homeroom\'s own)': { atLeast: 1, invited: true },
    'invited approvers, by time and majority': { invited: true },
    'the You or the group preset': { preset: { preset: 'you_or_group', groups: [], rules: [
      { group: 'creator', kind: 'atLeast', n: 1 }, { group: 'members', kind: 'majority', n: null }] } },
  };

  for (const [rule, opts] of Object.entries(RULES)) {
    await t.test(`one rule for both, under ${rule}`, async () => {
      const a = await project(opts);
      // Its creator votes in no ballot: the author is somebody else.
      const author = await user();
      await a.admin(a.people[0]);
      if (opts.invited) for (const i of [1, 2]) await a.approver(a.people[i]);
      const ended = [];
      for (const [ballot, votes] of Object.entries(BALLOTS)) {
        const { rows: [s] } = await pool.query(
          `INSERT INTO chat_sessions (app_id, user_id, status, promoted_at, branch_name, pr_number)
           VALUES ($1, $2, 'promoted', $3, $4, $5) RETURNING id`, [a.id, author.id, OPENED, `t/${++seq}`, ++seq]);
        const i = await decision(a, author, { at: OPENED });
        for (const [who, side, after] of votes) {
          const at = new Date(OPENED.getTime() + after);
          await pool.query('INSERT INTO pr_votes (session_id, user_id, vote, created_at) VALUES ($1, $2, $3, $4)', [s.id, a.people[who].id, side, at]);
          await pool.query('INSERT INTO issue_votes (issue_id, user_id, vote, created_at) VALUES ($1, $2, $3, $4)',
            [i.id, a.people[who].id, side === 'yes' ? 'up' : 'down', at]);
        }
        const { gate } = await readFacts(pool, i.id, { type: 'Evaluate', payload: {} }, true, 'k');
        const { gate: rename } = await readFacts(pool, (await decision(a, author, { kind: 'rename', payload: { newName: 'x' }, at: OPENED })).id,
          { type: 'Evaluate', payload: {} }, true, 'k');
        assert.equal(rename.endedByNo, false);
        const change = (now) => readPrGate(pool, { sessionId: s.id, appId: a.id, openedAt: OPENED, explicitApproval: false, explicitReason: null, authorId: author.id, now });
        // Every limit there is, a minute before it and a minute after it.
        const { rejectionEndsAt } = await change(new Date(OPENED.getTime() + 31 * HOUR));
        const limits = [OPENED.getTime() + 31 * HOUR, OPENED.getTime() + 30 * DAY,
          ...(rejectionEndsAt ? [Date.parse(rejectionEndsAt) - MINUTE, Date.parse(rejectionEndsAt) + MINUTE] : [])];
        for (const now of limits.map((ms) => new Date(ms))) {
          const told = `${ballot}, ${((now - OPENED) / DAY).toFixed(2)} days in`;
          const theirs = await change(now);
          const ours = evaluate(gate, now);
          assert.deepEqual([ours.rejected, ours.rejectionEndsAt, ours.mergeable],
            [rejectionReason(theirs), theirs.rejectionEndsAt, theirs.mergeable], told);
          assert.ok(!(ours.rejected && ours.mergeable), `${told}: a vote with its yes votes is never ended`);
          if (ours.rejected) ended.push(`${ballot}: ${ours.rejected}`);
        }
        // What its page counts down to is what ends it.
        const seen = (await governance.loneNoTimes(pool, [i.id], 'issue')).get(i.id);
        const other = (await governance.loneNoTimes(pool, [s.id])).get(s.id);
        const when = (v) => (v ? [v.adminNoAt, v.approverNoAt].map((d) => (d ? d.toISOString() : null)) : null);
        assert.deepEqual(when(seen), when(other), `${ballot}: the page reads the same lone No`);
      }
      // The table really reaches the endings it is about.
      const got = new Set(ended);
      assert.ok(got.has('two No and no Yes: auto-rejected') === !opts.invited, JSON.stringify([...got]));
      assert.ok(got.has('an admin\'s No: admin-no'), JSON.stringify([...got]));
      assert.ok(got.has('an approver\'s No: approver-no') === !!opts.invited, JSON.stringify([...got]));
      for (const never of ['nobody has voted', 'one No', 'a tie', 'two No and two Yes', 'four Yes']) {
        assert.ok(![...got].some((e) => e.startsWith(`${never}: `)), `${never} never ends it`);
      }
    });
  }

  // ── The machine ─────────────────────────────────────────────────────
  let rk = 0;
  const send = async (i, type, payload = {}, o = {}) => {
    const id = await rt.append(machine, issueKey(i.id), { type, payload },
      { requestKey: `t-${++rk}`, source: o.source || { kind: 'route' }, actor: o.actor, appId: i.app_id });
    await rt.drain();
    return (await pool.query('SELECT * FROM wf_events WHERE id = $1', [id])).rows[0];
  };
  const vote = (i, u, side) => send(i, 'VoteCast', { userId: u.id, username: u.username,
    vote: side === 'yes' ? 'up' : side === 'no' ? 'down' : null, exact: true }, { actor: `user:${u.id}` });
  const inst = async (i) => (await pool.query('SELECT * FROM wf_instances WHERE machine = $1 AND key = $2', [MACHINE, issueKey(i.id)])).rows[0];
  const row = async (i) => (await pool.query('SELECT * FROM issues WHERE id = $1', [i.id])).rows[0];
  const open = async (a, author = null, given = {}) => {
    const i = await decision(a, author || a.people[0], given);
    await send(i, 'Filed', { issueId: i.id });
    return i;
  };
  const settle = async () => { await rt.drain(); while (await rt.runServices()) await rt.drain(); };
  const asMachine = async (sql, params) => {
    const c = await pool.connect();
    try { await c.query(`BEGIN; SET LOCAL app.wf_writer = 'transition'`); await c.query(sql, params); await c.query('COMMIT'); } finally { c.release(); }
  };
  /** Time passes: everything about the vote is that much older, and its timer is due. */
  const later = async (i, ms) => {
    await pool.query(`UPDATE issues SET created_at = created_at - make_interval(secs => $2) WHERE id = $1`, [i.id, ms / 1000]);
    await pool.query(`UPDATE issue_votes SET created_at = created_at - make_interval(secs => $2) WHERE issue_id = $1`, [i.id, ms / 1000]);
    await asMachine(`UPDATE wf_instances SET deadline_at = now() - interval '1 second' WHERE key = $1`, [issueKey(i.id)]);
    await rt.fireTimers();
    await settle();
  };
  const state = async (i) => (await inst(i)).state;
  const TWO_ONE = oppositionWindowMs(1, 2);

  await t.test('one No, or as many Yes as No, never ends it, however long it stays', async () => {
    const a = await project();
    const lone = await open(a);
    await vote(lone, a.people[1], 'no');
    await later(lone, 60 * DAY);
    assert.equal(await state(lone), 'open');
    const tie = await open(a);
    for (const [who, side] of [[1, 'no'], [2, 'yes'], [3, 'no'], [4, 'yes']]) await vote(tie, a.people[who], side);
    await later(tie, 60 * DAY);
    assert.equal(await state(tie), 'open');
    assert.deepEqual([(await inst(tie)).data.evaluation.rejectionEndsAt, (await inst(tie)).data.evaluation.rejected], [null, null]);
  });

  await t.test('two No and no Yes: the wait is nothing, so the second No ends it, and says so to who cast it', async () => {
    assert.equal(oppositionWindowMs(0, 2), 0, 'the shared rule\'s own number');
    const a = await project();
    const i = await open(a);
    assert.deepEqual((await vote(i, a.people[1], 'no')).reply.result.applied, false);
    assert.equal(await state(i), 'open', 'one No is not enough');
    const second = await vote(i, a.people[2], 'no');
    assert.deepEqual(second.reply, { result: { applied: false, rejected: true, reason: 'auto-rejected' } });
    assert.equal(await state(i), 'rejected');
  });

  await t.test('two No and one Yes: it waits, and ends when the wait is over', async () => {
    const a = await project();
    const i = await open(a);
    await vote(i, a.people[1], 'yes');
    for (const who of [2, 3]) await vote(i, a.people[who], 'no');
    const opened = (await row(i)).created_at.getTime();
    assert.equal((await inst(i)).data.evaluation.rejectionEndsAt, new Date(opened + TWO_ONE).toISOString());
    await later(i, TWO_ONE - HOUR);
    assert.equal(await state(i), 'open', 'an hour before');
    await later(i, HOUR + MINUTE);
    assert.equal(await state(i), 'rejected', 'a minute after');
  });

  await t.test('a Yes during the wait, or a No taken back or changed, stops the clock', async () => {
    const a = await project();
    const waiting = async () => {
      const i = await open(a);
      await vote(i, a.people[1], 'yes');
      for (const who of [2, 3]) await vote(i, a.people[who], 'no');
      await later(i, TWO_ONE - HOUR);
      assert.ok((await inst(i)).data.evaluation.rejectionEndsAt, 'the clock runs');
      return i;
    };
    for (const [what, move] of [
      ['another Yes', (i) => vote(i, a.people[4], 'yes')],
      ['a No taken back', (i) => vote(i, a.people[3], null)],
    ]) {
      const i = await waiting();
      await move(i);
      assert.equal((await inst(i)).data.evaluation.rejectionEndsAt, null, what);
      await later(i, 30 * DAY);
      assert.equal(await state(i), 'open', what);
    }
    // A No that comes back after the wait has passed ends it: the wait runs
    // from when it opened, as a change's does.
    const again = await waiting();
    await vote(again, a.people[3], null);
    await later(again, 30 * DAY);
    await vote(again, a.people[3], 'no');
    assert.equal(await state(again), 'rejected');
  });

  await t.test('an admin\'s No and nobody\'s Yes: seven days from that No, however old the vote is', async () => {
    const a = await project();
    await a.admin(a.people[0]);
    const cast = async () => {
      const i = await open(a, a.people[5], { at: new Date(Date.now() - 40 * DAY) });
      await vote(i, a.people[0], 'no');
      return i;
    };
    const i = await cast();
    const ends = Date.parse((await inst(i)).data.evaluation.rejectionEndsAt);
    assert.ok(Math.abs(ends - Date.now() - ADMIN_NO_WINDOW_MS) < MINUTE, 'from the No, not from when it opened');
    await later(i, ADMIN_NO_WINDOW_MS - HOUR);
    assert.equal(await state(i), 'open');
    await later(i, HOUR + MINUTE);
    assert.deepEqual([await state(i), (await row(i)).payload.closeReason], ['rejected', 'admin-no']);
    for (const [what, move] of [['a Yes', (x) => vote(x, a.people[1], 'yes')], ['the No taken back', (x) => vote(x, a.people[0], null)]]) {
      const x = await cast();
      await later(x, ADMIN_NO_WINDOW_MS - HOUR);
      await move(x);
      await later(x, 2 * HOUR);
      assert.equal(await state(x), 'open', what);
    }
  });

  await t.test('an approver\'s No and no approver\'s Yes: two days from that No, on Homeroom\'s own rule', async () => {
    const a = await project({ atLeast: 1, invited: true });
    for (const who of [1, 2]) await a.approver(a.people[who]);
    const i = await open(a);
    await vote(i, a.people[1], 'no');
    await vote(i, a.people[4], 'yes');
    await later(i, APPROVER_NO_WINDOW_MS - HOUR);
    assert.equal(await state(i), 'open', 'and a Yes that does not count stops nothing');
    await later(i, HOUR + MINUTE);
    assert.deepEqual([await state(i), (await row(i)).payload.closeReason], ['rejected', 'approver-no']);
    // Somebody who is no approver votes No: nothing starts.
    const other = await open(a);
    await vote(other, a.people[4], 'no');
    assert.equal((await inst(other)).data.evaluation.rejectionEndsAt, null);
    // An approver's Yes passes it, whatever the No votes.
    const passes = await open(a);
    await vote(passes, a.people[1], 'no');
    await vote(passes, a.people[2], 'yes');
    await settle();
    assert.equal(await state(passes), 'applied');
  });

  await t.test('a vote with the yes votes it needs, or that an admin is applying, is not ended', async () => {
    const a = await project({ atLeast: 2 });
    await pool.query('UPDATE apps SET locked = TRUE WHERE id = $1', [a.id]);
    const held = await open(a);
    for (const who of [1, 2]) await vote(held, a.people[who], 'yes');
    for (const who of [3, 4, 5]) await vote(held, a.people[who], 'no');
    await later(held, 30 * DAY);
    assert.deepEqual([await state(held), (await inst(held)).data.evaluation.waiting], ['open', 'awaiting_admin']);
    const boss = await user();
    const forced = await open(await project());
    await send(forced, 'AdminApply', { userId: boss.id, username: boss.username }, { source: { kind: 'admin' }, actor: `user:${boss.id}` });
    const [one, two] = [await user(), await user()];
    for (const u of [one, two]) await vote(forced, u, 'no');
    await settle();
    assert.equal(await state(forced), 'applied', 'the admin\'s apply stands');
  });

  await t.test('a vote of any other kind stays open, as it did', async () => {
    assert.deepEqual(GOVERNANCE_KINDS.filter(endedByNo), ['close_issue']);
    const a = await project();
    await a.admin(a.people[0]);
    for (const [kind, payload] of [['rename', { newName: 'Another' }], ['reopen_issue', { issueNumber: 9, issueTitle: 'x' }],
      ['secret_change', { key: 'K', action: 'delete' }]]) {
      const i = await open(a, a.people[5], { kind, payload });
      for (const who of [0, 1, 2, 3]) await vote(i, a.people[who], 'no');
      await later(i, 60 * DAY);
      assert.equal(await state(i), 'open', kind);
      assert.equal((await inst(i)).data.evaluation.rejectionEndsAt, null, kind);
    }
  });

  await t.test('it ends on time by itself: the timer is set for the end of the wait and nobody has to look', async () => {
    const a = await project();
    const i = await open(a);
    await vote(i, a.people[1], 'yes');
    await vote(i, a.people[2], 'no');
    // The wait will be over a second and a half from now.
    await pool.query('UPDATE issues SET created_at = $2 WHERE id = $1', [i.id, new Date(Date.now() - TWO_ONE + 1500)]);
    await vote(i, a.people[3], 'no');
    const s = await inst(i);
    assert.equal(s.state, 'open');
    assert.equal(s.deadline_at.toISOString(), s.data.evaluation.rejectionEndsAt, 'sooner than the ten-minute backstop');
    assert.equal(await rt.fireTimers(), 0, 'and not before');
    await waitFor(async () => {
      await rt.fireTimers();
      await rt.drain();
      return await state(i) === 'rejected';
    }, { label: 'the timer to end the vote', timeoutMs: 10_000, everyMs: 100 });
    assert.ok(Date.now() >= Date.parse(s.data.evaluation.rejectionEndsAt), 'once the wait was over');
  });

  await t.test('a vote that was open before this shipped, already past the wait, ends at its next look', async () => {
    const a = await project();
    const i = await open(a);
    await vote(i, a.people[1], 'yes');
    await vote(i, a.people[2], 'no');
    // As version 11 left it: more No than Yes for a month, and an evaluation
    // that says nothing of a clock.
    await pool.query(`UPDATE issues SET created_at = NOW() - interval '30 days' WHERE id = $1`, [i.id]);
    await pool.query(`INSERT INTO issue_votes (issue_id, user_id, vote) VALUES ($1, $2, 'down')`, [i.id, a.people[3].id]);
    await asMachine(`UPDATE wf_instances SET machine_version = 11, deadline_at = now() - interval '1 second',
        data = data #- '{evaluation,rejectionEndsAt}' #- '{evaluation,rejected}' WHERE key = $1`, [issueKey(i.id)]);
    await rt.fireTimers();
    await settle();
    const s = await inst(i);
    assert.deepEqual([s.state, s.machine_version], ['rejected', machine.version]);
  });

  await t.test('the request stays open, the threads say why, and whoever started the vote is told once', async () => {
    const a = await project();
    const author = a.people[0];
    const { rows: [twin] } = await pool.query(
      `INSERT INTO issues (app_id, title, kind, payload, created_by, github_issue_number) VALUES ($1, 'twin', 'general', '{}', $2, $3) RETURNING *`,
      [a.id, author.id, requests + 1]);
    ran.length = 0;
    const i = await open(a, author);
    assert.equal(twin.github_issue_number, i.number);
    for (const who of [1, 2]) await vote(i, a.people[who], 'no');
    await settle();
    const r = await row(i);
    assert.deepEqual([r.status, r.payload.closeReason, r.payload.upCount, r.payload.downCount], ['closed', 'auto-rejected', 0, 2]);
    assert.ok(r.payload.rejectedAt && !r.payload.appliedAt);
    assert.equal((await row(twin)).status, 'open', 'nothing about the request moved');
    assert.ok(!ran.some((w) => w.kind !== 'governance.checkTarget'), 'and nothing was asked of GitHub or of the bot');
    const line = `The vote to close request #${i.number} ended: ${REJECTION_WORDS['auto-rejected']}. The request stays open.`;
    for (const [type, ref] of [['governance', i.id], ['issue', i.number]]) {
      const { rows } = await pool.query(
        `SELECT content FROM chat_messages WHERE app_id = $1 AND thread_type = $2 AND thread_ref = $3 AND msg_type = 'system' ORDER BY id DESC LIMIT 1`, [a.id, type, ref]);
      assert.equal(rows[0]?.content, line, type);
    }
    // The bell: the request, and why, read off the vote.
    const told = async (who) => (await pool.query(`SELECT id, detail, session_id FROM notifications WHERE user_id = $1 AND kind = 'close_vote_ended'`, [who.id])).rows;
    const [n, ...rest] = await told(author);
    assert.deepEqual([n.detail, n.session_id, rest], [String(i.id), null, []]);
    assert.ok(pushed.some((p) => p.kind === 'user' && p.routing.userId === author.id && p.data.type === 'notification_new' && p.data.notificationId === n.id));
    const shown = notifications.serialize((await notifications.listForUser(pool, author.id)).find((x) => x.id === n.id));
    assert.deepEqual([shown.requestNumber, shown.requestTitle, shown.closeReason], [i.number, `Request ${i.number}`, 'auto-rejected']);
    // Told as a change's author is: not when they muted it, and never the bot.
    assert.equal(categoryForKind('close_vote_ended'), categoryForKind('change_closed'), 'one switch for both');
    const notice = { userId: a.people[1].id, appId: a.id, issueId: i.id };
    assert.deepEqual(await createCloseVoteEndedNotification(pool, notice, async () => false), []);
    assert.equal((await createCloseVoteEndedNotification(pool, notice)).length, 1);
    assert.deepEqual(await createCloseVoteEndedNotification(pool, notice), [], 'once, however often it is asked');
    const bot = await user({ synthetic: true });
    const its = await open(a, bot);
    for (const who of [1, 2]) await vote(its, a.people[who], 'no');
    assert.equal(await state(its), 'rejected');
    assert.deepEqual(await told(bot), []);
    // A late vote is refused, and a new vote to close it can be started and won.
    assert.deepEqual([(await vote(i, a.people[4], 'yes')).reason], ['not_open']);
    const again = await decision(a, author, { payload: { issueNumber: i.number, issueTitle: `Request ${i.number}` } });
    await send(again, 'Filed', { issueId: again.id });
    for (const who of [1, 2, 3, 4]) await vote(again, a.people[who], 'yes');
    await settle();
    assert.deepEqual([await state(again), (await row(twin)).status], ['applied', 'closed']);
  });

  // The shots' states (src/db/migrate.js seedStagingCloseVoteNo) are what the
  // rule and the machine would leave, read the way their pages read them.
  await t.test('the staging copy has a vote its No votes are ending, and one they ended', async () => {
    const { STAGING_SEEDS } = require('../src/db/migrate');
    const seed = STAGING_SEEDS.find((s) => s.name === 'seedStagingCloseVoteNo');
    await pool.query(`INSERT INTO users (username, password, has_platform_access) VALUES ('usernode-capture', 'x', TRUE) ON CONFLICT DO NOTHING`);
    const was = process.env.USERNODE_ENV;
    try {
      process.env.USERNODE_ENV = 'production';
      await seed.run(pool, {});
      assert.equal((await pool.query(`SELECT 1 FROM apps WHERE slug = 'staging-demo-close-vote-no'`)).rowCount, 0, 'staging only');
      process.env.USERNODE_ENV = 'staging';
      await seed.run(pool, {});
      await seed.run(pool, {});
    } finally {
      if (was === undefined) delete process.env.USERNODE_ENV; else process.env.USERNODE_ENV = was;
    }
    const { rows } = await pool.query(
      `SELECT i.*, (SELECT COUNT(*)::int FROM issue_votes v WHERE v.issue_id = i.id) AS votes FROM issues i JOIN apps a ON a.id = i.app_id
        WHERE a.slug = 'staging-demo-close-vote-no' ORDER BY (i.payload->>'issueNumber')::int`);
    assert.deepEqual(rows.map((r) => [r.payload.issueNumber, r.status, r.votes]), [[9165, 'open', 3], [9166, 'closed', 3]], 'once, however often it runs');
    const { gate } = await readFacts(pool, rows[0].id, { type: 'Evaluate', payload: {} }, true, 'k');
    const now = evaluate(gate, new Date());
    assert.deepEqual([now.rejected, now.mergeable, Date.parse(now.rejectionEndsAt) - rows[0].created_at.getTime()], [null, false, TWO_ONE]);
    const threads = require('../src/services/threads');
    const page = await threads.threadPage(pool, { thread: { id: rows[1].thread_id, number: 9166 } });
    const close = page.items.find((x) => x.type === 'close');
    assert.deepEqual([close.outcome, close.closeReason], ['kept', 'auto-rejected']);
  });

  await t.test('only the machine writes that it ended and why', async () => {
    const i = await open(await project());
    for (const key of ['rejectedAt', 'closeReason']) {
      await assert.rejects(pool.query(`UPDATE issues SET payload = payload || jsonb_build_object($2::text, 'x') WHERE id = $1`, [i.id, key]),
        new RegExp(`WF_OWNERSHIP_VIOLATION: issues.payload.${key}`));
    }
  });
});
