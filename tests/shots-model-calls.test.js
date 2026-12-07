'use strict';

// A change's own code is read when it declares what people will see
// (src/services/shots-model-calls.js): a route or helper it ADDS that calls
// a model cannot answer on the before & after copies, which have no model
// key. PR #7454's change suggested a new project's name with a model, and
// its claim mentioned no bot, so nothing warned the building agent.

const test = require('node:test');
const assert = require('node:assert/strict');
const modelCalls = require('../src/services/shots-model-calls');

// Shaped like PR #7454: a new generator and HELPER_TIME_LIMIT_MS key in
// llm.js, and a route in the app that calls it and falls back without a model.
const PR_7454 = [
  'diff --git a/src/services/llm.js b/src/services/llm.js',
  '--- a/src/services/llm.js',
  '+++ b/src/services/llm.js',
  '@@ -575,6 +575,7 @@ const HELPER_TIME_LIMIT_MS = Object.freeze({',
  '   chat_ask: 5000,',
  '+  suggest_name: 8000,',
  '   workshop_ask: 6000,',
  ' });',
  '@@ -1940,6 +1941,12 @@ async function existingHelper(input) {',
  '+async function generateProjectName(input) {',
  '+  const { response } = await helperMessage({ prompt: input });',
  '+  return response;',
  '+}',
  'diff --git a/src/routes/apps.js b/src/routes/apps.js',
  '--- a/src/routes/apps.js',
  '+++ b/src/routes/apps.js',
  '@@ -10,0 +11,6 @@',
  "+router.post('/api/apps/suggest-name', async (req, res) => {",
  '+  if (!llm.isEnabled()) return res.json({ name: "Untitled project" });',
  '+  const name = await llm.generateProjectName(req.body.prompt);',
  '+  res.json({ name });',
  '+});',
].join('\n');

test('PR #7454\'s diff is found by its route and helper, whatever the claim says', () => {
  const found = modelCalls.findModelCalls(PR_7454);
  const route = found.find((finding) => finding.route === 'POST /api/apps/suggest-name'
    && finding.helper === 'llm.generateProjectName');
  assert.ok(route, 'the route that calls the generator is named');
  assert.equal(route.helper, 'llm.generateProjectName');
  assert.equal(route.file, 'src/routes/apps.js');
  assert.ok(found.some((finding) => finding.helper === 'HELPER_TIME_LIMIT_MS.suggest_name'),
    'a new helper time limit is a model call');
  assert.ok(found.some((finding) => finding.helper === 'generateProjectName'),
    'the helper\'s body names its enclosing generator');
  assert.ok(found.some((finding) => finding.helper === 'llm.isEnabled() is false'),
    'a route that answers differently without a model is found');
  assert.match(modelCalls.describeModelCall(route), /^the route POST \/api\/apps\/suggest-name calls llm\.generateProjectName$/);
  assert.match(modelCalls.describeModelCall({ file: 'src/services/llm.js', helper: 'generateProjectName', route: null }),
    /^generateProjectName in src\/services\/llm\.js$/);
});

test('only added lines count: a model call in the base or one removed does not warn', () => {
  const diff = [
    'diff --git a/src/routes/apps.js b/src/routes/apps.js',
    '--- a/src/routes/apps.js',
    '+++ b/src/routes/apps.js',
    "@@ -10,4 +10,3 @@ router.post('/api/apps/rename', async (req, res) => {",
    '   const old = await llm.generateOldName(req.body);',
    '-  const gone = await llm.generateGoneName(req.body);',
    '-  streamChat({ messages: [] });',
    '   res.json({ ok: true });',
  ].join('\n');
  assert.deepEqual(modelCalls.findModelCalls(diff), []);
});

test('streamChat and helperMessage are found, and tests/ is skipped', () => {
  const code = modelCalls.findModelCalls([
    'diff --git a/src/services/reply.js b/src/services/reply.js',
    '--- a/src/services/reply.js',
    '+++ b/src/services/reply.js',
    '@@ -1,0 +1,4 @@',
    '+async function answer() {',
    '+  return streamChat({ messages: [] });',
    '+}',
    '+const titled = await helperMessage({ prompt: "x" });',
  ].join('\n'));
  assert.deepEqual(code.map((finding) => finding.helper).sort(), ['helperMessage', 'streamChat']);

  const testOnly = modelCalls.findModelCalls([
    'diff --git a/tests/llm.test.js b/tests/llm.test.js',
    '--- a/tests/llm.test.js',
    '+++ b/tests/llm.test.js',
    '@@ -1,0 +1,2 @@',
    '+const stub = { generateName: async () => "x" };',
    '+await llm.generateName("x");',
  ].join('\n'));
  assert.deepEqual(testOnly, [], 'a test that mocks a generator does not warn');
});

test('a diff with no added model call, or no diff at all, has no findings', () => {
  assert.deepEqual(modelCalls.findModelCalls(null), []);
  assert.deepEqual(modelCalls.findModelCalls(''), []);
  assert.deepEqual(modelCalls.findModelCalls([
    'diff --git a/src/routes/apps.js b/src/routes/apps.js',
    '--- a/src/routes/apps.js',
    '+++ b/src/routes/apps.js',
    '@@ -1,0 +1,1 @@',
    '+res.json({ ok: true });',
  ].join('\n')), []);
});
