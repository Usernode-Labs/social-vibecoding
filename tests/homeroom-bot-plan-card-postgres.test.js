'use strict';

// 4 Dec 2026 (one thread, every step): the plan card, against the full
// PostgreSQL schema. On a project the bot builds on, offer_request's card is
// "Here is what I would build": Build it files the request and starts it,
// Just post it files it and holds the bot off it until its person says so,
// Work on it in the editor first opens the thread's live draft and files
// nothing. Pinned here with what stands around it: the hold the bot's loop
// reads (workflow/rules/bot-loop.ts planHoldSql), the lines the thread's
// head is given at each step (private-thread-changes.js changesFor, through
// private-threads.js stateOf), the words that press a button, and the card a
// newer plan takes the place of. The model is a script, as in
// tests/homeroom-bot-mayor-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const { hash, writeSource } = require('../scripts/language-packs');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const wsId = require.resolve('../src/services/ws');
require.cache[wsId] = {
  id: wsId, filename: wsId, loaded: true,
  exports: {
    pushConversationEvent(memberIds) { return memberIds.length; },
    pushToUser() { return 1; },
    pushNotificationToUser() { return 1; },
    pushSessionUpdate() {},
    async handleMessage() { return { ok: true, message: { id: 1 } }; },
    async sendSystemMessage() { return { id: 1 }; },
    pushIssueUpdate() {},
  },
};
const pushId = require.resolve('../src/services/mobile-push');
require.cache[pushId] = {
  id: pushId, filename: pushId, loaded: true,
  exports: { scheduleBadgeSync() { return false; } },
};
const githubId = require.resolve('../src/services/github');
const created = [];
const githubStub = {
  isEnabled: () => true,
  async fetchPublicIssue(_owner, _repo, number) { return { issue: { number, title: `Issue ${number}`, state: 'open' } }; },
  async createIssue(owner, repo, { title, body }) {
    created.push({ owner, repo, title, body });
    return { number: 40 + created.length, title };
  },
  safeMention: (s) => s,
};
require.cache[githubId] = {
  id: githubId, filename: githubId, loaded: true,
  exports: new Proxy(githubStub, { get: (t, k) => (k in t ? t[k] : async () => null) }),
};

const conversations = require('../src/services/conversations');
const dm = require('../src/services/homeroom-bot-dm');
const mayor = require('../src/services/homeroom-bot-mayor');
const languageCache = require('../src/services/language-cache');
const homeroomBot = require('../src/services/homeroom-bot');
const privateThreads = require('../src/services/private-threads');
const threadChanges = require('../src/services/private-thread-changes');
const { planHoldSql } = require('../src/workflow/rules/bot-loop.ts');

const CONFIG = { openrouterApiBase: 'https://openrouter.test/api/v1', openrouterOrigin: 'https://test', openrouterDefaultCodexModel: 'z-ai/glm-5.3-flash' };
const ENGLISH_LABELS = {
  build: 'Build it', change: 'Change something', post: 'Just post it', editor: 'Work on it in the editor first',
  joinBuild: 'Join and build it', joinPost: 'Join and just post it', notNow: 'Not now',
};
const FIXTURE_LABELS = {
  build: 'Construire', change: 'Modifier', post: 'Publier', editor: 'Travailler dans l\'éditeur',
  joinBuild: 'Rejoindre et construire', joinPost: 'Rejoindre et publier', notNow: 'Pas maintenant',
};

/** A build's catalogs with an obviously fake offered language, xq. */
function fixtureSource(t, committed = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hrbot-plan-lang-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, data) => {
    const target = path.join(root, 'frontend/locales', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(data));
  };
  const says = (text) => ({ text, description: 'Fixture message.' });
  put('config.json', { sourceLanguage: 'en', minimumCoverage: 0, languages: { en: 'English', xq: 'Fixture' } });
  put('glossary.json', { doNotTranslate: [] });
  put('en/messages.json', Object.fromEntries(Object.entries(ENGLISH_LABELS).map(([key, text]) => [`planOffer.${key}`, says(text)])));
  const translated = {};
  for (const [key, text] of Object.entries(committed)) {
    translated[`planOffer.${key}`] = { text, source: hash(ENGLISH_LABELS[key]) };
  }
  if (Object.keys(translated).length) put('xq/messages.json', translated);
  return JSON.parse(fs.readFileSync(writeSource(root, path.join(root, 'out')), 'utf8'));
}

/** A scripted model: each call answers with the next step's tool calls. */
function scripted(steps, seen = []) {
  let i = 0;
  return async (request) => {
    seen.push({ ...request, messages: structuredClone(request.messages) });
    const step = steps[Math.min(i, steps.length - 1)];
    i += 1;
    const calls = (typeof step === 'function' ? step(request) : step).map((c, n) => ({
      id: `call_${i}_${n}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1] || {}) },
    }));
    return {
      content: '', toolCalls: calls,
      assistantMessage: { role: 'assistant', content: null, tool_calls: calls },
      usage: { inputTokens: 100, outputTokens: 10, costUsd: 0 },
    };
  };
}

function lastToolResult(request, name) {
  const msgs = request.messages;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role !== 'tool') continue;
    const call = msgs.slice(0, i).reverse().find((m) => m.tool_calls)?.tool_calls.find((c) => c.id === msgs[i].tool_call_id);
    if (!name || call?.function.name === name) return JSON.parse(msgs[i].content);
  }
  return null;
}

test('the plan card, from Here is what I would build to its request, against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `hrbot_plan_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 8 });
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

  const user = async (username, synthetic = false) => (await pool.query(
    `INSERT INTO users (username, password, has_platform_access, is_synthetic) VALUES ($1, 'x', TRUE, $2)
     RETURNING id, username, is_synthetic AS "isSynthetic", has_platform_access AS "hasPlatformAccess", is_admin AS "isAdmin"`,
    [username, synthetic],
  )).rows[0];
  const bot = await user('homeroom_bot', true);
  const ada = await user('ada');
  const ola = await user('ola');
  const { rows: [inserted] } = await pool.query(
    `INSERT INTO apps (name, slug, status, created_by, repo_url, view_visibility, collab_visibility)
     VALUES ('Note board', 'note-board', 'running', $1, 'https://github.com/usernode-bot/note-board', 'public', 'public')
     RETURNING id`,
    [ada.id],
  );
  const { rows: [notes] } = await pool.query('SELECT * FROM apps WHERE id = $1', [inserted.id]);
  await pool.query('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [notes.community_id, ada.id]);
  // The bot is on: it builds on every project that is not paused.
  await pool.query(
    `INSERT INTO platform_settings (key, value) VALUES ('homeroom_bot_mode', 'shadow')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const settings = await homeroomBot.readSettings(pool);

  const chatOf = async (person) => (await conversations.ensureAdmittedDirect(pool, bot.id, person.id)).conversationId;
  const say = async (person, content, extra = {}) => (await conversations.sendMessage(
    pool, person, await chatOf(person), { content, ...extra },
  )).message;
  /** One turn: their message (in `rootId`'s thread when given), answered by the script. */
  const turn = async (person, text, steps, { rootId = null, reply = null, deps = {}, seen = [] } = {}) => {
    const conversationId = await chatOf(person);
    const message = await say(person, text, { ...(rootId ? { thread_root_id: rootId } : {}), ...(reply ? { reply_to_id: reply } : {}) });
    const where = rootId ? await dm.threadDeps(pool, { userId: person.id, conversationId, message }) : {};
    const sent = await mayor.runDmTurn(pool, CONFIG, {
      bot, user: person, settings, conversationId, message,
      deps: { chat: scripted(steps, seen), apiKey: 'sk-test', openMcp: async () => null, seesImages: false, sleep: async () => {}, ...where, ...deps },
    });
    return { sent, message, seen };
  };
  const messageOf = async (messageId) => (await pool.query(
    'SELECT id, content, thread_root_id, metadata FROM conversation_messages WHERE id = $1', [messageId],
  )).rows[0];
  const metaOf = async (messageId) => (await messageOf(messageId)).metadata.homeroomBot;
  const cardOf = async (messageId) => (await pool.query('SELECT * FROM bot_cards WHERE message_id = $1', [messageId])).rows[0];
  // A tap is decided in the person's DM machine and done by its work
  // (mayor.actOnTap): here, at once, keyed as the machine keys it.
  const replies = {
    async tapDmAction(a) {
      await mayor.actOnTap(pool, CONFIG, { ...a, key: `action:${a.actionId}`, deps: { bot } });
      return { ok: true };
    },
  };
  const tap = (person, card, choice, deps = {}) => mayor.decideOfferTap(pool, CONFIG, {
    user: person, actionId: card.id, choice, deps: { bot, replies, ...deps },
  });
  const typed = async (person, text, rootId) => {
    const message = await say(person, text, rootId ? { thread_root_id: rootId } : {});
    return mayor.decideTyped(pool, CONFIG, { bot, user: person, settings, conversationId: await chatOf(person), message, deps: {} });
  };
  const changesOf = async (person, rootId, deps = {}) => (await privateThreads.stateOf(pool, { user: person, rootId, bot, deps })).changes;
  const held = async (number, person = ada) => (await pool.query(
    `SELECT ${planHoldSql('$1::int', '$2::int', '$3::int')} AS held`, [notes.id, number, person.id])).rows[0].held;
  const holdOf = async (number) => (await pool.query(
    'SELECT user_id, root_message_id, lifted_at, lifted_by FROM bot_request_holds WHERE app_id = $1 AND issue_number = $2', [notes.id, number])).rows[0] || null;
  const queued = async (number) => (await pool.query(
    'SELECT reason FROM homeroom_bot_queue WHERE app_id = $1 AND issue_number = $2', [notes.id, number])).rows;
  const offer = (title, more = {}) => [
    [['offer_request', { project: 'note-board', title, details: `${title}, as they asked.`, doneWhen: ['It does what was asked.'], ...more }]],
    [['reply', { text: 'Here is what I would build.' }]],
  ];

  let searchRoot = null;
  let searchCard = null;

  await t.test('the card: its question, its buttons, the plan\'s steps, and one line at the thread\'s head', async () => {
    const { sent } = await turn(ada, 'can note board have a search box?', offer('Add a search box', {
      plan: ['Add a search field above the notes', '  ', 'Filter the notes as she types', 'x'.repeat(400)],
    }));
    const message = await messageOf(sent.messageId);
    const meta = message.metadata.homeroomBot;
    assert.equal(meta.kind, 'confirm');
    assert.equal(meta.question, 'Build this on Note board?');
    assert.deepEqual(meta.answers, ['Build it', 'Just post it']);
    assert.deepEqual(meta.actions, [
      { id: 'yes', label: 'Build it', style: 'primary', type: 'server' },
      { id: 'post', label: 'Just post it', style: 'secondary', type: 'server' },
    ], 'what an older client draws');
    assert.equal(meta.status, 'open');
    assert.equal(meta.planOffer.title, 'Add a search box');
    assert.equal(meta.planOffer.editor, true, 'a member, in a thread of no other project: the editor is offered');
    assert.equal(meta.planOffer.join, undefined);
    assert.equal(meta.planOffer.steps.length, 3, 'empty lines dropped');
    assert.deepEqual(meta.planOffer.steps.slice(0, 2), ['Add a search field above the notes', 'Filter the notes as she types']);
    assert.ok(meta.planOffer.steps[2].length <= 160, 'a step is a short line');
    // The body keeps the line Messages reads the draft's heading from.
    assert.match(message.content, /^Here is what I would build\.\n\n\*\*Note board\*\* · new request: Add a search box\n/);
    searchCard = await cardOf(sent.messageId);
    assert.deepEqual([searchCard.kind, searchCard.status, searchCard.place], ['file_request', 'open', 'dm']);
    assert.deepEqual(searchCard.args, { plan: true, editor: true });
    assert.equal(mayor.planCard(searchCard), true);
    searchRoot = Number(message.thread_root_id);
    assert.ok(searchRoot, 'the plan is in a private thread of its own');

    // Nothing is public yet: one line, at the plan step, and it is her turn.
    assert.deepEqual(await changesOf(ada, searchRoot), [{
      key: `plan:${searchCard.id}`, kind: 'plan', title: 'Add a search box', app: { slug: 'note-board', name: 'Note board' },
      step: 'plan', turn: 'you', busy: false, actionId: Number(searchCard.id),
      startId: Number(searchCard.message_id), // #7529: its card in the thread is drawn at the plan
    }]);
    assert.deepEqual(await threadChanges.changesFor(pool, { user: ola, rootId: searchRoot }), [], 'never somebody else\'s');
    const quiet = await privateThreads.stateOf(pool, { user: ada, rootId: searchRoot, bot, changes: false });
    assert.equal(quiet.changes, undefined, 'a caller that only wants where the thread went');

    // The bot's own turn in the thread is told what is going in it.
    const told = await mayor.threadChangesNote(pool, { user: ada, rootId: searchRoot, message: { id: sent.messageId + 1 }, deps: {} });
    const words = typeof told === 'string' ? told : told?.content;
    assert.match(words, /^\[Homeroom: where this thread's changes stand right now\]/);
    assert.match(words, /- "Add a search box" on Note board \(a plan you showed, not answered yet\): at the plan step, waiting for them\./);
  });

  await t.test('the plan card\'s buttons follow the reply language, falling back to English', async () => {
    const { change, ...committed } = FIXTURE_LABELS;
    const source = fixtureSource(t, committed);
    // The one word not committed is in the translation cache, as the
    // translation step would have stored it.
    await pool.query(
      'INSERT INTO language_translations (language, namespace, key, source, text) VALUES ($1, $2, $3, $4, $5)',
      ['xq', 'messages', 'planOffer.change', hash(ENGLISH_LABELS.change), change],
    );
    languageCache.reset();
    const stub = t.mock.method(languageCache, 'readSource', () => source);
    t.after(() => { stub.mock.restore(); languageCache.reset(); });

    const ours = [];
    const localized = await turn(ada, 'un thème sombre pour les notes', offer('Thème sombre', { plan: ['Ajouter un champ'], language: 'xq' }), { seen: [] });
    const message = await messageOf(localized.sent.messageId);
    const meta = message.metadata.homeroomBot;
    assert.equal(meta.planOffer.language, 'xq');
    assert.deepEqual(meta.planOffer.labels, FIXTURE_LABELS, 'all seven words, the cached one laid over the committed ones');
    assert.deepEqual(meta.answers, ['Build it', 'Just post it'], 'the fallback answers stay English');
    assert.deepEqual(meta.actions, [
      { id: 'yes', label: 'Build it', style: 'primary', type: 'server' },
      { id: 'post', label: 'Just post it', style: 'secondary', type: 'server' },
    ]);
    const localizedCard = await cardOf(localized.sent.messageId);
    ours.push(localizedCard.id);
    assert.deepEqual(localizedCard.args, { plan: true, editor: true }, 'the stored card args are unchanged');
    const shown = lastToolResult(localized.seen.at(-1), 'offer_request').shown;
    assert.match(shown, /with Construire, Modifier and Publier, and Travailler dans l'éditeur\./, 'the tool result names the localized buttons');
    assert.match(shown, /Nothing is posted until they tap: Construire posts the request and starts the work, Publier posts it/);
    assert.match(shown, /name each button with the same words the card shows/);

    const regional = await turn(ada, 'encore un thème', offer('Thème sombre régional', { plan: ['Un champ'], language: 'xq-ZZ' }), { seen: [] });
    ours.push((await cardOf(regional.sent.messageId)).id);
    const regionalMeta = await metaOf(regional.sent.messageId);
    assert.equal(regionalMeta.planOffer.language, 'xq', 'a base tag uses the offered language');
    assert.deepEqual(regionalMeta.planOffer.labels, FIXTURE_LABELS);

    const unknown = await turn(ada, 'un thème inconnu', offer('Thème sombre inconnu', { plan: ['Un champ'], language: 'zz' }), { seen: [] });
    ours.push((await cardOf(unknown.sent.messageId)).id);
    const unknownMeta = await metaOf(unknown.sent.messageId);
    assert.equal(unknownMeta.planOffer.language, undefined, 'an unknown language is not stored');
    assert.deepEqual(unknownMeta.planOffer.labels, ENGLISH_LABELS, 'and its buttons stay English');

    const missing = await turn(ada, 'un thème sans langue', offer('Thème sombre sans langue', { plan: ['Un champ'] }), { seen: [] });
    ours.push((await cardOf(missing.sent.messageId)).id);
    const missingMeta = await metaOf(missing.sent.messageId);
    assert.equal(missingMeta.planOffer.language, undefined, 'no language is not stored');
    assert.deepEqual(missingMeta.planOffer.labels, ENGLISH_LABELS, 'all seven English words');
    await pool.query("UPDATE bot_cards SET status = 'declined' WHERE id = ANY($1::int[])", [ours]);
  });

  await t.test('Change something: a newer plan in the thread takes the older one\'s place', async () => {
    const { sent } = await turn(ada, 'make it search tags too', offer('Add a search box with tags', { replacesPlan: true }), { rootId: searchRoot });
    const next = await cardOf(sent.messageId);
    assert.notEqual(Number(next.id), Number(searchCard.id));
    assert.equal((await messageOf(sent.messageId)).thread_root_id, searchRoot, 'said in the same thread');
    const old = await pool.query('SELECT status, retired_reason FROM bot_cards WHERE id = $1', [searchCard.id]);
    assert.deepEqual(old.rows[0], { status: 'retired', retired_reason: 'superseded' });
    const oldMeta = await metaOf(searchCard.message_id);
    assert.deepEqual([oldMeta.status, oldMeta.replaced, oldMeta.retired], ['closed', true, 'superseded']);
    // Its buttons went, so no choice decides it any more.
    for (const choice of ['yes', 'post', 'editor']) {
      const late = await tap(ada, searchCard, choice);
      assert.equal(late.ok, false, `${choice} on a replaced plan`);
    }
    assert.equal(created.length, 0, 'and nothing was filed');
    assert.deepEqual((await changesOf(ada, searchRoot)).map((c) => [c.kind, c.title, c.actionId]),
      [['plan', 'Add a search box with tags', Number(next.id)]], 'one line: the plan that stands');
    assert.match(
      mayor.planHistoryLine({ card: { ...searchCard, status: 'retired', retired_reason: 'superseded', app_name: 'Note board' }, meta: oldMeta }),
      /^\[Homeroom: under this reply, you put your plan card for "Add a search box" on Note board\. A newer plan of yours took its place, so its buttons went\.\]$/,
    );
    searchCard = next;
  });

  let posted = null;

  await t.test('Just post it: the request is filed with its plan, and the bot is held off it', async () => {
    // A plan with steps, so the filed request carries them.
    const { sent } = await turn(ada, 'and list the steps', offer('Add a search box', {
      plan: ['Add a search field above the notes', 'Filter the notes as she types'], replacesPlan: true,
    }), { rootId: searchRoot });
    searchCard = await cardOf(sent.messageId);
    assert.deepEqual(await tap(ola, searchCard, 'post'), { ok: false, status: 404, error: 'No such choice', code: 'no_such_offer' }, 'only its person');
    assert.deepEqual(await tap(ada, searchCard, 'post'), { ok: true, choice: 'post', label: 'Just post it' });
    assert.equal(created.length, 1);
    posted = 40 + created.length;
    assert.equal(created[0].title, 'Add a search box');
    assert.match(created[0].body, /\*\*Done when\*\*\n- It does what was asked\.\n\n\*\*Plan\*\*\n1\. Add a search field above the notes\n2\. Filter the notes as she types\n/);

    const meta = await metaOf(searchCard.message_id);
    assert.deepEqual([meta.status, meta.answer, meta.chosen, meta.issueNumber], ['answered', 'Just post it', 'post', posted]);
    assert.equal(meta.pressed, undefined, 'a tap is no words');
    assert.deepEqual(meta.outcome, {
      text: `Posted as request #${posted}. Nobody is building it yet.`, state: 'posted', kind: 'posted', issueNumber: posted,
      words: { code: 'posted_waits', number: String(posted) },
    });
    const row = await cardOf(searchCard.message_id);
    assert.deepEqual([row.status, Number(row.issue_number)], ['done', posted]);

    // Held from the moment it is filed: no place in the bot's queue, and the
    // loop's own hold reads true for it (its READ and BUILD candidates).
    const hold = await holdOf(posted);
    assert.deepEqual([hold.user_id, hold.root_message_id, hold.lifted_at, hold.lifted_by], [ada.id, searchRoot, null, null]);
    assert.deepEqual(await queued(posted), [], 'not queued');
    assert.equal(await held(posted), true);
    assert.equal(await held(posted, ola), true, 'whoever is asked for: nobody builds it');
    assert.equal(await held(posted + 500), false);
    const { rows: [mine] } = await pool.query(
      'SELECT user_id FROM homeroom_bot_requesters WHERE app_id = $1 AND issue_number = $2', [notes.id, posted]);
    assert.equal(mine?.user_id, ada.id, 'still hers');

    // The request's page is told whose it is and where it was posted from.
    const holds = await privateThreads.holdsFor(pool, { appId: notes.id, userId: ada.id, numbers: [posted, posted + 500] });
    assert.deepEqual([...holds.keys()], [posted]);
    assert.deepEqual(holds.get(posted), { rootId: searchRoot, href: holds.get(posted).href, posted: true });
    assert.equal((await privateThreads.holdsFor(pool, { appId: notes.id, userId: ola.id, numbers: [posted] })).size, 0, 'nobody else\'s');

    // The thread's head: posted, and nobody is building it. Its public thread exists now.
    assert.deepEqual(await changesOf(ada, searchRoot), [{
      key: `request:note-board#${posted}`, kind: 'request', title: 'Add a search box', app: { slug: 'note-board', name: 'Note board' },
      step: 'plan', turn: 'posted', busy: false, number: posted, href: `#app/note-board/dev/issues/${posted}`, actionId: Number(searchCard.id),
      startId: Number(searchCard.message_id),
    }]);
    assert.match(
      mayor.planHistoryLine({ card: { ...row, app_name: 'Note board' }, meta }),
      new RegExp(`They tapped Just post it: it is posted as request #${posted} and nobody is building it\\. It starts when they say Build it on that card or tell you to start it \\(start_request\\)\\.\\]$`),
    );
  });

  await t.test('Build it on a posted card starts it, once, and only for its person', async () => {
    const row = await cardOf(searchCard.message_id);
    assert.equal((await tap(ola, row, 'start')).status, 404);
    assert.deepEqual(await tap(ada, row, 'start'), { ok: true, choice: 'start', label: 'Build it' });
    const hold = await holdOf(posted);
    assert.ok(hold.lifted_at, 'the hold is lifted');
    assert.equal(hold.lifted_by, 'go');
    assert.equal(await held(posted), false);
    assert.deepEqual(await queued(posted), [{ reason: 'dm_request' }], 'and the bot looks at it next');
    const meta = await metaOf(searchCard.message_id);
    assert.deepEqual(meta.outcome, { text: `Filed as request #${posted}.`, state: 'filed', kind: 'filed', issueNumber: posted });
    assert.equal(meta.pressed, undefined);
    const again = await tap(ada, row, 'start');
    assert.deepEqual([again.ok, again.status, again.code], [false, 409, 'already_decided']);
    assert.equal((await queued(posted)).length, 1);
    assert.equal(created.length, 1, 'no second request');
    // Its line follows the request from here: no longer "posted".
    const [line] = await changesOf(ada, searchRoot);
    assert.deepEqual([line.kind, line.number, line.step, line.href], ['request', posted, 'plan', `#app/note-board/dev/issues/${posted}`]);
    assert.notEqual(line.turn, 'posted');
    assert.ok(['line', 'planning'].includes(line.turn), `waiting its turn or being read (${line.turn})`);

    // A card that never posted anything has nothing to start.
    const fresh = await turn(ada, 'could notes have colours?', offer('Note colours'));
    const open = await cardOf(fresh.sent.messageId);
    const early = await tap(ada, open, 'start');
    assert.deepEqual([early.ok, early.status, early.code], [false, 409, 'not_posted']);
    assert.deepEqual(await tap(ada, open, 'no'), { ok: true, choice: 'no', label: 'Not now' });
    assert.deepEqual((await metaOf(open.message_id)).outcome, { text: 'Not filed.', state: 'declined' });
  });

  await t.test('a change that went live keeps its line until she next writes; a closed request has none', async () => {
    const live = (since) => ({ track: { async tracksForRequests() { return new Map([[posted, { title: 'Add a search box', work: { stage: 'live', since } }]]); } } });
    const now = await changesOf(ada, searchRoot, live(new Date()));
    assert.deepEqual(now.map((c) => [c.kind, c.number, c.step, c.turn, c.busy]), [['request', posted, 'live', 'live', false]]);
    // It went live a while ago, and she has written in the thread since.
    assert.deepEqual(await changesOf(ada, searchRoot, live(new Date(Date.now() - 30 * 60 * 1000))), [], 'a newer message of hers: the line went');
    // Still merging: the line stays whatever she wrote.
    const going = { track: { async tracksForRequests() { return new Map([[posted, { work: { stage: 'going_live', since: new Date(Date.now() - 30 * 60 * 1000) } }]]); } } };
    assert.deepEqual((await changesOf(ada, searchRoot, going)).map((c) => [c.step, c.busy]), [['live', true]]);

    // Closed without going live: dropped, whatever its track says.
    const closed = await pool.query("UPDATE requests SET state = 'closed', closed_at = NOW() WHERE app_id = $1 AND number = $2", [notes.id, posted]);
    if (!closed.rowCount) {
      await pool.query("INSERT INTO requests (app_id, number, title, state, closed_at) VALUES ($1, $2, 'Add a search box', 'closed', NOW())", [notes.id, posted]);
    }
    assert.deepEqual(await changesOf(ada, searchRoot), []);
    assert.equal((await changesOf(ada, searchRoot, live(new Date()))).length, 1, 'but one that is live is still said so');
  });

  await t.test('words that press a button change the card as the tap does, and the card says so', async () => {
    const { sent } = await turn(ada, 'could notes be pinned?', offer('Pin notes'));
    const card = await cardOf(sent.messageId);
    const root = Number((await messageOf(sent.messageId)).thread_root_id);
    const before = created.length;
    // Words typed in another thread never press this thread's plan.
    assert.equal(await typed(ada, 'just post it'), null);
    assert.equal(await typed(ada, 'build it'), null);
    assert.equal((await cardOf(sent.messageId)).status, 'open');

    const out = await typed(ada, 'Just post it.', root);
    assert.deepEqual([out.sent.messageId, out.sent.inPlace], [sent.messageId, true], 'answered by the card itself, with no reply');
    assert.equal(created.length, before + 1);
    const number = 40 + created.length;
    let meta = await metaOf(sent.messageId);
    assert.deepEqual([meta.status, meta.answer, meta.chosen], ['answered', 'Just post it', 'post']);
    assert.deepEqual(meta.pressed, { button: 'post', by: 'words' });
    assert.equal(meta.outcome.state, 'posted');
    assert.equal(await held(number), true);

    // "Build it" under a posted card is that card's Build it.
    const started = await typed(ada, 'build it', root);
    assert.deepEqual([started.sent.messageId, started.sent.inPlace, started.sent.started], [sent.messageId, true, true]);
    meta = await metaOf(sent.messageId);
    assert.deepEqual(meta.pressed, { button: 'start', by: 'words' });
    assert.deepEqual(meta.outcome, { text: `Filed as request #${number}.`, state: 'filed', kind: 'filed', issueNumber: number });
    assert.equal(await held(number), false);
    assert.equal(created.length, before + 1, 'started, never filed twice');
    // Said again, there is nothing waiting for it: the words are the model's to read.
    assert.equal(await typed(ada, 'start it', root), null);

    // A reply quoting the card presses it with the same words.
    const second = await turn(ada, 'and archived?', offer('Archive notes'));
    const quoted = await say(ada, 'yes, build it', { reply_to_id: second.sent.messageId });
    await mayor.decideOffer(pool, CONFIG, { bot, user: ada, settings, message: quoted, deps: {} });
    const built = await metaOf(second.sent.messageId);
    assert.deepEqual([built.answer, built.chosen, built.outcome.state], ['Build it', 'yes', 'filed']);
    assert.deepEqual(built.pressed, { button: 'build', by: 'words' });
    assert.equal(await held(Number(built.issueNumber)), false, 'built: no hold');
    assert.equal((await queued(Number(built.issueNumber))).length, 1);
    assert.equal(Number(card.id) > 0, true);
  });

  await t.test('somebody who could join is offered a card that joins them first', async () => {
    const { sent } = await turn(ola, 'can note board get a dark theme?', offer('Dark theme'));
    const meta = await metaOf(sent.messageId);
    assert.equal(meta.question, 'Build this on Note board?');
    assert.deepEqual(meta.answers, ['Join and build it', 'Join and just post it']);
    assert.deepEqual(meta.actions.map((a) => [a.id, a.label, a.style]), [
      ['yes', 'Join and build it', 'primary'], ['post', 'Join and just post it', 'secondary'], ['no', 'Not now', 'secondary'],
    ]);
    assert.deepEqual(meta.planOffer, { title: 'Dark theme', join: true, labels: ENGLISH_LABELS }, 'no editor before they are a member');
    const card = await cardOf(sent.messageId);
    assert.deepEqual(card.args, { plan: true, join: true });
    const refused = await tap(ola, card, 'editor');
    assert.deepEqual([refused.ok, refused.status, refused.code], [false, 400, 'no_such_choice']);
    const member = async () => (await pool.query(
      'SELECT 1 FROM community_members WHERE community_id = $1 AND user_id = $2', [notes.community_id, ola.id])).rows.length;
    assert.equal(await member(), 0, 'offering joins nobody');
    const before = created.length;
    assert.deepEqual(await tap(ola, card, 'post'), { ok: true, choice: 'post', label: 'Join and just post it' });
    assert.equal(await member(), 1, 'the tap joined her');
    assert.equal(created.length, before + 1);
    const after = await metaOf(sent.messageId);
    assert.deepEqual([after.answer, after.chosen, after.outcome.state], ['Join and just post it', 'post', 'posted']);
    const { rows: [hold] } = await pool.query(
      'SELECT user_id FROM bot_request_holds WHERE app_id = $1 AND issue_number = $2 AND lifted_at IS NULL', [notes.id, after.issueNumber]);
    assert.equal(hold.user_id, ola.id);
    // Ada cannot start what Ola posted: it is Ola's to start.
    const started = await mayor.startRequest(
      pool, { user: ada, settings, deps: { bot }, appIds: new Set(), cards: [] }, { project: 'note-board', number: after.issueNumber });
    assert.equal(started.ok, false);
    assert.match(started.error, /posted it without asking for it to be built yet, and only they can start it/);
    assert.equal((await queued(after.issueNumber)).length, 0);

    // "Let the bot build it now" on the request's own page lifts the hold as
    // the card's Build it does (routes/issues.js, private-threads.js
    // liftHold), for its own person only, and the card says it is filed.
    const lane = { async botRefresh() {} };
    const lift = (who) => privateThreads.liftHold(pool, { appId: notes.id, issueNumber: after.issueNumber, by: 'go', userId: who.id, deps: { lane } });
    assert.deepEqual(await lift(ada), { lifted: 0 });
    assert.equal(await held(after.issueNumber), true);
    assert.deepEqual(await lift(ola), { lifted: 1 });
    assert.equal(await held(after.issueNumber), false);
    assert.deepEqual(await lift(ola), { lifted: 0 }, 'once');
    assert.deepEqual((await metaOf(sent.messageId)).outcome,
      { text: `Filed as request #${after.issueNumber}.`, state: 'filed', kind: 'filed', issueNumber: after.issueNumber });
    assert.equal((await privateThreads.holdsFor(pool, { appId: notes.id, userId: ola.id, numbers: [after.issueNumber] })).size, 0);
  });

  await t.test('Work on it in the editor first: the draft opens with the plan\'s title, and nothing is filed', async () => {
    const { sent } = await turn(ada, 'could the board have a bigger title?', offer('Bigger title'));
    const card = await cardOf(sent.messageId);
    const root = Number((await messageOf(sent.messageId)).thread_root_id);
    assert.equal(card.args.editor, true);
    const before = created.length;
    const opens = [];
    // Refused (somebody else's draft is open, say): the card stays as it was.
    const refusing = { async open(_pool, _config, args) { opens.push(args); return { status: 409, body: { error: 'draft_limit', message: 'You already have three drafts open.' } }; } };
    const refused = await tap(ada, card, 'editor', { liveDrafts: refusing });
    assert.deepEqual(refused, { ok: false, status: 409, error: 'You already have three drafts open.', code: 'draft_limit' });
    assert.deepEqual([opens[0].rootId, opens[0].title, opens[0].user.id], [root, 'Bigger title', ada.id]);
    assert.equal((await cardOf(sent.messageId)).status, 'open', 'open again');
    assert.equal((await metaOf(sent.messageId)).status, 'open');
    const { rows: [unnamed] } = await pool.query('SELECT app_id FROM private_threads WHERE root_message_id = $1', [root]);

    const opening = { async open(_pool, _config, args) { opens.push(args); return { status: 200, body: { ok: true, draft: { id: 77, title: args.title } } }; } };
    const went = await tap(ada, card, 'editor', { liveDrafts: opening });
    assert.deepEqual(went, {
      ok: true, choice: 'editor', label: 'Work on it in the editor first', draft: { id: 77, title: 'Bigger title' },
      say: 'Start on this plan in the editor.',
    });
    assert.equal(created.length, before, 'nothing filed');
    const row = await cardOf(sent.messageId);
    assert.deepEqual([row.status, row.issue_number, row.decided_key], ['done', null, `editor:${card.id}`]);
    const meta = await metaOf(sent.messageId);
    assert.deepEqual([meta.status, meta.answer, meta.chosen], ['answered', 'Work on it in the editor first', 'editor']);
    assert.deepEqual(meta.outcome, { text: 'Working on it in the editor.', state: 'editor', kind: 'editor', words: { code: 'editor_working' } });
    const { rows: [thread] } = await pool.query('SELECT app_id FROM private_threads WHERE root_message_id = $1', [root]);
    assert.equal(thread.app_id, notes.id, 'the thread is this project\'s now');
    assert.ok(unnamed.app_id == null || unnamed.app_id === notes.id);
    const late = await tap(ada, card, 'editor', { liveDrafts: opening });
    assert.deepEqual([late.ok, late.status], [false, 409], 'once');
    assert.equal(opens.length, 2);
    assert.match(
      mayor.planHistoryLine({ card: { ...row, app_name: 'Note board' }, meta }),
      /They chose to work on it in the editor first, so nothing was filed: this thread's draft is where it is made\. The plan: Bigger title, as they asked\.\]$/,
    );
  });
});
