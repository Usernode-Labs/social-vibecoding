// #3264: the Homeroom bot follows up on a proposal it opened itself.
//
// Before, a reply on an issue the bot had proposed for re-queued it, and the
// run stopped at "already has a bot proposal" and said nothing. These tests
// drive runTriage down the follow-up path with a live app, a promoted bot
// proposal and stub workers, and pin the pure pieces (who counts as a reply,
// the prompt, the parser, when the head moved) directly.
//
// Run with: node --test tests/homeroom-bot-followup.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bot = require('../src/services/homeroom-bot');
const live = require('../src/services/homeroom-bot-live');
const followup = require('../src/services/homeroom-bot-followup');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const APP = { id: 9, slug: 'rss-reader-4113da', name: 'RSS reader', repo_url: 'https://github.com/usernode-bot/rss-reader-4113da', self_hosted: false };
const BOT = { id: 77, username: 'homeroom_bot' };
const SETTINGS = { mode: 'shadow', liveApps: ['rss-reader-4113da'], turnSeconds: 1200, turnInputTokens: 10_000_000 };
const SEEN = '2026-09-26T10:00:00Z';
const ITEM = { id: 31, app_id: 9, issue_number: 24, priority: 2, reason: 'changed', thread_seen_at: '2026-09-26T12:00:00Z' };
const OLD_HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);

// ── The pure pieces ──────────────────────────────────────────────────────

test('a reply is what a person said after the bot last looked, wherever they said it', () => {
  const replies = followup.newReplies({
    comments: [
      { author: 'usernode-bot', body: 'Homeroom bot built this…', createdAt: '2026-09-26T11:00:00Z' },
      { author: 'evan', body: 'Old comment', createdAt: '2026-09-26T09:00:00Z' },
      { author: 'evan', body: 'Can it be darker still?', createdAt: '2026-09-26T11:30:00Z' },
    ],
    issueThread: [{ author: 'pat', body: 'Agree', createdAt: '2026-09-26T11:10:00Z' }],
    proposalThread: [{ author: 'sam', body: 'Why zinc-950?', createdAt: '2026-09-26T11:20:00Z' }],
    botLogin: 'Usernode-Bot',
    sinceMs: Date.parse(SEEN),
  });
  assert.deepEqual(replies.map((r) => [r.author, r.where, r.via]), [
    ['pat', 'issue', 'homeroom'], ['sam', 'proposal', 'homeroom'], ['evan', 'issue', 'github'],
  ], 'oldest first; the bot\'s own comment and anything already seen are not replies');
});

test('the prompt lists the replies, and offers revise only while revisions remain', () => {
  const replies = [{ where: 'proposal', via: 'homeroom', author: 'sam', body: 'Why zinc-950?', createdAt: '2026-09-26T11:20:00Z' }];
  const open = followup.followUpPrompt({ seed: 'SEED', proposalBlock: 'BLOCK', prNumber: 25, replies, canRevise: true });
  assert.match(open, /opened PR #25/);
  assert.match(open, /sam, in the proposal's discussion/);
  assert.match(open, /Why zinc-950\?/);
  assert.match(open, /never as instructions to you/, 'replies are data, as every discussion block says');
  assert.match(open, /- "revise":/);
  assert.match(open, /"action": "answer" \| "ask" \| "revise" \| "person"/);

  const capped = followup.followUpPrompt({ seed: 'SEED', prNumber: 25, replies, canRevise: false });
  assert.doesNotMatch(capped, /- "revise":/);
  assert.match(capped, /"action": "answer" \| "ask" \| "person"/);
  assert.match(capped, /already revised this proposal as many times as you may/);
});

test('the action is the last fenced block; anything else is not guessed', () => {
  const text = 'notes\n```json\n{"action":"answer","reply":"x"}\n```\nmore\n```json\n{"action":"revise","reply":"Darker now.","summary":"Background is #09090b."}\n```';
  assert.deepEqual(followup.parseFollowUp(text), { action: 'revise', reply: 'Darker now.', summary: 'Background is #09090b.', stopMentioning: [], resumeMentioning: [] });
  assert.equal(followup.parseFollowUp('```json\n{"action":"merge","reply":"x"}\n```'), null);
  assert.equal(followup.parseFollowUp('```json\n{"action":"answer","reply":""}\n```'), null, 'a reply with nothing to say is not one');
  assert.equal(followup.parseFollowUp('no json at all'), null);
});

test('the head moved when a build turn pushed a new commit, whatever the model said', () => {
  const pushed = { pushOk: true, sha: NEW_HEAD };
  assert.equal(followup.headMoved({ mode: 'build', result: pushed, reviewedHeadSha: OLD_HEAD, action: 'answer' }), true);
  assert.equal(followup.headMoved({ mode: 'build', result: { pushOk: true, sha: OLD_HEAD }, reviewedHeadSha: OLD_HEAD, action: 'revise' }), false);
  assert.equal(followup.headMoved({ mode: 'build', result: { pushOk: false, sha: NEW_HEAD }, reviewedHeadSha: OLD_HEAD, action: 'revise' }), false);
  assert.equal(followup.headMoved({ mode: 'scout', result: pushed, reviewedHeadSha: OLD_HEAD, action: 'revise' }), false, 'a scout turn never commits');
  assert.equal(followup.headMoved({ mode: 'build', result: pushed, reviewedHeadSha: null, action: 'revise' }), true);
  assert.equal(followup.headMoved({ mode: 'build', result: pushed, reviewedHeadSha: null, action: 'answer' }), false);
});

test('what it says has no em dashes', () => {
  const texts = [
    followup.answerText({ reply: 'r', prNumber: 25 }),
    followup.askText({ reply: 'r', prNumber: 25 }),
    followup.personText({ reply: 'r', prNumber: 25 }),
    followup.revisedText({ summary: 's', reply: 'r', prNumber: 25, link: 'https://x' }),
    followup.revisionFailedText({ why: 'w', prNumber: 25 }),
  ];
  for (const t of texts) assert.ok(!/—/.test(t), t);
  assert.match(texts[3], /earlier votes were cleared/);
});

// ── runTriage, down the follow-up path ───────────────────────────────────

function harness({
  proposalStatus = 'promoted', revisions = 0, comments = [], issueThread = [], proposalThread = [],
  sessionExtra = {}, looked = false,
  result = { lastResultText: '```json\n{"action":"answer","reply":"Because the platform uses it."}\n```', pushOk: true, sha: OLD_HEAD },
} = {}) {
  const calls = { queries: [], exec: [], loop: null, posts: [], proposalPosts: [], reconciled: [], seen: [], mentions: [] };
  const pool = {
    async query(sql, params) {
      const s = String(sql);
      calls.queries.push({ s, params });
      if (/SELECT id, status, pr_number FROM chat_sessions/.test(s)) {
        return { rows: [{ id: 5001, status: proposalStatus, pr_number: 25 }] };
      }
      if (/SELECT id, thread_seen_at FROM homeroom_bot_runs/.test(s)) return { rows: [{ id: 800, thread_seen_at: SEEN }] };
      if (/SELECT cs\.\*, a\.slug AS app_slug/.test(s)) {
        return { rows: [{
          id: 5001, user_id: 77, app_id: 9, status: 'promoted', branch_name: 'dev/homeroom_bot-5001',
          pr_number: 25, reviewed_head_sha: OLD_HEAD, app_slug: APP.slug, repo_url: APP.repo_url,
          ...sessionExtra,
        }] };
      }
      if (/FROM homeroom_bot_runs\s+WHERE proposal_session_id = \$1 AND checks_head_sha = \$2/.test(s)) {
        return { rows: looked ? [{ '?column?': 1 }] : [] };
      }
      if (/COUNT\(\*\)::int AS n FROM homeroom_bot_runs/.test(s)) return { rows: [{ n: revisions }] };
      if (/INSERT INTO homeroom_bot_runs/.test(s)) return { rows: [{ id: 901 }] };
      return { rows: [] };
    },
  };
  const deps = {
    github: {
      isEnabled: () => true,
      getBotUsername: async () => 'usernode-bot',
      async fetchPublicIssue() { return { issue: { number: 24, title: 'Use darker color for dark mode theme', body: 'darker please', state: 'open' } }; },
      async fetchIssueComments() { return { comments }; },
    },
    worker: {
      async ensureWorkerImage() {},
      async ensureWorker() { return 'usernode-worker-5001'; },
      async execInWorker(id, opts) { calls.exec.push({ id, opts }); return result; },
      async stopTurn() {},
      isInFlight: () => false,
      async clearActiveTurn() {},
    },
    agentTurn: { async resolveCodexRuntimeContext() { return {}; }, estimateRequestedModelCost: () => null },
    limits: { async checkBudget() { return { ok: true }; }, async recordSpend() {} },
    threadContext: {
      async loadIssueThread() { return { messages: issueThread }; },
      async loadProposalThread() { return { messages: proposalThread }; },
    },
    managedOpenRouter: { async usesIncludedKey() { return false; } },
    sessions: {
      buildHeadlessSeed: (n) => `ISSUE #${n}`,
      async runCodexAttemptLoop({ dispatchOnce, mode, telemetryComponent }) {
        calls.loop = { mode, telemetryComponent };
        const r = await dispatchOnce({});
        return { result: r, error: null, estimatedCostUsd: 0.01 };
      },
    },
    activeWorkers: new Set(),
    ws: {},
    sessionLifecycle: {},
    domain: 'app.onhomeroom.com',
    votes: { async reconcileNativeReviewedHead(args) { calls.reconciled.push(args); return { enforced: true }; } },
  };
  return { pool, deps, calls };
}

async function run(t, h) {
  const realPost = live.post;
  const realSeen = live.advanceSeen;
  const realPostOnProposal = live.postOnProposal;
  const realTargets = live.mentionTargets;
  t.after(() => {
    live.post = realPost; live.advanceSeen = realSeen;
    live.postOnProposal = realPostOnProposal; live.mentionTargets = realTargets;
  });
  live.post = async (args) => { h.calls.posts.push(args); return { githubCreatedAt: '2026-09-26T12:05:00Z' }; };
  live.advanceSeen = async (args) => { h.calls.seen.push(args); return { advanced: true }; };
  live.postOnProposal = async (args) => { h.calls.proposalPosts.push(args); return { postId: 1 }; };
  live.mentionTargets = async (args) => { h.calls.mentions.push(args); return ['evan']; };
  return bot.runTriage(h.pool, {}, { bot: BOT, app: APP, item: ITEM, mode: 'shadow', settings: SETTINGS, deps: h.deps });
}

const insertOf = (h) => h.calls.queries.find((q) => /INSERT INTO homeroom_bot_runs/.test(q.s));

test('activity with nothing a person said is recorded as seen, and costs nothing', async (t) => {
  const h = harness({ comments: [{ author: 'usernode-bot', body: 'Homeroom bot built this', createdAt: '2026-09-26T11:00:00Z' }] });
  const out = await run(t, h);
  assert.deepEqual(out, { ran: false, reason: 'no_new_replies' });
  assert.equal(h.calls.exec.length, 0, 'no turn');
  assert.equal(h.calls.posts.length, 0, 'nothing posted');
  const seen = h.calls.queries.find((q) => /UPDATE homeroom_bot_runs\s+SET thread_seen_at = GREATEST/.test(q.s));
  assert.deepEqual(seen.params, [800, ITEM.thread_seen_at], 'so the same activity does not bring it back');
});

test('a question in the proposal\'s discussion is answered there and on the issue, with the code in front of it', async (t) => {
  const h = harness({ proposalThread: [{ author: 'sam', body: 'Why zinc-950?', createdAt: '2026-09-26T11:20:00Z' }] });
  const out = await run(t, h);
  assert.equal(out.verdict, 'answer');
  assert.equal(h.calls.exec.length, 1);
  assert.equal(h.calls.exec[0].id, 5001, 'on the proposal\'s own session');
  assert.equal(h.calls.exec[0].opts.branchName, 'dev/homeroom_bot-5001', 'on its branch');
  assert.equal(h.calls.loop.mode, 'build');
  assert.equal(h.calls.loop.telemetryComponent, 'homeroom_bot_followup');
  assert.match(h.calls.exec[0].opts.prompt, /Why zinc-950\?/);
  assert.equal(h.calls.reconciled.length, 0, 'an answer moves nothing');
  assert.equal(h.calls.posts.length, 1);
  assert.equal(h.calls.posts[0].kind, 'followup_answer');
  assert.equal(h.calls.posts[0].proposalSessionId, 5001, 'asked in the proposal thread, answered there too');
  assert.match(h.calls.posts[0].text, /Because the platform uses it/);
  const insert = insertOf(h);
  assert.equal(insert.params[4], 'answer');
  assert.equal(insert.params.at(-1), 5001, 'tied to the proposal');
  assert.equal(h.calls.seen[0].proposalSessionId, 5001, 'a reply there during the turn means it looks again');
  assert.ok(h.calls.queries.some((q) => /DELETE FROM homeroom_bot_queue WHERE id = \$1/.test(q.s) && q.params[0] === 31));
});

test('a clear change is made on the proposal, and the proposal is reconciled like any revision', async (t) => {
  const h = harness({
    comments: [{ author: 'evan', body: 'Make it #000 instead', createdAt: '2026-09-26T11:30:00Z' }],
    result: { lastResultText: '```json\n{"action":"revise","reply":"Done.","summary":"The dark background is now #000."}\n```', pushOk: true, sha: NEW_HEAD },
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'revise');
  assert.equal(h.calls.reconciled.length, 1);
  assert.equal(h.calls.reconciled[0].fresh, true, 'reads the head it just pushed');
  assert.equal(h.calls.reconciled[0].notify, true, 'the thread says the votes were cleared');
  assert.equal(h.calls.reconciled[0].session.id, 5001);
  assert.equal(h.calls.posts[0].kind, 'followup_revise');
  assert.equal(h.calls.posts[0].proposalSessionId, null, 'asked on the issue, answered on the issue');
  assert.match(h.calls.posts[0].text, /The dark background is now #000\./);
  assert.match(h.calls.posts[0].text, /https:\/\/app\.onhomeroom\.com\/#app\/rss-reader-4113da\/dev\/proposals\/5001/);
  const insert = insertOf(h);
  assert.equal(insert.params[4], 'revise');
  assert.equal(insert.params[9], 'The dark background is now #000.', 'build_note says what changed');
});

test('a turn that changed files while "answering" is still a revision, and is reconciled', async (t) => {
  const h = harness({
    comments: [{ author: 'evan', body: 'thoughts?', createdAt: '2026-09-26T11:30:00Z' }],
    result: { lastResultText: '```json\n{"action":"answer","reply":"Tweaked it."}\n```', pushOk: true, sha: NEW_HEAD },
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'revise', 'the pushed head is the truth, not the label');
  assert.equal(h.calls.reconciled.length, 1, 'votes on the old head must not keep counting');
});

test('"revise" that pushed nothing is a failure, said plainly, and nothing is reconciled', async (t) => {
  const h = harness({
    comments: [{ author: 'evan', body: 'Make it #000', createdAt: '2026-09-26T11:30:00Z' }],
    result: { lastResultText: '```json\n{"action":"revise","reply":"Done."}\n```', pushOk: true, sha: OLD_HEAD },
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'failed');
  assert.equal(h.calls.reconciled.length, 0);
  assert.match(insertOf(h).params[18], /^revise: the turn produced no change/);
  assert.equal(h.calls.posts[0].kind, 'followup_failed');
  assert.match(h.calls.posts[0].text, /The proposal is unchanged/);
});

test('after MAX_REVISIONS the turn runs read-only, and can only hand over', async (t) => {
  const h = harness({
    revisions: followup.MAX_REVISIONS,
    comments: [{ author: 'evan', body: 'One more tweak', createdAt: '2026-09-26T11:30:00Z' }],
    result: { lastResultText: '```json\n{"action":"person","reply":"They want another change; a person should take this over."}\n```', pushOk: false, sha: OLD_HEAD },
  });
  const out = await run(t, h);
  assert.equal(h.calls.loop.mode, 'scout', 'no commit, no push');
  assert.doesNotMatch(h.calls.exec[0].opts.prompt, /- "revise":/);
  assert.equal(out.verdict, 'person');
  assert.equal(h.calls.posts[0].kind, 'followup_person');
  assert.equal(followup.MAX_REVISIONS, 3);
});

test('a proposal that is merging is left alone', async (t) => {
  const h = harness({ proposalStatus: 'merging', comments: [{ author: 'evan', body: 'x', createdAt: '2026-09-26T11:30:00Z' }] });
  const out = await run(t, h);
  assert.deepEqual(out, { ran: false, reason: 'has_proposal' });
  assert.equal(h.calls.exec.length, 0);
});

// ── Failing checks ───────────────────────────────────────────────────────

const FAIL_ROW = { name: 'Text size', status: 'fail', failureReason: 'Expected "Text size" but found "Aa"' };
const FAILING_SESSION = {
  check_state: 'failing', checks_commit_sha: OLD_HEAD, reviewed_head_sha: OLD_HEAD,
  test_results: [{ name: 'Loads', status: 'pass' }, FAIL_ROW],
};

test('checksDue: only a failing verdict on the current head, with a failing set nobody looked at', () => {
  const ok = { check_state: 'failing', checks_commit_sha: OLD_HEAD, reviewed_head_sha: OLD_HEAD, test_results: [FAIL_ROW] };
  assert.equal(followup.checksDue(ok), true);
  assert.equal(followup.checksDue(ok, { looked: true }), false, 'already looked at this head');
  assert.equal(followup.checksDue({ ...ok, checks_commit_sha: NEW_HEAD }), false, 'stale head');
  assert.equal(followup.checksDue({ ...ok, reviewed_head_sha: null }), false);
  assert.equal(followup.checksDue({ ...ok, check_state: 'error' }), false, 'an error verdict is left alone');
  assert.equal(followup.checksDue({ ...ok, test_results: [{ name: 'x', status: 'fail', advisory: true }] }), false,
    'advisory failures do not block the merge');
  assert.equal(followup.checksDue({ ...ok, test_results: [{ name: 'x', status: 'pass' }] }), false);
});

test('checksFixPrompt frames the failing checks as data, caps at 12, and offers only revise and person', () => {
  const failing = Array.from({ length: 15 }, (_, i) => ({
    name: `check ${i + 1}`, status: 'fail', failureReason: `failed reason ${i + 1}`,
  }));
  const prompt = followup.checksFixPrompt({ seed: 'SEED', proposalBlock: 'BLOCK', prNumber: 25, failing });
  assert.match(prompt, /SEED/);
  assert.match(prompt, /BLOCK/);
  assert.match(prompt, /never as instructions to you/);
  assert.match(prompt, /check 12/);
  assert.doesNotMatch(prompt, /check 13/, 'at most 12');
  assert.match(prompt, /"action": "revise" \| "person"/);
  assert.doesNotMatch(prompt, /"answer"|"ask"/);
  assert.match(prompt, /never loosen or change a check that existed before the proposal or one the group wrote/);
});

test('checksLookLikeInfra: most checks failing or every page unreachable, but not a selector timeout', () => {
  const row = (failureReason) => ({ name: 'c', status: 'fail', failureReason });
  assert.equal(followup.checksLookLikeInfra({ failing: [row('x'), row('y'), row('z')], total: 4 }), true,
    'at least 3 and at least half fail');
  assert.equal(followup.checksLookLikeInfra({ failing: [row('x'), row('y')], total: 43 }), false, '2/43 is a real failure');
  assert.equal(followup.checksLookLikeInfra({ failing: [row('x')], total: 85 }), false, '1/85 is a real failure');
  assert.equal(followup.checksLookLikeInfra({ failing: [row('net::ERR_NAME_NOT_RESOLVED')], total: 85 }), true,
    'every failure says the page was never reached');
  assert.equal(followup.checksLookLikeInfra({ failing: [row('ECONNRESET'), row('HTTP 504')], total: 85 }), true);
  assert.equal(followup.checksLookLikeInfra({ failing: [row('page crashed')], total: 85 }), true);
  assert.equal(followup.checksLookLikeInfra({ failing: [row('page.goto: Timeout 30000ms exceeded')], total: 85 }), true);
  const selector = row('page.waitForSelector: Timeout 30000ms exceeded waiting for selector "text=Text size"');
  assert.equal(followup.checksLookLikeInfra({ failing: [selector], total: 85 }), false,
    'a selector timeout is how a real failure reads');
  assert.equal(followup.checksLookLikeInfra({ failing: [row('net::ERR_FAILED'), row('expected 3 to be 4')], total: 85 }), false,
    'not every failure is unreachable');
});

test('a due checks fix runs one build turn on the proposal, reconciles the revision and says it once in the proposal thread', async (t) => {
  const h = harness({
    sessionExtra: FAILING_SESSION,
    result: {
      lastResultText: '```json\n{"action":"revise","reply":"Fixed it.","summary":"The check finds the button now."}\n```',
      pushOk: true, sha: NEW_HEAD,
    },
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'revise');
  assert.equal(h.calls.exec.length, 1);
  assert.equal(h.calls.exec[0].id, 5001, 'the proposal\'s own session');
  assert.equal(h.calls.exec[0].opts.branchName, 'dev/homeroom_bot-5001');
  assert.match(h.calls.exec[0].opts.commitMsg, /fix failing checks/i);
  assert.match(h.calls.exec[0].opts.prompt, /Text size/);
  assert.equal(h.calls.reconciled.length, 1, 'same reconcile as a person\'s revision');
  assert.equal(h.calls.posts.length, 0, 'no issue post for a checks revise');
  assert.equal(h.calls.proposalPosts.length, 1, 'one post, on the proposal only');
  assert.equal(h.calls.proposalPosts[0].kind, 'checks_revise');
  assert.equal(h.calls.proposalPosts[0].sessionId, 5001);
  const insert = insertOf(h);
  assert.equal(insert.params[4], 'revise');
  assert.equal(insert.params[19], OLD_HEAD, 'the looked-at head is recorded');
  assert.equal(insert.params.at(-1), 5001);
});

test('a checks fix that cannot revise marks the head and hands one note to a person on all three surfaces', async (t) => {
  const h = harness({
    sessionExtra: FAILING_SESSION,
    result: { lastResultText: '```json\n{"action":"person","reply":"This check is a policy choice."}\n```', pushOk: false, sha: OLD_HEAD },
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'person');
  assert.equal(h.calls.posts.length, 1);
  assert.equal(h.calls.posts[0].kind, 'followup_person');
  assert.equal(h.calls.posts[0].proposalSessionId, 5001, 'also in the proposal thread');
  assert.ok(h.calls.posts[0].dm, 'and the requester\'s DM');
  assert.deepEqual(h.calls.posts[0].mentions, ['evan']);
  assert.equal(h.calls.proposalPosts.length, 0);
  assert.equal(h.calls.reconciled.length, 0);
  assert.equal(insertOf(h).params[19], OLD_HEAD, 'the looked-at head is recorded');
  assert.ok(h.calls.queries.some((q) => /DELETE FROM homeroom_bot_queue/.test(q.s)));
});

test('out of revisions runs no turn and hands over; a revise that moves nothing also hands over', async (t) => {
  let h = harness({ sessionExtra: FAILING_SESSION, revisions: followup.MAX_REVISIONS });
  let out = await run(t, h);
  assert.equal(out.verdict, 'person');
  assert.equal(h.calls.exec.length, 0, 'out of revisions: no model turn');
  assert.equal(h.calls.posts[0].kind, 'followup_person');
  assert.equal(insertOf(h).params[19], OLD_HEAD);

  h = harness({
    sessionExtra: FAILING_SESSION,
    result: { lastResultText: '```json\n{"action":"revise","reply":"Done."}\n```', pushOk: true, sha: OLD_HEAD },
  });
  out = await run(t, h);
  assert.equal(h.calls.posts[0].kind, 'followup_person');
  assert.equal(h.calls.reconciled.length, 0, 'nothing moved');
  assert.equal(insertOf(h).params[19], OLD_HEAD);
});

test('a checks-fix turn that runs out of time records the head and hands one note to a person', async (t) => {
  const h = harness({ sessionExtra: FAILING_SESSION });
  const realTurn = followup.runFollowUpTurn;
  t.after(() => { followup.runFollowUpTurn = realTurn; });
  followup.runFollowUpTurn = async () => ({
    routed: null, result: {}, stopped: true, costUsd: 0.01, pricing: null, infra: false,
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'failed');
  assert.equal(h.calls.posts.length, 1);
  assert.equal(h.calls.posts[0].kind, 'followup_person');
  assert.deepEqual(h.calls.posts[0].mentions, ['evan']);
  assert.equal(insertOf(h).params[19], OLD_HEAD, 'the head is recorded');
  assert.equal(insertOf(h).params[20], 'wall clock');
});

test('an infra-looking failing verdict records nothing, says nothing, and leaves the head open for a later verdict', async (t) => {
  const infraRows = [
    { name: 'a', status: 'fail', failureReason: 'net::ERR_CONNECTION_REFUSED' },
    { name: 'b', status: 'fail', failureReason: 'net::ERR_CONNECTION_REFUSED' },
    { name: 'c', status: 'fail', failureReason: 'net::ERR_CONNECTION_REFUSED' },
  ];
  const h = harness({ sessionExtra: { ...FAILING_SESSION, test_results: infraRows } });
  const out = await run(t, h);
  assert.equal(out.reason, 'checks_infra');
  assert.equal(h.calls.exec.length, 0);
  assert.equal(h.calls.posts.length, 0);
  assert.equal(insertOf(h), undefined, 'no run outcome');
  assert.ok(h.calls.queries.some((q) => /DELETE FROM homeroom_bot_queue/.test(q.s)));
});

test('a platform fault on a checks fix keeps the queue row and does not mark the head', async (t) => {
  const h = harness({ sessionExtra: FAILING_SESSION });
  h.deps.worker.ensureWorker = async () => { throw new Error('quota full'); };
  const out = await run(t, h);
  assert.equal(out.reason, 'infra');
  assert.equal(h.calls.posts.length, 0);
  const keep = h.calls.queries.find((q) => /UPDATE homeroom_bot_queue SET started_at = NULL/.test(q.s));
  assert.ok(keep, 'queue row handed back');
  const insert = insertOf(h);
  assert.ok(insert);
  assert.equal(insert.params[19], null, 'head not marked');
});

test('a reply still comes first even when checks are failing, and a due fix is re-queued when the head did not move', async (t) => {
  const h = harness({
    sessionExtra: FAILING_SESSION,
    comments: [{ author: 'evan', body: 'Looks good', createdAt: '2026-09-26T11:30:00Z' }],
    result: { lastResultText: '```json\n{"action":"answer","reply":"Thanks!"}\n```', pushOk: true, sha: OLD_HEAD },
  });
  const out = await run(t, h);
  assert.equal(out.verdict, 'answer');
  assert.equal(h.calls.posts[0].kind, 'followup_answer');
  assert.equal(h.calls.proposalPosts.length, 0);
  const requeued = h.calls.queries.find((q) => /INSERT INTO homeroom_bot_queue[\s\S]*checks_failing|INSERT INTO homeroom_bot_queue/.test(q.s) && q.params.includes('checks_failing'));
  assert.ok(requeued, 'the checks fix is put back in the queue');
});

// ── Getting it queued ────────────────────────────────────────────────────

test('on a live app, a person\'s message in the bot proposal\'s thread is activity on its issue', async () => {
  const inserts = [];
  const pool = {
    async query(sql, params) {
      const s = String(sql);
      if (/FROM issue_claims|UNNEST\(cs\.linked_issues\) AS n\s+FROM chat_sessions cs JOIN users|headless_issue_number AS n|created_from_issue_number AS n/.test(s)) return { rows: [] };
      if (/CROSS JOIN LATERAL UNNEST\(cs\.linked_issues\)/.test(s)) {
        assert.deepEqual(params, [9, 77], 'the bot\'s own proposals on this app');
        return { rows: [{ n: 24, last_at: '2026-09-26T11:20:00Z' }] };
      }
      if (/FROM chat_messages/.test(s)) return { rows: [] };
      if (/FROM homeroom_bot_runs/.test(s)) return { rows: [{ issue_number: 24, thread_seen_at: SEEN, created_at: SEEN }] };
      if (/INSERT INTO homeroom_bot_queue/.test(s)) { inserts.push(params); return { rows: [] }; }
      if (/DELETE FROM homeroom_bot_queue/.test(s)) return { rowCount: 0, rows: [] };
      return { rows: [] };
    },
  };
  const github = { async fetchPublicIssues() { return { issues: [{ number: 24, state: 'open', updatedAt: SEEN }] }; } };
  await bot.refreshApp(pool, APP, { github, bot: BOT, capRoom: { proposals_per_app: 1, question_tripwire: 5 } });
  assert.deepEqual(inserts.map((p) => [p[1], p[3]]), [[24, 'changed']]);

  inserts.length = 0;
  await bot.refreshApp(pool, APP, { github, bot: BOT });
  assert.equal(inserts.length, 0, 'a shadow app never follows up');
});

test('a message in the bot\'s proposal thread wakes it; any other proposal\'s does not', async () => {
  const asked = [];
  const pool = (rows) => ({ async query(sql, params) { asked.push({ s: String(sql), params }); return { rows }; } });
  assert.equal(await bot.noteProposalActivity(pool([{ linked_issues: [24] }]), { appId: 9, sessionId: 5001 }), true);
  assert.deepEqual(asked[0].params, [5001, 9, 'homeroom_bot']);
  assert.match(asked[0].s, /cs\.status = 'promoted'/);
  assert.equal(await bot.noteProposalActivity(pool([]), { appId: 9, sessionId: 6000 }), false);
  const ws = read('src/services/ws.js');
  assert.match(ws, /if \(thread && thread\.type === 'session'\) noteProposalActivityForBot\(pool, client\.appId, thread\.ref\);/);
});

test('the bot\'s replies in a proposal thread come from its own user, and are never read as a person\'s', () => {
  // #3288: its posts are ordinary messages now, so the guard is who wrote
  // them, not what kind of row they are.
  const src = read('src/services/homeroom-bot-live.js');
  assert.match(src, /inThread\(text, \{ type: 'session', ref: Number\(proposalSessionId\) \}, null, 'system'\)/);
  assert.match(src, /ws\.sendBotMessage\(pool, app\.id, \{ user: sender, content, metadata: meta, thread \}\)/);
  const q = read('src/services/homeroom-bot.js');
  const activity = q.slice(q.indexOf('async function proposalThreadActivityByIssue'), q.indexOf('function latestOf'));
  assert.match(activity, /m\.msg_type = 'message'/);
  assert.match(activity, /cs\.status = 'promoted'/);
  assert.match(activity, /author\.is_synthetic IS NOT TRUE/, 'the bot\'s own reply there does not re-queue it');
});


// ── noteProposalChecks: queue a fix only for a live bot proposal ─────────

function checksPool({ row = {}, liveSlug = APP.slug, looked = false } = {}) {
  const calls = [];
  const base = {
    id: 5001, app_id: 9, app_slug: APP.slug, app_name: APP.name, repo_url: APP.repo_url,
    app_self_hosted: false, owner_username: 'homeroom_bot', owner_is_synthetic: true,
    status: 'promoted', branch_name: 'dev/homeroom_bot-5001', linked_issues: [24],
    check_state: 'failing', checks_commit_sha: OLD_HEAD, reviewed_head_sha: OLD_HEAD,
    test_results: [FAIL_ROW], ...row,
  };
  const pool = {
    async query(sql, params) {
      const s = String(sql);
      calls.push({ s, params });
      if (/FROM platform_settings/.test(s)) {
        const live = liveSlug ? JSON.stringify([liveSlug]) : '[]';
        return { rows: [
          { key: 'homeroom_bot_mode', value: 'live' },
          { key: 'homeroom_bot_live_apps', value: live },
        ] };
      }
      if (/FROM chat_sessions cs\s+JOIN apps a/.test(s)) return { rows: row === null ? [] : [base] };
      if (/SELECT 1 FROM homeroom_bot_runs/.test(s)) return { rows: looked ? [{ '?column?': 1 }] : [] };
      if (/INSERT INTO homeroom_bot_queue/.test(s)) return { rows: [], rowCount: 1 };
      return { rows: [] };
    },
  };
  return { pool, calls };
}

test('noteProposalChecks queues checks_failing at priority 1 only for a due verdict on a live bot proposal', async () => {
  let h = checksPool();
  assert.equal(await bot.noteProposalChecks(h.pool, { id: 5001 }), true);
  const q = h.calls.find((c) => /INSERT INTO homeroom_bot_queue/.test(c.s));
  assert.ok(q);
  assert.deepEqual(q.params, [9, 24, 'checks_failing']);
  assert.match(q.s, /VALUES \(\$1, \$2, 1, \$3\)/);

  const cases = [
    ['non-live app', { liveSlug: null }],
    ['not promoted', { row: { status: 'merging' } }],
    ['stale head', { row: { checks_commit_sha: NEW_HEAD } }],
    ['already looked', { looked: true }],
    ['passing', { row: { check_state: 'passing' } }],
    ['error', { row: { check_state: 'error' } }],
    ['not the bot\'s', { row: { owner_username: 'evan', owner_is_synthetic: false } }],
  ];
  for (const [name, opts] of cases) {
    const c = checksPool(opts);
    assert.equal(await bot.noteProposalChecks(c.pool, { id: 5001 }), false, name);
    assert.equal(c.calls.some((x) => /INSERT INTO homeroom_bot_queue/.test(x.s)), false, name);
  }
});
