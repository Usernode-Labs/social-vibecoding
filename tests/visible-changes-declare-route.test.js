'use strict';

// The hosted build turn's declare_visible_changes reaches
// POST /api/internal/sessions/:id/visible-changes (src/routes/internal.js).
// Besides recording the declaration, it tells the building agent whose
// browser the shots agent will use when that cannot show the change, and
// what data the copies hold (shots-ready-states.js), while the agent can
// still declare again.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.WORKER_JWT_SECRET = process.env.WORKER_JWT_SECRET || 'declare-route-test-secret';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'declare-route-test-secret';

const queries = [];
let appRow = { id: 7, slug: 'vote-inbox' };
require('../src/db/pool').getPool = () => ({
  async query(sql, params) {
    queries.push({ sql, params });
    return { rows: appRow ? [appRow] : [] };
  },
});

const shotsState = require('../src/services/shots-state');
const shotsIdentities = require('../src/services/shots-identities');
const github = require('../src/services/github');
const platformJwt = require('../src/services/platform-jwt');
const { internalRoutes, IMPACT_NONE_DIAGRAM_NUDGE } = require('../src/routes/internal');

async function serve(t) {
  const app = express();
  app.use(express.json());
  app.use(internalRoutes({ jwtSecret: process.env.JWT_SECRET, selfAppSlug: 'usernode-self', shots: { collect: true } }));
  const server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/internal/sessions/42/visible-changes`;
}

function stub(t, object, key, value) {
  const original = object[key];
  object[key] = value;
  t.after(() => { object[key] = original; });
}

const declare = async (url, intent) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${platformJwt.signWorkerToken({ sessionId: 42 })}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ intent }),
  });
  return { status: response.status, body: await response.json() };
};

test('in-flight old push tokens can only declare visuals for their own session', async t => {
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, intent) => ({
    accepted: true, unchanged: false, required: false, state: 'not_required', intent, sessionId,
  }));
  const url = await serve(t);
  const token = platformJwt.signWorkerPurpose({ sessionId: 42, purpose: 'worker:push' });
  const post = path => fetch(path, { method: 'POST', headers: {
    authorization: `Bearer ${token}`, 'content-type': 'application/json',
  }, body: JSON.stringify({ intent: { version: 1, impact: 'none', rationale: 'Server only.', stories: [] } }) });
  const out = await post(url);
  assert.equal(out.status, 200);
  assert.equal((await out.json()).ok, true);
  assert.equal((await post(url.replace('/42/', '/43/'))).status, 403);
  const issues = await fetch(url.replace('/visible-changes', '/issues'), { headers: { authorization: `Bearer ${token}` } });
  assert.equal(issues.status, 401, 'compatibility never widens request-read authority');
  for (const endpoint of ['push', 'pr']) {
    const retired = await post(url.replace('/visible-changes', `/${endpoint}`));
    assert.equal(retired.status, 410);
    assert.equal((await retired.json()).permanent, true);
  }
});

test('a recorded declaration carries the persona warnings for its app', async (t) => {
  const intent = { version: 1, impact: 'ui', stories: [{ id: 'summary-line', persona: 'guest', claim: 'A line.' }] };
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, raw) => ({
    accepted: true, unchanged: false, required: true, state: 'planned', intent: raw, runId: null, sessionId,
  }));
  const seen = [];
  stub(t, shotsIdentities, 'personaWarnings', async (_pool, app, declared, options) => {
    seen.push({ app, declared, options });
    return ['summary-line is declared for guest, but this app is private.'];
  });
  const url = await serve(t);

  const answered = await declare(url, intent);
  assert.equal(answered.status, 200);
  assert.equal(answered.body.ok, true);
  assert.equal(answered.body.shots.state, 'planned');
  assert.deepEqual(answered.body.warnings, ['summary-line is declared for guest, but this app is private.']);
  assert.deepEqual(seen[0].app, appRow, 'the proposal\'s own app');
  assert.deepEqual(seen[0].declared, intent);
  assert.deepEqual(seen[0].options, { selfApp: false });
  assert.deepEqual(queries.at(-1).params, [42]);

  // No warnings, no field; a lookup that fails never fails the declaration.
  stub(t, shotsIdentities, 'personaWarnings', async () => []);
  assert.equal(Object.hasOwn((await declare(url, intent)).body, 'warnings'), false);
  stub(t, shotsIdentities, 'personaWarnings', async () => { throw new Error('visibility lookup failed'); });
  const failedLookup = await declare(url, intent);
  assert.equal(failedLookup.status, 200);
  assert.equal(failedLookup.body.ok, true);
  assert.equal(Object.hasOwn(failedLookup.body, 'warnings'), false);
});

// #6815: a build that says nothing visible changes and has sent no diagram
// is told that the diagram is the only picture voters get. Advisory: the
// declaration always stands.
test('an impact-none declaration with no diagram is nudged toward one', async (t) => {
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, raw) => ({
    accepted: true, unchanged: false, required: false, state: 'not_required', intent: raw, runId: null, sessionId,
  }));
  const seen = [];
  stub(t, shotsIdentities, 'personaWarnings', async (_pool, app) => {
    seen.push(app);
    return ['persona first.'];
  });
  const original = appRow;
  t.after(() => { appRow = original; });
  const url = await serve(t);
  const none = { version: 1, impact: 'none', rationale: 'Server only.', stories: [] };

  appRow = { id: 7, slug: 'vote-inbox', has_diagram: false };
  const missing = await declare(url, none);
  assert.equal(missing.status, 200);
  assert.equal(missing.body.ok, true, 'the declaration is never refused');
  assert.deepEqual(missing.body.warnings, ['persona first.', IMPACT_NONE_DIAGRAM_NUDGE]);
  assert.deepEqual(seen.at(-1), { id: 7, slug: 'vote-inbox' }, 'personaWarnings still reads the app alone');

  // A diagram already sent (even one declared first) means nothing to ask.
  appRow = { id: 7, slug: 'vote-inbox', has_diagram: true };
  const kept = (await declare(url, none)).body;
  assert.deepEqual(kept.warnings, ['persona first.'], 'a stored diagram leaves the nudge out');

  // A visible change is not asked: its shots are its picture.
  appRow = { id: 7, slug: 'vote-inbox', has_diagram: false };
  const ui = (await declare(url, { version: 1, impact: 'ui', rationale: 'A line.',
    stories: [{ id: 'summary-line', persona: 'member', claim: 'A line.', viewports: [{ name: 'desktop', width: 1280, height: 900 }],
      intent: { startPath: '/', steps: ['Open Home'], checkpoint: 'Shown', focus: 'The line', animation: 'none' } }] })).body;
  assert.deepEqual(ui.warnings, ['persona first.']);

  // A lookup that fails sends no reminder, and still answers 200.
  stub(t, shotsIdentities, 'personaWarnings', async () => { throw new Error('visibility lookup failed'); });
  const failed = await declare(url, none);
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ok, true);
  assert.equal(Object.hasOwn(failed.body, 'warnings'), false);
});

test('a recorded declaration says what data the copies hold, and warns when a change needs a state they lack', async (t) => {
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, raw) => ({
    accepted: true, unchanged: false, required: true, state: 'planned', intent: raw, runId: null, sessionId,
  }));
  stub(t, shotsIdentities, 'personaWarnings', async () => ['persona first.']);
  const url = await serve(t);
  const story = (id, claim, intent = {}) => ({
    id, persona: 'member', claim, intent: { startPath: '/', steps: ['Open Home'], checkpoint: 'Shown', ...intent },
  });
  const intent = {
    version: 1, impact: 'ui', rationale: 'Two changes.',
    stories: [
      story('waitlist-card', 'A member on the waitlist sees when they get in.'),
      story('approval-chip', 'A request waiting for approval offers no Build it now.'),
    ],
  };

  // Homeroom's own proposal: the ready-made states, and a warning for the
  // one change whose state none of them holds, after the persona warnings.
  const original = appRow;
  t.after(() => { appRow = original; });
  appRow = { id: 1, slug: 'usernode-self' };
  const own = (await declare(url, intent)).body;
  assert.ok(own.availableStates.some((state) => /waits for approval/.test(state.name)));
  assert.match(own.dataNote, /src\/db\/migrate\.js/);
  assert.equal(own.warnings.length, 2);
  assert.equal(own.warnings[0], 'persona first.');
  assert.match(own.warnings[1], /^waitlist-card seems to need an account on the waitlist/);

  // A child app has no ready-made states: both changes are warned about.
  appRow = { id: 7, slug: 'vote-inbox' };
  const child = (await declare(url, intent)).body;
  assert.deepEqual(child.availableStates, []);
  assert.match(child.dataNote, /IS_STAGING/);
  assert.equal(child.warnings.length, 3);

  // Nothing to shoot, nothing to say about data. (A diagram is already stored,
  // so the #6815 reminder does not add a warning of its own.)
  stub(t, shotsIdentities, 'personaWarnings', async () => []);
  appRow = { id: 7, slug: 'vote-inbox', has_diagram: true };
  const none = (await declare(url, { version: 1, impact: 'none', rationale: 'Server only.', stories: [] })).body;
  assert.equal(Object.hasOwn(none, 'availableStates'), false);
  assert.equal(Object.hasOwn(none, 'warnings'), false);
});

// Request #7146: a declaration covers the whole change against main, never
// one turn's commit. The tool asks for the guard, and a kept "none" answers
// so instead of replacing what an earlier turn declared.
test('the worker\'s declaration is guarded, and a kept one answers why', async (t) => {
  const seen = [];
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, intent, options) => {
    seen.push({ intent, options });
    return {
      accepted: false, kept: true, state: 'verified', intent,
      reason: 'This change already declares what a person sees, from an earlier turn.',
    };
  });
  const url = await serve(t);
  const out = await declare(url, { version: 1, impact: 'none', rationale: 'Server only.', stories: [] });
  assert.deepEqual(seen[0].options, { guard: true }, 'the hosted build turn asks for the guard');
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.shots, {
    accepted: false, kept: true, state: 'verified',
    reason: 'This change already declares what a person sees, from an earlier turn.',
  });
  assert.equal(Object.hasOwn(out.body, 'warnings'), false, 'a kept declaration leaves the diagram nudge out');
  assert.equal(Object.hasOwn(out.body, 'availableStates'), false);
});

// The diagram follows the declaration it belongs to: one from an earlier turn
// is kept, and this turn's replaces it before or after its own declaration.
test('#7146: a diagram stored on an earlier turn is kept, and this turn\'s replaces it', async (t) => {
  const proposalDiagram = require('../src/services/proposal-diagram');
  const stored = [];
  stub(t, proposalDiagram, 'storeDeclared', async (_pool, sessionId, record, options) => {
    stored.push({ sessionId, record, options });
    return true;
  });
  const url = (await serve(t)).replace('/visible-changes', '/diagram');
  const original = appRow;
  t.after(() => { appRow = original; });
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const flow = (head) => ({ version: 1, kind: 'flow', before: ['One step'], after: ['Two steps'], ...(head ? { head } : {}) });
  const post = async (diagram) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${platformJwt.signWorkerToken({ sessionId: 42 })}`, 'content-type': 'application/json' },
      body: JSON.stringify({ diagram }),
    });
    return { status: response.status, body: await response.json() };
  };

  // Stored on an earlier head, and this turn's declaration was not made on
  // the current head either: a later turn's picture cannot replace it.
  appRow = { id: 7, pr_diagram: flow(A), pr_diagram_source: 'author', declared_on: A, head: B };
  const kept = await post(flow(null));
  assert.equal(kept.status, 200);
  assert.equal(kept.body.ok, true);
  assert.equal(kept.body.kept, true);
  assert.match(kept.body.reason, /whole change against main/);
  assert.equal(Object.hasOwn(kept.body, 'diagram'), false);
  assert.equal(stored.length, 0, 'nothing was stored');

  // The same turn corrects the diagram it made.
  appRow = { ...appRow, pr_diagram: flow(B) };
  const same = await post(flow(null));
  assert.equal(same.body.kept, undefined);
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].options, { head: B }, 'stored on the head this turn declared on');

  // This turn's declaration replaced the standing one, so its diagram may
  // replace the earlier turn's.
  appRow = { ...appRow, pr_diagram: flow(A), declared_on: B };
  const redeclared = await post(flow(null));
  assert.equal(redeclared.body.kept, undefined);
  assert.equal(stored.length, 2);
});

// #7498: the change's own code is read too, so a model call its words do not
// name still warns the building agent before the shots run starts. PR #7454's
// claim said only that a name is suggested from what you typed.
const PR_7454_CLAIM = 'The name field fills with a short name suggested from what you typed.';
const PR_7454_DIFF = [
  'diff --git a/src/services/llm.js b/src/services/llm.js',
  '--- a/src/services/llm.js',
  '+++ b/src/services/llm.js',
  '@@ -575,6 +575,7 @@ const HELPER_TIME_LIMIT_MS = Object.freeze({',
  '   chat_ask: 5000,',
  '+  suggest_name: 8000,',
  '   workshop_ask: 6000,',
  ' });',
  '@@ -1940,6 +1941,6 @@ async function existingHelper(input) {',
  '+async function generateProjectName(input) {',
  '+  const { response } = await helperMessage({ prompt: input });',
  '+  return response;',
  '+}',
  'diff --git a/src/routes/apps.js b/src/routes/apps.js',
  '--- a/src/routes/apps.js',
  '+++ b/src/routes/apps.js',
  '@@ -10,0 +11,5 @@',
  "+router.post('/api/apps/suggest-name', async (req, res) => {",
  '+  if (!llm.isEnabled()) return res.json({ name: "Untitled project" });',
  '+  res.json({ name: await llm.generateProjectName(req.body.prompt) });',
  '+});',
].join('\n');
const prIntent = {
  version: 1, impact: 'ui', rationale: 'A name is suggested.',
  stories: [{
    id: 'suggested-name', persona: 'member', claim: PR_7454_CLAIM,
    intent: { startPath: '/make', steps: ['Type a name'], checkpoint: 'It is filled in', focus: 'The name field' },
  }],
};
const declareWithDiff = async (url, intent, changeDiff) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${platformJwt.signWorkerToken({ sessionId: 42 })}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ intent, changeDiff }),
  });
  return { status: response.status, body: await response.json() };
};

test('#7498: a declaration whose code adds a model call is warned about, naming the route, though its words do not', async (t) => {
  const seen = [];
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, raw) => {
    seen.push({ sessionId, raw });
    return { accepted: true, unchanged: false, required: true, state: 'planned', intent: raw, runId: null, sessionId };
  });
  stub(t, shotsIdentities, 'personaWarnings', async () => []);
  const url = await serve(t);

  const answered = await declareWithDiff(url, prIntent, PR_7454_DIFF);
  assert.equal(answered.status, 200);
  assert.equal(answered.body.ok, true);
  assert.equal(answered.body.shots.state, 'planned');
  assert.deepEqual(seen[0], { sessionId: 42, raw: prIntent }, 'the declaration is recorded as sent');
  assert.equal(answered.body.warnings.length, 1);
  assert.match(answered.body.warnings[0], /^suggested-name seems to need a live reply from a model/);
  assert.match(answered.body.warnings[0], /its code adds a model call \(/);
  assert.match(answered.body.warnings[0], /the route POST \/api\/apps\/suggest-name calls llm\.generateProjectName/);
  assert.match(answered.body.warnings[0], /or seed the reply in the app's own staging seed \(its IS_STAGING seed\) as the stored message/);

  // A diff with no model call adds no such warning.
  const quiet = await declareWithDiff(url, prIntent, [
    'diff --git a/public/app.js b/public/app.js',
    '--- a/public/app.js',
    '+++ b/public/app.js',
    '@@ -1,0 +1,1 @@',
    '+const heading = "Suggested names";',
  ].join('\n'));
  assert.equal(quiet.status, 200);
  assert.equal(Object.hasOwn(quiet.body, 'warnings'), false);
});

test('#7498: with no diff sent, the pushed revision is read, and a diff that cannot be read still records', async (t) => {
  stub(t, shotsState, 'recordIntent', async (_pool, sessionId, raw) => ({
    accepted: true, unchanged: false, required: true, state: 'planned', intent: raw, runId: null, sessionId,
  }));
  stub(t, shotsIdentities, 'personaWarnings', async () => []);
  const original = appRow;
  t.after(() => { appRow = original; });
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  appRow = {
    id: 7, slug: 'vote-inbox', repo_url: 'https://github.com/Usernode-Labs/vote-inbox',
    handoff_head_sha: head, handoff_base_sha: base,
  };
  const url = await serve(t);

  const read = [];
  stub(t, github, 'getProposalDiff', async (owner, repo, basehead) => {
    read.push({ owner, repo, basehead });
    return { diff: PR_7454_DIFF, fileCount: 2, truncated: false };
  });
  const warned = await declare(url, prIntent);
  assert.equal(warned.status, 200);
  assert.equal(warned.body.warnings.length, 1);
  assert.match(warned.body.warnings[0], /POST \/api\/apps\/suggest-name/);
  assert.deepEqual(read, [{ owner: 'Usernode-Labs', repo: 'vote-inbox', basehead: `${base}...${head}` }],
    'the same revision the shots run will use');

  stub(t, github, 'getProposalDiff', async () => { throw new Error('GitHub is unreachable'); });
  const failed = await declare(url, prIntent);
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ok, true, 'a declaration is never refused');
  assert.equal(Object.hasOwn(failed.body, 'warnings'), false, 'an unreadable diff leaves no model warning');
});
