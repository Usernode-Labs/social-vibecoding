// The Homeroom bot writes a spec before it builds, the way a person's dev
// session does: a read-only scout turn in the build's own session, stored as
// that session's spec doc, then handed to the build as authoritative. On a
// live app the spec is posted on the issue as soon as it is written (a
// GitHub comment and a spec card in the thread) and on the proposal once it
// is up. For reference only: the build never waits on it. A build that is
// not proposed (the benchmark's, `propose: false`) writes one too, and
// shows it to nobody.
//
// Run with: node --test tests/homeroom-bot-spec.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const bot = require('../src/services/homeroom-bot');
const live = require('../src/services/homeroom-bot-live');
const { firstPerson } = require('../src/services/homeroom-bot-words');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const APP = { id: 9, slug: 'rss-reader-4113da', name: 'RSS', repo_url: 'https://github.com/usernode-bot/rss', self_hosted: false };
const REPO = { owner: 'usernode-bot', repo: 'rss' };
const BOT = { id: 77, username: 'homeroom_bot' };
const SPEC = [
  '# Hourly feed refresh',
  '',
  'Feeds refresh on their own every hour.',
  '',
  '## User-facing changes',
  'Feeds update without pressing Refresh.',
  '',
  '## Technical implementation',
  'Schedule the poller in `server/poller.js`.',
].join('\n');

function harness({ spec = SPEC, specHang = false, onSpecThrows = false, recorded = true } = {}) {
  const calls = {
    order: [], published: [], stopped: [], stoppedJournals: [], stamped: [], ensured: 0, prompts: {}, loops: {}, promoted: [],
  };
  // The turn on the session, as execInWorker records it (chat_sessions.
  // active_turn): its id and its journal. `recorded: false` is a turn whose
  // record was not written yet.
  let activeTurn = null;
  const pool = {
    async query(sql, params) {
      const s = String(sql);
      if (/INSERT INTO chat_sessions/.test(s)) return { rows: [{ id: 5001, app_id: APP.id, user_id: BOT.id }] };
      if (/SELECT active_turn FROM chat_sessions/.test(s)) return { rows: [{ active_turn: activeTurn }] };
      if (/SET active_turn = jsonb_set\(active_turn/.test(s)) { calls.stamped.push(params); return { rows: [{ id: params[0] }], rowCount: 1 }; }
      return { rows: [] };
    },
  };
  let release;
  const hung = new Promise((r) => { release = r; });
  calls.release = () => release();
  const router = express.Router();
  router.post('/api/sessions/:id/promote', (req, res) => { calls.promoted.push(req.params.id); res.json({ ok: true, prNumber: 42 }); });
  // Like the real worker (#937): a stop by session (stopTurn) stays pending
  // on it, and a dispatch no work item owns is skipped, exit 143 and no
  // work, while it is. A stop by journal (stopTurnByJournal) kills only
  // that turn and leaves no flag behind.
  let pendingStop = false;
  const deps = {
    worker: {
      async ensureWorkerImage() {},
      async ensureWorker() { calls.ensured += 1; return 'usernode-worker-5001'; },
      async execInWorker(_id, opts) {
        if (pendingStop && !opts.owner) {
          calls.order.push(`skipped:${opts.mode}`);
          return { exitCode: 143 };
        }
        calls.order.push(`exec:${opts.mode}`);
        calls.prompts[opts.mode] = opts.prompt;
        if (recorded) activeTurn = { turnId: `turn-${opts.mode}`, journal: `/home/node/.claude/turn-${opts.mode}.log`, mode: opts.mode };
        if (opts.mode === 'scout') opts.onProgress('Waiting on a command for 40s: rg -n poller');
        return opts.mode === 'scout' ? { lastResultText: spec } : { pushOk: true, ahead: 1, sha: 'a'.repeat(40) };
      },
      stopTurn(id) { calls.stopped.push(id); pendingStop = true; release(); return Promise.resolve(); },
      async stopTurnByJournal(id, journal) { calls.stopped.push(id); calls.stoppedJournals.push(journal); release(); return 'stopped'; },
      clearPendingStop(id) { calls.order.push(`clear:${id}`); pendingStop = false; },
    },
    sessions: {
      async runCodexAttemptLoop(args) {
        calls.loops[args.mode] = args;
        const r = await args.dispatchOnce({});
        if (args.mode === 'scout' && specHang) await hung;
        return { result: r, error: null, estimatedCostUsd: args.mode === 'scout' ? 0.01 : 0.05 };
      },
      async persistScoutPublication(args) { calls.published.push(args); return { specVersion: 3 }; },
    },
    agentTurn: { async resolveCodexRuntimeContext() { return {}; } },
    sessionLifecycle: { async ensureSessionBranch({ sessionId }) { return { branchName: `homeroom_bot/s${sessionId}` }; } },
    votesRouter: router,
  };
  const onSpec = async (s) => {
    calls.order.push('onSpec');
    calls.spec = s;
    if (onSpecThrows) throw new Error('GitHub is down');
  };
  return { pool, deps, calls, onSpec };
}

const ARGS = {
  config: {}, bot: BOT, app: APP, repo: REPO, issueNumber: 12,
  issue: { title: 'Refresh feeds every hour' }, seed: 'Please work on GitHub issue #12.',
  buildNote: 'Add an hourly refresh to the feed poller.', turnBudgetMs: 20 * 60 * 1000, model: 'z-ai/glm-5.3-flash',
};

// ── The spec turn, and the build that works from it ─────────────────────

test('a spec is written first, read-only, stored as the session\'s spec doc, posted, then built from', async () => {
  const h = harness();
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, onSpec: h.onSpec });
  assert.deepEqual(h.calls.order, ['exec:scout', 'onSpec', 'clear:5001', 'exec:build'], 'posted before the build, and not waited on beyond the post');

  const scout = h.calls.loops.scout;
  assert.equal(scout.telemetryComponent, 'homeroom_bot_spec');
  assert.equal(scout.resumeThreadId, null);
  const sp = h.calls.prompts.scout;
  assert.match(sp, /PLAN MODE/);
  assert.match(sp, /do not edit, create, delete, commit, or push/);
  assert.match(sp, /"## User-facing changes" then\n\s*"## Technical implementation"/);
  assert.match(sp, /Do not write a "### Questions"/, 'unattended: nobody is there to answer');
  assert.match(sp, /Add an hourly refresh to the feed poller\./, 'from the triage\'s plan');
  assert.match(sp, /DESIGN BRIEF/, 'the same design brief every scout gets');

  assert.deepEqual(h.calls.published, [{
    pool: h.pool, sessionId: 5001, content: SPEC, hadSpec: false,
    agentBackend: 'codex_openrouter', agentModel: 'z-ai/glm-5.3-flash',
  }], 'spec_md, a numbered version, and the card in the session\'s own transcript');
  assert.deepEqual(h.calls.spec, { sessionId: 5001, version: 3, specMd: SPEC });

  const bp = h.calls.prompts.build;
  assert.ok(bp.includes(`==== SPEC (written for this request just before this build; authoritative for what to build) ====\n\n${SPEC}\n\n==== END SPEC ====`));
  assert.match(bp, /where they differ,\nthe spec wins/);
  assert.equal(h.calls.loops.build.telemetryComponent, 'homeroom_bot_build');

  assert.deepEqual(out, {
    ok: true, sessionId: 5001, prNumber: 42, branchName: 'homeroom_bot/s5001', sha: 'a'.repeat(40), commits: 1,
    costUsd: 0.060000000000000005, specMd: SPEC, specVersion: 3,
    // Each stage's own cost on its model (services/stage-costs.js).
    stageCosts: { spec: { usd: 0.01, model: 'z-ai/glm-5.3-flash' }, build: { usd: 0.05, model: 'z-ai/glm-5.3-flash' } },
    // #6209: this harness has no GitHub client, so the document check keeps
    // the links and says so.
    docOnly: false,
  });
});

test('a spec starts at its title: what the model said before it is dropped (#3385)', async () => {
  const chatty = harness({ spec: `All the code I need is verified. Writing the plan now.\n\n${SPEC}` });
  const out = await live.buildAndPropose({ pool: chatty.pool, deps: chatty.deps, ...ARGS, onSpec: chatty.onSpec });
  assert.equal(out.specMd, SPEC);
  assert.equal(chatty.calls.published[0].content, SPEC, 'stored, and so posted, from the title on');
  assert.equal(live.specFromTitle('# T\nbody'), '# T\nbody', 'a spec that starts with its title is untouched');
  assert.equal(live.specFromTitle('No title at all.\n## User-facing changes\nx'), 'No title at all.\n## User-facing changes\nx',
    'no title, nothing dropped');
  assert.equal(live.specFromTitle('x\n## Not a title\n# Title\ny'), '# Title\ny', 'a ## heading is not the title');
  const far = `${'line\n'.repeat(50)}# Late title\nbody`;
  assert.equal(live.specFromTitle(far), far, 'a title far down is part of the text, not a spec after chatter');
});

test('a spec wrapped in one fence is unwrapped; a spec that is really an API error is no spec', async () => {
  const fenced = harness({ spec: `\`\`\`markdown\n${SPEC}\n\`\`\`` });
  const a = await live.buildAndPropose({ pool: fenced.pool, deps: fenced.deps, ...ARGS, onSpec: fenced.onSpec });
  assert.equal(a.specMd, SPEC);

  const broken = harness({ spec: 'API Error: Connection lost mid-response' });
  const b = await live.buildAndPropose({ pool: broken.pool, deps: broken.deps, ...ARGS, onSpec: broken.onSpec });
  assert.equal(b.ok, true, 'the build goes ahead from the plan');
  assert.equal(b.specMd, undefined);
  assert.deepEqual(broken.calls.order, ['exec:scout', 'clear:5001', 'exec:build'], 'nothing posted');
  assert.deepEqual(broken.calls.published, []);
  assert.doesNotMatch(broken.calls.prompts.build, /==== SPEC/);

  const empty = harness({ spec: '   ' });
  const c = await live.buildAndPropose({ pool: empty.pool, deps: empty.deps, ...ARGS, onSpec: empty.onSpec });
  assert.equal(c.ok, true);
  assert.deepEqual(empty.calls.order, ['exec:scout', 'clear:5001', 'exec:build']);
});

test('a post that fails does not stop the build', async () => {
  const h = harness({ onSpecThrows: true });
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, onSpec: h.onSpec });
  assert.equal(out.ok, true);
  assert.deepEqual(h.calls.promoted, ['5001']);
  assert.equal(out.specMd, SPEC);
});

test('the spec has a clock of its own, shorter than the build\'s; a stopped spec gets a fresh worker and the build goes on', async (t) => {
  const h = harness({ specHang: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, onSpec: h.onSpec });
  for (let i = 0; i < 200 && !h.calls.order.includes('exec:scout'); i += 1) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(live.SPEC_TURN_MAX_MS - 1);
  assert.deepEqual(h.calls.stopped, [], 'still inside its ten minutes');
  t.mock.timers.tick(1);
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  if (!h.calls.stopped.length) h.calls.release();
  const out = await running;
  assert.deepEqual(h.calls.stopped, [5001], 'stopped at ten minutes, not the build\'s twenty');
  // Only the spec's own turn, by its journal: a turn started after it is
  // never the one ended, and no stop is left pending on the session.
  assert.deepEqual(h.calls.stoppedJournals, ['/home/node/.claude/turn-scout.log']);
  // Why is saved on the turn's record first, so restart recovery reads the
  // 143 as the time-out it was (live.botStopOf).
  assert.equal(h.calls.stamped.length, 1);
  assert.deepEqual(h.calls.stamped[0].slice(0, 3), [5001, 'turn-scout', 'botStop']);
  assert.equal(JSON.parse(h.calls.stamped[0][3]).why, 'time_limit');
  assert.equal(h.calls.ensured, 2, 'stopping a turn takes its container, so the build gets a new one');
  assert.equal(out.ok, true);
  assert.equal(out.specMd, undefined);
  assert.deepEqual(h.calls.order, ['exec:scout', 'clear:5001', 'exec:build'],
    'the spec\'s stop is cleared, so the build is dispatched rather than skipped (#3396)');
  assert.equal(out.specNote,
    'no spec (the spec ran past its time limit; last activity: Waiting on a command for 40s: rg -n poller); the build worked from the plan',
    'why there was no spec, and what it was doing');
});

test('a spec stopped before its turn was recorded is stopped by its session, and the build still goes on', async (t) => {
  const h = harness({ specHang: true, recorded: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, onSpec: h.onSpec });
  for (let i = 0; i < 200 && !h.calls.order.includes('exec:scout'); i += 1) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(live.SPEC_TURN_MAX_MS);
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  if (!h.calls.stopped.length) h.calls.release();
  const out = await running;
  assert.deepEqual(h.calls.stopped, [5001]);
  assert.deepEqual(h.calls.stoppedJournals, [], 'no journal to stop it by');
  assert.deepEqual(h.calls.stamped, [], 'no record to save why on');
  // The stop by session leaves a stop pending on it (#937), cleared before
  // the build's turn so it is not skipped (#3396).
  assert.deepEqual(h.calls.order, ['exec:scout', 'clear:5001', 'exec:build'], 'the build is dispatched, not skipped');
  assert.equal(out.ok, true);
});

test('a longer spec clock is honoured: the platform\'s spec runs to its own cap (#3396)', async (t) => {
  const h = harness({ specHang: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = live.buildAndPropose({
    pool: h.pool, deps: h.deps, ...ARGS, turnBudgetMs: 40 * 60 * 1000, specBudgetMs: 2 * live.SPEC_TURN_MAX_MS, onSpec: h.onSpec,
  });
  for (let i = 0; i < 200 && !h.calls.order.includes('exec:scout'); i += 1) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(2 * live.SPEC_TURN_MAX_MS - 1);
  assert.deepEqual(h.calls.stopped, [], 'still inside its twenty minutes');
  t.mock.timers.tick(1);
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  if (!h.calls.stopped.length) h.calls.release();
  const out = await running;
  assert.deepEqual(h.calls.stopped, [5001], 'stopped at twenty minutes');
  assert.equal(out.ok, true);
});

test('a good spec carries no note; a failed one says why the build worked from the plan', async () => {
  const h = harness();
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, propose: false });
  assert.equal(out.specNote, undefined);
  const broken = harness({ spec: 'API Error: Connection lost mid-response' });
  const b = await live.buildAndPropose({ pool: broken.pool, deps: broken.deps, ...ARGS, propose: false });
  // #6867: a failed plan turn keeps the provider's own first line with its
  // run, as a failed build turn does ("it ended on an API error: …").
  assert.equal(b.specNote, 'no spec (the spec turn ended on an API error: API Error: Connection lost mid-response); the build worked from the plan');
});

test('the build session is linked to its run before any turn runs, so a restart can find it (#3401)', async () => {
  const h = harness();
  const seen = [];
  h.deps.worker.ensureWorker = async () => { seen.push('worker'); return 'usernode-worker-5001'; };
  const out = await live.buildAndPropose({
    pool: h.pool, deps: h.deps, ...ARGS, propose: false, onSession: async (session) => { seen.push(`linked:${session.id}`); },
  });
  assert.equal(out.ok, true);
  assert.deepEqual(seen, ['linked:5001', 'worker'], 'linked first');

  const broken = harness();
  const b = await live.buildAndPropose({
    pool: broken.pool, deps: broken.deps, ...ARGS, propose: false, onSession: async () => { throw new Error('db down'); },
  });
  assert.equal(b.ok, true, 'a failed link does not stop the build');
});

test('a spec a recovered spec turn wrote is built from as it is: no second spec turn (#3401)', async () => {
  const h = harness();
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, propose: false, presetSpec: SPEC });
  assert.deepEqual(h.calls.order, ['clear:5001', 'exec:build'], 'no spec turn');
  assert.deepEqual(h.calls.published, [], 'a build that is not proposed stores nothing');
  assert.ok(h.calls.prompts.build.includes(`==== SPEC (written for this request just before this build; authoritative for what to build) ====\n\n${SPEC}\n\n==== END SPEC ====`));
  assert.equal(out.specMd, SPEC, 'the run still records the spec it was built from');
});

test('a live build from a plan recovery kept stores it on its session and says it once', async () => {
  // The process that wrote the plan went with the restart before it could
  // post it, so the build that goes on from it is the one to say it.
  const h = harness();
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, onSpec: h.onSpec, presetSpec: SPEC });
  assert.deepEqual(h.calls.order, ['onSpec', 'clear:5001', 'exec:build'], 'no spec turn, and the plan said once');
  assert.equal(h.calls.published.length, 1, 'stored on this session');
  assert.equal(h.calls.published[0].content, SPEC);
  assert.deepEqual(h.calls.spec, { sessionId: 5001, version: 3, specMd: SPEC });
  assert.equal(out.specMd, SPEC);
  assert.equal(out.specVersion, 3, 'so the proposal carries it too');
});

test('readSpec reads a spec turn\'s message the way the build does', () => {
  assert.deepEqual(live.readSpec(`Writing it now.\n${SPEC}`), { ok: true, specMd: SPEC });
  assert.deepEqual(live.readSpec('BLOCKED: no such screen'), { ok: false, blocked: 'no such screen', error: 'blocked: no such screen' });
  assert.deepEqual(live.readSpec('  '), { ok: false, error: 'the spec turn returned nothing' });
});

test('a build that is not proposed (the benchmark\'s) writes its spec too, and posts it nowhere', async () => {
  const h = harness();
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, propose: false });
  assert.equal(out.ok, true);
  assert.equal(out.specMd, SPEC);
  assert.equal(out.specVersion, 3);
  assert.deepEqual(h.calls.order, ['exec:scout', 'clear:5001', 'exec:build'], 'no onSpec: nothing is posted');
  assert.deepEqual(h.calls.promoted, []);
});

test('a failed build still says what it meant to build', async () => {
  const h = harness();
  h.deps.worker.execInWorker = async (_id, opts) => (opts.mode === 'scout' ? { lastResultText: SPEC } : { pushOk: true, ahead: 0 });
  const out = await live.buildAndPropose({ pool: h.pool, deps: h.deps, ...ARGS, propose: false });
  assert.equal(out.ok, false);
  assert.equal(out.specMd, SPEC);
  // A build turn that changed nothing is nudged once (buildNudgePrompt),
  // and the nudge is a build turn too: the spec's, the build's and the
  // nudge's turns are all the build's cost.
  assert.equal(out.noChange.nudged, true);
  assert.equal(out.costUsd, 0.11, 'every turn is the build\'s cost');
});

// ── What is posted ───────────────────────────────────────────────────────

test('the GitHub comment says what the spec is for and folds the document away', () => {
  const text = live.specCommentText(SPEC);
  // B6: no approval talk while it builds.
  // And no promise of a link later (nothing posts one there).
  assert.match(text, /^Homeroom bot wrote a plan for this request and is building it now\.\n/);
  assert.doesNotMatch(text, /linked here/);
  assert.ok(!/approve|proposal/i.test(text.split('<details>')[0]));
  assert.ok(text.includes(`<details><summary>The plan</summary>\n\n${SPEC}\n\n</details>`));
  const long = live.specCommentText('x'.repeat(70_000));
  assert.ok(long.length < 65_536, 'GitHub refuses a comment over 65,536 characters');
  assert.ok(!/—/.test(text));
});

test('the thread card is the same spec card a person\'s Share posts', () => {
  const card = live.specCard({ sessionId: 5001, version: 3, spec: SPEC, bot: BOT });
  assert.equal(card.msgType, 'spec_share');
  assert.deepEqual(card.metadata.specShare, {
    sessionId: 5001, version: 3, builtAt: null, commitSha: null, prNumber: null,
    title: 'Hourly feed refresh',
    snippet: SPEC.split('\n').slice(2).join('\n'),
    totalChars: SPEC.length,
    sharedBy: { id: 77, username: 'homeroom_bot' },
    // One request, one story: the request page draws the bot's sentence.
    botNote: 'building',
  });
  assert.equal(card.content, '📋 Plan v3: Hourly feed refresh. I\'m building it now.');
  assert.equal(live.specCard({ sessionId: 5001, version: 3, spec: SPEC, bot: BOT, proposed: true }).content,
    '📋 Plan v3: Hourly feed refresh.');
  assert.equal(live.specTitle('## Only a section\n# Real title'), 'Real title');
  assert.equal(live.specTitle('no title'), null);
});

test('#4612: an updated plan\'s card says so, and its metadata is the same card a Share posts', () => {
  const revised = live.specCard({ sessionId: 5001, version: 2, spec: SPEC, bot: BOT, proposed: true, revised: true });
  assert.equal(revised.content, '📋 Plan v2: Hourly feed refresh, updated for this change.');
  const first = live.specCard({ sessionId: 5001, version: 2, spec: SPEC, bot: BOT, proposed: true });
  assert.deepEqual(revised.metadata.specShare, first.metadata.specShare, 'the transcript shows the same card, as v2');
  assert.doesNotMatch(first.content, /updated/, 'the first card says what it always said');
  // A revised card is only ever a proposed one; without `proposed` the wording is unchanged.
  assert.doesNotMatch(live.specCard({ sessionId: 5001, version: 2, spec: SPEC, bot: BOT, revised: true }).content, /updated/);
});

test('#4612: the issue copy of an updated plan names the version and folds the document away', () => {
  const text = live.revisedSpecCommentText(SPEC, 2);
  assert.match(text, /^Homeroom bot updated the plan for this change to match \(version 2\)\.\n/);
  assert.ok(text.includes(`<details><summary>The plan</summary>\n\n${SPEC}\n\n</details>`), 'the same collapsed block the first plan was posted in');
  const long = live.revisedSpecCommentText('x'.repeat(70_000), 3);
  assert.ok(long.length < 65_536, 'GitHub refuses a comment over 65,536 characters');
  assert.ok(!/—/.test(text));
});

test('#4612: publishSpec says when the plan it stores is a revision', async () => {
  const published = [];
  const pool = { async query() { return { rows: [] }; } };
  const sessions = { async persistScoutPublication(args) { published.push(args); return { specVersion: 4 }; } };
  const session = { id: 5001 };
  assert.equal(await live.publishSpec({ pool, sessions, session, specMd: SPEC, model: 'm', revised: true }), 4);
  assert.equal(published[0].hadSpec, true, 'the transcript line says the plan was revised');
  assert.equal(await live.publishSpec({ pool, sessions, session, specMd: SPEC, model: 'm' }), 4);
  assert.equal(published[1].hadSpec, false, 'the first plan is stored as it always was');
});

// 18 Nov 2026, Saved Places request #8: three plan specs (sessions 13929,
// 13935, 13939), all version 1, so the rework was posted as "📋 Plan v1"
// again, right after the bot said version 1 was all it could see. A plan
// is numbered across every session its author planned the request in.
test('18 Nov 2026: a request planned again is its next plan version, and a build keeps the number of the plan it builds', async () => {
  const published = [];
  const queries = [];
  const pool = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      if (/AS top/.test(String(sql))) return { rows: [{ top: 2 }] };
      return { rows: [] };
    },
  };
  const sessions = { async persistScoutPublication(args) { published.push(args); return { specVersion: args.atLeastVersion || 1 }; } };
  // A new plan for request #8, which the bot planned twice before.
  assert.equal(await live.publishSpec({ pool, sessions, session: { id: 13940 }, specMd: SPEC, model: 'm' }), 3);
  assert.equal(published[0].atLeastVersion, 3, 'one past the request\'s newest plan');
  const top = queries.find((q) => /AS top/.test(q.sql));
  assert.deepEqual(top.params, [13940]);
  assert.match(top.sql, /cs\.user_id = me\.user_id AND cs\.id <> me\.id/, 'the same author\'s other sessions');
  assert.match(top.sql, /cs\.created_from_issue_number = me\.created_from_issue_number\s+OR me\.created_from_issue_number = ANY\(cs\.linked_issues\)/, 'for the same request');
  // The copy of the plan a build was told to build keeps that plan's number.
  queries.length = 0;
  assert.equal(await live.publishSpec({ pool, sessions, session: { id: 13939 }, specMd: SPEC, model: 'm', keepVersion: 2 }), 2);
  assert.equal(published[1].atLeastVersion, 2);
  assert.equal(queries.length, 0, 'its number is known: nothing to read');
  // A request planned once, or one that cannot be read, numbers as it always did.
  const fresh = { async query() { return { rows: [{ top: 0 }] }; } };
  await live.publishSpec({ pool: fresh, sessions, session: { id: 1 }, specMd: SPEC, model: 'm' });
  assert.equal('atLeastVersion' in published[2], false, 'the session\'s own next number');
  const down = { async query() { throw new Error('db is down'); } };
  await live.publishSpec({ pool: down, sessions, session: { id: 1 }, specMd: SPEC, model: 'm' });
  assert.equal('atLeastVersion' in published[3], false, 'a failed read never stops the plan being stored');
  // A revision's plan is the request's next version too.
  await live.publishSpec({ pool, sessions, session: { id: 13939 }, specMd: SPEC, model: 'm', revised: true });
  assert.equal(published[4].atLeastVersion, 3);
  assert.equal(published[4].hadSpec, true);

  // The version row takes that number, or its session's next, whichever is higher.
  const { snapshotSessionSpec } = require('../src/routes/sessions');
  const inserts = [];
  const db = { async query(sql, params) { inserts.push({ sql: String(sql), params }); return { rows: [{ version: 3 }] }; } };
  assert.equal(await snapshotSessionSpec(db, 13940, SPEC, { atLeastVersion: 3 }), 3);
  assert.match(inserts[0].sql, /GREATEST\(COALESCE\(\(SELECT MAX\(version\) FROM chat_session_specs WHERE session_id = \$1\), 0\) \+ 1, \$4::int\)/);
  assert.equal(inserts[0].params[3], 3);
  await snapshotSessionSpec(db, 13940, SPEC);
  assert.equal(inserts[1].params[3], 1, 'unset, the floor is 1: MAX(version)+1 as before');

  // The build passes the version of the plan it builds from, and the retry
  // of a first version the first try's.
  const bot = fs.readFileSync(path.join(__dirname, '..', 'src/services/homeroom-bot.js'), 'utf8');
  assert.match(bot, /\.\.\.\(presetSpec && Number\(builtFrom\?\.version\) > 0 \? \{ presetVersion: Number\(builtFrom\.version\) \} : \{\}\),/);
  assert.match(bot, /presetVersion: Number\(first\.specVersion\) > 0 \? Number\(first\.specVersion\) : \(buildArgs\.presetVersion \?\? null\),/);
  const liveSrc = fs.readFileSync(path.join(__dirname, '..', 'src/services/homeroom-bot-live.js'), 'utf8');
  assert.match(liveSrc, /keepVersion: presetVersion,/);
});

test('live.post puts the card in the thread and the full spec on GitHub', async () => {
  const sent = [];
  const comments = [];
  const pool = {
    async query(sql) {
      if (/INSERT INTO bot_posts/.test(String(sql))) return { rows: [{ id: 1, fresh: true, outcome: 'pending' }] };
      return /INSERT INTO homeroom_bot_posts/.test(String(sql)) ? { rows: [{ id: 1 }] } : { rows: [] };
    },
  };
  const ws = { async sendBotMessage(_p, appId, { onInsert, ...args }) { sent.push({ appId, ...args }); return { id: 200 }; } };
  const github = { async createIssueComment(_o, _r, n, body) { comments.push({ n, body }); return { id: 1, created_at: '2026-09-28T10:00:00Z' }; } };
  const card = live.specCard({ sessionId: 5001, version: 3, spec: SPEC, bot: BOT });
  const out = await live.post({
    pool, github, ws, app: APP, repo: REPO, issueNumber: 12, kind: 'spec', text: live.specCommentText(SPEC),
    sender: BOT, threadMessage: card,
  });
  assert.equal(out.githubCreatedAt, '2026-09-28T10:00:00Z', 'so the bot does not read its own comment as a change');
  assert.equal(comments[0].body, live.specCommentText(SPEC));
  assert.deepEqual(sent, [{
    // In Homeroom the card is the bot's own words (homeroom-bot-words.js).
    // With the post's mark; a retry finds it by its key (bot-post.js).
    appId: 9, user: BOT, content: firstPerson(card.content), metadata: { ...card.metadata, hrbotPost: 'post-1' },
    thread: { type: 'issue', ref: 12 }, msgType: 'spec_share',
  }]);
  assert.equal(sent[0].content, '📋 Plan v3: Hourly feed refresh. I\'m building it now.');
  // Progress is said untagged; a tag means the bot is asking you something.
  assert.equal(live.tagsPoster('spec'), false);
});

function actHarness() {
  const posts = [];
  const queries = [];
  const sent = [];
  const pool = { async query(sql, params) { queries.push({ sql: String(sql), params }); return { rows: [] }; } };
  const deps = {
    github: { getBotUsername: async () => 'usernode-bot', async fetchIssueComments() { return { comments: [] }; } },
    ws: { async sendBotMessage(_p, appId, args) { sent.push({ appId, ...args }); return { id: 300 }; } },
    threadContext: { async loadIssueThread() { return { messages: [] }; } },
    limits: { async recordSpend() {} },
    managedOpenRouter: { async usesIncludedKey() { return false; } },
    domain: 'app.onhomeroom.com',
  };
  return { pool, deps, posts, queries, sent };
}

test('live: the spec goes on the issue before the build, and on the proposal once it is up', async (t) => {
  const h = actHarness();
  const realPost = live.post;
  const realBuild = live.buildAndPropose;
  t.after(() => { live.post = realPost; live.buildAndPropose = realBuild; });
  live.post = async (args) => { h.posts.push(args); return { githubCreatedAt: '2026-09-28T10:00:05Z' }; };
  live.buildAndPropose = async (args) => {
    await args.onSpec({ sessionId: 5001, version: 3, specMd: SPEC });
    h.posts.push({ kind: '(build ran)' });
    return { ok: true, sessionId: 5001, prNumber: 42, costUsd: 0, specMd: SPEC, specVersion: 3 };
  };
  const postedAt = [];
  const acted = await bot.buildLive({
    pool: h.pool, config: {}, bot: BOT, app: APP, repo: REPO, issueNumber: 12, issue: { title: 'x' },
    parsed: { verdict: 'ready', buildNote: 'x' }, capSuppressed: null, runId: 900, seed: 'seed',
    seedReadAt: '2026-09-28T09:59:00Z', postedAt, turnBudgetMs: 1000, model: 'm', deps: h.deps,
  });
  assert.equal(acted, 'proposed');
  assert.deepEqual(h.posts.map((p) => p.kind), ['spec', '(build ran)', 'proposal']);
  const spec = h.posts[0];
  assert.equal(spec.text, live.specCommentText(SPEC));
  assert.deepEqual(spec.threadMessage, live.specCard({ sessionId: 5001, version: 3, spec: SPEC, bot: BOT }));
  assert.ok(Array.isArray(spec.mentions), 'tagged like every answer (tests/homeroom-bot-mentions.test.js)');
  assert.ok(postedAt.length >= 1, 'its GitHub comment counts as the bot\'s own');

  const shares = h.queries.filter((q) => /SET shared_to_group_at = NOW\(\)/.test(q.sql));
  assert.deepEqual(shares.map((q) => q.params), [[5001, 3], [5001, 3]], 'readable by everyone who sees a card');
  assert.deepEqual(h.sent, [{
    appId: 9, user: BOT,
    content: live.specCard({ sessionId: 5001, version: 3, spec: SPEC, bot: BOT, proposed: true }).content,
    metadata: live.specCard({ sessionId: 5001, version: 3, spec: SPEC, bot: BOT, proposed: true }).metadata,
    thread: { type: 'session', ref: 5001 }, msgType: 'spec_share',
  }], 'the proposal\'s own discussion gets the card');
  const recorded = h.queries.find((q) => /SET build_spec_md = \$2/.test(q.sql));
  assert.deepEqual(recorded.params, [900, SPEC], 'the dashboard and the export carry it');
});

test('live: no spec, no spec posts; a build that fails still records the spec it had', async (t) => {
  const h = actHarness();
  const realPost = live.post;
  const realBuild = live.buildAndPropose;
  t.after(() => { live.post = realPost; live.buildAndPropose = realBuild; });
  live.post = async (args) => { h.posts.push(args); return {}; };
  live.buildAndPropose = async () => ({ ok: true, sessionId: 5001, prNumber: 42, costUsd: 0 });
  const args = {
    pool: h.pool, config: {}, bot: BOT, app: APP, repo: REPO, issueNumber: 12, issue: { title: 'x' },
    parsed: { verdict: 'ready', buildNote: 'x' }, capSuppressed: null, runId: 900, seed: 'seed',
    seedReadAt: '2026-09-28T09:59:00Z', postedAt: [], turnBudgetMs: 1000, model: 'm', deps: h.deps,
  };
  await bot.buildLive(args);
  assert.deepEqual(h.posts.map((p) => p.kind), ['proposal']);
  assert.deepEqual(h.sent, []);

  h.posts.length = 0;
  live.buildAndPropose = async () => ({ ok: false, sessionId: 5002, error: 'the build produced no change to propose', costUsd: 0, specMd: SPEC, specVersion: 1 });
  assert.equal(await bot.buildLive(args), 'build_failed');
  assert.ok(h.queries.some((q) => /SET build_spec_md = \$2/.test(q.sql) && q.params[1] === SPEC));
  assert.deepEqual(h.sent, [], 'no proposal, so nothing to post it on');
});

// ── Recorded and shown ──────────────────────────────────────────────────

test('a live build records its spec, or why it had none, on its run, and the platform gets longer clocks (#3396)', async (t) => {
  const h = actHarness();
  const realPost = live.post;
  const realBuild = live.buildAndPropose;
  t.after(() => { live.post = realPost; live.buildAndPropose = realBuild; });
  live.post = async () => ({});
  const PLATFORM = { id: 10, slug: 'homeroom', name: 'Homeroom', repo_url: 'https://github.com/Usernode-Labs/social-vibecoding' };
  const PLATFORM_REPO = { owner: 'Usernode-Labs', repo: 'social-vibecoding' };
  const seen = [];
  let outcome;
  live.buildAndPropose = async (args) => {
    seen.push({
      slug: args.app.slug, turnBudgetMs: args.turnBudgetMs, specBudgetMs: args.specBudgetMs,
      platformRepo: args.platformRepo, presetSpec: args.presetSpec,
    });
    return outcome;
  };
  const build = (over = {}) => bot.buildLive({
    pool: h.pool, config: {}, bot: BOT, app: APP, repo: REPO, issueNumber: 12, issue: { title: 'x' },
    parsed: { verdict: 'ready', buildNote: 'x' }, capSuppressed: null, runId: 900, seed: 'seed',
    seedReadAt: '2026-09-28T09:59:00Z', postedAt: [], turnBudgetMs: 1200 * 1000, model: 'm', deps: h.deps, ...over,
  });
  const note = 'no spec (the spec ran past its time limit; last activity: rg -n x); the build worked from the plan';
  const record = () => h.queries.filter((q) => /SET build_ok = \$2, build_error = \$3/.test(q.sql)).pop();

  outcome = { ok: true, sessionId: 6001, prNumber: 42, branchName: 'dev/b', sha: 'c'.repeat(40), commits: 1, costUsd: 0.02, specMd: SPEC, specVersion: 1 };
  await build();
  assert.equal(record().params[1], true);
  assert.equal(record().params[2], null, 'a build with its spec records no note');
  assert.equal(record().params[8], SPEC, 'the spec it was built from');
  assert.deepEqual(seen.pop(), {
    slug: APP.slug, turnBudgetMs: 1200 * 1000, specBudgetMs: live.SPEC_TURN_MAX_MS, platformRepo: false, presetSpec: null,
  }, 'an app keeps its clocks');

  outcome = { ok: true, sessionId: 6002, prNumber: 43, branchName: 'dev/c', sha: 'd'.repeat(40), commits: 1, costUsd: 0.02, specNote: note };
  await build({ runId: 901 });
  assert.equal(record().params[2], note, 'built from the plan, and the run says why');

  outcome = { ok: false, sessionId: 6003, costUsd: null, error: 'the build produced no change to propose', specNote: note };
  assert.equal(await build({ app: PLATFORM, repo: PLATFORM_REPO, issueNumber: 13, runId: 902 }), 'build_failed');
  assert.equal(record().params[2], `the build produced no change to propose; ${note}`, 'the failure first, then why there was no spec');
  assert.deepEqual(seen.pop(), {
    slug: 'homeroom', turnBudgetMs: 3 * 1200 * 1000, specBudgetMs: 3 * live.SPEC_TURN_MAX_MS, platformRepo: true, presetSpec: null,
  }, 'the platform gets three times both clocks (2026-10-02: at double, half its builds ran out of time), and its test note');

  // A run whose spec a recovered spec turn kept builds from it (#3401).
  outcome = { ok: true, sessionId: 6004, prNumber: 44, branchName: 'dev/d', sha: 'e'.repeat(40), commits: 1, costUsd: 0.02, specMd: SPEC };
  await build({ runId: 903, presetSpec: SPEC });
  assert.equal(seen.pop().presetSpec, SPEC);

  assert.deepEqual(bot.buildBudgets(PLATFORM, {}, 60_000), { turnBudgetMs: 180_000, specBudgetMs: 3 * live.SPEC_TURN_MAX_MS });
  assert.deepEqual(bot.buildBudgets(APP, {}, 60_000), { turnBudgetMs: 60_000, specBudgetMs: live.SPEC_TURN_MAX_MS });
});

test('the spec turn is its own telemetry component, the run keeps the spec, and the dashboard shows it', () => {
  assert.match(read('src/services/llm-telemetry.js'), /'homeroom_bot_spec',/);
  assert.match(read('src/db/schema.sql'), /ALTER TABLE homeroom_bot_runs ADD COLUMN IF NOT EXISTS build_spec_md TEXT;/);
  const cols = bot.EXPORT_COLUMNS;
  assert.equal(cols[cols.indexOf('build_session_id') - 1], 'build_spec_md');
  assert.ok(cols.includes('build_session_id'), '#3385: a build can be looked up');
  assert.match(read('src/services/homeroom-bot.js'), /r\.build_spec_md,\n\s+r\.build_session_id,/);
  const tsx = read('frontend/src/features/admin/admin-homeroom-bot.tsx');
  const fn = tsx.slice(tsx.indexOf('function BuildSpec('), tsx.indexOf('function VerdictBody('));
  assert.match(fn, /<details className="text-sm" data-build-spec>/);
  assert.match(fn, /\{run\.build_spec_md\}/, 'plain text, as the rest of the table is');
  assert.doesNotMatch(fn, /dangerouslySetInnerHTML/);
  assert.match(tsx, /<BuildSpec run=\{run\} \/>/);
});

test('a build of the platform repository runs the suites for what it changed, never the whole suite', () => {
  const platform = live.buildPrompt({ seed: 'SEED', buildNote: 'plan', platformRepo: true });
  assert.match(platform, /Do not run `npm test` or the whole suite\./);
  assert.match(platform, /`npm run test:changed -- --files <the files you changed, comma-separated>`/);
  assert.match(platform, /A\nfailure in a suite that does not read anything you changed is not yours/);
  assert.ok(platform.indexOf('test:changed') < platform.indexOf('==== DESCRIPTION ===='), 'with the rules, before the summary block');
  for (const line of live.PLATFORM_TEST_NOTE) assert.ok(!/\u2014/.test(line), line);
  const app = live.buildPrompt({ seed: 'SEED', buildNote: 'plan' });
  assert.doesNotMatch(app, /test:changed/, 'an app\'s own instructions decide its tests');
  // An app's build also carries where its server's state lives (app-conventions.md,
  // "Server state and start-up"); the platform is no app.
  const appRules = `${live.serverStateLines().join('\n')}\n`;
  assert.ok(app.includes(appRules) && !platform.includes(appRules));
  assert.equal(platform.replace(`${live.PLATFORM_TEST_NOTE.join('\n')}\n`, ''), app.replace(appRules, ''),
    'the note, and the app\'s server rules, are the only differences');
  // The live path passes it too.
  const src = read('src/services/homeroom-bot.js');
  assert.match(src, /proposalCeiling,\n\s+platformRepo: isPlatformRepo\(app, config\),/);
});
