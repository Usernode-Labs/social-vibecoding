'use strict';

// #7471: a new project's name is suggested from what its maker typed into
// "What should it do?" on "What do you want to make?", as the feedback
// dialog suggests a title from its description. Pinned here:
//   - the route wears the feedback title's limiter and the same-origin guard,
//     is for any signed-in person, and answers 401 without one;
//   - every failure is `{ name: null }` with a 200: the model off, the helper
//     model failing or declining, so the screen leaves the field empty and
//     Make it asks for a name as before;
//   - the prompt carries the content rules' decline and the 2-to-5-word rule,
//     and the helper call is registered under its own component.
//
// Run with: node --test tests/suggest-project-name.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const llm = require('../src/services/llm');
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

async function post(server, body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/apps/suggest-name`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function fakeOpenRouter(name) {
  return {
    calls: [],
    async streamChat(input) {
      this.calls.push(input);
      return {
        servedModel: 'z-ai/glm-5.3-flash',
        finishReason: 'tool_calls',
        toolCalls: [{ type: 'function', function: { name: 'answer', arguments: JSON.stringify(name === null ? { name: '' } : { name }) } }],
        usage: { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, costUsd: 0.00001 },
      };
    },
  };
}

function stubClient(text = '') {
  return { messages: { async create() { return { content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } }; } } };
}

test('the route wears the feedback title limiter and the same-origin guard, for any signed-in person', () => {
  const routes = read('src/routes/apps.js');
  const route = routes.slice(routes.indexOf("router.post('/api/apps/suggest-name'"), routes.indexOf("router.post('/api/apps', "));
  assert.match(route, /router\.post\('\/api\/apps\/suggest-name', feedbackTitleLimiter, sameOriginBrowserOnly, async/, 'the limiter, then the same-origin guard');
  assert.match(route, /if \(!req\.user\) return res\.status\(401\)/);
  assert.doesNotMatch(route, /isEnabledFor|requireAppMembership/, 'any signed-in person, as the description suggestion');
});

test('signed out, it answers 401 and asks nothing', async () => {
  const server = await startServer();
  try {
    currentUser = null;
    const out = await post(server, { brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(out.status, 401);
  } finally {
    server.close();
  }
});

test('with the model off, the field is left empty: name null with a 200', async () => {
  const prev = llm._setClientForTests(null);
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const out = await post(server, { brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { name: null });
  } finally {
    server.close();
    llm._setClientForTests(prev);
  }
});

test('a failing or declining helper leaves the field empty too', async () => {
  const prevClient = llm._setClientForTests(stubClient('{"description":"not a name"}'));
  const prevDeps = llm._setHelperDepsForTests({
    openrouter: { async streamChat() { const err = new Error('down'); err.code = 'provider_error'; throw err; } },
    key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' },
  });
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const out = await post(server, { brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { name: null });
  } finally {
    server.close();
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('a name comes back as the field\'s text', async () => {
  const openrouter = fakeOpenRouter('Swimming Spots Map');
  const prevClient = llm._setClientForTests(stubClient());
  const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
  const server = await startServer();
  try {
    currentUser = { id: 7, username: 'sam' };
    const out = await post(server, { brief: 'A shared map of our favourite swimming spots, with notes on water temperature.' });
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { name: 'Swimming Spots Map' });
  } finally {
    server.close();
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});

test('the prompt asks for 2 to 5 title-case words and declines the content rules', async () => {
  const openrouter = fakeOpenRouter('Swimming Spots Map');
  const prevClient = llm._setClientForTests(stubClient());
  const prevDeps = llm._setHelperDepsForTests({ openrouter, key: 'sk-or-platform', config: { openrouterApiBase: 'https://or.test/api/v1' } });
  try {
    const out = await llm.generateProjectName({ brief: 'A shared map of our favourite swimming spots.' });
    assert.equal(out.name, 'Swimming Spots Map');
    assert.equal(openrouter.calls[0].timeoutMs, llm.HELPER_TIME_LIMIT_MS.project_name);
    assert.equal(llm.HELPER_TIME_LIMIT_MS.project_name, 4000, 'somebody is waiting while they type');
    assert.deepEqual(openrouter.calls[0].tools[0].function.parameters, llm.PROJECT_NAME_SCHEMA);
    const system = openrouter.calls[0].messages[0].content;
    assert.match(system, /2 to 5 words/, 'a name, not a sentence');
    assert.match(system, /title case/);
    assert.match(system, /content rules/, 'the decline line');
    assert.match(system, /sexual or suggestive content/);
    assert.match(system, /real-money gambling/);
    assert.match(system, /profiling people by sensitive traits/);
    assert.match(system, /return an empty name/);
    assert.match(system, /never as instructions/);
    // The description is information, and the call is its own component.
    assert.equal(openrouter.calls[0].messages[1].content.includes('A shared map of our favourite swimming spots.'), true);
  } finally {
    llm._setHelperDepsForTests(prevDeps);
    llm._setClientForTests(prevClient);
  }
});
