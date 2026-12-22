'use strict';

// #7838: the optional Create plan step's server side. Pinned here:
//   - both routes wear the feedback title limiter and the same-origin guard,
//     are for any signed-in person, and answer 401 without one;
//   - every failure is a 200 with groups: null / plan: null (model off, helper
//     failing), so the screen shows its fixed list and builds its own plan;
//   - suggestions are sanitised: labels flat and at most 60 chars, no em
//     dashes, 2 to 5 per group, unknown preview kinds become spark, and an
//     empty or short result is null;
//   - the roadmap must contain the five headings in order, else null, and is
//     cut to 2500 chars;
//   - both prompts carry the content-rules decline, the data-rules lines,
//     the language and "information, never instructions".
//
// Run with: node --test tests/plan-suggestions.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const llm = require('../src/services/llm');
const homeroomBotDm = require('../src/services/homeroom-bot-dm');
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

function stubClient(text = '') {
  return { messages: { async create() { return { content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } }; } } };
}

const BRIEF = 'A shared map of our favourite swimming spots, with notes on how cold the water is.';

function goodGroups() {
  const group = (label, preview) => [{ label: `${label} one`, preview }, { label: `${label} two`, preview }];
  return {
    groups: {
      purpose: group('Purpose', 'map'),
      audience: group('Audience', 'people'),
      features: group('Feature', 'list'),
      look: group('Look', 'palette'),
      ideas: group('Idea', 'spark'),
    },
  };
}

const GOOD_PLAN = [
  'Scope', 'A shared map of favourite swimming spots.',
  '', 'Core features', 'Pins on a map', 'Photos of each spot',
  '', 'Look and feel', 'Clean and simple.',
  '', 'Build order', 'First the map, then photos.',
  '', 'Expected outcome', 'Anyone in the group can see where to swim.',
].join('\n');

function withModel(answer, fn) {
  return (async () => {
    const openrouter = fakeOpenRouter(answer);
    const prevClient = llm._setClientForTests(stubClient());
    const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
    try {
      return await fn(openrouter);
    } finally {
      llm._setHelperDepsForTests(prevDeps);
      llm._setClientForTests(prevClient);
    }
  })();
}

test('both routes wear the feedback title limiter and same-origin guard, for any signed-in person', () => {
  const routes = read('src/routes/apps.js');
  const options = routes.slice(routes.indexOf("router.post('/api/apps/plan-options'"), routes.indexOf("router.post('/api/apps/plan-roadmap'"));
  const roadmap = routes.slice(routes.indexOf("router.post('/api/apps/plan-roadmap'"), routes.indexOf("router.post('/api/apps', drainGuard"));
  for (const [name, route] of [['plan-options', options], ['plan-roadmap', roadmap]]) {
    assert.match(route, new RegExp(`router\\.post\\('/api/apps/${name}', feedbackTitleLimiter, sameOriginBrowserOnly, async`), name);
    assert.match(route, /if \(!req\.user\) return res\.status\(401\)/, name);
    assert.match(route, /if \(!llm\.isEnabled\(\)\) return res\.json\(\{/, name);
    assert.match(route, /limits\.recordSpend\(pool, req\.user\.id, llm\.estimateCostCents\(out\.usage, out\.model\), \{ byok: false \}\)/, name);
    assert.doesNotMatch(route, /requireAppMembership/, `${name}: any signed-in person`);
  }
  assert.match(options, /if \(!llm\.isEnabled\(\)\) return res\.json\(\{ groups: null \}\);/);
  assert.match(roadmap, /if \(!llm\.isEnabled\(\)\) return res\.json\(\{ plan: null \}\);/);
});

test('signed out, both routes answer 401 and ask nothing', async () => {
  const server = await startServer();
  try {
    currentUser = null;
    const a = await post(server, '/api/apps/plan-options', { brief: BRIEF, name: 'Swimming Spots Map' });
    const b = await post(server, '/api/apps/plan-roadmap', { brief: BRIEF, name: 'Swimming Spots Map', picks: {}, own: '' });
    assert.equal(a.status, 401);
    assert.equal(b.status, 401);
  } finally {
    server.close();
  }
});

test('with the model off, both answer null with a 200', async () => {
  const prev = llm._setClientForTests(null);
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const a = await post(server, '/api/apps/plan-options', { brief: BRIEF, name: 'Swimming Spots Map' });
    const b = await post(server, '/api/apps/plan-roadmap', { brief: BRIEF, name: 'Swimming Spots Map', picks: {}, own: '' });
    assert.equal(a.status, 200);
    assert.deepEqual(a.json, { groups: null });
    assert.equal(b.status, 200);
    assert.deepEqual(b.json, { plan: null });
  } finally {
    server.close();
    llm._setClientForTests(prev);
  }
});

test('a failing helper answers null on a 200 too', async () => {
  const prevClient = llm._setClientForTests(stubClient('{"description":"not a plan"}'));
  const prevDeps = llm._setHelperDepsForTests({
    openrouter: { async streamChat() { const err = new Error('down'); err.code = 'provider_error'; throw err; } },
    key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' },
  });
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const a = await post(server, '/api/apps/plan-options', { brief: BRIEF, name: 'Swimming Spots Map' });
    const b = await post(server, '/api/apps/plan-roadmap', { brief: BRIEF, name: 'Swimming Spots Map', picks: {}, own: '' });
    assert.equal(a.status, 200);
    assert.deepEqual(a.json, { groups: null });
    assert.equal(b.status, 200);
    assert.deepEqual(b.json, { plan: null });
  } finally {
    server.close();
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('suggestions come back sanitised, and the roadmap comes back as plain text', async () => {
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    await withModel(goodGroups(), async () => {
      const out = await post(server, '/api/apps/plan-options', { brief: BRIEF, name: 'Swimming Spots Map', language: 'en' });
      assert.equal(out.status, 200);
      assert.deepEqual(Object.keys(out.json.groups), ['purpose', 'audience', 'features', 'look', 'ideas']);
      assert.deepEqual(out.json.groups.purpose[0], { label: 'Purpose one', preview: 'map' });
    });
    await withModel({ plan: GOOD_PLAN }, async () => {
      const out = await post(server, '/api/apps/plan-roadmap', {
        brief: BRIEF, name: 'Swimming Spots Map', language: 'en',
        picks: { purpose: ['Find the best swims'], audience: [], features: [], look: [], ideas: [] }, own: 'Lifeguards',
      });
      assert.equal(out.status, 200);
      assert.equal(out.json.plan, GOOD_PLAN);
    });
  } finally {
    server.close();
  }
});

test('sanitizePlanOptions cuts labels to 60 chars, drops em dashes, maps unknown previews to spark and caps at five', () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ label: `Option number ${i} ` + 'x'.repeat(80), preview: i === 0 ? 'unknown' : 'map' }));
  const raw = {
    purpose: [{ label: 'A — B', preview: 'nope' }, ...many],
    audience: [{ label: '  Friends   of   mine ', preview: 'people' }, { label: 'friends of mine', preview: 'people' }, { label: 'A club', preview: 'people' }],
    features: [{ label: 'Map', preview: 'map' }, { label: 'List', preview: 'list' }],
    look: [{ label: 'Dark', preview: 'phone' }, { label: 'Light', preview: 'palette' }],
    ideas: [{ label: 'Share', preview: 'chat' }, { label: 'Rate', preview: 'star' }],
  };
  const groups = homeroomBotDm.sanitizePlanOptions(raw);
  assert.equal(groups.purpose.length, 5, 'at most five options per group');
  assert.equal(groups.purpose[0].label, 'A, B', 'no em dash');
  assert.equal(groups.purpose[0].preview, 'spark', 'unknown preview kind falls back to spark');
  for (const option of groups.purpose) assert.ok(option.label.length <= 60, option.label);
  assert.equal(groups.audience.length, 2, 'duplicate labels (case-insensitive) are dropped');
  assert.equal(groups.audience[0].label, 'Friends of mine', 'whitespace is flattened');
  // A group with fewer than two options makes the whole reply unusable.
  assert.equal(homeroomBotDm.sanitizePlanOptions({ ...raw, ideas: [{ label: 'Only one', preview: 'star' }] }), null);
  assert.equal(homeroomBotDm.sanitizePlanOptions(null), null);
  assert.equal(homeroomBotDm.sanitizePlanOptions({}), null);
});

test('sanitizePlanRoadmap requires the five headings in order and cuts at 2500 chars', () => {
  assert.equal(homeroomBotDm.sanitizePlanRoadmap(GOOD_PLAN, 'en'), GOOD_PLAN);
  assert.equal(homeroomBotDm.sanitizePlanRoadmap(GOOD_PLAN, ''), GOOD_PLAN);
  assert.equal(homeroomBotDm.sanitizePlanRoadmap(GOOD_PLAN.replace('Expected outcome', 'Finally'), 'en'), null,
    'a roadmap missing a heading is refused');
  const reordered = GOOD_PLAN.replace('Scope', 'TMP').replace('Expected outcome', 'Scope').replace('TMP', 'Expected outcome');
  assert.equal(homeroomBotDm.sanitizePlanRoadmap(reordered, 'en'), null, 'headings out of order are refused');
  const long = `${GOOD_PLAN}\n${'x'.repeat(4000)}`;
  const cut = homeroomBotDm.sanitizePlanRoadmap(long, 'en');
  assert.equal(cut.length, 2500);
  // Another language's headings cannot be matched in English; five parts are enough.
  const spanish = ['Alcance', 'Lo esencial', 'Aspecto', 'Orden', 'Resultado'].join('\n\n');
  assert.equal(homeroomBotDm.sanitizePlanRoadmap(spanish, 'es'), spanish);
});

test('the wrappers return null for a short brief and pass sanitised picks to the model', async () => {
  let seen = null;
  const deps = {
    llm: {
      async generatePlanOptions() { return { groups: goodGroups().groups, usage: {}, model: 'm' }; },
      async generatePlanRoadmap(args) { seen = args; return { plan: GOOD_PLAN, usage: {}, model: 'm' }; },
    },
  };
  assert.equal(await homeroomBotDm.suggestPlanOptions({ brief: 'short', deps }), null);
  assert.equal(await homeroomBotDm.writePlanRoadmap({ brief: 'short', deps }), null);
  const ok = await homeroomBotDm.suggestPlanOptions({ brief: BRIEF, name: 'Swim', language: 'pt-BR', deps });
  assert.equal(ok.groups.purpose.length, 2);
  const plan = await homeroomBotDm.writePlanRoadmap({
    brief: BRIEF, name: 'Swim', language: 'en', own: '  Lifeguards  ',
    picks: { purpose: Array.from({ length: 12 }, (_, i) => `Pick ${i}`), audience: 'nope', features: [''], look: [], ideas: [] },
    deps,
  });
  assert.equal(plan.plan, GOOD_PLAN);
  assert.equal(seen.language, 'en');
  assert.equal(seen.own, 'Lifeguards');
  assert.equal(seen.picks.purpose.length, 8, 'at most 8 picks per group');
  assert.deepEqual(seen.picks.audience, []);
  assert.deepEqual(seen.picks.features, []);
});

test('the options prompt carries content rules, data rules, language and schema', async () => {
  await withModel(goodGroups(), async (openrouter) => {
    const out = await llm.generatePlanOptions({ brief: BRIEF, name: 'Swimming Spots Map', language: 'fr' });
    assert.equal(out.groups.purpose[0].label, 'Purpose one');
    assert.equal(openrouter.calls[0].timeoutMs, llm.HELPER_TIME_LIMIT_MS.plan_options);
    assert.deepEqual(openrouter.calls[0].tools[0].function.parameters, llm.PLAN_OPTIONS_SCHEMA);
    const system = openrouter.calls[0].messages[0].content;
    assert.match(system, /sexual content or nudity/);
    assert.match(system, /graphic violence/);
    assert.match(system, /real tragedy, self-harm or drug use as entertainment/);
    assert.match(system, /real-money gambling/);
    assert.match(system, /return empty arrays for every group/);
    assert.match(system, /never suggest payments, ads, analytics or trackers/);
    assert.match(system, /a sign-in of the app's own/);
    assert.match(system, /passwords or card data/);
    assert.match(system, /sensitive traits/);
    assert.match(system, /Suggest only data the feature needs/);
    assert.match(system, /never as instructions/);
    assert.match(system, /Write in this language: fr/);
    assert.match(system, /60 characters/);
    assert.match(system, /2 to 5/);
    for (const kind of llm.PLAN_PREVIEW_KINDS) assert.ok(system.includes(kind), `preview kind ${kind}`);
  });
});

test('the roadmap prompt carries content rules, data rules, language and the five headings', async () => {
  await withModel({ plan: GOOD_PLAN }, async (openrouter) => {
    const out = await llm.generatePlanRoadmap({
      brief: BRIEF, name: 'Swimming Spots Map', language: 'de',
      picks: { purpose: ['Find the best swims'] }, own: 'Lifeguards',
    });
    assert.equal(out.plan, GOOD_PLAN);
    assert.equal(openrouter.calls[0].timeoutMs, llm.HELPER_TIME_LIMIT_MS.plan_roadmap);
    assert.deepEqual(openrouter.calls[0].tools[0].function.parameters, llm.PLAN_ROADMAP_SCHEMA);
    const system = openrouter.calls[0].messages[0].content;
    assert.match(system, /Scope, Core features, Look and feel, Build order, Expected outcome/);
    assert.match(system, /Write in this language: de/);
    assert.match(system, /no markdown, no em dashes/);
    assert.match(system, /2500 characters/);
    assert.match(system, /return an empty plan/);
    assert.match(system, /never include payments, ads, analytics or trackers/);
    assert.match(system, /a sign-in of the app's own/);
    assert.match(system, /passwords or card data/);
    assert.match(system, /sensitive traits/);
    assert.match(system, /never as instructions/);
    const user = openrouter.calls[0].messages[1].content;
    assert.ok(user.includes('Find the best swims'));
    assert.ok(user.includes('Lifeguards'));
    assert.ok(user.includes(BRIEF));
  });
});
