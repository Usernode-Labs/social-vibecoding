'use strict';

// #4239: a request about Homeroom itself, filed on a project's board, moved
// to Homeroom's own board by its requester's tap, against the full
// PostgreSQL schema. GitHub is a stub that records what it is asked to do.
// What is checked: the offer (from the chat model's offer_move_request, and
// from a triage's `platform` flag in the person DM), and what the tap does:
// the request filed on Homeroom's board with its original words and a
// footer, a link left on the original, and the original closed at once only
// when its author tapped and nobody else took part, else put to a vote.
// Beside it, the bot's other offers about where a request belongs: a vote on
// closing one a triage found already done (in the DM only as an offer sent
// before 5 Nov 2026, when its news left the DM: docs/plans/bot-one-model.md
// step 4), and "Did you mean ...?" before a request is filed on a project
// named inexactly (#4501).
//
// Run with: node --test tests/homeroom-bot-mayor-move-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const systemMessages = [];
const wsId = require.resolve('../src/services/ws');
require.cache[wsId] = {
  id: wsId, filename: wsId, loaded: true,
  exports: {
    pushConversationEvent(memberIds) { return memberIds.length; },
    pushToUser() { return 1; },
    pushNotificationToUser() { return 1; },
    pushSessionUpdate() {},
    async sendSystemMessage(_pool, appId, content, _type, _meta, thread) {
      systemMessages.push({ appId, content, thread });
      return { id: systemMessages.length };
    },
    pushIssueUpdate() {},
  },
};
const pushId = require.resolve('../src/services/mobile-push');
require.cache[pushId] = {
  id: pushId, filename: pushId, loaded: true,
  exports: { scheduleBadgeSync() { return false; } },
};
const githubId = require.resolve('../src/services/github');
const gh = { created: [], comments: [], closed: [], issues: new Map(), threads: new Map() };
const githubStub = {
  isEnabled: () => true,
  async getIssue(owner, repo, number) {
    const issue = gh.issues.get(`${repo}#${number}`);
    if (!issue) throw Object.assign(new Error('Not Found'), { status: 404 });
    return issue;
  },
  async fetchPublicIssue(_owner, _repo, number) { return { issue: { number, title: `Issue ${number}`, state: 'open' } }; },
  async fetchIssueComments(_owner, repo, number) { return { comments: gh.threads.get(`${repo}#${number}`) || [], truncated: false }; },
  async createIssue(owner, repo, { title, body }) {
    gh.created.push({ owner, repo, title, body });
    return { number: 900 + gh.created.length, title };
  },
  async createIssueComment(owner, repo, number, body) { gh.comments.push({ repo, number, body }); return { id: 1 }; },
  async closeIssue(owner, repo, number) { gh.closed.push({ repo, number }); return {}; },
  safeMention: (s) => s,
};
require.cache[githubId] = {
  id: githubId, filename: githubId, loaded: true,
  exports: new Proxy(githubStub, { get: (t, k) => (k in t ? t[k] : async () => null) }),
};

const conversations = require('../src/services/conversations');
const dm = require('../src/services/homeroom-bot-dm');
const mayor = require('../src/services/homeroom-bot-mayor');
const homeroomBot = require('../src/services/homeroom-bot');

const CONFIG = { openrouterApiBase: 'https://openrouter.test/api/v1', openrouterOrigin: 'https://test', openrouterDefaultCodexModel: 'z-ai/glm-5.3-flash' };

function scripted(steps) {
  let i = 0;
  return async () => {
    const step = steps[Math.min(i, steps.length - 1)];
    i += 1;
    const calls = step.map((c, n) => ({
      id: `call_${i}_${n}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1] || {}) },
    }));
    return {
      content: '', toolCalls: calls,
      assistantMessage: { role: 'assistant', content: null, tool_calls: calls },
      usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.0001 },
    };
  };
}

test('#4239: moving a request about Homeroom itself to Homeroom\'s own board', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `hrbot_move_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  // A request filed for the bot is owed a look by its bot-request instance
  // (its queue row the projection): the workflow runtime runs here, on this
  // database, its pipeline only (no timers, no work).
  const platform = require('../src/workflow/platform.ts');
  require('../src/db/pool').getPool = () => pool;
  t.after(async () => {
    await platform.stopWorkflow();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await platform.startWorkflow({ databaseUrl: String(url), dataEncryptionKey: 'synthetic-key', wfPoolMax: 4, wfSlots: 2 }, { loops: false });

  let seq = 0;
  async function user(prefix, { synthetic = false } = {}) {
    const { rows } = await pool.query(
      `INSERT INTO users (username, password, has_platform_access, is_synthetic)
       VALUES ($1, 'x', TRUE, $2) RETURNING id, username`,
      [synthetic ? prefix : `${prefix}_${++seq}`, synthetic],
    );
    return rows[0];
  }
  async function setting(key, value) {
    await pool.query(
      `INSERT INTO platform_settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value],
    );
  }
  async function project(slug, owner, { members = [], visibility = 'public', title = null } = {}) {
    const { rows: [inserted] } = await pool.query(
      `INSERT INTO apps (name, slug, status, created_by, repo_url, view_visibility, collab_visibility)
       VALUES ($1, $2, 'running', $3, $4, $5, 'public') RETURNING id`,
      [title || slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()), slug, owner.id,
        `https://github.com/usernode-bot/${slug}`, visibility],
    );
    const { rows: [app] } = await pool.query('SELECT * FROM apps WHERE id = $1', [inserted.id]);
    for (const member of [owner, ...members]) {
      await pool.query(
        'INSERT INTO community_members (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [app.community_id, member.id],
      );
    }
    return app;
  }

  const bot = await user('homeroom_bot', { synthetic: true });
  const ada = await user('ada');
  const sam = await user('sam');
  const homeroom = await project('usernode-2d5619', sam, { members: [ada], title: 'Homeroom' });
  const ears = await project('ear-trainer', ada, { members: [sam] });
  // #6771: a public project the requester can see but has not joined.
  const bread = await project('bread-bot', sam, { title: 'Bread Bot' });
  await setting('homeroom_bot_mode', 'shadow');
  const settings = await homeroomBot.readSettings(pool);
  const opened = await conversations.ensureAdmittedDirect(pool, bot.id, ada.id);
  const workflow = { async fileProposal() {} };

  // A request Ada filed on Ear Trainer, about Homeroom's header.
  async function request(n, { by = ada, title = `Header ${n}`, body = 'The header frame covers the app.' } = {}) {
    gh.issues.set(`ear-trainer#${n}`, { number: n, state: 'open', title, body, user: { login: 'usernode-bot' } });
    await pool.query(
      `INSERT INTO issues (app_id, github_issue_number, title, description, kind, payload, created_by)
       VALUES ($1, $2, $3, $4, 'general', '{}', $5)`,
      [ears.id, n, title, body, by.id],
    );
    await pool.query(
      `INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id, issue_title) VALUES ($1, $2, $3, $4)
       ON CONFLICT (app_id, issue_number) DO NOTHING`,
      [ears.id, n, ada.id, title],
    );
  }
  async function turn(text, steps, more = {}) {
    const { message } = await conversations.sendMessage(pool, ada, opened.conversationId, { content: text });
    return mayor.runDmTurn(pool, CONFIG, {
      bot, user: ada, settings, conversationId: opened.conversationId, message,
      deps: {
        chat: scripted(steps), apiKey: 'sk-test', sleep: async () => {}, schedule: () => {},
        openMcp: async () => { throw new Error('no grant'); }, domain: 'app.test', ...more,
      },
    });
  }
  async function read(sent) {
    return conversations.getMessage(pool, ada, opened.conversationId, sent.messageId);
  }
  const actionOf = async (messageId) => (await pool.query(
    'SELECT * FROM bot_cards WHERE message_id = $1', [messageId],
  )).rows[0];
  const tap = (action, choice, who = ada) => mayor.decideOfferTap(pool, CONFIG, {
    user: who, actionId: action.id, choice, deps: { bot, workflow, domain: 'app.test', replies },
  });
  // A tap is decided in the person's DM machine and done by its work
  // (mayor.actOnTap): here, at once, keyed as the machine keys it.
  const replies = {
    async tapDmAction(a) {
      await mayor.actOnTap(pool, CONFIG, { ...a, key: `action:${a.actionId}`, deps: { bot, workflow, domain: 'app.test' } });
      return { ok: true };
    },
  };

  // Review round 3 (#5399): under a tap's claim, a read of the request that
  // fails for a moment is thrown to the act's work; anywhere else it is
  // the gate's "cannot be read right now", as before.
  await t.test('a move\'s request read that fails for a moment is the tap\'s work\'s to retry', async () => {
    const move = require('../src/services/homeroom-bot-move');
    const real = githubStub.getIssue;
    githubStub.getIssue = async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };
    try {
      await assert.rejects(move.moveGate(pool, { app: ears, issueNumber: 3, user: ada, deps: { actKey: 'action:1' } }), /ECONNRESET/);
      assert.equal((await move.moveGate(pool, { app: ears, issueNumber: 3, user: ada })).code, 'unreadable');
    } finally {
      githubStub.getIssue = real;
    }
  });

  await t.test('the chat model offers it; Move it to Homeroom by its untouched author files it there and closes the original', async () => {
    await request(6, { title: 'Header covers the app' });
    const offered = await turn('the header covers my app, can you move this to homeroom?', [
      [['offer_move_request', { project: 'ear-trainer', number: 6, reason: 'The header is drawn by Homeroom' }]],
      [['reply', { text: 'Want me to move it?' }]],
    ]);
    const meta = (await read(offered)).metadata.homeroomBot;
    assert.deepEqual(meta.actions.map((a) => a.label), ['Move it to Homeroom', 'Keep it here']);
    assert.equal(meta.question, 'Move this request from Ear trainer to Homeroom\'s own board?');
    const action = await actionOf(offered.messageId);
    assert.deepEqual([action.kind, action.source_issue_number, action.app_id, action.title],
      ['move_request', 6, ears.id, 'Header covers the app']);
    assert.equal(meta.actionId, Number(action.id));
    assert.equal(gh.created.length, 0, 'nothing moves before the tap');

    assert.deepEqual(await tap(action, 'yes'), { ok: true, choice: 'yes', label: 'Move it to Homeroom' });
    assert.equal(gh.created.length, 1);
    const filed = gh.created[0];
    assert.equal(filed.repo, 'usernode-2d5619', 'on Homeroom\'s own repository');
    assert.equal(filed.title, 'Header covers the app');
    assert.match(filed.body, /^The header frame covers the app\.\n\n---\nMoved from Ear trainer #6 \(https:\/\/app\.test\/#app\/ear-trainer\/dev\/issues\/6\), first asked by @ada_\d+\.$/);
    const { rows: [twin] } = await pool.query(
      'SELECT created_by FROM issues WHERE app_id = $1 AND github_issue_number = $2', [homeroom.id, 901],
    );
    assert.equal(twin.created_by, ada.id, 'credited to its author');
    const { rows: [asker] } = await pool.query(
      'SELECT user_id FROM homeroom_bot_requesters WHERE app_id = $1 AND issue_number = 901', [homeroom.id],
    );
    assert.equal(asker.user_id, ada.id, 'and its news reaches her');
    assert.deepEqual(gh.comments.map((c) => [c.repo, c.number]), [['ear-trainer', 6]]);
    assert.match(gh.comments[0].body, /^Moved to Homeroom's own board as request #901: https:\/\/app\.test\/#app\/usernode-2d5619\/dev\/issues\/901/);
    assert.deepEqual(gh.closed, [{ repo: 'ear-trainer', number: 6 }], 'nobody else is in it, so it closes at once');
    const { rows: [original] } = await pool.query(
      'SELECT status FROM issues WHERE app_id = $1 AND github_issue_number = 6', [ears.id],
    );
    assert.equal(original.status, 'closed');
    const { rows: votes } = await pool.query('SELECT id FROM issues WHERE kind = \'close_issue\'');
    assert.equal(votes.length, 0, 'no vote needed');
    const decided = await pool.query('SELECT status, issue_number FROM bot_cards WHERE id = $1', [action.id]);
    assert.deepEqual(decided.rows[0], { status: 'done', issue_number: 901 });
    // 18 Nov 2026: one card per action. The card says what came of it, in
    // place, and no message under it says it again.
    const { rows: [last] } = await pool.query(
      'SELECT id FROM conversation_messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT 1', [opened.conversationId],
    );
    assert.equal(Number(last.id), Number(offered.messageId), 'nothing said under the card');
    const outcome = (await read(offered)).metadata.homeroomBot.outcome;
    assert.deepEqual([outcome.state, outcome.kind, outcome.issueNumber], ['done', 'filed', 901]);
    assert.match(outcome.text, /^\*\*Homeroom\*\* · request #901: Header covers the app\n\nMoved\. It's on Homeroom's own board now, with a link to it left on the original\. I closed the original on Ear trainer, since nobody else had joined in on it\.$/);
    assert.equal((await tap(action, 'yes')).status, 409, 'decided once');
    assert.equal(gh.created.length, 1);
  });

  await t.test('somebody else took part: the original is put to its group\'s vote, never closed', async () => {
    await request(7);
    // Sam wrote in its discussion.
    await pool.query(
      `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref)
       VALUES ($1, $2, 'Same here', 'message', 'issue', 7)`,
      [ears.id, sam.id],
    );
    const offered = await turn('move #7 too', [
      [['offer_move_request', { project: 'ear-trainer', number: 7, reason: 'Homeroom header' }]],
      [['reply', { text: 'Tap below.' }]],
    ]);
    const closedBefore = gh.closed.length;
    assert.equal((await tap(await actionOf(offered.messageId), 'yes')).ok, true);
    assert.equal(gh.closed.length, closedBefore, 'not closed');
    const { rows: [vote] } = await pool.query(
      `SELECT title, payload, created_by, status FROM issues WHERE app_id = $1 AND kind = 'close_issue'`, [ears.id],
    );
    assert.equal(vote.status, 'open');
    assert.equal(vote.created_by, ada.id);
    assert.equal(vote.payload.issueNumber, 7);
    assert.match(vote.payload.reason, /^Moved to Homeroom's own board as request #902 \(https:\/\/app\.test\/#app\/usernode-2d5619\/dev\/issues\/902\): it is about the Homeroom platform itself, not Ear trainer\.$/);
    assert.ok(systemMessages.some((m) => m.thread?.type === 'issue' && m.thread.ref === 7 && /proposed closing request #7/.test(m.content)));
    const outcome = (await read(offered)).metadata.homeroomBot.outcome;
    assert.match(outcome.text, /The original on Ear trainer stays open until its group votes on closing it, because others wrote in its discussion\.$/);
  });

  await t.test('each kind of involvement, and a comment on GitHub, sends it to a vote', async () => {
    const move = require('../src/services/homeroom-bot-move');
    const repo = { owner: 'usernode-bot', repo: 'ear-trainer' };
    await request(8);
    const involved = () => move.othersInvolved(pool, { app: ears, repo, issueNumber: 8, authorId: ada.id, bot });
    assert.deepEqual(await involved(), [], 'untouched');
    // Its author's own claim, and the bot's own comment, are nobody else.
    await pool.query('INSERT INTO issue_claims (app_id, github_issue_number, user_id) VALUES ($1, 8, $2)', [ears.id, ada.id]);
    await pool.query(
      `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref) VALUES ($1, $2, 'Hi', 'message', 'issue', 8)`,
      [ears.id, bot.id],
    );
    gh.threads.set('ear-trainer#8', [{ id: 55, author: 'usernode-bot', body: 'I left this for the group.' }]);
    assert.deepEqual(await involved(), []);
    await pool.query('INSERT INTO issue_claims (app_id, github_issue_number, user_id) VALUES ($1, 8, $2)', [ears.id, sam.id]);
    assert.deepEqual(await involved(), ['somebody else claimed it']);
    await pool.query('DELETE FROM issue_claims WHERE user_id = $1', [sam.id]);
    const { rows: [twin] } = await pool.query('SELECT id FROM issues WHERE app_id = $1 AND github_issue_number = 8', [ears.id]);
    await pool.query('INSERT INTO issue_votes (issue_id, user_id, vote) VALUES ($1, $2, \'up\')', [twin.id, sam.id]);
    assert.deepEqual(await involved(), ['others voted on it']);
    await pool.query('DELETE FROM issue_votes');
    await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, linked_issues) VALUES ($1, $2, 'active', ARRAY[8])`,
      [ears.id, sam.id],
    );
    assert.deepEqual(await involved(), ['a proposal is linked to it']);
    await pool.query('DELETE FROM chat_sessions WHERE app_id = $1', [ears.id]);
    // #5249: an open bounty pledged before kudos was parked still sends it to
    // a vote, and the reply names it without the word kudos.
    await pool.query(
      `INSERT INTO issue_bounties (app_id, github_issue_number, giver_user_id, week_start) VALUES ($1, 8, $2, CURRENT_DATE)`,
      [ears.id, sam.id],
    );
    const withBounty = await involved();
    assert.deepEqual(withBounty, ['others are involved in it']);
    assert.ok(!withBounty.some((r) => /kudos/i.test(r)), 'no kudos in the reply');
    await pool.query('DELETE FROM issue_bounties WHERE app_id = $1', [ears.id]);
    gh.threads.set('ear-trainer#8', [{ id: 56, author: 'someone-else', body: 'Me too' }]);
    assert.deepEqual(await involved(), ['others commented on it']);
    gh.threads.delete('ear-trainer#8');
  });

  await t.test('a requester who did not file it moves it, and the original goes to a vote', async () => {
    await request(9, { by: sam });
    const offered = await turn('move #9', [
      [['offer_move_request', { project: 'ear-trainer', number: 9, reason: 'Homeroom header' }]],
      [['reply', { text: 'Tap below.' }]],
    ]);
    const closedBefore = gh.closed.length;
    assert.equal((await tap(await actionOf(offered.messageId), 'yes')).ok, true);
    assert.equal(gh.closed.length, closedBefore, 'never closed for somebody else');
    assert.match(gh.created.at(-1).body, /first asked by @sam_\d+\.$/, 'and credited to who first asked');
    const { rows } = await pool.query(
      `SELECT 1 FROM issues WHERE app_id = $1 AND kind = 'close_issue' AND (payload->>'issueNumber')::int = 9`, [ears.id],
    );
    assert.equal(rows.length, 1);
  });

  await t.test('Keep it here moves nothing; what cannot be moved is not offered', async () => {
    await request(10);
    const offered = await turn('move #10', [
      [['offer_move_request', { project: 'ear-trainer', number: 10, reason: 'Homeroom header' }]],
      [['reply', { text: 'Tap below.' }]],
    ]);
    const before = gh.created.length;
    assert.deepEqual(await tap(await actionOf(offered.messageId), 'no'), { ok: true, choice: 'no', label: 'Keep it here' });
    assert.equal(gh.created.length, before);
    assert.equal((await actionOf(offered.messageId)).status, 'declined');

    const move = require('../src/services/homeroom-bot-move');
    // Somebody else's request, one on Homeroom's own board, and a closed one.
    await request(11, { by: sam });
    await pool.query('DELETE FROM homeroom_bot_requesters WHERE app_id = $1 AND issue_number = 11', [ears.id]);
    const stranger = await user('cy');
    assert.equal((await move.moveGate(pool, { app: ears, issueNumber: 11, user: stranger })).code, 'not_theirs');
    // The project's creator may move it (HOMESTEAD #33 and #35 waited on a
    // requester who never tapped), and so may one of its admins.
    assert.equal((await move.moveGate(pool, { app: ears, issueNumber: 11, user: ada })).ok, true, 'its creator');
    await pool.query('INSERT INTO app_admins (app_id, user_id) VALUES ($1, $2)', [ears.id, stranger.id]);
    require('../src/services/app-admins').invalidateAppAdmins(ears.id);
    assert.equal((await move.moveGate(pool, { app: ears, issueNumber: 11, user: stranger })).ok, true, 'an admin');
    assert.equal((await move.moveGate(pool, { app: homeroom, issueNumber: 1, user: ada })).code, 'already_there');
    await request(12);
    gh.issues.get('ear-trainer#12').state = 'closed';
    assert.equal((await move.moveGate(pool, { app: ears, issueNumber: 12, user: ada })).code, 'closed');
    const refused = await turn('move #12', [
      [['offer_move_request', { project: 'ear-trainer', number: 12, reason: 'x' }]],
      [['reply', { text: 'I can\'t move that one.' }]],
    ]);
    assert.equal((await read(refused)).metadata.homeroomBot.kind, 'chat', 'no offer under it');
  });

  // 5 Nov 2026 (docs/plans/bot-one-model.md, step 4): the request's news is
  // no longer sent to her chat with the bot, where the move was offered. The
  // bot's note in the request's thread carries it instead (homeroom-bot.js:
  // a platform note's thread offer is `move_request` for its requester), and
  // a tap there moves it as the DM's did (homeroom-bot-move.js
  // moveRequest).
  await t.test('a triage that says it is about Homeroom offers the move under its note in the request\'s thread', async () => {
    await request(13, { title: 'Invite message wording' });
    await pool.query(
      `INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict, reason, about_platform)
       VALUES ($1, 13, 'live', 'person', $2, TRUE)`,
      [ears.id, 'The invite message is Homeroom\'s'],
    );
    const told = await dm.relayIssuePost({
      pool, app: ears, issueNumber: 13, kind: 'person', postId: 501, bot,
      dm: { reason: 'The invite message is written by Homeroom.', platform: true },
    });
    assert.deepEqual([told.quiet, told.messageId], [true, null], 'nothing in her chat with the bot');
    const { rows: dmOffers } = await pool.query(
      `SELECT 1 FROM bot_cards WHERE kind = 'move_request' AND source_issue_number = 13`,
    );
    assert.equal(dmOffers.length, 0);

    const voice = require('../src/services/homeroom-bot-voice');
    // The note and its card, written together, as ws.sendBotMessage writes
    // them (step 3; the socket module is stood in for here).
    const cards = require('../src/services/bot-cards');
    const { note, offer } = await cards.inTransaction(pool, async (db) => {
      const made = await cards.insertCard(db, { place: 'thread', appId: ears.id, kind: 'move_request', forUserId: ada.id, args: { issueNumber: 13 } });
      const { rows: [row] } = await db.query(
        `INSERT INTO chat_messages (app_id, user_id, content, thread_type, thread_ref, metadata)
         VALUES ($1, $2, $3, 'issue', 13, $4) RETURNING id, metadata`,
        [ears.id, bot.id, 'This is about Homeroom itself rather than Ear trainer.', JSON.stringify(cards.withThreadCard({}, made))],
      );
      await db.query('UPDATE bot_cards SET chat_message_id = $2 WHERE id = $1', [made.id, row.id]);
      return { note: row, offer: { id: Number(made.id) } };
    });
    assert.deepEqual(note.metadata.homeroomBot.actions.map((a) => a.label), ['Move it to Homeroom', 'Keep it here']);
    const before = gh.created.length;
    const said = [];
    const sock = {
      async sendBotMessage(_pool, _appId, msg) { said.push(msg); return { id: 9000 + said.length }; },
      async sendSystemMessage() { return { id: 9500 }; }, broadcast() {},
    };
    const out = await voice.actOnOffer(pool, CONFIG, {
      offerId: offer.id, userId: ada.id, choice: 'yes', key: `move-13-${offer.id}`, deps: { bot, workflow, domain: 'app.test', ws: sock },
    });
    assert.equal(out.decision, 'done', JSON.stringify(out));
    assert.equal(gh.created.length, before + 1, 'filed once');
    assert.equal(gh.created.at(-1).repo, 'usernode-2d5619', 'on Homeroom\'s own repository');
    assert.equal(gh.created.at(-1).title, 'Invite message wording');
    const { rows: [decided] } = await pool.query('SELECT status, result FROM bot_cards WHERE id = $1', [offer.id]);
    assert.equal(decided.status, 'done');
    assert.equal(Number(decided.result.issueNumber), 900 + gh.created.length);
    assert.match(said.at(-1).content, /^Moved to Homeroom's own board as request \[#\d+\]\(.+\), with a link to it left here\. /,
      'said where she tapped');
    assert.equal((await voice.actOnOffer(pool, CONFIG, {
      offerId: offer.id, userId: ada.id, choice: 'yes', key: 'move-13-again', deps: { bot, workflow, domain: 'app.test', ws: sock },
    })).decision, 'already', 'decided once');

    // The chat model sees why it was left.
    const detail = await mayor.requestDetail(pool, { user: ada, project: 'ear-trainer', number: 13, settings });
    assert.equal(detail.recentLooks[0].aboutHomeroom, true);
  });

  await t.test('#6771: a request about Bread Bot moves there, with its discussion, joining first and closing the original', async () => {
    await request(15, { title: 'Bread timer skips the second rise', body: 'In Bread Bot the timer jumps straight to baking.' });
    // Sam wrote in its discussion; the bot's own line went there too.
    await pool.query(
      `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref)
       VALUES ($1, $2, 'Same here, it skips the rise', 'message', 'issue', 15)`,
      [ears.id, sam.id],
    );
    await pool.query(
      `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref)
       VALUES ($1, $2, 'I think this is about Bread Bot.', 'message', 'issue', 15)`,
      [ears.id, bot.id],
    );
    // Offered to the same project it is on: refused.
    const same = await turn('move #15 to ear trainer', [
      [['offer_move_request', { project: 'ear-trainer', number: 15, reason: 'x', to: 'ear-trainer' }]],
      [['reply', { text: 'It is already there.' }]],
    ]);
    assert.equal((await read(same)).metadata.homeroomBot.kind, 'chat', 'no offer to the same board');

    const offered = await turn('this is about bread bot, move it there', [
      [['offer_move_request', { project: 'ear-trainer', number: 15, reason: 'The timer is Bread Bot\'s', to: 'Bread Bot' }]],
      [['reply', { text: 'Tap below to move it.' }]],
    ]);
    const meta = (await read(offered)).metadata.homeroomBot;
    assert.deepEqual(meta.actions.map((a) => a.label), ['Join Bread Bot and move it', 'Keep it here']);
    assert.equal(meta.question, 'Move this request from Ear trainer to Bread Bot?');
    const action = await actionOf(offered.messageId);
    assert.equal(Number(action.target_app_id), Number(bread.id));

    const before = gh.created.length;
    assert.equal((await tap(action, 'yes')).ok, true);
    assert.equal(gh.created.length, before + 1);
    const filed = gh.created.at(-1);
    assert.equal(filed.repo, 'bread-bot', 'on the project it is really about');
    assert.equal(filed.title, 'Bread timer skips the second rise');
    assert.match(filed.body, /In Bread Bot the timer jumps straight to baking\./);
    assert.match(filed.body, /Discussion on the original:\n\n@sam_\d+: Same here, it skips the rise/);
    assert.doesNotMatch(filed.body, /I think this is about Bread Bot\./, 'the bot\'s own lines are left out');
    // The requester joined the target before filing there.
    const { rows: [joined] } = await pool.query(
      'SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2', [bread.community_id, ada.id],
    );
    assert.ok(joined, 'joined Bread Bot first');
    // The original links to it and goes to a vote, naming the target.
    assert.match(gh.comments.at(-1).body, /^Moved to Bread Bot's board as request #\d+:/);
    const { rows: [vote] } = await pool.query(
      `SELECT payload FROM issues WHERE app_id = $1 AND kind = 'close_issue' AND (payload->>'issueNumber')::int = 15`, [ears.id],
    );
    assert.match(vote.payload.reason, /^Moved to Bread Bot's board as request #\d+ \(.+\): it is about Bread Bot, not Ear trainer\.$/);
    const { rows: [decided] } = await pool.query('SELECT status, issue_number FROM bot_cards WHERE id = $1', [action.id]);
    assert.equal(decided.status, 'done');
    assert.ok(Number(decided.issue_number) > 0);
  });

  await t.test('#4501: a project named inexactly is asked about on the card; its exact name files as before', async () => {
    // Where the bot does not build, the card is the File it card, and a
    // guessed project is asked about on it, as before.
    const notBuilt = { liveSvc: { isLiveFor: () => false } };
    const guessed = await read(await turn('file this on ear trainr: show interval names', [
      [['offer_request', { project: 'ear-trainer', named: 'Ear Trainr', title: 'Show interval names', details: 'Name each interval.', doneWhen: ['It does what was asked.'] }]],
      [['reply', { text: 'Here is what I would file.' }]],
    ], notBuilt));
    const meta = guessed.metadata.homeroomBot;
    assert.equal(meta.question, 'Did you mean Ear trainer?');
    assert.deepEqual(meta.actions.map((a) => [a.id, a.label, a.type]), [
      ['yes', 'Yes, file it', 'server'], ['other', 'No, another app', 'prompt'], ['open_app', 'Open Ear trainer', 'open'],
    ]);
    assert.equal(meta.actions[2].target, '#app/ear-trainer/app');
    assert.match(guessed.content, /\*\*Ear trainer\*\* · new request: Show interval names/, 'the card still names the request');

    const exact = await read(await turn('file this on ear trainer: show chord names', [
      [['offer_request', { project: 'ear-trainer', named: 'ear-trainer', title: 'Show chord names', details: 'Name each chord.', doneWhen: ['It does what was asked.'] }]],
      [['reply', { text: 'Here is what I would file.' }]],
    ], notBuilt));
    assert.equal(exact.metadata.homeroomBot.question, 'File this as a request on Ear trainer?');
    assert.deepEqual(exact.metadata.homeroomBot.actions.map((a) => a.label), ['File it', 'Not now']);

    // 4 Dec 2026 (one thread, every step): where it builds, the card is its
    // plan card. A guessed project is marked on it (`planOffer.guess`), and
    // the card's own Wrong project button is how they say it is another.
    const planGuess = (await read(await turn('file this on ear trainr: show scale names', [
      [['offer_request', { project: 'ear-trainer', named: 'Ear Trainr', title: 'Show scale names', details: 'Name each scale.', doneWhen: ['It does what was asked.'] }]],
      [['reply', { text: 'Here is what I would build.' }]],
    ]))).metadata.homeroomBot;
    assert.equal(planGuess.question, 'Build this on Ear trainer?');
    assert.equal(planGuess.planOffer.guess, true);
    assert.deepEqual(planGuess.actions.map((a) => [a.id, a.label, a.type]), [['yes', 'Build it', 'server'], ['post', 'Just post it', 'server']]);
    const planExact = (await read(await turn('file this on ear trainer: show mode names', [
      [['offer_request', { project: 'ear-trainer', named: 'ear-trainer', title: 'Show mode names', details: 'Name each mode.', doneWhen: ['It does what was asked.'] }]],
      [['reply', { text: 'Here is what I would build.' }]],
    ]))).metadata.homeroomBot;
    assert.equal(planExact.question, 'Build this on Ear trainer?');
    assert.equal(planExact.planOffer.guess, undefined, 'named exactly: no guess');

    // Yes files it, as File it does.
    const action = await actionOf(guessed.id);
    const went = await tap(action, 'yes');
    assert.equal(went.ok, true);
    assert.ok(gh.created.some((c) => c.repo === 'ear-trainer' && c.title === 'Show interval names'));
  });

  await t.test('a triage that finds a request already done says nothing in the DM; a close offer sent there before still opens the vote', async () => {
    await request(14, { title: 'Show my votes' });
    const post = (postId, kind = 'person') => dm.relayIssuePost({
      pool, app: ears, issueNumber: 14, kind, postId, bot,
      dm: { reason: 'It is there already: open Profile, then Your votes.', done: true },
    });
    const offers = async () => (await pool.query(
      `SELECT * FROM bot_cards WHERE kind = 'close_request' AND source_issue_number = 14`,
    )).rows;
    // 5 Nov 2026 (docs/plans/bot-one-model.md, step 4): a request's news is
    // not relayed to its requester's DM. The "already works" note and its
    // Propose to close are the request thread's (homeroom-bot.js doneCloseOffer).
    const quiet = await post(601);
    assert.deepEqual([quiet.conversationId, quiet.messageId, quiet.quiet, quiet.userId], [null, null, true, ada.id]);
    await post(602, 'empty');
    assert.equal((await offers()).length, 0, 'no offer folded into a DM message');

    // An offer folded into a verdict sent before the change, as foldOffer
    // left it: its message in the DM and its row, tied together.
    const offerMeta = {
      kind: 'person', appSlug: ears.slug, appName: ears.name, issueNumber: 14, status: 'open',
      actions: [{ id: 'yes', label: 'Propose to close', style: 'primary', type: 'server' },
        { id: 'missing', label: 'Tell me what\'s missing', style: 'secondary', type: 'reply' }],
    };
    const { rows: [action] } = await pool.query(
      `INSERT INTO bot_cards (user_id, app_id, kind, title, details, source_issue_number)
       VALUES ($1, $2, 'close_request', 'Show my votes', $3, 14) RETURNING id`,
      [ada.id, ears.id, 'It is there already: open Profile, then Your votes.'],
    );
    const { rows: [told] } = await pool.query(
      `INSERT INTO conversation_messages (conversation_id, sender_id, content, metadata)
       VALUES ($1, $2, $3, jsonb_build_object('homeroomBot', $4::jsonb)) RETURNING id`,
      [opened.conversationId, bot.id, 'This looks done already: It is there already: open Profile, then Your votes.',
        JSON.stringify({ ...offerMeta, actionId: Number(action.id) })],
    );
    await pool.query(
      'UPDATE bot_cards SET message_id = $2, conversation_id = $3 WHERE id = $1',
      [action.id, told.id, opened.conversationId],
    );
    const [offer] = await offers();
    assert.equal(Number(offer.message_id), Number(told.id));

    const went = await tap(offer, 'yes');
    assert.equal(went.ok, true);
    const { rows: votes } = await pool.query(
      `SELECT created_by, payload FROM issues WHERE app_id = $1 AND kind = 'close_issue' AND (payload->>'issueNumber')::int = 14`,
      [ears.id],
    );
    assert.equal(votes.length, 1, 'the request\'s own close vote');
    assert.equal(Number(votes[0].created_by), Number(ada.id), 'proposed by them');
    const again = await tap(offer, 'yes');
    assert.notEqual(again.ok, true, 'decided once');
    assert.equal((await pool.query(
      `SELECT 1 FROM issues WHERE app_id = $1 AND kind = 'close_issue' AND (payload->>'issueNumber')::int = 14`, [ears.id],
    )).rows.length, 1, 'and opens no second vote');
    // (Not offering it again while a close vote is open was the DM fold's
    // rule; the thread's offer keeps it, homeroom-bot.js doneCloseOffer.)
  });
});
