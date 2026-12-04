'use strict';

// A REQUEST POSTED FROM A PRIVATE THREAD IS FOLLOWED THERE (4 Dec 2026).
//
// On 5 Nov 2026 a request's news left the chat with Homeroom bot
// (docs/plans/bot-one-model.md, decision 6 and step 4): it is said on the
// request's page. The amendment of 4 Dec 2026 makes one exception: a request
// its requester posted from a private thread with the bot, or opened a
// thread about, has that thread as its home (homeroom-bot-dm.js
// threadHomeOf), and its news is said there: one activity card, and a new
// message only when the bot needs the person or it is done. Every other
// request is as quiet as before.
//
// The same thread carries its votes: "approve" typed under the ready card is
// its Approve button, Nudge reminds the people a change still waits on (once
// a day per change per asker), the bot comes back once after a day, and a
// vote against is said there with the voter's reason.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/bot-thread-home-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// Realtime and push are process-wide singletons: nothing to deliver here.
const wsId = require.resolve('../src/services/ws');
require.cache[wsId] = {
  id: wsId, filename: wsId, loaded: true,
  exports: {
    pushConversationEvent(memberIds) { return memberIds.length; },
    pushToUser() { return 1; },
    pushNotificationToUser() { return 1; },
    pushIssueUpdate() {},
    pushSessionUpdate() {},
    pushAppUpdate() {},
  },
};
const pushId = require.resolve('../src/services/mobile-push');
require.cache[pushId] = {
  id: pushId, filename: pushId, loaded: true,
  exports: { scheduleBadgeSync() { return false; } },
};

const dm = require('../src/services/homeroom-bot-dm');
const activity = require('../src/services/homeroom-bot-activity');
const conversations = require('../src/services/conversations');
const governance = require('../src/services/governance');

// ── The words and the buttons ──

test('the words that are the Approve button, and nothing looser', () => {
  for (const said of ['approve', 'Approve it', 'looks good, approve', 'Yes, approve.', 'approve it!', '@homeroom_bot approve', 'OK, approve it']) {
    assert.equal(dm.isApproveWord(said), true, said);
  }
  for (const said of ['yes', 'looks good', 'approve the plan but change the title', 'do not approve', 'should I approve?', '']) {
    assert.equal(dm.isApproveWord(said), false, said);
  }
});

test('a stop in a thread home: Try again, Change the plan, Drop it; a wait and a retry say nothing', () => {
  const ids = (actions) => actions.map((a) => [a.id, a.label, a.style, a.type]);
  assert.deepEqual(ids(dm.homeStopActions('build_failed', { reason: 'It ran out of time.' })), [
    ['try_again', 'Try again', 'primary', 'prompt'],
    ['change_plan', 'Change the plan', 'secondary', 'reply'],
    ['drop', 'Drop it', 'secondary', 'prompt'],
  ]);
  // Every other stop keeps the buttons it always had.
  assert.equal(dm.homeStopActions('blocked', {}), dm.STUCK_ACTIONS.blocked);
  assert.equal(dm.homeStopActions('person', {}), dm.STUCK_ACTIONS.person);
  // Waiting in line, and a build the bot is already trying again: no message.
  assert.equal(dm.homeQuiet('held_builds_per_app'), true);
  assert.equal(dm.homeQuiet('held_proposals_per_app'), true);
  assert.equal(dm.homeQuiet('build_failed', { retrying: true }), true);
  assert.equal(dm.homeQuiet('build_failed', { reason: 'It ran out of time.' }), false);
  assert.equal(dm.homeQuiet('question'), false);
  assert.equal(dm.homeQuiet('proposal'), false);
});

test('what the thread reads: the week used up, still waiting, a vote against, an approval', () => {
  const held = dm.homeOverAllowanceText({ line: '**Garden** #7', appName: 'Garden', group: true });
  assert.match(held, /^\*\*Garden\*\* #7\n\nYour building time for this week is used up\. It comes back on Monday, and I'll start building this by myself then\. Someone else in Garden can ask me to build it sooner\.$/);
  assert.doesNotMatch(dm.homeOverAllowanceText({ appName: 'Garden' }), /Someone else/);

  const one = dm.stillWaitingMessage({ names: ['maya'], slug: 'garden', issueNumber: 7, sessionId: 31 });
  assert.equal(one.content, 'Still waiting on maya. Want me to nudge them?');
  assert.deepEqual(one.actions, [
    { id: 'nudge', label: 'Nudge maya', style: 'primary', type: 'nudge', sessionId: 31 },
    { id: 'open', label: 'Open public thread', style: 'secondary', type: 'open', target: '#app/garden/dev/issues/7' },
  ]);
  const several = dm.stillWaitingMessage({ names: ['maya', 'jo', 'sam'], slug: 'garden', issueNumber: 7, sessionId: 31 });
  assert.equal(several.content, 'Still waiting on maya, jo and 1 more. Want me to nudge them?');
  assert.equal(several.actions[0].label, 'Nudge them');

  assert.equal(
    dm.voteAgainstText({ voter: 'jo', reason: ' Too slow on my phone ', revising: true }),
    '@jo voted against it: "Too slow on my phone"\n\nI\'m reading what they wrote now. If it needs a change I\'ll make it, and tell you here when there is a new version to try.',
  );
  assert.match(dm.voteAgainstText({ voter: 'jo', revising: false }),
    /^@jo voted against it\.\n\nTheir vote counts against it, and nothing else changes by itself\./);

  assert.equal(dm.approvedByWordsText({ merged: true }), 'Approved. It\'s going live now.');
  assert.equal(dm.approvedByWordsText({ goesLive: { soon: true } }), 'Approved. It goes live in a minute or two.');
  assert.equal(dm.approvedByWordsText({ goesLive: { soon: false, missing: 1, waitingOn: ['jo', 'sam'], more: 0 } }),
    'Approved. It still needs one more yes: it\'s waiting on jo and sam.');
  assert.equal(dm.approvedByWordsText({}), 'Approved. I\'ll tell you here when it\'s live.');
  // A refusal is said in plain words: the route's own sentence, never a code.
  assert.equal(dm.approveRefusalWords({ status: 409, body: { error: 'This proposal is no longer up for a vote.', code: 'not_up_for_vote' } }),
    'it is not up for a vote any more.');
  assert.equal(dm.approveRefusalWords({ status: 409, body: { error: 'shots_required', message: 'Its before and after shots are still being taken.' } }),
    'Its before and after shots are still being taken.');
  assert.equal(dm.approveRefusalWords({ status: 404, body: { error: 'Session not found' } }), 'it is not up for a vote, or not yours to approve.');
  assert.equal(dm.approveRefusalWords({ status: 403, body: { error: 'Join to take part', code: 'join_required' } }), 'join the project first, from its page.');
  assert.equal(dm.approveRefusalWords({ status: 500, body: { error: 'boom' } }), 'something went wrong on my side. Try the Approve button.');
  assert.equal(dm.approveRefusalWords({ status: 409, body: { error: 'The session changed.' } }), 'the vote was refused. Open the change to see why.');

  // Plain words for people, and no em dash, in everything said here.
  const all = [held, one.content, several.content, dm.voteAgainstText({ voter: 'jo', reason: 'x', revising: false }),
    dm.approvedByWordsText({ goesLive: { soon: false, missing: 2, waitingOn: [], more: 0 } })].join('\n');
  assert.doesNotMatch(all, /—|\bPR\b|\bcommit\b|\bbranch\b|\bsession\b|\bissue\b/i);
});

test('a typed approve is the vote route\'s own request, through its rate limiter', async () => {
  const express = require('express');
  const { governanceVoteLimiter } = require('../src/middleware/rate-limits');
  const router = express.Router();
  let seen = null;
  router.post('/api/sessions/:id/vote', governanceVoteLimiter, (req, res) => {
    seen = { id: req.params.id, body: req.body, user: req.user.id };
    res.json({ ok: true, merged: false });
  });
  const out = await dm.voteAsPerson({ config: {}, user: { id: 7, username: 'ada' }, sessionId: 31, epoch: 2, router });
  assert.deepEqual(out, { status: 200, body: { ok: true, merged: false } });
  assert.deepEqual(seen, { id: '31', body: { vote: 'yes', expectedEpoch: 2 }, user: 7 });
  // A refusal is the route's own answer, and a route that is not there is said so.
  const refuses = express.Router();
  refuses.post('/api/sessions/:id/vote', (req, res) => res.status(409).json({ error: 'This version changed.', code: 'epoch_changed' }));
  assert.deepEqual(await dm.voteAsPerson({ config: {}, user: { id: 7 }, sessionId: 31, epoch: 2, router: refuses }),
    { status: 409, body: { error: 'This version changed.', code: 'epoch_changed' } });
  assert.equal((await dm.voteAsPerson({ config: {}, user: { id: 7 }, sessionId: 31, epoch: 2, router: express.Router() })).status, 404);
});

test('the nudge route sits beside the withdraw route, with its gates; the vote route tells of a No', () => {
  const routes = read('src/routes/conversations.js');
  assert.match(routes, /router\.post\('\/api\/conversations\/homeroom-bot\/nudge\/:sessionId', conversationActionLimiter, sameOriginBrowserOnly, async \(req, res\) => \{/);
  const route = routes.slice(routes.indexOf('homeroom-bot/nudge/:sessionId\', conversationActionLimiter'));
  const body = route.slice(0, route.indexOf('\n  });'));
  assert.match(body, /if \(!req\.user\?\.id \|\| req\.user\.isSynthetic\) return res\.status\(403\)\.json\(\{ error: 'forbidden' \}\);/);
  assert.match(body, /if \(isDemo\(req\)\) return res\.json\(\{ ok: true, demo: true, nudged: \[\], count: 0 \}\);/);
  assert.match(body, /nudgeApprovers\(pool, config, \{ user: req\.user, sessionId \}\)/);
  assert.match(body, /res\.status\(out\.status === 404 \? 404 : 409\)/);
  assert.match(body, /\.\.\.\(out\.retryAt \? \{ retryAt: out\.retryAt \} : \{\}\)/);
  assert.match(body, /return res\.json\(\{ ok: true, nudged: out\.nudged, count: out\.count \}\);/);
  const votes = read('src/routes/votes.js');
  assert.match(votes, /const handed = await handToBot\(\);\n[\s\S]{0,700}if \(vote === 'no'\) \{\n\s+Promise\.resolve\(botDm\.noteVoteAgainst\?\.\(pool, \{\n\s+sessionId: session\.id, voter: req\.user, reason: recordedReason, revising: !!handed\?\.ok,\n\s+\}\)\)\.catch\(\(\) => \{\}\);/);
  // The bot's refresh runs the come-back from the pass it already calls here.
  const src = read('src/services/homeroom-bot-dm.js');
  const sweep = src.slice(src.indexOf('async function sweepUnproposedBuilds('), src.indexOf('function mergedText('));
  assert.match(sweep, /\} finally \{[\s\S]*await sweepWaitingVotes\(pool, deps\);\n\s+\}\n\}/);
});

// ── Against the full schema ──

test('a request posted from a private thread is followed there, against the full PostgreSQL schema', { timeout: 240000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `hrbot_home_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  require('../src/db/schema-source').ensureSchema();
  await pool.query(read('src/db/schema.sql'));

  const user = async (username, synthetic = false) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access, is_synthetic) VALUES ($1, 'x', TRUE, $2) RETURNING id, username`,
    [username, synthetic],
  )).rows[0];
  const bot = await user('homeroom_bot', true);
  const ada = await user('ada_home');
  const ben = await user('ben_home');
  const cy = await user('cy_home');
  const dee = await user('dee_home');
  await pool.query(
    `INSERT INTO platform_settings (key, value) VALUES ('homeroom_bot_mode', 'live')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  const { rows: [made] } = await pool.query(
    `INSERT INTO apps (name, slug, status, created_by, view_visibility, collab_visibility, repo_url)
     VALUES ('Garden', 'garden-home', 'running', $1, 'private', 'private', 'https://github.com/usernode-bot/garden-home') RETURNING id`,
    [ada.id],
  );
  const app = (await pool.query('SELECT id, slug, name, community_id FROM apps WHERE id = $1', [made.id])).rows[0];
  for (const m of [ada, ben, cy]) {
    await pool.query('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [app.community_id, m.id]);
    await pool.query(`INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`, [app.id, m.id]);
    await pool.query(
      `INSERT INTO app_activity (app_id, user_id, date, seconds_spent) VALUES ($1, $2, CURRENT_DATE, 120) ON CONFLICT DO NOTHING`, [app.id, m.id],
    );
  }
  governance.invalidateGovernance(app.id);

  const chatOf = async (person) => (await conversations.ensureAdmittedDirect(pool, bot.id, person.id)).conversationId;
  const say = async (person, sender, content, root = null, metadata = null) => (await pool.query(
    `INSERT INTO conversation_messages (conversation_id, sender_id, content, thread_root_id, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`,
    [await chatOf(person), sender.id, content, root, JSON.stringify(metadata ? { homeroomBot: metadata } : {})],
  )).rows[0].id;
  // A private thread of `person`'s with the bot.
  const thread = async (person, kind, { state = 'open', about = null, filedAs = null } = {}) => {
    const rootId = await say(person, person, 'Something for the garden');
    await pool.query(
      `INSERT INTO private_threads (user_id, conversation_id, root_message_id, app_id, kind, state, about_kind, about_number, result_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [person.id, await chatOf(person), rootId, app.id, kind, state, about ? 'request' : null, about, filedAs],
    );
    return rootId;
  };
  // The request was posted from that thread: its plan card, decided.
  const postedFrom = async (person, rootId, issueNumber) => {
    const messageId = await say(person, bot, 'Here is the plan.', rootId);
    const card = await require('../src/services/bot-cards').insertCard(pool, {
      place: 'dm', kind: 'file_request', appId: app.id, userId: person.id, conversationId: await chatOf(person), title: 'A request',
    });
    await pool.query(
      `UPDATE bot_cards SET status = 'done', issue_number = $2, message_id = $3, decided_at = NOW() WHERE id = $1`,
      [card.id, issueNumber, messageId],
    );
    return messageId;
  };
  const asked = (issueNumber, person = ada, title = 'Water reminders') => pool.query(
    `INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id, issue_title, asked_text)
     VALUES ($1, $2, $3, $4, 'Remind me to water the beds')`,
    [app.id, issueNumber, person.id, title],
  );
  const inThread = async (rootId) => (await pool.query(
    `SELECT m.id, m.content, m.metadata->'homeroomBot' AS meta
       FROM conversation_messages m WHERE m.thread_root_id = $1 AND m.sender_id = $2 ORDER BY m.id`,
    [rootId, bot.id],
  )).rows;
  const fromBot = async (person) => (await pool.query(
    'SELECT COUNT(*)::int AS n FROM conversation_messages WHERE sender_id = $1 AND conversation_id = $2', [bot.id, await chatOf(person)],
  )).rows[0].n;

  // Request #41: posted from Ada's draft thread.
  const home = await thread(ada, 'draft_request', { state: 'filed', filedAs: 41 });
  await asked(41);
  const planCard = await postedFrom(ada, home, 41);

  await t.test('the thread home: the thread it was posted from, else one opened about it; never a done one or somebody else\'s', async () => {
    assert.deepEqual(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 41, userId: ada.id }),
      { rootId: home, cardMessageId: planCard, conversationId: await chatOf(ada) });
    assert.equal(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 41, userId: ben.id }), null, 'nobody else\'s');
    assert.equal(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 99, userId: ada.id }), null, 'no thread, no home');
    // Posted again from a newer thread: the newest is its home.
    await asked(42);
    const older = await thread(ada, 'idea');
    await postedFrom(ada, older, 42);
    const newer = await thread(ada, 'ask');
    await postedFrom(ada, newer, 42);
    assert.equal((await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 42, userId: ada.id })).rootId, newer);
    // A thread that is done is no home: the next one back is.
    await pool.query(`UPDATE private_threads SET state = 'done' WHERE root_message_id = $1`, [newer]);
    assert.equal((await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 42, userId: ada.id })).rootId, older);
    await pool.query(`UPDATE private_threads SET state = 'done' WHERE root_message_id = $1`, [older]);
    assert.equal(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 42, userId: ada.id }), null);
    // A thread opened about a request is its home, with no card it was posted from.
    await asked(43);
    const about = await thread(ada, 'ask', { about: 43 });
    assert.deepEqual(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 43, userId: ada.id }),
      { rootId: about, cardMessageId: null, conversationId: await chatOf(ada) });
    // The bot's own notes and hellos are nobody's conversation about work.
    await asked(44);
    const note = await thread(ada, 'note', { about: 44 });
    assert.equal(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 44, userId: ada.id }), null);
    assert.ok(note > 0);
    assert.ok(!dm.HOME_THREAD_KINDS.some((k) => ['hello', 'earlier', 'note', 'first_version'].includes(k)));
  });

  await t.test('a request with no thread home is as quiet as before', async () => {
    await asked(50);
    const before = await fromBot(ada);
    const sent = await dm.relayIssuePost({
      pool, app, issueNumber: 50, kind: 'question', bot, dm: { question: 'Morning or evening?', answers: ['Morning', 'Evening'] },
    });
    assert.deepEqual([sent.quiet, sent.messageId], [true, null]);
    assert.equal(await activity.startCard(pool, { app, issueNumber: 50, requester: await dm.requesterOf(pool, app.id, 50), bot, jobKey: 'job-50' }), null);
    assert.equal(await fromBot(ada), before, 'nothing in her chat with the bot');
  });

  await t.test('its one card is in the thread, and a second look carries on in it', async () => {
    const requester = await dm.requesterOf(pool, app.id, 41);
    const card = await activity.startCard(pool, { app, issueNumber: 41, requester, bot, jobKey: 'job-41' });
    assert.ok(card?.messageId, 'a card was sent');
    const rows = await inThread(home);
    const row = rows.find((r) => Number(r.id) === Number(card.messageId));
    assert.equal(row.meta.kind, 'activity');
    assert.equal(row.meta.moment, undefined, 'it rings nothing');
    const { rows: [recorded] } = await pool.query(
      `SELECT kind FROM homeroom_bot_dm_messages WHERE message_id = $1`, [card.messageId],
    );
    assert.equal(recorded.kind, 'activity');
    const count = rows.length;
    const again = await activity.startCard(pool, { app, issueNumber: 41, requester, bot, jobKey: 'job-41-b' });
    assert.deepEqual([again.messageId, again.continued], [card.messageId, true]);
    assert.equal((await inThread(home)).length, count, 'no second card, and no quiet "Reading it." line');
  });

  await t.test('progress is not a message; a question and a stop are, in the thread', async () => {
    const count = async () => (await inThread(home)).length;
    const before = await count();
    const bells = async () => (await pool.query('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1', [ada.id])).rows[0].n;
    const rang = await bells();
    // The plan posted, a build waiting its turn, a build being tried again: on the card.
    for (const [kind, news] of [
      ['spec', { link: 'https://example.test/spec' }],
      ['held_builds_per_app', {}],
      ['build_failed', { reason: 'It ran out of time.', retrying: true }],
    ]) {
      const quiet = await dm.relayIssuePost({ pool, app, issueNumber: 41, kind, bot, dm: news, key: `k-${kind}` });
      assert.deepEqual([quiet?.quiet, quiet?.messageId], [true, null], kind);
    }
    assert.equal(await count(), before, 'nothing new in the thread');

    const asks = await dm.relayIssuePost({
      pool, app, issueNumber: 41, kind: 'question', bot, key: 'k-question',
      dm: { question: 'Morning or evening?', answers: ['Morning', 'Evening'] },
    });
    assert.ok(asks.messageId);
    let rows = await inThread(home);
    const question = rows.find((r) => Number(r.id) === Number(asks.messageId));
    assert.deepEqual([question.meta.kind, question.meta.status, question.meta.mirrors], ['question', 'open', true]);
    assert.match(question.content, /^\*\*Garden\*\*[\s\S]*Morning or evening\?/, 'it names its request: the thread may hold more than one');
    assert.equal(question.meta.moment, undefined, 'the request\'s stage rings her bell, not this message');

    // A build that did not finish: one message, one main button.
    const stop = await dm.relayIssuePost({
      pool, app, issueNumber: 41, kind: 'build_failed', bot, key: 'k-failed', dm: { reason: 'It ran out of time.' },
    });
    rows = await inThread(home);
    const failed = rows.find((r) => Number(r.id) === Number(stop.messageId));
    assert.deepEqual(failed.meta.actions.map((a) => [a.id, a.style]), [['try_again', 'primary'], ['change_plan', 'secondary'], ['drop', 'secondary']]);
    assert.equal(failed.meta.actions.filter((a) => a.style === 'primary').length, 1);
    // Said once: the same news again adds nothing.
    const repeat = await dm.relayIssuePost({
      pool, app, issueNumber: 41, kind: 'build_failed', bot, key: 'k-failed', dm: { reason: 'It ran out of time.' },
    });
    assert.equal(repeat.messageId, stop.messageId);
    assert.equal(await count(), before + 2);
    assert.equal(await bells(), rang, 'no message in the thread rang a bell row of its own');
    // The newer news closed the question still open from before.
    const { rows: [closed] } = await pool.query(
      `SELECT metadata->'homeroomBot'->>'status' AS status FROM conversation_messages WHERE id = $1`, [asks.messageId],
    );
    assert.notEqual(closed.status, 'open');
  });

  await t.test('the week used up is one stop a week, with Drop it', async () => {
    const settings = await require('../src/services/homeroom-bot').readSettings(pool);
    const requester = await dm.requesterOf(pool, app.id, 41);
    const before = (await inThread(home)).length;
    await dm.noteOverAllowance(pool, { settings, requester, app, issueNumber: 41, bot });
    await dm.noteOverAllowance(pool, { settings, requester, app, issueNumber: 41, bot });
    const rows = await inThread(home);
    assert.equal(rows.length, before + 1, 'once a week per request');
    const held = rows[rows.length - 1];
    assert.match(held.content, /Your building time for this week is used up\. It comes back on Monday, and I'll start building this by myself then\./);
    assert.deepEqual(held.meta.actions.map((a) => [a.id, a.label, a.type]), [['drop', 'Drop it', 'prompt']]);
  });

  // The change the bot built for #41, up for a vote: two of the three must approve.
  const { rows: [session] } = await pool.query(
    `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title, promoted_at, check_state, linked_issues)
     VALUES ($1, $2, 'bot-garden-41', 'promoted', 'Water reminders', NOW(), 'passing', ARRAY[41]) RETURNING id, approval_epoch`,
    [app.id, bot.id],
  );
  await pool.query(
    `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id, build_ok)
     VALUES ($1, 41, 'live', 'ready', $2, TRUE)`,
    [app.id, session.id],
  );
  const epoch = Number(session.approval_epoch) || 0;
  // The ready card, as tellReady's relay sends it.
  const tellReady = () => dm.relayIssuePost({
    pool, app, issueNumber: 41, kind: 'proposal', bot, ready: true, key: dm.readyKey(session.id, epoch),
    runId: null,
    dm: {
      link: 'https://example.test/change', sessionId: session.id, epoch, title: 'Water reminders',
      card: { approve: true, last: false, waitingOn: ['ben_home', 'cy_home'], more: 0, missing: 2, needed: 2 },
    },
  });

  await t.test('ready to approve reaches the thread, and "approve" typed under it is the button', async () => {
    const told = await tellReady();
    assert.ok(told?.messageId, 'the ready card was sent');
    const ready = (await inThread(home)).find((r) => Number(r.id) === Number(told.messageId));
    assert.equal(ready.meta.kind, 'proposal');
    assert.deepEqual(ready.meta.actions.map((a) => a.id), ['try', 'approve', 'change']);
    assert.deepEqual([ready.meta.sessionId, ready.meta.status], [session.id, 'open']);
    assert.deepEqual(ready.meta.ready.waitingOn, ['ben_home', 'cy_home']);

    const conversationId = await chatOf(ada);
    const cast = [];
    const castVote = async (args) => {
      cast.push({ user: args.user.id, sessionId: args.sessionId, epoch: args.epoch, canAdminWrite: args.user.canAdminWrite });
      await pool.query(
        `INSERT INTO pr_votes (session_id, user_id, vote, approval_epoch) VALUES ($1, $2, 'yes', $3)`, [args.sessionId, args.user.id, args.epoch],
      );
      return { status: 200, body: { ok: true, merged: false, goesLive: { soon: false, missing: 1, waitingOn: ['ben_home', 'cy_home'], more: 0 } } };
    };
    // Words that are not the button are the conversation's.
    const chat = await say(ada, ada, 'looks good', home);
    assert.deepEqual(await dm.approveByWords(pool, {}, {
      bot, user: { id: ada.id, username: ada.username }, conversationId, message: { id: chat, content: 'looks good' }, deps: { castVote },
    }), { handled: false });
    const typed = await say(ada, ada, 'Looks good, approve', home);
    const out = await dm.approveByWords(pool, {}, {
      bot, user: { id: ada.id, username: ada.username }, conversationId, message: { id: typed, content: 'Looks good, approve' }, deps: { castVote },
    });
    assert.equal(out.handled, true);
    assert.deepEqual(cast, [{ user: ada.id, sessionId: session.id, epoch, canAdminWrite: false }], 'her Yes, for the version the card was sent for');
    const ack = (await inThread(home)).find((r) => Number(r.id) === Number(out.sent.messageId));
    assert.deepEqual(ack.meta.pressed, { button: 'approve', by: 'words' });
    assert.equal(ack.meta.kind, 'ack');
    assert.equal(ack.content, 'Approved. It still needs one more yes: it\'s waiting on ben_home and cy_home.');
    // The answer is keyed to her message, so the turn is not answered twice.
    const { rows: [keyed] } = await pool.query('SELECT idempotency_key FROM conversation_messages WHERE id = $1', [out.sent.messageId]);
    assert.equal(keyed.idempotency_key, `hrbot-ack-${typed}`);

    // A vote the route refuses is said in its own words, and still answered here.
    const again = await say(ada, ada, 'approve', home);
    const refused = await dm.approveByWords(pool, {}, {
      bot, user: { id: ada.id, username: ada.username }, conversationId, message: { id: again, content: 'approve' },
      deps: { castVote: async () => ({ status: 409, body: { error: 'This change has a newer version. Try it again first.' } }) },
    });
    assert.equal(refused.handled, true);
    const said = (await inThread(home)).find((r) => Number(r.id) === Number(refused.sent.messageId));
    assert.equal(said.content, 'I couldn\'t approve it: This change has a newer version. Try it again first.');
    assert.equal(said.meta.refused, true);

    // In a thread with no ready card, "approve" is for the model.
    const other = await thread(ada, 'idea');
    const stray = await say(ada, ada, 'approve', other);
    assert.deepEqual(await dm.approveByWords(pool, {}, {
      bot, user: { id: ada.id, username: ada.username }, conversationId, message: { id: stray, content: 'approve' }, deps: { castVote },
    }), { handled: false });
  });

  const pushed = [];
  const notifications = { hydrateAndPush: async (_pool, row) => { pushed.push(Number(row.user_id)); } };

  await t.test('Nudge: only the requester or the author, the people it still waits on, once a day', async () => {
    // Somebody else's change is no such change.
    const stranger = await dm.nudgeApprovers(pool, {}, { user: ben, sessionId: session.id, deps: { notifications } });
    assert.deepEqual([stranger.ok, stranger.status, stranger.code], [false, 404, 'not_found']);
    assert.equal((await dm.nudgeApprovers(pool, {}, { user: ada, sessionId: 999999, deps: { notifications } })).status, 404);

    const now = new Date();
    const first = await dm.nudgeApprovers(pool, {}, { user: ada, sessionId: session.id, deps: { notifications, now } });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual([...first.nudged].sort(), ['ben_home', 'cy_home']);
    assert.equal(first.count, 2);
    assert.deepEqual([...pushed].sort(), [ben.id, cy.id].sort(), 'each is pushed, and never the asker');
    const { rows: told } = await pool.query(
      `SELECT user_id, source_user_id, kind, detail FROM notifications
        WHERE session_id = $1 AND kind = 'change_ready' ORDER BY user_id`, [session.id],
    );
    assert.deepEqual(told.map((r) => [r.user_id, r.source_user_id, r.kind]), [ben.id, cy.id].sort((a, b) => a - b).map((id) => [id, ada.id, 'change_ready']));
    assert.match(told[0].detail, new RegExp(`^epoch:${epoch}:nudge:\\d{8}$`));

    // A second tap inside a day is too soon, and says when.
    const second = await dm.nudgeApprovers(pool, {}, { user: ada, sessionId: session.id, deps: { notifications, now: new Date(now.getTime() + 60 * 60 * 1000) } });
    assert.deepEqual([second.ok, second.status, second.code], [false, 409, 'too_soon']);
    assert.equal(second.retryAt, new Date(now.getTime() + dm.NUDGE_EVERY_MS).toISOString());
    assert.equal(pushed.length, 2, 'nobody is told twice');
    // What remembers it is one row of `events`.
    const { rows: remembered } = await pool.query(
      `SELECT user_id, metadata FROM events WHERE event_type = 'vote_nudge' AND session_id = $1`, [session.id],
    );
    assert.equal(remembered.length, 1);
    assert.equal(remembered[0].user_id, ada.id);

    // A day later she may ask again.
    const later = await dm.nudgeApprovers(pool, {}, { user: ada, sessionId: session.id, deps: { notifications, now: new Date(now.getTime() + dm.NUDGE_EVERY_MS + 1000) } });
    assert.equal(later.ok, true, JSON.stringify(later));
    assert.equal(later.count, 2);
  });

  await t.test('the bot comes back once after a day, with Nudge and the public thread', async () => {
    assert.equal(await dm.sweepWaitingVotes(pool, { bot }), 0, 'her Yes is minutes old: nothing yet');
    await pool.query(`UPDATE pr_votes SET created_at = NOW() - INTERVAL '25 hours' WHERE session_id = $1 AND user_id = $2`, [session.id, ada.id]);
    assert.equal(await dm.sweepWaitingVotes(pool, { bot }), 1);
    const rows = await inThread(home);
    const waiting = rows[rows.length - 1];
    assert.match(waiting.content, /Still waiting on (ben_home and cy_home|cy_home and ben_home)\. Want me to nudge them\?$/);
    assert.deepEqual([waiting.meta.kind, waiting.meta.status, waiting.meta.mirrors], ['confirm', 'open', false]);
    assert.deepEqual(waiting.meta.actions, [
      { id: 'nudge', label: 'Nudge them', style: 'primary', type: 'nudge', sessionId: session.id },
      { id: 'open', label: 'Open public thread', style: 'secondary', type: 'open', target: '#app/garden-home/dev/issues/41' },
    ]);
    assert.equal(await dm.sweepWaitingVotes(pool, { bot }), 0, 'once per version');
    assert.equal((await inThread(home)).length, rows.length);
  });

  await t.test('a vote against is said to the requester in the thread, once, and never to the voter', async () => {
    const before = (await inThread(home)).length;
    const sent = await dm.noteVoteAgainst(pool, { sessionId: session.id, voter: ben, reason: 'It reminds me at night.', revising: true, deps: { bot } });
    assert.ok(sent?.messageId);
    const rows = await inThread(home);
    const line = rows.find((r) => Number(r.id) === Number(sent.messageId));
    assert.match(line.content, /@ben_home voted against it: "It reminds me at night\."\n\nI'm reading what they wrote now\./);
    assert.deepEqual([line.meta.kind, line.meta.status, line.meta.mirrors], ['confirm', 'open', false]);
    assert.deepEqual(line.meta.actions, [
      { id: 'open', label: 'Open public thread', style: 'primary', type: 'open', target: '#app/garden-home/dev/issues/41' },
    ]);
    // The same vote again says nothing more.
    const again = await dm.noteVoteAgainst(pool, { sessionId: session.id, voter: ben, reason: 'It reminds me at night.', revising: true, deps: { bot } });
    assert.equal(again.messageId, sent.messageId);
    assert.equal((await inThread(home)).length, before + 1);
    // Nothing changes by itself: the line says so, and offers what a tap can do.
    const cys = await dm.noteVoteAgainst(pool, { sessionId: session.id, voter: cy, reason: null, revising: false, deps: { bot } });
    const plain = (await inThread(home)).find((r) => Number(r.id) === Number(cys.messageId));
    assert.match(plain.content, /@cy_home voted against it\.\n\nTheir vote counts against it, and nothing else changes by itself\./);
    assert.deepEqual(plain.meta.actions.map((a) => [a.id, a.type]), [['open', 'open'], ['change', 'reply']]);
    // Her own No is not told to her.
    assert.equal(await dm.noteVoteAgainst(pool, { sessionId: session.id, voter: ada, reason: 'Changed my mind', deps: { bot } }), null);
    // These lines only tell her something: the ready card above them is
    // still the thread's newest card, and "approve" is still its button.
    assert.deepEqual([line.meta.inform, plain.meta.inform], [true, true]);
    const typed = await say(ada, ada, 'yes, approve', home);
    const cast = [];
    const out = await dm.approveByWords(pool, {}, {
      bot, user: { id: ada.id, username: ada.username }, conversationId: await chatOf(ada), message: { id: typed, content: 'yes, approve' },
      deps: { castVote: async (args) => { cast.push(args.sessionId); return { status: 200, body: { ok: true, unchanged: true } }; } },
    });
    assert.deepEqual([out.handled, cast], [true, [session.id]]);
    // Once Ben's No is in, it no longer waits on him: he has answered, and
    // approval says somebody voted against it (the head's "Your turn").
    await pool.query(`INSERT INTO pr_votes (session_id, user_id, vote, approval_epoch) VALUES ($1, $2, 'no', $3)`, [session.id, ben.id, epoch]);
    const read = await dm.readyApproval(pool, session.id, ada.id);
    assert.deepEqual([read.approval.waitingOn, read.approval.against], [['cy_home'], true]);
    await pool.query('DELETE FROM pr_votes WHERE session_id = $1 AND user_id = $2', [session.id, ben.id]);
  });

  await t.test('nothing left to nudge once it has its approvals; how it ended is said in the thread', async () => {
    await pool.query(`INSERT INTO pr_votes (session_id, user_id, vote, approval_epoch) VALUES ($1, $2, 'yes', $3)`, [session.id, ben.id, epoch]);
    const done = await dm.nudgeApprovers(pool, {}, {
      user: ada, sessionId: session.id, deps: { notifications, now: new Date(Date.now() + 3 * dm.NUDGE_EVERY_MS) },
    });
    assert.deepEqual([done.ok, done.status, done.code], [false, 409, 'nothing_to_nudge']);

    const before = (await inThread(home)).length;
    assert.equal(await dm.finishRequestThreads(pool, { app, issueNumber: 41, how: 'closed', deps: { bot } }), 1);
    const rows = await inThread(home);
    assert.equal(rows.length, before + 1);
    assert.equal(rows[rows.length - 1].content, '#41 was closed without going in. This thread is done; reply here to pick it up again.');
    const { rows: [row] } = await pool.query('SELECT state FROM private_threads WHERE root_message_id = $1', [home]);
    assert.equal(row.state, 'done');
    // Done, it is no home: later news stays on the request's page.
    assert.equal(await dm.threadHomeOf(pool, { appId: app.id, issueNumber: 41, userId: ada.id }), null);
    const quiet = await dm.relayIssuePost({
      pool, app, issueNumber: 41, kind: 'question', bot, key: 'k-after-done', dm: { question: 'One more thing?', answers: ['Yes', 'No'] },
    });
    assert.deepEqual([quiet.quiet, quiet.messageId], [true, null]);
  });

  await t.test('live is said in the thread, once, and the thread is done', async () => {
    await asked(45, ada, 'Compost log');
    const liveHome = await thread(ada, 'draft_request', { state: 'filed', filedAs: 45 });
    await postedFrom(ada, liveHome, 45);
    const { rows: [merged] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, branch_name, status, session_title, promoted_at, merged_at, linked_issues)
       VALUES ($1, $2, 'bot-garden-45', 'merged', 'Compost log', NOW(), NOW(), ARRAY[45]) RETURNING id`,
      [app.id, bot.id],
    );
    await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, proposal_session_id, build_ok)
       VALUES ($1, 45, 'live', 'ready', $2, TRUE)`,
      [app.id, merged.id],
    );
    const sent = await dm.noteProposalMerged(pool, { id: merged.id }, { deps: { bot } });
    assert.ok(sent?.messageId, 'the live line was sent');
    const rows = await inThread(liveHome);
    const live = rows.find((r) => Number(r.id) === Number(sent.messageId));
    assert.equal(live.meta.kind, 'merged');
    assert.match(live.content, /^\*\*Garden\*\*/, 'it names its request');
    assert.ok(live.meta.actions.some((a) => a.id === 'open_app'), 'with its Open button');
    // One message says it: the thread's "done" line is not said on top.
    assert.equal(rows.filter((r) => /This thread is done/.test(r.content)).length, 0);
    const { rows: [row] } = await pool.query('SELECT state FROM private_threads WHERE root_message_id = $1', [liveHome]);
    assert.equal(row.state, 'done');
    // A retry says nothing more: the thread is done, and no home.
    assert.equal(await dm.noteProposalMerged(pool, { id: merged.id }, { deps: { bot } }), null);
    assert.equal((await inThread(liveHome)).length, rows.length);
  });

  await t.test('a thread somebody else follows the request in hears nothing', async () => {
    // Dee opened a thread about Ada's request: its news is Ada's, not hers.
    await pool.query('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [app.community_id, dee.id]);
    await asked(60);
    const deesThread = await thread(dee, 'ask', { about: 60 });
    const sent = await dm.relayIssuePost({
      pool, app, issueNumber: 60, kind: 'question', bot, key: 'k-60', dm: { question: 'Which bed?', answers: ['North', 'South'] },
    });
    assert.deepEqual([sent.quiet, sent.messageId], [true, null]);
    assert.equal((await inThread(deesThread)).length, 0);
  });
});
