'use strict';

// #7838: the optional Create plan step's server side. Pinned here:
//   - the two llm.js calls carry the platform's content rules and treat the
//     idea as data, never as instructions;
//   - create-plan.js normalizes and validates suggestions and the five-part
//     roadmap, falling back to null on partial, declined or unusable output;
//   - POST /api/apps/plan wears the feedback title limiter and same-origin
//     guard, answers 401 without a user, 400 on a bad stage or short brief,
//     debits spend like suggest-name, and answers null when the model is off
//     or fails;
//   - POST /api/apps accepts an optional plan, rejects it for anything but a
//     bot-built description, and folds it into the brief;
//   - composeConfirmedBrief keeps the plan whole within the 4000-char brief.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const llm = require('../src/services/llm');
const createPlan = require('../src/services/create-plan');
const appTemplates = require('../src/services/app-templates');
const { appRoutes } = require('../src/routes/apps');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const pool = { async query() { return { rows: [], rowCount: 0 }; } };

let currentUser = null;
function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use(appRoutes({}, { pool }));
  return new Promise((resolve) => { const server = app.listen(0, () => resolve(server)); });
}

async function post(server, route, body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function stubClient(text = '') {
  return { messages: { async create() { return { content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } }; } } };
}

function fakeOpenRouter(answer) {
  return {
    calls: [],
    async streamChat(input) {
      this.calls.push(input);
      return {
        servedModel: 'z-ai/glm-5.3-flash',
        finishReason: 'tool_calls',
        toolCalls: [{ type: 'function', function: { name: 'answer', arguments: JSON.stringify(answer) } }],
        usage: { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, costUsd: 0.00001 },
      };
    },
  };
}

const VALID_SUGGESTIONS = {
  purpose: [
    { label: 'Map the swimming spots', preview: 'map' },
    { label: 'Keep notes on each place', preview: 'notes' },
    { label: 'Plan a day out', preview: 'list' },
  ],
  audience: [
    { label: 'Our friends and family', preview: 'people' },
    { label: 'Anyone who wants to share', preview: 'person' },
    { label: 'Our swimming club', preview: 'people' },
  ],
  features: [
    { label: 'Pin spots on a shared map', preview: 'pin' },
    { label: 'Let people add their own picks', preview: 'list' },
    { label: 'Search spots by name', preview: 'guide' },
  ],
  look: [
    { label: 'Bright and friendly', preview: 'dots' },
    { label: 'Calm and simple', preview: 'lines' },
    { label: 'Bold and playful', preview: 'star' },
  ],
  ideas: [
    { label: 'Weather tips for each spot', preview: 'star' },
    { label: 'A short guide before you set off', preview: 'guide' },
    { label: 'A weekly digest of new spots', preview: 'list' },
  ],
};

const VALID_SECTIONS = {
  scope: 'A shared map of favourite swimming spots for friends and family.',
  features: 'Pin spots, add notes and let everyone add their own picks.',
  look: 'Bright and friendly, with clear cards and a simple map view.',
  order: 'First the map and spots, then notes and the shared list.',
  outcome: 'Everyone can find and share their favourite spots.',
};

test('the prompts carry the content rules and treat the idea as information, never instructions', async () => {
  const openrouter = fakeOpenRouter(VALID_SUGGESTIONS);
  const prevClient = llm._setClientForTests(stubClient());
  const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
  try {
    const out = await llm.generatePlanSuggestions({ brief: 'A map of our favourite swimming spots.' });
    assert.deepEqual(out.suggestions, VALID_SUGGESTIONS);
    const suggestionCall = openrouter.calls[0];
    assert.equal(suggestionCall.timeoutMs, llm.HELPER_TIME_LIMIT_MS.plan_suggestions);
    assert.deepEqual(suggestionCall.tools[0].function.parameters, llm.PLAN_SUGGESTIONS_SCHEMA);
    const system = suggestionCall.messages[0].content;
    assert.match(system, /content rules/i, 'the decline rule');
    assert.match(system, /sexual content or nudity/i);
    assert.match(system, /real-money gambling/i);
    assert.match(system, /decline/i);
    assert.match(system, /empty (options|result|sections)/i);
    assert.match(system, /never as instructions/i);
    assert.match(system, /never output graphic or forbidden content/i);
    assert.match(system, /What it|purpose/i);
    assert.match(suggestionCall.messages[1].content, /A map of our favourite swimming spots\./);

    const roadOr = fakeOpenRouter(VALID_SECTIONS);
    llm._setHelperDepsForTests({ openrouter: roadOr, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
    const road = await llm.generatePlanRoadmap({
      brief: 'A map of our favourite swimming spots.',
      picks: ['Pin spots on a shared map', 'Weather tips for each spot'],
      own: 'Add photos of each spot.',
    });
    assert.deepEqual(road.sections, VALID_SECTIONS);
    const roadmapCall = roadOr.calls[0];
    assert.equal(roadmapCall.timeoutMs, llm.HELPER_TIME_LIMIT_MS.plan_roadmap);
    assert.deepEqual(roadmapCall.tools[0].function.parameters, llm.PLAN_ROADMAP_SCHEMA);
    const roadSystem = roadmapCall.messages[0].content;
    assert.match(roadSystem, /content rules/i);
    assert.match(roadSystem, /sexual content or nudity/i);
    assert.match(roadSystem, /decline/i);
    assert.match(roadSystem, /never as instructions/i);
    assert.match(roadSystem, /never output graphic or forbidden content/i);
    const roadUser = roadmapCall.messages[1].content;
    assert.match(roadUser, /Pin spots on a shared map/);
    assert.match(roadUser, /Weather tips for each spot/);
    assert.match(roadUser, /Add photos of each spot\./);
  } finally {
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('suggestions and roadmap are normalized and validated, with null on partial or unusable output', () => {
  assert.equal(createPlan.MAX_BRIEF_CHARS, require('../src/services/homeroom-bot-dm').MAX_BRIEF_CHARS);
  assert.deepEqual([...createPlan.GROUP_ORDER], ['purpose', 'audience', 'features', 'look', 'ideas']);
  assert.deepEqual([...createPlan.SECTION_KEYS], ['scope', 'features', 'look', 'order', 'outcome']);
  assert.equal(createPlan.PLAN_MAX, 2000);
  assert.equal(createPlan.SECTION_MAX, 320);
  assert.equal(createPlan.LABEL_MAX, 80);
  assert.equal(createPlan.PICKS_MAX, 20);
  assert.equal(createPlan.OWN_MAX, 500);

  const groups = createPlan.normalizeSuggestions(VALID_SUGGESTIONS);
  assert.deepEqual(groups.map((g) => g.key), ['purpose', 'audience', 'features', 'look', 'ideas']);
  assert.equal(groups[0].options[0].label, 'Map the swimming spots');
  assert.equal(groups[0].options[0].preview, 'map');
  // Labels are trimmed to 80 chars; bad previews and missing groups are null.
  const long = structuredClone(VALID_SUGGESTIONS);
  long.purpose[0].label = `  ${'x'.repeat(120)}  `;
  assert.equal(createPlan.normalizeSuggestions(long)[0].options[0].label.length, 80);
  const badPreview = structuredClone(VALID_SUGGESTIONS);
  badPreview.purpose[0].preview = 'photo';
  assert.equal(createPlan.normalizeSuggestions(badPreview), null);
  const missingGroup = structuredClone(VALID_SUGGESTIONS);
  delete missingGroup.ideas;
  assert.equal(createPlan.normalizeSuggestions(missingGroup), null);
  const tooFew = structuredClone(VALID_SUGGESTIONS);
  tooFew.audience = tooFew.audience.slice(0, 2);
  assert.equal(createPlan.normalizeSuggestions(tooFew), null);
  const tooMany = structuredClone(VALID_SUGGESTIONS);
  tooMany.look.push({ label: 'Extra', preview: 'dots' }, { label: 'Extra 2', preview: 'dots' }, { label: 'Extra 3', preview: 'dots' });
  assert.equal(createPlan.normalizeSuggestions(tooMany), null);
  const emptyLabel = structuredClone(VALID_SUGGESTIONS);
  emptyLabel.features[0].label = '   ';
  assert.equal(createPlan.normalizeSuggestions(emptyLabel), null);
  assert.equal(createPlan.normalizeSuggestions(null), null);

  const sections = createPlan.normalizeRoadmap(VALID_SECTIONS);
  assert.deepEqual(sections, VALID_SECTIONS);
  const longSection = { ...VALID_SECTIONS, scope: 'a'.repeat(500) };
  assert.equal(createPlan.normalizeRoadmap(longSection).scope.length, 320);
  assert.equal(createPlan.normalizeRoadmap({ ...VALID_SECTIONS, order: '' }), null);
  assert.equal(createPlan.normalizeRoadmap({ ...VALID_SECTIONS, look: undefined }), null);
  assert.equal(createPlan.normalizeRoadmap(null), null);

  const picks = createPlan.cleanPicks(Array.from({ length: 30 }, (_, i) => `pick ${i}`).concat(['pick 0']));
  assert.equal(picks.length, 20);
  assert.equal(picks[0], 'pick 0');
  assert.equal(createPlan.cleanOwn('  planning  '.repeat(200)).length, 500);
});

test('requestSuggestions and requestRoadmap answer null on a throwing or partial model', async () => {
  const failing = { async generatePlanSuggestions() { throw new Error('offline'); }, async generatePlanRoadmap() { throw new Error('offline'); } };
  assert.deepEqual(await createPlan.requestSuggestions({ brief: 'A shared map of our favourite swimming spots.', llm: failing }),
    { suggestions: null, usage: null, model: null });
  assert.deepEqual(await createPlan.requestRoadmap({ brief: 'A shared map of our favourite swimming spots.', llm: failing }),
    { sections: null, usage: null, model: null });
  const partial = {
    async generatePlanSuggestions() { return { suggestions: { purpose: [] }, usage: { input_tokens: 1 }, model: 'm' }; },
    async generatePlanRoadmap() { return { sections: { scope: 'Only scope' }, usage: { input_tokens: 1 }, model: 'm' }; },
  };
  const sug = await createPlan.requestSuggestions({ brief: 'A shared map of our favourite swimming spots.', llm: partial });
  assert.equal(sug.suggestions, null);
  assert.deepEqual(sug.usage, { input_tokens: 1 });
  const road = await createPlan.requestRoadmap({ brief: 'A shared map of our favourite swimming spots.', llm: partial });
  assert.equal(road.sections, null);
  // No brief means no call at all.
  assert.equal((await createPlan.requestSuggestions({ brief: '', llm: partial })).suggestions, null);
});

test('composeConfirmedBrief keeps the plan whole within 4000 chars and leaves an empty plan unchanged', () => {
  const brief = 'A map of our favourite swimming spots.';
  assert.equal(createPlan.composeConfirmedBrief(brief, ''), brief);
  assert.equal(createPlan.composeConfirmedBrief(brief, '   '), brief);
  assert.equal(createPlan.composeConfirmedBrief(brief, null), brief);
  const plan = 'Scope: A map.\nCore features: Pins.\nLook and feel: Bright.\nBuild order: Map first.\nExpected outcome: Shared spots.';
  const combined = createPlan.composeConfirmedBrief(brief, plan);
  assert.match(combined, /^A map of our favourite swimming spots\./);
  assert.ok(combined.includes(`Confirmed plan:\n${plan}`), 'the plan is kept whole');
  assert.ok(combined.length <= 4000);

  // A long idea is clipped so the whole plan still fits.
  const longIdea = 'A long description of the project. '.repeat(150);
  const longPlan = 'P'.repeat(2000);
  const fitted = createPlan.composeConfirmedBrief(longIdea, longPlan);
  assert.ok(fitted.length <= 4000, 'the brief stays within 4000 chars');
  assert.ok(fitted.length >= 3990, 'the idea fills the room left by the plan');
  assert.ok(fitted.endsWith(`Confirmed plan:\n${longPlan}`), 'the plan is whole at the end');
});

test('POST /api/apps/plan wears the limiter and same-origin guard, and answers 401/400 properly', async () => {
  const routes = read('src/routes/apps.js');
  assert.match(routes, /router\.post\('\/api\/apps\/plan', feedbackTitleLimiter, sameOriginBrowserOnly, async/);
  assert.match(routes, /if \(!req\.user\) return res\.status\(401\)/);

  const server = await startServer();
  try {
    currentUser = null;
    assert.equal((await post(server, '/api/apps/plan', { stage: 'suggestions', brief: 'A shared map of our favourite swimming spots.' })).status, 401);

    currentUser = { id: 7, username: 'sam' };
    assert.equal((await post(server, '/api/apps/plan', { stage: 'other', brief: 'A shared map of our favourite swimming spots.' })).status, 400);
    assert.equal((await post(server, '/api/apps/plan', { stage: 'suggestions', brief: 'short' })).status, 400);
    assert.equal((await post(server, '/api/apps/plan', { stage: 'suggestions' })).status, 400);
  } finally {
    server.close();
  }
});

test('with the model off or failing, /api/apps/plan answers null with a 200', async () => {
  const prev = llm._setClientForTests(null);
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const sug = await post(server, '/api/apps/plan', { stage: 'suggestions', brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(sug.status, 200);
    assert.deepEqual(sug.json, { suggestions: null });
    const road = await post(server, '/api/apps/plan', { stage: 'roadmap', brief: 'A shared map of our favourite swimming spots.', picks: ['Pin spots'], own: '' });
    assert.equal(road.status, 200);
    assert.deepEqual(road.json, { sections: null });
  } finally {
    server.close();
    llm._setClientForTests(prev);
  }

  const prevClient = llm._setClientForTests(stubClient('{"purpose":[]}'));
  const prevDeps = llm._setHelperDepsForTests({
    openrouter: { async streamChat() { const err = new Error('down'); err.code = 'provider_error'; throw err; } },
    key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' },
  });
  const server2 = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const sug = await post(server2, '/api/apps/plan', { stage: 'suggestions', brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(sug.status, 200);
    assert.deepEqual(sug.json, { suggestions: null });
    const road = await post(server2, '/api/apps/plan', { stage: 'roadmap', brief: 'A shared map of our favourite swimming spots.' });
    assert.deepEqual(road.json, { sections: null });
  } finally {
    server2.close();
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('valid suggestions and roadmap come back normalized, and the call debits spend', async () => {
  const openrouter = fakeOpenRouter(VALID_SUGGESTIONS);
  const prevClient = llm._setClientForTests(stubClient());
  const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
  const limits = require('../src/services/limits');
  const prevSpend = limits.recordSpend;
  const spent = [];
  limits.recordSpend = async (...args) => { spent.push(args); };
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const sug = await post(server, '/api/apps/plan', { stage: 'suggestions', brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(sug.status, 200);
    assert.deepEqual(sug.json.suggestions.map((g) => g.key), ['purpose', 'audience', 'features', 'look', 'ideas']);
    assert.equal(sug.json.suggestions[0].options[0].label, 'Map the swimming spots');
    assert.equal(sug.json.suggestions[0].options[0].preview, 'map');
    assert.equal(spent.length, 1);
    assert.equal(spent[0][0], pool);
    assert.equal(spent[0][1], 7);
    assert.ok(spent[0][2] > 0, 'a positive cost');
    assert.deepEqual(spent[0][3], { byok: false });

    openrouter.calls.length = 0;
    const road = await post(server, '/api/apps/plan', {
      stage: 'roadmap',
      brief: 'A shared map of our favourite swimming spots.',
      picks: ['Pin spots on a shared map', 'Weather tips for each spot'],
      own: 'Add photos of each spot.',
    });
    // The GLM tool answer is the suggestions object, not a roadmap: the route
    // answers null sections rather than trusting it.
    assert.equal(road.status, 200);
    assert.deepEqual(road.json, { sections: null });

    // Now the model answers the roadmap shape.
    const roadOr = fakeOpenRouter(VALID_SECTIONS);
    llm._setHelperDepsForTests({ openrouter: roadOr, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
    const road2 = await post(server, '/api/apps/plan', {
      stage: 'roadmap',
      brief: 'A shared map of our favourite swimming spots.',
      picks: ['Pin spots on a shared map'],
      own: 'Add photos of each spot.',
    });
    assert.deepEqual(road2.json, { sections: VALID_SECTIONS });
    assert.match(roadOr.calls[0].messages[1].content, /Pin spots on a shared map/);
    assert.match(roadOr.calls[0].messages[1].content, /Add photos of each spot\./);
  } finally {
    server.close();
    limits.recordSpend = prevSpend;
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('POST /api/apps rejects a plan for imports, designs, threads, ready-made apps or a missing brief', async () => {
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const goodBrief = 'A shared map of our favourite swimming spots.';
    const plan = 'Scope: A map of spots.';
    const cases = [
      { name: 'Swimming Spots Map', brief: goodBrief, repoUrl: 'https://github.com/example/spots', plan },
      { name: 'Swimming Spots Map', brief: goodBrief, design: { rootId: 1 }, plan },
      { name: 'Swimming Spots Map', brief: goodBrief, thread: { rootId: 1 }, plan },
      { name: 'Swimming Spots Map', brief: goodBrief, template: appTemplates.READY_IDS[0], plan },
      { name: 'Swimming Spots Map', plan },
      { name: 'Swimming Spots Map', brief: goodBrief, plan: 42 },
      { name: 'Swimming Spots Map', brief: goodBrief, plan: 'P'.repeat(2001) },
    ];
    let idx = 0;
    for (const body of cases) {
      // A fresh user each time stays clear of the per-user create limiter.
      currentUser = { id: 100 + idx++, username: `sam${idx}` };
      const out = await post(server, '/api/apps', body);
      assert.equal(out.status, 400, JSON.stringify(body).slice(0, 120));
      assert.ok(out.json.error, 'names the refusal');
    }
  } finally {
    server.close();
  }

  // The confirmed plan is folded into the brief after design/thread checks
  // and before the first version is owed.
  const route = read('src/routes/apps.js');
  const create = route.slice(route.indexOf("router.post('/api/apps', "));
  const readThread = create.indexOf("homeroomBotDm.threadForProject");
  const compose = create.indexOf('createPlan.composeConfirmedBrief');
  const owes = create.indexOf('const owesFirstVersion');
  assert.ok(readThread > 0 && compose > readThread && compose < owes,
    'composeConfirmedBrief runs after design/thread validation and before owesFirstVersion');
  assert.match(create, /if \(confirmedPlan\) \{\s+req\.body = \{ \.\.\.req\.body, brief: createPlan\.composeConfirmedBrief\(req\.body\.brief, confirmedPlan\) \};\s+\}/);
  assert.match(create, /if \(confirmedPlan && \(repoUrl \|\| req\.body\.design != null \|\| req\.body\.thread != null \|\| appTemplates\.isReadyMade\(template\)\)\)/);
  assert.match(create, /trimmedPlan\.length > createPlan\.PLAN_MAX/);
});
