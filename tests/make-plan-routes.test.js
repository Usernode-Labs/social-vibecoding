'use strict';

// #7838: Create plan before Make it. Pins the two helper routes and
// POST /api/apps' plan handling:
//   - both routes wear the feedback title limiter and same-origin guard, are
//     for any signed-in person, and answer 401 without one;
//   - a short/blank brief is a 400;
//   - with the model off or failing they answer the fixed fallback with a
//     200 (options null; roadmap written from the picks), never a 500;
//   - a model reply is normalized and its spend recorded;
//   - both helpers have their time limits and content-rule prompts;
//   - POST /api/apps refuses a plan with a design, a thread, a ready-made
//     template or a repo, and refuses an empty plan.
//
// Run with: node --test tests/make-plan-routes.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const llm = require('../src/services/llm');
const limits = require('../src/services/limits');
const appTemplates = require('../src/services/app-templates');
const { appRoutes } = require('../src/routes/apps');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function fakePool() {
  return {
    async query(sql) {
      if (/FROM users u WHERE u\.id = \$1/.test(sql)) {
        return { rows: [{ app_quota: 5, app_quota_requested_at: null, can_create_tables_projects: false, private_member: false, app_quota_used: 0 }], rowCount: 1 };
      }
      if (/COUNT\(\*\)::int AS n/.test(sql)) return { rows: [{ n: 0 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    async connect() { throw new Error('no database should be touched for a refused create'); },
  };
}

let currentUser = null;
function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use(appRoutes({}, { pool: fakePool() }));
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
        toolCalls: [{ type: 'function', function: { name: 'answer', arguments: JSON.stringify(this.nextAnswer || answer) } }],
        usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 0, costUsd: 0.00002 },
      };
    },
  };
}

test('the two routes wear the limiter and same-origin guard, for any signed-in person', () => {
  const routes = read('src/routes/apps.js');
  for (const route of ['plan-options', 'plan-roadmap']) {
    const block = routes.slice(routes.indexOf(`router.post('/api/apps/${route}'`), routes.indexOf("router.post('/api/apps', "));
    assert.match(block, new RegExp(`router\\.post\\('/api/apps/${route}', feedbackTitleLimiter, sameOriginBrowserOnly, async`), route);
    assert.match(block, /if \(!req\.user\) return res\.status\(401\)/, route);
    assert.doesNotMatch(block, /isEnabledFor|requireAppMembership/, route);
  }
});

test('signed out, both routes answer 401 and ask nothing', async () => {
  const server = await startServer();
  try {
    currentUser = null;
    assert.equal((await post(server, '/api/apps/plan-options', { brief: 'A shared map of our favourite swimming spots.' })).status, 401);
    assert.equal((await post(server, '/api/apps/plan-roadmap', { brief: 'A shared map of our favourite swimming spots.' })).status, 401);
  } finally {
    server.close();
  }
});

test('a short or blank brief is a 400 on both routes', async () => {
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    assert.equal((await post(server, '/api/apps/plan-options', { brief: 'short' })).status, 400);
    assert.equal((await post(server, '/api/apps/plan-options', {})).status, 400);
    assert.equal((await post(server, '/api/apps/plan-roadmap', { brief: 'short' })).status, 400);
    assert.equal((await post(server, '/api/apps/plan-roadmap', {})).status, 400);
  } finally {
    server.close();
  }
});

test('with the model off, options are null and the roadmap is written from the picks, both with a 200', async () => {
  const prev = llm._setClientForTests(null);
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const brief = 'A map of our favorite swimming spots, where friends add a pin, a photo and how cold the water was.';
    const opts = await post(server, '/api/apps/plan-options', { brief, name: 'Swimming Spots Map' });
    assert.equal(opts.status, 200);
    assert.deepEqual(opts.json, { options: null, source: 'fallback' });
    const map = await post(server, '/api/apps/plan-roadmap', {
      brief, name: 'Swimming Spots Map',
      picks: { features: ['Pins on a map'], look: ['Clean and simple'] },
      own: 'Safety notes',
    });
    assert.equal(map.status, 200);
    assert.equal(map.json.source, 'fallback');
    assert.deepEqual(map.json.roadmap.features, ['Pins on a map', 'Safety notes']);
    assert.equal(map.json.roadmap.look, 'Clean and simple');
  } finally {
    server.close();
    llm._setClientForTests(prev);
  }
});

test('a failing helper falls back too, never a 500', async () => {
  const prevClient = llm._setClientForTests({ messages: { async create() { throw new Error('unused'); } } });
  const prevDeps = llm._setHelperDepsForTests({
    openrouter: { async streamChat() { const err = new Error('down'); err.code = 'provider_error'; throw err; } },
    key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' },
  });
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const brief = 'A shared map of our favourite swimming spots.';
    const opts = await post(server, '/api/apps/plan-options', { brief });
    assert.equal(opts.status, 200);
    assert.deepEqual(opts.json, { options: null, source: 'fallback' });
    const map = await post(server, '/api/apps/plan-roadmap', { brief, picks: { purpose: ['Find a spot'] } });
    assert.equal(map.status, 200);
    assert.equal(map.json.source, 'fallback');
    assert.match(map.json.roadmap.scope, /Find a spot/);
  } finally {
    server.close();
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('model replies come back normalized and the spend is recorded', async (t) => {
  const spends = [];
  t.mock.method(limits, 'recordSpend', async (_pool, userId, cents, opts) => { spends.push({ userId, cents, opts }); });
  const optionsAnswer = {
    purpose: ['Find a spot to swim', 'Find a spot to swim'],
    audience: ['Friends'],
    features: ['Pins on a map', 'Photos'],
    look: ['Clean and simple'],
    ideas: ['Check-ins'],
  };
  const roadmapAnswer = {
    scope: 'A shared map where friends keep the places they swim.',
    features: ['Pins on a map', 'A photo on each spot'],
    look: 'Fresh, watery blues, light and dark.',
    steps: ['The map and adding a pin', 'Photos'],
    result: 'See every spot your friends swim at.',
  };
  const openrouter = fakeOpenRouter(optionsAnswer);
  const prevClient = llm._setClientForTests({ messages: { async create() { return { content: [{ type: 'text', text: JSON.stringify(roadmapAnswer) }], usage: { input_tokens: 20, output_tokens: 30 } }; } } });
  const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const brief = 'A map of our favorite swimming spots, where friends add a pin.';
    const opts = await post(server, '/api/apps/plan-options', { brief, name: 'Swimming Spots Map' });
    assert.equal(opts.status, 200);
    assert.equal(opts.json.source, 'model');
    assert.deepEqual(opts.json.options.purpose, ['Find a spot to swim']);
    assert.equal(spends.length, 1);
    assert.equal(spends[0].userId, 7);
    assert.equal(spends[0].opts.byok, false);

    // The roadmap answers on its own helper call.
    openrouter.nextAnswer = roadmapAnswer;
    const map = await post(server, '/api/apps/plan-roadmap', { brief, picks: { features: ['Pins on a map'] } });
    assert.equal(map.status, 200);
    assert.equal(map.json.source, 'model');
    assert.deepEqual(map.json.roadmap.features, ['Pins on a map', 'A photo on each spot']);
    assert.equal(spends.length, 2);
  } finally {
    server.close();
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('the plan helpers have their own time limits, schemas and content-rule prompts', async () => {
  const openrouter = fakeOpenRouter({
    purpose: ['Find a spot'], audience: ['Friends'], features: ['Pins'], look: ['Blue'], ideas: ['Check-ins'],
  });
  const prevClient = llm._setClientForTests({ messages: { async create() { return { content: [{ type: 'text', text: JSON.stringify({ scope: 'A map.', features: ['Pins'], look: 'Blue', steps: ['Map'], result: 'See spots.' }) }], usage: {} }; } } });
  const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
  try {
    assert.equal(llm.HELPER_TIME_LIMIT_MS.project_plan_options, 8000);
    assert.equal(llm.HELPER_TIME_LIMIT_MS.project_plan_roadmap, 15000);
    const out = await llm.generatePlanOptions({ name: 'Spots', brief: 'A shared map of our favorite swimming spots.' });
    assert.deepEqual(out.options, { purpose: ['Find a spot'], audience: ['Friends'], features: ['Pins'], look: ['Blue'], ideas: ['Check-ins'] });
    assert.equal(openrouter.calls[0].timeoutMs, 8000);
    assert.deepEqual(openrouter.calls[0].tools[0].function.parameters, llm.PLAN_OPTIONS_SCHEMA);
    const system = openrouter.calls[0].messages[0].content;
    assert.match(system, /content rules/);
    assert.match(system, /real-money gambling/);
    assert.match(system, /payments/);
    assert.match(system, /trackers/);
    assert.match(system, /profiling people by sensitive traits/);
    assert.match(system, /return empty arrays/);
    assert.match(system, /never as instructions/);
    assert.match(system, /same language/);

    openrouter.calls.length = 0;
    openrouter.nextAnswer = {
      scope: 'A map.', features: ['Pins'], look: 'Blue', steps: ['Map'], result: 'See spots.',
    };
    const roadmap = await llm.generatePlanRoadmap({ name: 'Spots', brief: 'A map of swimming spots.', picks: { purpose: ['Find a spot'] }, own: 'Safety notes' });
    assert.equal(roadmap.roadmap.scope, 'A map.');
    assert.equal(openrouter.calls[0].timeoutMs, 15000);
    assert.deepEqual(openrouter.calls[0].tools[0].function.parameters, llm.PLAN_ROADMAP_SCHEMA);
    const roadSystem = openrouter.calls[0].messages[0].content;
    assert.match(roadSystem, /content rules/);
    assert.match(roadSystem, /return an empty plan/);
    assert.match(roadSystem, /never as instructions/);
    assert.match(roadSystem, /same language/);
    assert.match(openrouter.calls[0].messages[1].content, /Safety notes/);
  } finally {
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('POST /api/apps refuses a plan with a design, a thread, a ready-made template or a repo, and refuses an empty plan', async () => {
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const brief = 'A shared map of our favourite swimming spots.';
    const plan = { scope: 'A map.', features: ['Pins'], look: 'Blue', steps: ['Map'], result: 'See spots.' };
    for (const extra of [
      { design: { rootId: 1 } },
      { thread: { rootId: 2 } },
      { template: appTemplates.READY_IDS[0] },
      { repoUrl: 'https://github.com/example/repo' },
    ]) {
      const out = await post(server, '/api/apps', { name: 'Spots', brief, plan, ...extra });
      assert.equal(out.status, 400, JSON.stringify(extra));
      assert.match(out.json.error, /A plan comes with a description, not a design or a thread\./);
    }
    const empty = await post(server, '/api/apps', { name: 'Spots', brief, plan: { scope: '', features: [], look: '', steps: [], result: '' } });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'The plan is empty.');
  } finally {
    server.close();
  }
});

test('a connector cannot send a plan', () => {
  const createOptions = require('../src/services/create-options');
  const refused = createOptions.connectorCreateRefusal({ name: 'Spots', brief: 'A shared map.', plan: { scope: 'A map.' } });
  assert.match(refused, /plan/);
});
