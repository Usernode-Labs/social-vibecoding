'use strict';

// A first version's plan, written at Make it (services/first-version-plan.js),
// and its questions asked on the made screen (frontend/src/features/
// first-session/made.tsx).
//
// Newcomer run four (12-13 October 2026, Club Votes): Make it, the project
// set up at 43 seconds, request #1 filed at 44, a triage turn of 33 seconds
// to write the plan, and the plan reached its maker as a card in their chat
// with Homeroom bot, whose Build it they found 4.5 minutes after Make it,
// only after the tour dead-ended and a reload. Now one model call writes the
// plan from the description the moment Make it is pressed, the made screen
// asks its questions with the suggested answers chosen and a Submit button,
// and the bot builds from that plan with no triage turn
// (tests/first-version-early-plan-postgres.test.js runs that against the
// real schema and routes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const MADE = 'frontend/src/features/first-session/made.tsx';

const fvPlan = require('../src/services/first-version-plan');

const REPLY = {
  plan: ['- Make a poll in a few taps', 'Everyone votes once', 'See who won — live'],
  choices: [
    { question: 'Who can make a poll?', answers: ['Anyone in the club', 'Only you'] },
    { question: 'When do results show?', answers: ['As votes come in', 'After everyone votes', 'When you close it'] },
    { question: 'A third one', answers: ['a', 'b'] },
  ],
  build_note: 'One screen: the open polls, newest first. Its primary action is New poll.',
  assumptions: ['Votes are anonymous'],
};

test('the reply is read as a triage verdict\'s plan is: bullets, at most two questions, a build note with its assumptions', () => {
  const plan = fvPlan.parsePlanReply(`Here you go\n${JSON.stringify(REPLY)}`);
  // No em dashes in what people read (em-dashes.js), whatever the model wrote.
  assert.deepEqual(plan.bullets, ['Make a poll in a few taps', 'Everyone votes once', 'See who won: live']);
  assert.equal(plan.questions.length, 2, 'at most two questions');
  assert.deepEqual(plan.questions[0], { question: 'Who can make a poll?', answers: ['Anyone in the club', 'Only you'] });
  assert.match(plan.buildNote, /^One screen: the open polls, newest first\. Its primary action is New poll\.\n\nAssumptions:\n- Votes are anonymous$/);
  assert.deepEqual(plan.assumptions, ['Votes are anonymous']);
  // No plan line, or no build note: no plan, and the triage plans it.
  assert.equal(fvPlan.parsePlanReply(JSON.stringify({ ...REPLY, plan: [] })), null);
  assert.equal(fvPlan.parsePlanReply(JSON.stringify({ ...REPLY, build_note: ' ' })), null);
  assert.equal(fvPlan.parsePlanReply('no json here'), null);
  assert.equal(fvPlan.parsePlanReply('{not json}'), null);
  // A question with one answer is no question; none at all is a plan that asks nothing.
  const none = fvPlan.parsePlanReply(JSON.stringify({ ...REPLY, choices: [{ question: 'Q?', answers: ['only'] }] }));
  assert.deepEqual(none.questions, []);
});

test('run five: the shapes a model sends for "a few lines" are forgiven; a missing field is not', () => {
  // The plan as one string: a bullet a line, numbered or not.
  for (const plan of ['- Make a poll\n- Everyone votes once\n\n- See who won', '1. Make a poll\r\n2) Everyone votes once\n3. See who won']) {
    assert.deepEqual(fvPlan.parsePlanReply(JSON.stringify({ ...REPLY, plan })).bullets,
      ['Make a poll', 'Everyone votes once', 'See who won'], plan);
  }
  // The build note as a list of lines, the ones that are not text left out.
  const lines = fvPlan.parsePlanReply(JSON.stringify({ ...REPLY, build_note: ['One screen: the open polls.', 7, 'Its primary action is New poll.'] }));
  assert.match(lines.buildNote, /^One screen: the open polls\.\nIts primary action is New poll\.\n\nAssumptions:\n- Votes are anonymous$/);
  for (const field of ['plan', 'build_note']) {
    assert.equal(fvPlan.parsePlanReply(JSON.stringify({ ...REPLY, [field]: undefined })), null, `no ${field}`);
    assert.equal(fvPlan.usableAnswer({ ...REPLY, [field]: undefined }), false, `no ${field}`);
  }
  assert.equal(fvPlan.usableAnswer(REPLY), true);
  assert.equal(fvPlan.usableAnswer({ ...REPLY, plan: 'Make a poll' }), true, 'one line is a plan of one');
  // GLM is asked for three lines and a real note; Haiku's structured output
  // is sent the schema without the bounds (tests/helper-model.test.js).
  assert.equal(fvPlan.PLAN_SCHEMA.properties.plan.minItems, 3);
  assert.equal(fvPlan.PLAN_SCHEMA.properties.build_note.minLength, 40);
  // What a refused reply looked like, never what it said (the whole shape:
  // tests/first-version-plan-shape.test.js).
  const refused = fvPlan.replyShape(JSON.stringify({ plan: 'Polls for the club', build_note: [] }));
  assert.deepEqual([refused.why, refused.keys], ['no_note', [
    { key: 'plan', type: 'string', length: 18 }, { key: 'build_note', type: 'array', length: 0, items: [] }]]);
  assert.deepEqual([fvPlan.replyShape('sorry').why, fvPlan.replyShape('sorry').chars], ['no_json', 5]);
});

test('#6784: a plan from an idea thread keeps its points, and asks only what the thread left open', () => {
  const prompt = fvPlan.planUserPrompt({ name: 'Saved Places Lists', brief: 'The plan agreed in the thread', fromThread: true });
  assert.match(prompt, /THE THREAD IT CAME FROM:/);
  assert.match(prompt, /This description holds a plan agreed with Homeroom bot in the creator's own thread/);
  assert.match(prompt, /Keep its points as the plan lines, in its terms\./);
  assert.match(prompt, /A question it says is still open\s+becomes one of the choices \(at most two; anything else it left open is an assumption\)\./);
  assert.match(prompt, /Never ask a point the\s+plan or their answers already settled\./);
  // A create from the screen alone is asked exactly as before.
  assert.doesNotMatch(fvPlan.planUserPrompt({ name: 'Saved Places Lists', brief: 'A list app' }), /THE THREAD IT CAME FROM/);
});

test('the prompt: the description, its creator, its real people, a game starter and the language, with the triage\'s rules', () => {
  const prompt = fvPlan.planUserPrompt({
    name: 'Club Votes', brief: 'Polls for our running club', maker: { username: 'evan' }, locale: 'es',
    members: { people: [{ username: 'evan', creator: true }, { username: 'maya', name: 'Maya Lin', invited: true }] },
  });
  assert.match(prompt, /APP NAME:\nClub Votes/);
  assert.match(prompt, /THE CREATOR:\n@evan/);
  assert.match(prompt, /==== WHO IS IN THIS PROJECT ====[\s\S]*- @evan, who made the project\n- Maya Lin \(@maya\), invited and not joined yet/);
  assert.match(prompt, /locale `es`/);
  assert.match(prompt, /WHAT IT SHOULD DO \(the creator's words\):\nPolls for our running club$/);
  assert.doesNotMatch(prompt, /STARTER:/);
  const game = fvPlan.planUserPrompt({ name: 'Ladders', brief: 'A board game', starter: 'game-board' });
  assert.match(game, /STARTER:\nIt is made from Homeroom's .*: a working turn-based board game/);
  assert.match(game, /never by starting over/);
  // The note's rules, for a call that reads the description only.
  for (const rule of [/3 to 5 short lines/, /at most 2 decisions/, /never the look or the theme/, /ONE signature element/,
    /light and a dark look/, /Sample names, dates and numbers are placeholders/, /no em dashes/]) {
    assert.match(fvPlan.PLAN_SYSTEM, rule);
  }
  // App bench run 196 (Club Votes): a plan narrower than the description's
  // own examples, kept by the spec, failed 8 of 15 blind-graded builds.
  const flatPlan = fvPlan.PLAN_SYSTEM.replace(/\s+/g, ' ');
  assert.match(flatPlan, /Kept to its core, never narrower than its words: it can do each example the description gives\. Where people choose or decide something \("which day", "which film"\), plan the options they pick between, written by whoever asks; plain yes or no only where the description asks for that\./);
  assert.deepEqual(fvPlan.PLAN_SCHEMA.required, ['plan', 'choices', 'build_note', 'assumptions']);
});

test('the plan is asked of the configuration\'s triage model through the helper path, and paid for by its maker', async () => {
  const calls = [];
  const spent = [];
  const deps = {
    llm: {
      isEnabled: () => true,
      estimateCostCents: () => 0.4,
      async generateFirstVersionPlan(args) { calls.push(args); return { text: JSON.stringify(REPLY), usage: { input_tokens: 10 }, model: 'z-ai/glm-5.3-flash' }; },
    },
    limits: { async recordSpend(_pool, userId, cents) { spent.push([userId, cents]); } },
    bot: { projectMembers: async () => null, starterOfApp: async () => null },
    botConfigs: { async currentVersion() { return { recipe: { models: { triage: 'z-ai/glm-5.3-flash' } } }; } },
  };
  const pool = { async query() { return { rows: [{ username: 'evan', locale: null }] }; } };
  const made = await fvPlan.makePlan(pool, { app: { id: 3, name: 'Club Votes' }, user: { id: 7 }, brief: 'Polls', deps });
  assert.equal(made.error, null);
  assert.equal(made.model, 'z-ai/glm-5.3-flash');
  assert.equal(made.plan.questions.length, 2);
  assert.equal(calls[0].model, fvPlan.PLAN_MODEL);
  assert.equal(calls[0].schema, fvPlan.PLAN_SCHEMA);
  assert.equal(calls[0].validate, fvPlan.usableAnswer, 'a GLM answer the parse refuses goes to Haiku');
  assert.deepEqual(spent, [[7, 0.4]]);
  const action = { open: '', fields: [{ label: 'Question', type: 'text' }], submit: 'Save', transition: '', result: '' };
  const generateFirstVersionPlan = async args => {
    assert.ok(args.schema.required.includes('main_action'));
    assert.match(args.system, /main_action/);
    return { text: JSON.stringify({ ...REPLY, main_action: action }) };
  };
  // Who sees and changes its data is asked beside the plan, of its own model.
  const asked = [];
  const rules = (replies) => async (args) => {
    if (args.system === require('../src/framework2-creation/limits-question').SYSTEM) return { text: '{"limits":[]}' };
    asked.push(args);
    const reply = replies[Math.min(asked.length, replies.length) - 1];
    if (reply instanceof Error) throw reply;
    return { text: JSON.stringify({ data: reply }), usage: { input_tokens: 5 }, model: args.model };
  };
  const make = (replies) => {
    asked.length = 0;
    return fvPlan.makePlan(pool, {
      app: { id: 3, name: 'Club Votes' }, user: { id: 7 }, brief: 'Polls', context: { version: 2 },
      deps: { ...deps, llm: { ...deps.llm, generateFirstVersionPlan, askFirstVersionRules: rules(replies) } },
    });
  };
  const current = await make([[{ what: 'Polls', who: 'everyone' }, { what: 'Votes', who: 'author_only' }]]);
  assert.deepEqual(current.plan?.mainAction, action);
  assert.deepEqual([asked[0].model, asked[0].effort], ['claude-opus-5-5', 'low']);
  assert.match(asked[0].user, /WHAT IT SHOULD DO \(the creator's words\):\nPolls$/);
  assert.deepEqual(spent.slice(1), [[7, 0.4]], 'paid for by its maker, the plan\'s own reply having no usage here');
  const [card] = current.plan.questions;
  assert.deepEqual([card.preset, card.answers], ['rules', ['Change my request', 'This is right']]);
  assert.deepEqual(card.data, [{ what: 'Polls', who: 'everyone', table: 'polls' }, { what: 'Votes', who: 'author_only', table: 'votes' }]);
  assert.deepEqual(fvPlan.planOf({ early_plan: current.plan, creation_contract_version: 2 }).questions[0], card, 'the stored card keeps them');
  // All of it shared: the card is what it was before the question.
  const shared = await make([[{ what: 'Polls', who: 'everyone' }]]);
  assert.deepEqual([shared.plan.questions[0].preset, shared.plan.questions[0].data, shared.plan.questions[0].answers[1]], ['members', undefined, 'Use shared data']);
  // One bad answer is asked again. Two leave no plan rather than a guess.
  assert.equal((await make([new Error('529'), [{ what: 'Votes', who: 'author_only' }]])).plan.questions[0].preset, 'rules');
  assert.equal(asked.length, 2);
  const none = await make([new Error('529'), [{ what: 'Votes', who: 'the team' }]]);
  assert.deepEqual([none.plan, none.error, asked.length], [null, 'access_unanswered', 2]);
  const row = { early_plan: current.plan, creation_contract_version: 2 };
  assert.deepEqual(fvPlan.planOf(row).mainAction, action);
  assert.equal(fvPlan.planOf({ ...row, creation_contract_version: null }).mainAction, undefined);
  assert.equal(fvPlan.PLAN_SCHEMA.properties.main_action, undefined);
  const { parse } = require('../src/framework2-creation/main-action');
  for (const invalid of [{ fields: [] }, { fields: action.fields.concat(action.fields) },
    { transition: 'Close' }, { result: 'Closed' }, { submit: 'x\ny' }, { open: 'x'.repeat(65) }]) {
    assert.equal(parse({ ...action, ...invalid }), null);
  }
  // Too slow: no plan, and the triage plans it.
  const slow = await fvPlan.makePlan(pool, {
    app: { id: 3, name: 'Club Votes' }, user: { id: 7 }, brief: 'Polls',
    deps: { ...deps, waitMs: 5, llm: { ...deps.llm, generateFirstVersionPlan: () => new Promise((r) => setTimeout(() => r({ text: '{}' }), 50)) } },
  });
  assert.deepEqual([slow.plan, slow.error], [null, 'timeout']);
  const unusable = await fvPlan.makePlan(pool, {
    app: { id: 3, name: 'Club Votes' }, user: { id: 7 }, brief: 'Polls',
    deps: { ...deps, llm: { ...deps.llm, async generateFirstVersionPlan() { return { text: 'sorry', usage: null }; } } },
  });
  assert.deepEqual([unusable.plan, unusable.error], [null, 'unusable_reply']);
  assert.deepEqual([unusable.shape.why, unusable.shape.chars], ['no_json', 5], 'its shape, kept for the row and the log');
  // A configuration whose triage is not a helper model still asks the helper model.
  assert.equal(await fvPlan.planModel(pool, { botConfigs: { async currentVersion() { return { recipe: { models: { triage: 'anthropic/claude-opus-5.5' } } }; } } }), fvPlan.PLAN_MODEL);
  // The helper is registered as the sketch's is (llm.js helperMessage; tests/helper-model.test.js).
  const llm = require('../src/services/llm');
  assert.equal(typeof llm.generateFirstVersionPlan, 'function');
  assert.ok(llm.HELPER_TIME_LIMIT_MS.first_version_plan > llm.HELPER_TIME_LIMIT_MS.app_sketch);
  assert.equal(fvPlan.PLAN_MODEL, llm.HELPER_MODEL);
});

test('started once, only for a first version the bot builds, and never without a model', async () => {
  // The claim owes its project's app-creation work (app.plan) in its own
  // statement: claimed and then asked in the background before, a restart in
  // between left it pending until its readers gave up.
  const sql = [];
  let claim = [{ app_id: 3, owed: true }];
  const pool = { async query(text, params) { sql.push({ text, params }); return { rows: /SET early_plan_status = 'pending'/.test(text) ? claim : [] }; } };
  const deps = { llm: { isEnabled: () => true } };
  assert.equal(await fvPlan.startEarlyPlan(pool, { app: { id: 3, name: 'Club Votes' }, user: { id: 7 }, brief: 'Polls' }, deps), true);
  assert.equal(sql.length, 1, 'one statement');
  assert.match(sql[0].text, /WHERE app_id = \$1 AND user_id = \$2 AND bot_builds = TRUE AND early_plan_status IS NULL/);
  assert.match(sql[0].text, /INSERT INTO wf_events[\s\S]*SELECT 'app-creation', 'app:' \|\| c\.app_id, c\.app_id, 'PlanOwed'/);
  const { MACHINE, creationKey } = require('../src/workflow/app-creation/machine.ts');
  assert.deepEqual([MACHINE, creationKey(3)], ['app-creation', 'app:3']);
  claim = [];
  assert.equal(await fvPlan.startEarlyPlan(pool, { app: { id: 3 }, user: { id: 7 }, brief: 'Polls' }, deps), false, 'claimed already');
  assert.equal(await fvPlan.startEarlyPlan(pool, { app: { id: 3 }, user: { id: 7 }, brief: 'Polls' }, { llm: { isEnabled: () => false } }), false, 'no model');
  // From the made screen's doors only (routes/apps.js MAKE_ORIGINS).
  const route = read('src/routes/apps.js');
  // 1 Nov 2026 (C2.4): a design's project has its plan from the design already.
  // #6784: a project made from an idea thread has its plan written from it.
  assert.match(route, /homeroomBotDm\.startFirstVersion\(pool, config, \{\s+app: appRow, user: req\.user, brief: req\.body\.brief,[\s\S]*?earlyPlan: MAKE_ORIGINS\.has\(req\.body\.from\) \|\| !!fromDesign \|\| !!fromThread,/);
  assert.match(read('src/services/homeroom-bot-dm.js'),
    /if \(bot && earlyPlan\) await require\('\.\/first-version-plan'\)\.startEarlyPlan\(pool, \{ app, user, brief: text, config, bot \}\);/);
});

test('the plan a claim owes is asked once, saved while its readers still wait, and says whether a look is owed', async () => {
  const sql = [];
  let row = { user_id: 7, brief: 'Polls', early_plan_status: 'pending', id: 3, name: 'Club Votes', slug: 'club-votes', fresh: true };
  let saved = 1;
  const pool = {
    async query(text, params) {
      sql.push({ text, params });
      if (/FROM homeroom_bot_first_versions f JOIN apps a/.test(text)) return { rows: row ? [row] : [] };
      if (/SET early_plan_status = \$2, early_plan = \$3::jsonb/.test(text)) return { rows: [], rowCount: saved };
      return { rows: [] };
    },
  };
  let asked = 0;
  const deps = {
    llm: { isEnabled: () => true, estimateCostCents: () => 0, async generateFirstVersionPlan() { asked += 1; return { text: JSON.stringify(REPLY) }; } },
    limits: { async recordSpend() {} },
    bot: { projectMembers: async () => null, starterOfApp: async () => null },
    botConfigs: { async currentVersion() { return null; } },
    timeline: { async record() {} },
  };
  const kept = new Map();
  const steps = { has: (k) => kept.has(k), once: async (k, fn) => (kept.has(k) ? kept.get(k) : kept.set(k, await fn()).get(k)) };
  assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps }, deps), { planned: true });
  const write = sql.find((q) => /SET early_plan_status = \$2, early_plan = \$3::jsonb/.test(q.text));
  assert.equal(write.params[1], 'ready');
  assert.deepEqual(JSON.parse(write.params[2]).bullets.length, 3);
  assert.match(write.text, /created_at > NOW\(\) - make_interval\(secs => \$6::int\)/, 'not once its readers went on');
  // A try again after the reply came asks the model no second time.
  assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps }, deps), { planned: true });
  assert.equal(asked, 1);
  saved = 0;
  assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps }, deps), { planned: false, skipped: 'too_late' });
  row = { ...row, early_plan_status: 'ready' };
  assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3 }, deps), { planned: false, skipped: 'settled' });
  // Asked past the window it could be saved in (re-sent after a rollout):
  // the model is not asked.
  row = { ...row, early_plan_status: 'pending', fresh: false };
  assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps: { has: () => false, once: async (_k, fn) => fn() } }, deps), { planned: false, skipped: 'too_late' });
  assert.equal(asked, 1, 'no second model call');
  // Its process stopped after the plan was saved, before the work ended: the
  // try carried on finds the plan its own step made, says it is planned (so
  // its early look is still owed), and records its timeline stage once.
  {
    const recorded = [];
    const resumedDeps = { ...deps, timeline: { async record(_pool, entry) { recorded.push(entry.stage); } } };
    const keptHere = new Map();
    const resumed = { has: (k) => keptHere.has(k), once: async (k, fn) => (keptHere.has(k) ? keptHere.get(k) : keptHere.set(k, await fn()).get(k)) };
    row = { ...row, early_plan_status: 'pending', fresh: true };
    saved = 1;
    assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps: resumed }, resumedDeps), { planned: true });
    keptHere.delete('timeline');
    row = { ...row, early_plan_status: 'ready' };
    const writes = sql.length;
    assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps: resumed }, resumedDeps), { planned: true }, 'resumed after its save');
    assert.ok(!sql.slice(writes).some((q) => /SET early_plan_status = \$2/.test(q.text)), 'not saved again');
    assert.deepEqual(recorded, ['plan_written', 'plan_written'], 'the stage recorded by the try that had not');
    const askedBefore = asked;
    assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps: resumed }, resumedDeps), { planned: true });
    assert.equal(asked, askedBefore, 'no second model call');
    assert.equal(recorded.length, 2, 'and the stage once per try that reached it');
    // Another item, which did not make it, finds it settled.
    assert.deepEqual(await fvPlan.runEarlyPlan(pool, { appId: 3, steps: { has: () => false, once: async (_k, fn) => fn() } }, deps), { planned: false, skipped: 'settled' });
  }
});

test('a plan\'s state: pending until written (a stopped process\'s reads failed), decided once answered or when it asks nothing', () => {
  const now = Date.parse('2026-10-13T10:00:00Z');
  const row = (over) => ({ created_at: '2026-10-13T09:59:30Z', early_plan_status: 'ready', early_plan: { bullets: ['a'], questions: [], buildNote: 'n' }, answered_at: null, ...over });
  assert.equal(fvPlan.planStatus(null), 'none');
  assert.equal(fvPlan.planStatus(row({ early_plan_status: null })), 'none');
  assert.equal(fvPlan.planStatus(row({ early_plan_status: 'pending' }), now), 'pending');
  assert.equal(fvPlan.planStatus(row({ early_plan_status: 'pending', created_at: '2026-10-13T09:50:00Z' }), now), 'failed');
  assert.equal(fvPlan.planStatus(row({ early_plan: null }), now), 'failed', 'ready with nothing to read');
  assert.equal(fvPlan.decided(row()), true, 'asks nothing');
  const asks = { bullets: ['a'], questions: [{ question: 'Q?', answers: ['x', 'y'] }], buildNote: 'n' };
  assert.equal(fvPlan.decided(row({ early_plan: asks })), false);
  assert.equal(fvPlan.decided(row({ early_plan: asks, answered_at: '2026-10-13T10:00:00Z' })), true);
  assert.equal(fvPlan.decided(row({ early_plan_status: 'failed', early_plan: null })), false);
  // Answers: one each, an offered one or null for the suggested one.
  assert.deepEqual(fvPlan.cleanAnswers(asks.questions, ['y']), ['y']);
  assert.deepEqual(fvPlan.cleanAnswers(asks.questions, ['made up']), [null]);
  assert.deepEqual(fvPlan.cleanAnswers(asks.questions, []), [null]);
  assert.deepEqual(fvPlan.answersOf({ answered_at: 'x', answers: ['y', 3] }), ['y', null]);
  assert.equal(fvPlan.answersOf({ answered_at: null, answers: ['y'] }), null);
});

test('schema: the plan, its answers and when, on the first version\'s row, idempotently', () => {
  const schema = read('src/db/schema.sql');
  for (const col of ['early_plan JSONB', 'early_plan_status TEXT', 'early_plan_at TIMESTAMPTZ', 'early_plan_error TEXT', 'answers JSONB', 'answered_at TIMESTAMPTZ']) {
    assert.ok(schema.includes(`ALTER TABLE homeroom_bot_first_versions ADD COLUMN IF NOT EXISTS ${col};`), col);
  }
  assert.match(schema, /DROP CONSTRAINT IF EXISTS homeroom_bot_first_versions_early_plan_check;\s+ALTER TABLE homeroom_bot_first_versions ADD CONSTRAINT homeroom_bot_first_versions_early_plan_check\s+CHECK \(early_plan_status IS NULL OR early_plan_status IN \('pending', 'ready', 'failed'\)\);/);
});

test('the bot builds from the plan at Make it with no triage turn, and goes ahead at once when it is decided', () => {
  const src = read('src/services/homeroom-bot.js');
  // Only a first version, after its card is started, and before any turn.
  const call = src.indexOf('const early = await planFromEarly(pool, config, {');
  assert.ok(call > src.indexOf('await retireWaitingPlans(pool, { appId: app.id, issueNumber, why: \'the request was read again\''));
  assert.ok(call < src.indexOf('session = await ensureBotSession(pool, config, bot, app, {'));
  assert.match(src, /if \(requester\?\.firstVersion\) \{\s+const early = await planFromEarly/);
  // A plan someone asked to change, a restart's read, or a request already planned is the triage's.
  assert.match(src, /if \(item\.reason === 'plan_change' \|\| item\.reason === RESTART_REASON \|\| item\.reason === READ_AGAIN_REASON\) return null;/);
  // The run: a ready verdict with the plan's lines and choices and its build note.
  assert.match(src, /plan: \{ bullets: p\.bullets, questions: p\.questions, \.\.\.mainAction\.property\(p\.mainAction\) \}, complicated: false, platform: false,/);
  // Decided: a quiet card, and Build it done for them.
  assert.match(src, /\.\.\.\(decidedNow \? \{ quietPlan: true \} : \{\}\),/);
  assert.match(src, /return sendRunPlan\(pool, \{ runId, app, issueNumber, plan, bot, deps, quiet: parsed\?\.quietPlan === true \}\);/);
  assert.match(src, /if \(acted === PLAN_ACTED\.waiting \|\| acted === PLAN_ACTED\.unsent\) \{\s+const went = await look\.once\('goAhead', \(\) => goAheadIfDecided/);
  const dm = read('src/services/homeroom-bot-dm.js');
  assert.match(dm, /\.\.\.\(quiet \? \{ moment: null \} : \{\}\),/);
  // Through its card when it has one: the same decision Build it makes,
  // but with the plan's bullets never shown to its maker (run seven).
  assert.match(dm, /if \(action\) return decidePlanTap\(pool, \{ user: \{ id: userId \}, action, choice: 'build', answers: picks, deps, planShown: false \}\);/);
  // And Build it in the chat notes the plan decided, for the steps.
  assert.match(dm, /await require\('\.\/first-version-plan'\)\.noteDecided\(pool, \{\s+appId: went\.appId, issueNumber: went\.issueNumber, answers: went\.chosen\.map\(\(c\) => c\.answer\),/);
});

test('Submit: a maker-only, member-gated route that keeps the answers once', () => {
  const route = read('src/routes/apps.js');
  assert.match(route, /router\.post\('\/api\/apps\/:slug\/first-version\/answers', sameOriginBrowserOnly, communities\.requireAppMembership\(pool\), async/);
  const dm = read('src/services/homeroom-bot-dm.js');
  assert.match(dm, /if \(Number\(row\.user_id\) !== Number\(user\?\.id\)\) return \{ ok: false, status: 403, error: 'not_the_maker' \};/);
  assert.match(read('src/services/first-version-plan.js'), /WHERE app_id = \$1 AND user_id = \$2 AND bot_builds = TRUE AND answered_at IS NULL/);
  // GET /api/apps/:slug tells its maker alone.
  assert.match(route, /\.\.\.\(mine && state\.early \? \{ early: state\.early \} : \{\}\),/);
});

// ── The made screen ──

const QS = [
  { question: 'Who can make a poll?', answers: ['Anyone in the club', 'Only you'] },
  { question: 'When do results show?', answers: ['As votes come in', 'After everyone votes'] },
];

test('the made screen asks the plan\'s questions: the waiting card\'s, else the plan from Make it while unanswered', () => {
  const { askedQuestions } = loadTsx(MADE);
  assert.equal(askedQuestions(null), null);
  assert.equal(askedQuestions({ early: { status: 'pending' } }), null, 'still being written: the screen is as it was');
  assert.deepEqual(askedQuestions({ early: { status: 'ready', bullets: ['a'], questions: QS, answered: false } }), QS);
  assert.equal(askedQuestions({ early: { status: 'ready', bullets: ['a'], questions: QS, answered: true } }), null);
  assert.equal(askedQuestions({ early: { status: 'ready', bullets: ['a'], questions: [], answered: false } }), null, 'asks nothing');
  assert.equal(askedQuestions({ ready: true, early: { status: 'ready', questions: QS } }), null);
  const waiting = { bullets: ['a'], questions: [QS[1]], actionId: 4 };
  assert.deepEqual(askedQuestions({ plan: waiting, early: { status: 'ready', questions: QS } }), [QS[1]], 'the card waiting for Build it wins');
  assert.equal(askedQuestions({ plan: { ...waiting, questions: [] } }), null, 'a waiting plan with nothing to ask is the chat\'s, as before');
});

test('the questions: the heading, the line, each question with its suggested answer chosen, and Submit', () => {
  const { QuickQuestions, questionsTitle, answersUrl } = loadTsx(MADE);
  assert.equal(questionsTitle(1), 'One quick question');
  assert.equal(questionsTitle(2), 'Two quick questions');
  assert.equal(message('onboarding:firstSession.made.questions.line', { project: 'Club Votes' }), 'Homeroom bot builds Club Votes from your answers.');
  assert.equal(answersUrl('club votes'), '/api/apps/club%20votes/first-version/answers');
  const html = renderToHtml(createElement(QuickQuestions, { name: 'Club Votes', questions: QS, onSubmit() {} }));
  assert.match(html, /data-first-session-questions="2"/);
  assert.match(html, /<h2 [^>]*>Two quick questions<\/h2>/);
  // #5846: the block the screen waits on wears the screen's "Needs you"
  // label, and its heading is drawn in the accent.
  assert.match(html, /data-first-session-questions-label=""[^>]*uppercase[^>]*>Needs you<\/p>/);
  assert.ok(html.indexOf('data-first-session-questions-label=""') < html.indexOf('>Two quick questions</h2>'), 'the label over the heading');
  assert.match(html, /<h2 [^>]*text-violet-600 dark:text-violet-400[^>]*>Two quick questions<\/h2>/);
  assert.match(html, />Homeroom bot builds Club Votes from your answers\.<\/p>/);
  // The suggested answers chosen: the first of each, as the plan card does it.
  assert.equal((html.match(/checked=""/g) || []).length, 2);
  assert.match(html, /checked="" value="Anyone in the club"/);
  assert.match(html, /checked="" value="As votes come in"/);
  assert.match(html, /<button type="button" data-first-session-questions-submit=""[^>]*>Submit<\/button>/);
  assert.match(html, /rounded-\[20px\] bg-white/);
  assert.doesNotMatch(html, /—/);
  // The plan card's own choices, shared (PlanChoices).
  const view = read('frontend/src/features/messages/bot-plan-view.tsx');
  assert.match(view, /\{open \? <PlanChoices questions=\{plan\.questions\} picked=\{picked\} onPick=\{choose\} idBase=\{uid\} \/> : null\}/);
});

test('the made screen: the questions in place of the invite line until answered, then today\'s screen with the bot building', () => {
  const src = read(MADE);
  const ask = src.indexOf('{asked && !stalled ? (');
  assert.ok(ask > src.indexOf('<SketchCard'), 'under the project');
  assert.ok(ask < src.indexOf('data-first-session-hint='), 'in place of the invite line and its buttons');
  assert.match(src, /const asked = answered \? null : askedQuestions\(fv\);/);
  assert.match(src, /const res = await fetch\(answersUrl\(made\.slug\), \{\s+method: 'POST',/);
  assert.match(src, /const line: BuildLineState \| null = answered && \(served === 'planning' \|\| served === 'plan'\) \? 'building'\s+: asked && served === 'plan' \? 'planning' : served;/);
  // Read as often as the setup while the plan is still being written.
  assert.match(src, /const t = window\.setInterval\(read, settingUp \|\| planComing \? READY_POLL_MS : lookWaits \? FIRST_LOOK_POLL_MS : 10000\);/);
  const { MadeScreen } = loadTsx(MADE);
  const html = renderToHtml(createElement(MadeScreen, {
    made: { slug: 'club-votes', name: 'Club Votes', emoji: '🗳️', description: null, example: null, conversationId: 12 },
    me: 'evan', onContinue() {}, onOpenChat() {},
  }));
  assert.doesNotMatch(html, /data-first-session-questions/, 'nothing asked before a plan is read');
  // Run five: before the first read, no invite buttons to skip the questions
  // with. Run six: one spinner over the line, and nothing else under way.
  assert.match(html, /<div role="status" data-first-session-checking=""[^>]*><svg[^>]*animate-spin[^>]*>[\s\S]*?<\/svg><p>Checking for questions<\/p><\/div>/);
  assert.doesNotMatch(html, />Share invite<\/button>/);
  assert.doesNotMatch(html, /Invite people later/);
});

// ── Newcomer run five (13 Oct 2026, Club Votes) ──

test('run five, 1b: no invite buttons while the plan may still ask something, for at most a minute', () => {
  const { checksForQuestions, PLAN_CHECK_MS, CHECKING_LINE, MadeScreen } = loadTsx(MADE);
  assert.equal(PLAN_CHECK_MS, 60000);
  assert.equal(message(CHECKING_LINE), 'Checking whether Homeroom bot needs to ask you anything first.', 'the approved canvas\'s words');
  const bot = { makesPlan: true, read: true, waited: false };
  assert.equal(checksForQuestions(null, { ...bot, read: false }), true, 'before the first read');
  assert.equal(checksForQuestions({ early: { status: 'pending' } }, bot), true, 'its plan is being written');
  assert.equal(checksForQuestions({ early: { status: 'ready', questions: QS, answered: false } }, bot), false, 'the questions take the place');
  assert.equal(checksForQuestions({ early: { status: 'ready', questions: [], answered: false } }, bot), false, 'asks nothing: the invite buttons');
  assert.equal(checksForQuestions({ step: 1, of: 7 }, bot), false, 'failed (no plan said): the invite buttons');
  assert.equal(checksForQuestions(null, bot), false, 'read, and nothing to build: the invite buttons');
  assert.equal(checksForQuestions({ early: { status: 'pending' } }, { ...bot, waited: true }), false, 'still pending after a minute: the invite buttons');
  assert.equal(checksForQuestions(null, { ...bot, read: false, waited: true }), false);
  assert.equal(checksForQuestions(null, { ...bot, makesPlan: false, read: false }), false, 'an import, a ready-made app, or nothing for the bot to build');
  // From Create, a project the bot does not build opens on its invite buttons,
  // as before.
  const html = renderToHtml(createElement(MadeScreen, {
    made: { slug: 'club-votes', name: 'Club Votes', emoji: null, description: null, example: null, conversationId: null },
    me: 'evan', entry: 'create', onContinue() {}, onOpenChat() {},
  }));
  assert.match(html, />Share invite<\/button>/);
  assert.doesNotMatch(html, /data-first-session-checking/);
  const imported = renderToHtml(createElement(MadeScreen, {
    made: { slug: 'club-votes', name: 'Club Votes', emoji: null, description: null, example: null, conversationId: 12, imported: true },
    me: 'evan', entry: 'create', onContinue() {}, onOpenChat() {},
  }));
  assert.match(imported, />Share invite<\/button>/);
  // On the first session neither shows the invite: its one way on instead.
  for (const m of [
    { slug: 'club-votes', name: 'Club Votes', emoji: null, description: null, example: null, conversationId: null },
    { slug: 'club-votes', name: 'Club Votes', emoji: null, description: null, example: null, conversationId: 12, imported: true },
  ]) {
    const first = renderToHtml(createElement(MadeScreen, { made: m, me: 'evan', onContinue() {}, onOpenChat() {} }));
    assert.doesNotMatch(first, /Share invite|Invite people later|data-first-session-checking/);
    assert.match(first, /data-first-session-status=/);
    assert.match(first, /data-first-session-continue="" data-way-on="off"/);
  }
  // Wired: questions first, then the line, then the buttons.
  const src = read(MADE);
  const questions = src.indexOf('{asked && !stalled ? (');
  const checking = src.indexOf(') : checking ? (');
  assert.ok(questions > 0 && checking > questions && checking < src.indexOf('data-first-session-hint='));
  assert.match(src, /const checking = !asked && !stalled && checksForQuestions\(fv, \{ makesPlan: botBuilds && !imported && !readyMade, read: readOnce, waited: planWaited \}\);/);
  assert.match(src, /const t = window\.setTimeout\(\(\) => setPlanWaited\(true\), PLAN_CHECK_MS\);/);
});

test('run five, 2: while the questions are asked here, the line says the bot is planning it, not that the plan is ready to review', () => {
  const src = read(MADE);
  // The chat's card asks the same questions: the line does not send them there.
  assert.match(src, /: asked && served === 'plan' \? 'planning' : served;/);
  assert.match(src, /const plainLine = named\.words \|\| \(line === 'planning' && served === 'plan' \? translate\(BUILD_LINE_WORDS\.planning\)/);
  assert.equal(message('onboarding:buildLine.planning'), 'Homeroom bot is planning it');
  // Its card for the chat is not drawn over the questions either.
  assert.match(src, /\{plan && !stalled && fromCreate && !asked \? <PlanWaitsCard/);
});

test('run five, 3: the lines over the questions hold their height whatever they say, so Submit stays under the finger', () => {
  const { SetupProgress, SETUP_ROW, SETUP_NOTE } = loadTsx(MADE);
  // The setup card: one height in every state, its title one line, its note at most two.
  assert.match(SETUP_ROW, /(^| )h-\[84px\]( |$)/);
  assert.match(SETUP_NOTE, /line-clamp-2/);
  const heights = [
    { step: 0, slow: false, waitedOut: false },
    { step: 2, slow: false, waitedOut: false },
    { step: 4, slow: true, waitedOut: true },
    { step: 4, slow: false, waitedOut: false, done: { line: 'Homeroom bot is planning it', busy: true } },
    { step: 4, slow: false, waitedOut: false, done: { line: 'A much longer line that would wrap onto a second line on a phone', busy: false } },
  ].map((props) => {
    const html = renderToHtml(createElement(SetupProgress, props));
    assert.match(html, /<p class="truncate text-\[15px\] font-\[650\] leading-5">/, 'the title on one line');
    assert.match(html, /<p class="line-clamp-2 text-\[13px\] leading-\[18px\]/, 'the note on at most two');
    return html.match(/<div class="([^"]*rounded-\[20px\][^"]*)"/)[1];
  });
  assert.equal(new Set(heights).size, 1, 'the same box whatever it says');
  // The plain card's build line: one line, a fixed height.
  const src = read(MADE);
  assert.match(src, /data-first-session-build-row="" className="mt-4 flex h-5 [^"]*"/);
  assert.match(src, /<span data-first-session-build="" className="min-w-0 truncate">\{plainLine\}<\/span>/);
  // Over a sketch, the build line is one line of a fixed least height (BuildLine).
  const line = read('frontend/src/features/first-session/build-line.tsx');
  assert.match(line, /className=\{`flex min-h-\[24px\] min-w-0 items-center gap-2 text-\[15px\] leading-5 /);
  assert.match(line, /<span className="truncate">/);
});

test('the server says the bot builds it once its plan is decided, not that it plans it', async () => {
  const dm = require('../src/services/homeroom-bot-dm');
  const progress = require('../src/services/homeroom-bot-progress');
  const ROW = {
    app_id: 5, user_id: 7, status: 'waiting', issue_number: null, merged: false, created_at: new Date().toISOString(),
    slug: 'club-votes', name: 'Club Votes', app_status: 'creating', username: 'evan', conversation_id: 12,
    early_plan_status: 'ready', early_plan: { bullets: ['a'], questions: QS, buildNote: 'n' }, answers: null, answered_at: null,
  };
  const state = async (row, viewerId = 7) => dm.firstVersionState({ async query() { return { rows: [row] }; } }, 5, { viewerId, progress });
  const asking = await state(ROW);
  assert.equal(asking.line, 'planning');
  assert.deepEqual(asking.early, { status: 'ready', bullets: ['a'], questions: QS, answered: false });
  assert.equal((await state(ROW, 99)).early, undefined, 'its maker\'s alone');
  const answered = await state({ ...ROW, answered_at: '2026-10-13T10:00:30Z', answers: [null, null] });
  assert.equal(answered.line, 'building', 'Submit: the bot is building it');
  assert.equal(answered.early.answered, true);
  const asksNothing = await state({ ...ROW, early_plan: { bullets: ['a'], questions: [], buildNote: 'n' } });
  assert.equal(asksNothing.line, 'building', 'a plan with nothing to ask is decided');
  assert.deepEqual((await state({ ...ROW, early_plan_status: 'pending', early_plan: null })).early, { status: 'pending' });
  // N4: the steps from the start: the plan the one under way.
  assert.deepEqual(asking.steps.map((s) => [s.key, s.state]), [['plan', 'now'], ['screens', 'next'], ['build', 'next'], ['check', 'next'], ['test', 'next'], ['live', 'next']]);
  // Answered while the project is still set up: the plan is done, the screens next in hand.
  assert.deepEqual(answered.steps.slice(0, 3).map((s) => [s.key, s.state]), [['plan', 'done'], ['screens', 'now'], ['build', 'next']]);
  // Run five: and the build is starting, named so on every screen; nothing drawn yet.
  assert.deepEqual(answered.phase, { key: 'starting', since: '2026-10-13T10:00:30.000Z' });
  assert.equal(asksNothing.phase.key, 'starting');
  assert.equal(asking.phase, undefined, 'not while its questions wait');
});

test('assigned React tables creation keeps product choices but never suggests shared-data consent', () => {
  const { assignment, VARIANT } = require('../src/framework2-creation/eligibility');
  const planning = require('../src/framework2-creation/planning');
  const { conflicts } = require('../src/framework2-creation/access');
  const app = { framework: 2, tables_starter: 'react-vite' };
  assert.equal(assignment(app), VARIANT);
  assert.equal(assignment({ ...app, framework: 1 }), null);
  assert.equal(assignment({ framework: 2 }), null);
  assert.equal(assignment({ framework: 2, tables_starter: 'other' }), null);
  assert.equal(assignment(null), null);
  const original = {
    bullets: ['Add a loan', 'Private shelves for each member'],
    assumptions: ['Only the owner can return a book'],
    buildNote: 'Track loans.\nPrivate shelves using mine: true.',
    questions: [
      { question: 'Who can manage the shelf?', answers: ['Only me, the owner', 'Everyone'] },
      { question: 'Which entries should be shown initially?', answers: ['Open entries', 'All entries'] },
    ],
  };
  assert.equal(planning.prepare(null, original), original);
  const plan = planning.prepare({ audience: 'solo' }, original);
  const [access, books] = plan.questions;
  assert.match(access.question, /While you're the only member.*future community members/);
  assert.deepEqual(books, original.questions[1]);
  assert.doesNotMatch(JSON.stringify(plan), /only me,|private shelves|only the owner/i);
  for (const approved of [access.question, require('../src/framework2-creation/access').statement(false),
    message('messages:bot.plan.soloAccess'), message('messages:bot.plan.sharedAccess')]) {
    assert.equal(conflicts(approved), false, approved);
    assert.ok(conflicts(approved + ' Owner-only editing.'));
  }
  assert.ok(conflicts('Owner-only editing'));
  assert.ok(conflicts('Members can only update loans they created.'));
  assert.ok(conflicts('Borrowers never see other people’s loans.'));
  assert.equal(planning.accepts([{ ...access, question: "You're the only member today." }], [access.accessId]), false);
  assert.ok(conflicts('Each member can only see their own entries'));
  assert.ok(!conflicts('Show my entries first. All members can edit them.'));
  const fallback = planning.verdict({ audience: 'invited' }, { verdict: 'ready', plan: original });
  assert.doesNotMatch(fallback.plan.questions[0].question, /While you're the only member/);
  for (const answer of [null, 'Only me, the owner', 'Use shared data', fallback.plan.questions[0].accessId]) {
    assert.equal(planning.accepts(plan.questions, [answer]), false);
  }
  assert.equal(planning.accepts(plan.questions, [access.accessId, 'stale']), false);
  assert.equal(planning.accepts(plan.questions, [access.accessId, 'Open entries']), true);
  assert.equal(planning.approved(plan), false);
  assert.equal(planning.approved({ ...plan, accessDecision: access.accessId }), true);
  const { QuickQuestions } = loadTsx(MADE);
  const html = renderToHtml(createElement(QuickQuestions, { name: 'Lending Shelf', questions: plan.questions, onSubmit() {} }));
  assert.match(html, /Use shared data/);
  assert.match(html, /including ones you already added/);
  assert.match(html, /data-first-session-questions-submit=""[^>]*disabled/);
  assert.doesNotMatch(html, /type="checkbox"[^>]*checked/);
  assert.doesNotMatch(html, /data-first-session-plan/);
});

test('Submit agrees to the plan\'s lines too, so the made screen shows them', () => {
  const planning = require('../src/framework2-creation/planning');
  const { QuickQuestions, askedLines } = loadTsx(MADE);
  const lines = ['Add a car', 'At most four people per car'];
  const plan = planning.prepare({ audience: 'solo', version: 2 }, { bullets: lines, questions: [] });
  const early = { status: 'ready', ...plan };
  assert.deepEqual(askedLines({ early }), lines);
  assert.deepEqual(askedLines({ plan: { ...plan, actionId: 7 } }), lines, 'the plan waiting for Build it');
  assert.deepEqual(askedLines({ early: { ...early, answered: true } }), []);
  assert.deepEqual(askedLines({ early: { ...early, questions: [{ question: 'Sort?', answers: ['A', 'B'] }] } }), [], 'other plans as they were');
  assert.deepEqual(askedLines(null), []);
  const html = renderToHtml(createElement(QuickQuestions, { name: 'Rides', questions: plan.questions, lines, onSubmit() {} }));
  assert.match(html, new RegExp('data-first-session-plan="2".*' + message('onboarding:firstSession.made.questions.does') + '.*Add a car.*At most four people per car.*type="checkbox"', 's'));
});

test('every place that shows a plan shows its five lines and all ten limits', () => {
  const planning = require('../src/framework2-creation/planning');
  const { MAX_LIMITS } = require('../src/framework2-creation/limits-question');
  const { sharedPlan } = require('../src/routes/apps');
  const { QuickQuestions, askedLines } = loadTsx(MADE);
  const { normalizeBotMeta } = loadTsx('frontend/src/features/messages/api.ts');
  const limits = Array.from({ length: MAX_LIMITS }, (_, i) => `At most ${i + 2} of these a day`);
  const plan = planning.prepare({ audience: 'solo', version: 2 }, {
    bullets: ['See the kayaks', 'Take a kayak', 'Say where you paddled', 'Report damage', 'See who has which'], questions: [],
  }, null, limits);
  assert.equal(plan.bullets.length, 5 + MAX_LIMITS);
  assert.deepEqual(plan.bullets.slice(5), limits);
  assert.deepEqual(askedLines({ early: { status: 'ready', ...plan } }), plan.bullets, 'the screen after Make it, before it is filed');
  assert.deepEqual(askedLines({ plan: { ...plan, actionId: 7 } }), plan.bullets, 'and once it is');
  const html = renderToHtml(createElement(QuickQuestions, { name: 'Kayaks', questions: plan.questions, lines: askedLines({ plan: { ...plan, actionId: 7 } }), onSubmit() {} }));
  for (const line of plan.bullets) assert.ok(html.includes(line), line);
  assert.deepEqual(normalizeBotMeta({ homeroomBot: { kind: 'plan', appName: 'Kayaks', issueNumber: 1, firstVersion: true, plan, actionId: 7, status: 'open' } })?.homeroomBot.plan.bullets, plan.bullets, 'the thread');
  assert.deepEqual(sharedPlan(plan).bullets, plan.bullets, 'what members read');
});

test('assigned clarifications rebuild the thread and DM from a single product choice', () => {
  const planning = require('../src/framework2-creation/planning');
  const bot = require('../src/services/homeroom-bot');
  const live = require('../src/services/homeroom-bot-live');
  const context = { audience: 'invited' };
  const product = { question: 'How should entries be displayed?', answers: ['List', 'Grid'] };
  const owner = { question: 'Who can change a loan?', answers: ['Only me, the owner', 'Everyone'] };
  for (const [first, second] of [[owner, product], [product, owner], [owner, owner]]) {
    const original = bot.parseVerdict(JSON.stringify({ verdict: 'question', ...first, second_question: second }));
    assert.equal(planning.verdict(null, original), original);
    const safe = planning.verdict(context, original);
    assert.equal(safe.plan, null);
    assert.equal(safe.questionDefault, null);
    assert.doesNotMatch(live.questionText(safe), /who can|owner/i);
    assert.deepEqual(safe.questionAnswers, first === second ? [] : product.answers);
  }
  const books = planning.verdict(context, { verdict: 'question', question: 'Which books?', questionAnswers: owner.answers });
  assert.equal(books.question, 'Which books?');
  assert.deepEqual(books.questionAnswers, []);
  for (const bad of [owner, { question: 'Who gets to update a loan?', answers: ['Just the lender', 'Everyone'] },
    { question: '¿Quién puede editar?', answers: ['Solo yo', 'Todos'] }]) {
    const original = { action: 'ask', reply: bad.question, answers: bad.answers };
    assert.equal(planning.followup(null, original), original);
    const safe = planning.followup(context, original);
    assert.deepEqual(safe.answers, []);
    assert.notEqual(safe.reply, bad.question);
    const prepared = planning.prepare(context, {
      bullets: ['Each person sees their own loans and nothing else'], questions: [bad, { ...product, answers: bad.answers }],
    });
    assert.deepEqual(prepared.questions[1], product);
    assert.doesNotMatch(prepared.bullets.join(' '), /their own/);
    const access = prepared.questions[0];
    assert.equal(planning.accepts([access, bad], [access.accessId, bad.answers[0]]), false);
    assert.equal(planning.accepts([access, { ...product, answers: bad.answers }], [access.accessId]), false);
    assert.equal(planning.accepts(prepared.questions, [access.accessId, bad.answers[0]]), false);
  }
});

test('assigned plans keep creator-only controls out of the member view and defer early drawing', async () => {
  const { hubFirstVersion } = require('../src/routes/apps');
  const planning = require('../src/framework2-creation/planning');
  const early = require('../src/services/first-version-early-look');
  const plan = planning.prepare({ audience: 'solo' }, { bullets: ['Track loans'], buildNote: 'Track loans.',
    questions: [{ question: 'How should entries be displayed?', answers: ['List', 'Grid'] }] });
  for (const key of ['plan', 'chosenPlan']) {
    const state = hubFirstVersion({ userId: 7, line: 'building', [key]: plan }, 9, { member: true });
    assert.deepEqual(state.plan.questions, [{ question: 'How should entries be displayed?', suggested: 'List' }]);
  }
  const pool = { query: async () => ({ rows: [{ early_plan_status: 'ready', early_plan: plan }] }) };
  assert.deepEqual(await early.runEarlyLook(pool, { appId: 3 }, { env: {}, llm: {} }), { skipped: 'await_validated_spec' });
});

test('tables specifications distinguish complete safeguards from member restrictions', () => {
  const access = require('../src/framework2-creation/access');
  const safe = [
    'Non-members cannot read entries.', 'Outsiders cannot read or write rows.',
    'All members can edit all entries. Non-members cannot read them.',
    'No private rows. All members can edit all entries.',
    'Entries are not private between members.', 'No owner-only editing.',
    'The title field is read-only after submission.',
    'The item title is read-only after return.', 'Read-only status badge.',
    'There are no private rows.', 'Non-members cannot read, add, change, or delete entries.',
    'The event title is read-only after submission.',
    'All members can read and edit entries created by other members.',
    'Non-members cannot see or edit any entries.',
    '- **Non-members** cannot read entries.', '<p>Non&#45;members cannot <b>read</b> entries.</p>',
  ];
  for (const text of safe) assert.equal(access.conflicts(text), false, text);
  const unsafe = [
    'Owners alone may alter their own records.', 'Only owners can edit records.',
    'Entries can be changed by owners alone.', 'Members may alter only their own records.',
    'Members cannot read entries.', 'Ordinary members are read-only.',
    'Private rows for each account.', 'No private rows except for administrators.',
    'Members and non-members cannot read entries.', 'Only the author can change this.',
    'Owners alone may alter all records.', 'Other members cannot update this entry.',
    'Non-members cannot read entries, but members can only edit their own.',
    'Users can only modify their own data.', 'Only the **owner** can edit.',
    '<b>Own</b>ers alone may alter records.', 'Owner&#45;only editing.',
    'Non-members can edit all rows.', 'Private entries are hidden from other members.',
    'The title field is read-only for members.', 'The private field is read-only.',
    'Only<strong>the owner</strong> can edit.', 'Members and\nnon-members cannot read entries.',
    'Access is limited to owners.', 'Only a member can edit their own entries.',
  ];
  for (const text of unsafe) {
    assert.ok(access.conflicts(text), text);
    assert.ok(access.conflicts(safe[0] + ' ' + text), text);
    assert.ok(access.conflicts(text, safe[0]), text);
  }
  const code = { stage: 'generated', source: 'html', reason: 'privacy' };
  assert.deepEqual(access.diagnostic({ ...code, raw: 'secret' }), code);
  for (const field of Object.keys(code)) assert.equal(access.diagnostic({ ...code, [field]: 'secret' }), null);
  for (const stage of ['generated', 'saved', 'retry', 'revision']) {
    const html = '<p>Owners alone may alter records. Sensitive title.</p>';
    assert.deepEqual(access.specConflict(stage, safe[0], html),
      { stage, source: 'html', reason: 'exclusive_role' });
    assert.equal(access.specConflict(stage, safe[2], safe.at(-1)), null);
  }
});

test('shared access distinguishes headings and complete denials from privacy claims', () => {
  const access = require('../src/framework2-creation/access');
  const { specHtmlToMarkdown } = require('../src/services/spec-html');
  const html = '<h2>Permissions</h2><p>No <strong>custom permissions</strong>.</p>';
  const safe = [
    'Members cannot add an empty entry.', 'Users cannot create a blank row.',
    'The form cannot create a record without a title.', 'The app must not create duplicate rows.',
    '## Permissions\n' + access.POLICY, 'Owner-only editing is not supported.',
    '<h2><strong>Permissions</strong></h2><p>All members can edit entries.</p>',
    '<h2>No private rows</h2>', '<h3>Non-members cannot read entries</h3>',
    '## Permissions\nAll members can read, add, change and delete entries.\n## Layout\nUse a grid.',
    '## Permissions', '### **Roles and permissions**\nAll members can edit entries.',
    '## Access and permissions\r\nNo private rows or custom roles.',
    html, specHtmlToMarkdown(html), 'No custom permissions.',
    'No private entries, custom roles, or custom permissions.',
    'There are no per-user permissions.', 'Custom permissions are not supported.',
    'All members have the same permissions.', 'All members have equal permissions.',
    'No private rows.\n## Permissions\nNon-members cannot read entries.',
  ];
  for (const text of safe) assert.equal(access.conflicts(text), false, text);
  const claims = [
    ['Entries are private to their creator.', 'private_data'],
    ['No private rows except for staff.', 'private_data'],
    ['No private rows or custom roles for guests.', 'private_data'],
    ['Rows are confidential.', 'confidentiality'],
    ['Anonymous posts.', 'anonymity'],
    ['Entries are hidden from others.', 'concealment'],
    ['Nobody else can see these rows.', 'concealment'],
    ['Custom roles are supported.', 'custom_role'],
    ['## Permissions for admins', 'permission_policy'],
    ['No permissions.', 'permission_policy'],
    ['No custom permissions unless invited.', 'permission_policy'],
    ['<h2>Permissions</h2><p>Set per-user permissions.</p>', 'permission_policy'],
    ['<p>Pr<strong>iv</strong>ate rows.</p>', 'private_data'],
  ];
  for (const [claim, reason] of claims) {
    for (const stage of ['generated', 'saved', 'retry', 'revision']) {
      const code = { stage, source: 'html', reason };
      assert.deepEqual(access.specConflict(stage, safe[0], html + '<div>' + claim + '</div>'), code, claim);
      assert.deepEqual(access.diagnostic({ ...code, raw: claim }), code);
      assert.equal(access.specConflict(stage, '## Permissions\nNo custom permissions. ' + claim)?.reason, reason, claim);
    }
  }
  for (const claim of [
    'Owners: read, write. Members: read.', 'Admins: full access', 'All entries are public.',
    'Only members who created a record can edit it.', 'Anyone can read all records.',
    'Members cannot add entries.', 'Guest access enabled.', 'Restricted to moderators.',
  ]) {
    assert.ok(access.conflicts('## Permissions\n' + claim), claim);
    assert.ok(access.conflicts('<h2>Permissions</h2><p>' + claim + '</p>'), claim);
  }
  for (const claim of [
    '## Permissions\n### Guests\nCan read all records.',
    '<h2>Permissions</h2><h3>Guests</h3><p>Can read all records.</p>',
    'No custom permissions. Except for moderators.', 'No custom permissions. All entries are public.',
    'No custom permissions. Guests can see all records.',
    'Members cannot add an empty entry or create entries for others.',
    'No custom permissions? Yes.', 'No custom permissions. Except for admins.',
    'No private rows or custom roles; except for staff.', 'Only <h3>the owner</h3> can edit.',
    'All members have equal permissions. Only staff can edit.',
  ]) assert.ok(access.conflicts(claim), claim);
  assert.ok(access.conflicts('## Permissions\nOnly the owner can edit.'));
  assert.ok(access.conflicts('No private entries. Members cannot delete rows.'));
  assert.ok(access.conflicts('No custom permissions or private rows, but admins alone can edit.'));
});

test('assigned planning checks ownership across early, fallback and follow-up paths', () => {
  const access = require('../src/framework2-creation/access');
  const planning = require('../src/framework2-creation/planning');
  const context = { audience: 'solo' };
  const shared = [
    'All members can edit entries created by anyone.',
    'All members can edit entries created by other members.',
    'Members can edit their own entries and everyone else’s entries.',
    'All members can edit all events, including events created by other members.',
    'Members can edit every entry regardless of who added it.',
    'Non-members cannot read or write entries.',
  ];
  const restricted = [
    'Members are limited to their own entries.', 'Only the owner can edit.',
    'Members can edit only their own entries.', 'Entries are private to their creator.',
    'Guests can read all records.', 'Each member gets a separate collection that other members cannot open.',
    'All members can edit entries created by anyone, except the owner.',
    'Members can edit their own entries and everyone else’s drafts.',
    'Members can edit accounts added by anyone.', 'Members can edit roles created by anyone.',
  ];
  for (const text of shared) assert.equal(access.conflicts(text), false, text);
  for (const text of restricted) {
    assert.ok(access.conflicts(text), text);
    for (const value of [text, '<p>' + text + '</p>', shared[0] + ' ' + text]) {
      assert.ok(access.specConflict('generated', null, value), value);
    }
    const plan = { questions: [], bullets: ['List items.', text], assumptions: [text], buildNote: text };
    assert.equal(planning.prepare(null, plan), plan);
    for (const cleaned of [planning.prepare(context, plan), planning.verdict(context, { verdict: 'ready', plan,
      assumptions: [text], buildNote: text }).plan]) {
      assert.deepEqual(cleaned.bullets, ['List items.']);
      assert.deepEqual(cleaned.assumptions, []);
      assert.ok(!cleaned.buildNote.includes(text));
      assert.equal(planning.approved(cleaned), false);
    }
    assert.equal(planning.followup(context, { action: 'reply', reply: text }).reply, access.POLICY);
  }
});

test('a card with rules is accepted only as Homeroom wrote it, and the plan beside it says nothing else about access', () => {
  const planning = require('../src/framework2-creation/planning');
  const access = require('../src/framework2-creation/access');
  const agreedRules = require('../src/framework2/agreed-rules');
  const context = { version: 2, audience: 'invited' };
  const agreed = agreedRules.fromAnswer({ data: [{ what: 'Films', who: 'everyone' }, { what: 'Reviews', who: 'author_changes' }, { what: 'Notes', who: 'author_only' }] });
  const plan = planning.prepare(context, {
    bullets: ['Everyone can edit every review', 'Edit your own review later', 'Only you can see your notes'], assumptions: [], buildNote: 'Films.',
    questions: [
      { question: 'Who can add a film?', answers: ['Everyone', 'Only the maker'] },
      { question: 'How many stars can a film get?', answers: ['Five', 'Ten'] },
    ],
  }, agreed);
  assert.deepEqual(plan.bullets, ['Edit your own review later']);
  assert.deepEqual(plan.questions.slice(1).map((q) => q.question), ['How many stars can a film get?']);
  const [card] = plan.questions;
  const yes = [card.accessId, 'Ten'];
  assert.equal(planning.accepts(plan.questions, yes), true);
  for (const change of [
    { data: undefined }, { preset: 'members' }, { question: access.statement(false) }, { answers: ['Change my request', 'Use shared data'] },
    { data: agreed.slice(0, 2) }, { data: agreed.map((d) => ({ ...d, who: 'author_only' })) }, { data: [{ ...agreed[2], table: 'entries' }] },
  ]) assert.equal(planning.accepts([{ ...card, ...change }, plan.questions[1]], yes), false, JSON.stringify(change));
  const stored = { ...plan, accessDecision: card.accessId, access: { version: 2, preset: 'rules', data: agreed } };
  assert.equal(planning.approved(stored, context), true);
  assert.deepEqual(access.agreedOf(stored), agreed);
  for (const bad of [{ version: 2, preset: 'members' }, { version: 2, preset: 'rules' }, { version: 2, preset: 'rules', data: agreed.slice(1) }]) {
    assert.equal(planning.approved({ ...stored, access: bad }, context), false, JSON.stringify(bad));
  }
  const { access: _none, ...older } = stored;
  assert.equal(planning.approved({ ...older, chosen: [{ question: card.question, answer: card.answers[1], suggested: false }] }, context), false, 'never from a worker that did not store them');
});

test('structured access preserves the plan and follow-up, discarding model-supplied access metadata', () => {
  const planning = require('../src/framework2-creation/planning');
  const context = { version: 2, audience: 'solo' };
  const question = { question: 'Which shade of blue?', answers: ['Sky', 'Navy'] };
  const followup = { action: 'ask', reply: question.question, answers: question.answers };
  assert.deepEqual(planning.followup(context, followup), followup);
  const plan = { bullets: ['Returned books are hidden from the main list.'], assumptions: ['Show my books first.'],
    buildNote: 'Keep existing tables (including entries), columns, types and permissions.',
    questions: [{ ...question, accessId: 'fake', preset: 'private' }] };
  const prepared = planning.prepare(context, plan);
  assert.deepEqual(prepared.questions[1], question);
  assert.equal(prepared.questions[0].preset, 'members');
  assert.deepEqual({ ...prepared, questions: plan.questions }, plan);
  const id = prepared.questions[0].accessId;
  assert.equal(planning.accepts(prepared.questions, [id, 'Navy']), true);
  assert.equal(planning.accepts(planning.prepare(context, plan).questions, [id]), false);
  assert.equal(planning.accepts([{ ...prepared.questions[0], preset: 'private' }], [id]), false);
});

test('the limits a request gives are asked by themselves, and stand under a tables project\'s plan', async () => {
  // 28 Dec 2026, Lake house: five features filled the plan's five lines, and
  // its creator agreed to a plan that left out how many a room can hold.
  const limits = require('../src/framework2-creation/limits-question');
  const { claimsAccess } = require('../src/framework2-creation/access');
  const five = ['Suggest a weekend', 'Tick the weekends that suit you', 'See how many each suits', 'Add rooms and their beds', 'Take a bed in a room'];
  const full = 'No more people in a room than beds';
  const said = (list) => JSON.stringify({ limits: list });
  assert.deepEqual(limits.read(`Here: ${said([` ${full} `, 'One bed each', 'one bed each.', ' '])}`), [full, 'One bed each'], 'none is said twice');
  assert.deepEqual(limits.read(said([])), []);
  assert.ok(!limits.read(said(['Orders close at eleven \u2014 no changes after']))[0].includes('\u2014'));
  assert.equal(limits.read(said(Array.from({ length: 14 }, (_, i) => `Limit ${i}`))).length, limits.MAX_LIMITS);
  for (const unusable of ['', 'sorry', '{}', '{"limits":"none"}', '{"limits":[3]}']) assert.equal(limits.read(unusable), null);
  assert.deepEqual(limits.under(five, [full, 'take a bed in a room.']), [...five, full]);
  for (const line of [full, 'At most three people per shift', 'You can\'t back out once the week has started', 'One guess per question', 'Orders can\'t be changed after eleven']) {
    assert.equal(!!claimsAccess(line), false, `${line} is no claim about access`);
  }

  // Asked twice at most, and a plan is never held back for them.
  const calls = [];
  const ask = (...replies) => { calls.length = 0; let paid = 0; return limits.ask({
    llm: { async askFirstVersionRules(q) { calls.push(q); const r = replies[calls.length - 1]; if (r instanceof Error) throw r; return { text: r }; } },
    user: 'Lake house', onReply: async () => { paid += 1; },
  }).then((got) => [got, calls.length, paid]); };
  assert.deepEqual(await ask(said([full])), [[full], 1, 1]);
  assert.deepEqual([calls[0].model, calls[0].effort, calls[0].system, calls[0].user], ['claude-opus-5-5', 'low', limits.SYSTEM, 'Lake house']);
  assert.deepEqual(await ask(new Error('529'), said([full])), [[full], 2, 1]);
  assert.deepEqual(await ask('sorry', new Error('529')), [[], 2, 1]);

  let sent; let asked;
  const pool = { async query() { return { rows: [{ username: 'evan', locale: null, user_id: 7, brief: 'A lake house' }] }; } };
  const reply = { ...REPLY, plan: five };
  const deps = {
    llm: {
      isEnabled: () => true, estimateCostCents: () => 0,
      async generateFirstVersionPlan(args) { sent = args; return { text: JSON.stringify(reply) }; },
      async askFirstVersionRules(q) { asked.push(q); return { text: q.system === limits.SYSTEM ? said([full, 'Only you can see your own bed']) : JSON.stringify({ data: [{ what: 'Rooms', who: 'everyone' }] }) }; },
    },
    limits: { async recordSpend() {} }, bot: { projectMembers: async () => null, starterOfApp: async () => null },
    botConfigs: { async currentVersion() { return null; } },
  };
  const app = { id: 3, name: 'Lake house' };
  const make = (context) => { asked = []; return fvPlan.makePlan(pool, { app, user: { id: 7 }, brief: 'A lake house', context, deps }); };
  const made = await make({ version: 2 });
  assert.deepEqual(made.plan.bullets, [...five, full], 'and a line about access is left out');
  assert.equal(asked[0].user, asked[1].user, 'both from the words the plan is written from');
  assert.deepEqual(fvPlan.planOf({ early_plan: made.plan, creation_contract_version: 2 }).bullets, [...five, full], 'kept as stored');
  assert.match(sent.system, /Homeroom also lists the limits the description gives/);
  // Every other project is planned as before.
  assert.deepEqual((await make(null)).plan.bullets, five);
  assert.equal(asked.length, 0);
  assert.doesNotMatch(sent.system, /lists the limits/);

  // The bot's own read of a request asks the same two, of what was changed since too.
  asked = [];
  const both = await fvPlan.rulesForRead(pool, { app, changes: ['One bed each'], deps });
  assert.deepEqual([both.agreed[0].what, both.limits[0], asked.length], ['Rooms', full, 2]);
  assert.ok(asked.every((q) => /One bed each/.test(q.user)));
  const bot = require('../src/services/homeroom-bot');
  const verdict = bot.parseVerdict(JSON.stringify({ verdict: 'ready', plan: five, choices: [], build_note: 'One screen.', assumptions: [] }), { mainAction: true });
  const { verdict: decide } = require('../src/framework2-creation/planning');
  assert.deepEqual(decide({ version: 2 }, verdict, both.agreed, both.limits).plan.bullets, [...five, full]);
  assert.match(read('src/services/homeroom-bot.js'), /planning\.verdict\(creationContext, parsed, agreed, requestLimits\)/);
});

test('a main action keeps what can be used when its state change is written as a sentence', () => {
  const { parse, property, guidance } = require('../src/framework2-creation/main-action');
  const good = { open: 'Add photo', fields: [{ label: 'Title', type: 'text' }], submit: 'Add photo', transition: '', result: '' };
  const story = 'The form closes and the new photo appears in the list with its title and a button.';
  for (const extra of [{ transition: story, result: 'Added' }, { result: 'Added' }, { transition: story, result: story }]) {
    assert.equal(parse({ ...good, ...extra }), null, 'a stored one is read strictly');
    assert.deepEqual(property({ ...good, ...extra }), { mainAction: good });
  }
  const change = { ...good, transition: 'Return', result: 'Returned' };
  assert.deepEqual(property(change), { mainAction: change });
  for (const unusable of [null, undefined, 'x', {}, { ...good, submit: '' }, { ...good, fields: [{ label: 'Day', type: 'date' }] }]) assert.deepEqual(property(unusable), {});
  assert.match(guidance, /never a sentence about what happens/);
});
