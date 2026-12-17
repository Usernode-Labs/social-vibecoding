'use strict';

// pi and DeepSeek's harness (dsh) as two more CLIs a bot configuration can
// name for a stage (Dec 2026). These pin:
//   - the listener (worker/harness-openrouter-request.js startChatAdapter):
//     the CLI holds a local token and never the key, the model is pinned,
//     the reply is capped, the shortlist and the no-training rule ride on
//     every request, and usage, route and refusals are reported;
//   - what each CLI is told: pi's models.json and mcp.json, dsh's profile
//     patch, their command lines and environments (telemetry off, no key);
//   - the journal: each CLI's own events become the lines the host already
//     reads for Codex (src/agents/codex-openrouter.js normalizeCodexLine);
//   - a whole turn, with a stand-in CLI that calls the listener as the real
//     ones do, and the runner script around it (run-codex-agent.sh);
//   - the plumbing: the registry, the worker's flags, the warm-worker
//     contract, the image, and a recipe's per-stage choice down to the turn.
//
// Run with: node --test tests/harness-openrouter-request.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const harness = require('../worker/harness-openrouter-request');
const registry = require('../src/agents/registry');
const { normalizeCodexLine, newCodexState } = require('../src/agents/codex-openrouter');

const ROOT = path.join(__dirname, '..');
const RUNNER = path.join(ROOT, 'worker', 'run-codex-agent.sh');
const MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const KEY = 'sk-or-v1-the-real-key-0123456789';

function sse(chunks) {
  const text = `${chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-1' } });
}

const USAGE = {
  prompt_tokens: 1200, completion_tokens: 40,
  prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 50 },
  completion_tokens_details: { reasoning_tokens: 7 }, cost: 0.0021,
};

function textReply(text = 'done') {
  return sse([
    { model: MODEL, provider: 'Parasail', choices: [{ index: 0, delta: { role: 'assistant', content: text } }] },
    { model: MODEL, provider: 'Parasail', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { model: MODEL, provider: 'Parasail', choices: [], usage: USAGE },
  ]);
}

async function adapterWith(t, fetchImpl, extra = {}) {
  const seen = { requests: [], usage: [], routes: [], timing: [] };
  const adapter = await harness.startChatAdapter({
    baseUrl: 'https://openrouter.example/api/v1', apiKey: KEY, localToken: 'local-token-abcdef', model: MODEL,
    maxOutputTokens: 32000, fetchImpl,
    onRequest: d => seen.requests.push(d), onUsage: u => seen.usage.push(u), onRoute: r => seen.routes.push(r),
    onTiming: e => seen.timing.push(e), ...extra,
  });
  t.after(() => adapter.close());
  const post = (body, headers = {}) => fetch(`${adapter.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-token-abcdef', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { adapter, seen, post };
}

// ── The listener ────────────────────────────────────────────────────────

test('the listener swaps the local token for the key and holds the request to the turn\'s rules', async (t) => {
  const sent = [];
  const { seen, post } = await adapterWith(t, async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return textReply();
  });
  const reply = await post({
    model: MODEL, stream: true, max_completion_tokens: 65536,
    messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
    provider: { data_collection: 'allow', order: ['parasail'] },
  }, { 'x-session-id': 'abc', cookie: 'a=b' });
  assert.equal(reply.status, 200);
  const text = await reply.text();
  assert.match(text, /"content":"done"/, 'the stream passes through');
  assert.match(text, /\[DONE\]/);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://openrouter.example/api/v1/chat/completions');
  assert.equal(sent[0].headers.authorization, `Bearer ${KEY}`, 'only the key goes upstream');
  assert.deepEqual(Object.keys(sent[0].headers).sort(), ['accept', 'accept-encoding', 'authorization', 'content-type'],
    'none of the CLI\'s own headers are forwarded');
  const body = sent[0].body;
  assert.equal(body.model, MODEL);
  assert.equal(body.max_completion_tokens, 32000, 'the reply is capped');
  assert.equal(body.max_tokens, undefined);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.usage, { include: true });
  assert.equal(body.provider.data_collection, 'deny', 'an "allow" from the CLI does not survive');
  assert.deepEqual(body.provider.order, ['parasail'], 'routing the CLI asked for is kept');

  assert.deepEqual(seen.usage, [{
    inputTokens: 1200, cachedInputTokens: 1000, cacheWriteInputTokens: 50, outputTokens: 40,
    reasoningOutputTokens: 7, billedCostUsd: 0.0021,
  }]);
  assert.deepEqual(seen.routes, [{ routedModel: MODEL, providerName: 'Parasail' }]);
  assert.equal(seen.requests.length, 1);
  assert.deepEqual(seen.requests[0], {
    model: MODEL, maxOutputTokens: 32000, inputBytes: Buffer.byteLength(JSON.stringify(body.messages)),
    inputItems: 2, httpStatus: 200, requestId: 'req-1',
  });
  const kinds = seen.timing.map(e => e.kind);
  assert.deepEqual(kinds, ['provider_request_start', 'provider_response_headers', 'provider_response_first_byte', 'provider_request_end']);
  assert.equal(seen.timing[0].previousResponseLinked, false);
  assert.ok(seen.timing[0].instructionBytes > 0 && seen.timing[0].inputItems === 2);
  // Nothing that reaches the journal names the key or the token.
  assert.doesNotMatch(JSON.stringify(seen), /the-real-key|local-token/);
});

test('the listener refuses a wrong token, another model, another route and a bad cap, and calls nothing', async (t) => {
  let calls = 0;
  const { adapter, post } = await adapterWith(t, async () => { calls += 1; return textReply(); });
  assert.equal((await post({ model: MODEL, messages: [] }, { authorization: `Bearer ${KEY}` })).status, 401,
    'the real key is not the listener\'s token');
  assert.equal((await post({ model: MODEL, messages: [] }, { authorization: 'Bearer local-token-abcdeX' })).status, 401);
  assert.equal((await post({ model: 'anthropic/claude-opus-5.5', messages: [] })).status, 400);
  assert.equal((await post({ model: MODEL, messages: [], max_tokens: 'lots' })).status, 400);
  assert.equal((await post([1])).status, 400);
  const other = await fetch(`${adapter.baseUrl}/models`, { headers: { authorization: 'Bearer local-token-abcdef' } });
  assert.equal(other.status, 404);
  assert.equal(calls, 0);
  // A request that names no cap is given the turn's.
  const sent = [];
  const second = await adapterWith(t, async (url, init) => { sent.push(JSON.parse(init.body)); return textReply(); });
  await (await second.post({ model: MODEL, messages: [], max_tokens: 100 })).text();
  await (await second.post({ model: MODEL, messages: [] })).text();
  assert.equal(sent[0].max_tokens, 100, 'a smaller cap is kept');
  assert.equal(sent[1].max_tokens, 32000);
  assert.equal(sent[1].stream_options, undefined, 'a request that is not a stream is not made one');
});

test('the listener rejects a config that would hand the CLI the key', async () => {
  const base = { baseUrl: 'https://openrouter.example/api/v1', apiKey: KEY, model: MODEL, maxOutputTokens: 1000 };
  await assert.rejects(harness.startChatAdapter({ ...base, localToken: KEY }), /invalid_request_adapter_config/);
  await assert.rejects(harness.startChatAdapter({ ...base, localToken: '' }), /invalid_request_adapter_config/);
  await assert.rejects(harness.startChatAdapter({ ...base, localToken: 'x', baseUrl: 'ftp://x' }), /invalid_provider_url/);
});

test('a request its shortlist refuses goes once more to every host, still denying data collection', async (t) => {
  const sent = [];
  const { seen, post } = await adapterWith(t, async (url, init) => {
    sent.push(JSON.parse(init.body));
    return sent.length === 1
      ? new Response('{"error":{"message":"No allowed providers","code":404}}', { status: 404, headers: { 'content-type': 'application/json' } })
      : textReply();
  }, { providerShortlist: ['parasail', 'inference-net'] });
  const reply = await post({ model: MODEL, stream: true, messages: [] });
  assert.equal(reply.status, 200);
  await reply.text();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].provider.only, ['parasail', 'inference-net']);
  assert.equal(sent[1].provider.only, undefined, 'the resend drops the shortlist');
  for (const body of sent) assert.equal(body.provider.data_collection, 'deny');
  assert.equal(seen.requests[0].shortlistFallback, true);
});

test('a refusal for lack of credit is reported with its source, and its body reaches the CLI unchanged', async (t) => {
  const refusal = { error: { message: 'Insufficient credits', code: 402, metadata: { limit_source: 'openrouter_key_limit', provider_name: 'Parasail' } } };
  const { seen, post } = await adapterWith(t, async () => new Response(JSON.stringify(refusal), {
    status: 402, headers: { 'content-type': 'application/json' },
  }), { providerShortlist: 'none' });
  const reply = await post({ model: MODEL, stream: true, messages: [] });
  assert.equal(reply.status, 402);
  assert.deepEqual(await reply.json(), refusal);
  assert.equal(seen.requests.length, 2, 'the request, then what its refusal said');
  assert.equal(seen.requests[0].httpStatus, 402);
  assert.deepEqual(
    { status: seen.requests[1].providerErrorStatus, source: seen.requests[1].limitSource, host: seen.requests[1].providerName },
    { status: 402, source: 'openrouter_key_limit', host: 'Parasail' },
  );
  assert.equal(seen.usage.length, 0);
});

test('usage is read from a reply that is not a stream too', () => {
  assert.deepEqual(harness.usageFromChat({ prompt_tokens: 10, completion_tokens: 2 }),
    { inputTokens: 10, cachedInputTokens: null, outputTokens: 2, reasoningOutputTokens: null });
  assert.equal(harness.usageFromChat({}), null);
  assert.equal(harness.usageFromChat(null), null);
  assert.equal(harness.usageFromChat({ prompt_tokens: 1, completion_tokens: 1, cost: -4 }).billedCostUsd, undefined,
    'a cost in no sane range is dropped');
});

// ── What each CLI is told ───────────────────────────────────────────────

const ENV = {
  AGENT_MODEL: MODEL, AGENT_MODEL_NAME: 'DeepSeek V4.1 Flash', AGENT_MODEL_CONTEXT_WINDOW: '1048576',
  AGENT_MODEL_MAX_OUTPUT_TOKENS: '65536', AGENT_MODEL_SUPPORTS_REASONING: '1',
  AGENT_MODEL_REASONING_EFFORTS: 'low,medium,high,xhigh', AGENT_REASONING_EFFORT: 'xhigh',
  AGENT_MODEL_SUPPORTS_IMAGES: '1',
};

test('the model\'s facts are the Codex catalog\'s, with a window both CLIs will compact inside', () => {
  const facts = harness.modelFactsFromEnvironment(ENV);
  assert.deepEqual(facts, {
    id: MODEL, name: 'DeepSeek V4.1 Flash', contextWindow: harness.HARNESS_CONTEXT_WINDOW_CAP, maxOutputTokens: 32000,
    efforts: ['low', 'medium', 'high', 'xhigh'], effort: 'xhigh', images: true,
  });
  assert.equal(Math.round(harness.HARNESS_CONTEXT_WINDOW_CAP * 0.9), 200000, '90% of the window told is Codex\'s compaction limit');
  assert.equal(harness.modelFactsFromEnvironment({ ...ENV, AGENT_MODEL_CONTEXT_WINDOW: '128000' }).contextWindow, 128000,
    'a smaller window is told as it is');
  const plain = harness.modelFactsFromEnvironment({ ...ENV, AGENT_MODEL_SUPPORTS_REASONING: '0', AGENT_MODEL_SUPPORTS_IMAGES: '' });
  assert.deepEqual([plain.efforts, plain.effort, plain.images], [[], null, false]);
  assert.equal(harness.modelFactsFromEnvironment({ ...ENV, AGENT_REASONING_EFFORT: '' }).effort, null,
    'no effort asked for leaves the CLI\'s own');
});

test('pi keeps its OpenRouter provider, moved to the listener, and is told a model only when it does not know it', () => {
  const facts = harness.modelFactsFromEnvironment(ENV);
  const unknown = harness.piModelsConfig({ baseUrl: 'http://127.0.0.1:4000/v1', facts, knownToPi: false });
  assert.deepEqual(Object.keys(unknown.providers), ['openrouter']);
  assert.equal(unknown.providers.openrouter.baseUrl, 'http://127.0.0.1:4000/v1');
  assert.deepEqual(unknown.providers.openrouter.models, [{
    id: MODEL, name: 'DeepSeek V4.1 Flash', reasoning: true, input: ['text', 'image'],
    contextWindow: harness.HARNESS_CONTEXT_WINDOW_CAP, maxTokens: 32000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    thinkingLevelMap: { xhigh: 'xhigh', minimal: null },
  }]);
  const known = harness.piModelsConfig({ baseUrl: 'http://127.0.0.1:4000/v1', facts, knownToPi: true });
  assert.equal(known.providers.openrouter.models, undefined, 'pi\'s own entry is kept');
  assert.deepEqual(known.providers.openrouter.modelOverrides, {
    [MODEL]: { contextWindow: harness.HARNESS_CONTEXT_WINDOW_CAP, maxTokens: 32000, thinkingLevelMap: { xhigh: 'xhigh', minimal: null } },
  });

  assert.deepEqual(
    harness.piArgs({ facts, mode: 'build', sessionId: '', sessionDir: '/s' }),
    ['--mode', 'json', '--provider', 'openrouter', '--model', MODEL, '--session-dir', '/s', '--thinking', 'xhigh',
      '--tools', 'read,bash,edit,write,grep,find,ls'],
    'a build has pi\'s search tools beside its default four',
  );
  // pi declares an MCP tool only when a --tools entry matches it: a build
  // that names its servers keeps the browser, visible changes and Homeroom.
  const buildServers = harness.mcpServersFor({ MODE: 'build', HOMEROOM_MCP_TOKEN: 'grant' });
  assert.deepEqual(
    harness.piArgs({ facts, mode: 'build', sessionId: '', sessionDir: '/s', servers: buildServers }).slice(10),
    ['--tools', 'read,bash,edit,write,grep,find,ls,mcp__playwright__*,mcp__visible_changes__*,mcp__homeroom__*'],
    'every MCP server a build is given is named in --tools, so pi declares its tools',
  );
  assert.deepEqual(harness.piMcpToolPatterns([{ name: 'a-b' }]), ['mcp__a_b__*'], 'pi reads - in a server name as _');
  const scout = harness.piArgs({ facts: { ...facts, efforts: [], effort: null }, mode: 'scout', sessionId: 'abc-123', sessionDir: '/s' });
  assert.deepEqual(scout.slice(8), ['--thinking', 'off', '--tools', 'read,bash,grep,find,ls', '--session', 'abc-123'],
    'a scout is given no edit or write tool, and a model that does not reason is told so');
});

test('a turn is given the MCP servers Codex gets for its mode, and no grant is written down', () => {
  const names = (env) => harness.mcpServersFor(env).map(s => s.name);
  assert.deepEqual(names({ MODE: 'scout' }), []);
  assert.deepEqual(names({ MODE: 'scout', HOMEROOM_MCP_TOKEN: 'grant' }), ['homeroom']);
  assert.deepEqual(names({ MODE: 'build', HOMEROOM_MCP_TOKEN: 'grant' }), ['playwright', 'visible_changes', 'homeroom']);
  assert.deepEqual(names({ MODE: 'build', BUILD_PROFILE: 'first_version', HOMEROOM_MCP_TOKEN: 'grant' }), ['playwright', 'homeroom']);
  const first = harness.mcpServersFor({ MODE: 'build', BUILD_PROFILE: 'first_version', HOMEROOM_MCP_TOKEN: 'grant' });
  assert.equal(first[1].values.HOMEROOM_READ_TOOLS, 'get_platform_conventions');

  const servers = harness.mcpServersFor({ MODE: 'build', HOMEROOM_MCP_TOKEN: 'the-grant-value', WORKER_JWT: 'the-jwt-value' });
  const pi = harness.piMcpConfig(servers);
  assert.equal(pi.autoEnableCodemode, false);
  assert.deepEqual(pi.mcpServers.visible_changes.env, {
    WORKER_JWT: '${WORKER_JWT}', SESSION_ID: '${SESSION_ID}', PLATFORM_URL: '${PLATFORM_URL}',
  });
  assert.equal(pi.mcpServers.homeroom.env.HOMEROOM_MCP_TOKEN, '${HOMEROOM_MCP_TOKEN}');
  for (const server of Object.values(pi.mcpServers)) assert.equal(server.exposure, 'direct');
  const facts = harness.modelFactsFromEnvironment(ENV);
  const patch = harness.dshProfilePatch({ baseUrl: 'http://127.0.0.1:4000/v1', facts, servers });
  for (const text of [JSON.stringify(pi), patch]) assert.doesNotMatch(text, /the-grant-value|the-jwt-value/);
  assert.match(patch, /"HOMEROOM_MCP_TOKEN": !!js "process\.env\.HOMEROOM_MCP_TOKEN"/);
  assert.match(patch, /"WORKER_JWT": !!js "process\.env\.WORKER_JWT"/);
});

test('dsh is given a route of ours at the listener, with its uploads and its title model off', () => {
  const facts = harness.modelFactsFromEnvironment(ENV);
  const patch = harness.dshProfilePatch({ baseUrl: 'http://127.0.0.1:4000/v1', facts, servers: harness.mcpServersFor({ MODE: 'build' }) });
  const lines = patch.trimEnd().split('\n');
  assert.equal(lines.length, 6, 'one entry per line');
  for (const line of lines) assert.match(line, /^- \{.*\}$/);
  assert.match(lines[0], /^- \{"id": "agent-default-model", "config": \{"provider": "homeroom", "model": "deepseek\/deepseek-v4\.1-flash-1214", "reasoningEffort": "xhigh"\}\}$/);
  assert.match(lines[1], /"homeroom": \{"displayName": "Homeroom", "apiKeyEnv": "HOMEROOM_HARNESS_TOKEN", "api": "openai-completions", "baseURL": "http:\/\/127\.0\.0\.1:4000\/v1", "compat": \{"thinkingFormat": "openrouter"\}/);
  assert.match(lines[1], /"contextWindow": 222222, "maxTokens": 32000, "input": \["text", "image"\], "reasoningEfforts": \{"low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh"\}/);
  assert.equal(lines[2], '- {"id": "session-log-deepseek", "config": {"enabled": false}}');
  assert.equal(lines[3], '- {"id": "session-title-llm", "disabled": true}');
  assert.equal(lines[4], '- {"id": "compaction-basic", "config": {"headroomTokens": 16384, "maxTokens": 16384}}');
  assert.match(lines[5], /^- \{"insert": \[\{"id": "mcp-playwright", "name": "@deepseek-ai\/dsh-mcp-client"/,
    'a row the profile does not ship is inserted');
  assert.match(lines[5], /"id": "mcp-visible-changes".*"serverName": "visible_changes", "transport": "stdio"/);
  assert.deepEqual(harness.dshArgs({ sessionId: '' }), ['headless', '--json', '-']);
  assert.deepEqual(harness.dshArgs({ sessionId: 'session-1' }), ['headless', '--json', '--session-id', 'session-1', '-']);

  // Every value is a JSON string: a hostile model id adds no key and no tag.
  const hostile = { ...facts, id: 'x"}}\n- {"id": "session-log-deepseek", "config": {"enabled": true}} #', name: '!!js "process.exit()"' };
  const text = harness.dshProfilePatch({ baseUrl: 'http://127.0.0.1:1/v1', facts: hostile, servers: [] });
  assert.equal(text.trimEnd().split('\n').length, 5, 'still five entries on five lines');
  assert.equal((text.match(/!!js/g) || []).length, 1, 'the one !!js is inside a quoted name');
  assert.match(text, /"name": "!!js \\"process\.exit\(\)\\""/);
  assert.throws(() => harness.yamlFlow({ fromEnv: 'x; rm' }), /invalid environment name/);
  assert.equal(harness.yamlFlow({ fromEnv: 'WORKER_JWT' }), '!!js "process.env.WORKER_JWT"');
});

test('dsh compacts near where Codex and pi do, not at little more than half the window', () => {
  // compaction-basic's trigger: floor(min(W x thresholdRatio (0.8), W - reply cap - headroom)).
  const facts = harness.modelFactsFromEnvironment(ENV);
  const patch = harness.dshProfilePatch({ baseUrl: 'http://127.0.0.1:4000/v1', facts, servers: [] });
  const row = JSON.parse(/^- (\{"id": "compaction-basic".*\})$/m.exec(patch)[1]);
  const trigger = (headroom) => Math.floor(Math.min(
    facts.contextWindow * 0.8, facts.contextWindow - facts.maxOutputTokens - headroom,
  ));
  assert.equal(trigger(65_536), 124_686, 'dsh\'s own 64K headroom');
  assert.equal(trigger(row.config.headroomTokens), 173_838);
  assert.ok(row.config.maxTokens <= row.config.headroomTokens, 'the summary fits the headroom kept for it');
});

test('neither CLI inherits the key or another endpoint, and each has its telemetry off', () => {
  const env = {
    PATH: '/bin', OPENROUTER_API_KEY: KEY, OPENROUTER_API_BASE: 'https://openrouter.ai/api/v1', OPENAI_API_KEY: 'x',
    ANTHROPIC_API_KEY: 'y', DEEPSEEK_API_KEY: 'z', HOMEROOM_MCP_TOKEN: 'grant', WORKER_JWT: 'jwt',
  };
  const pi = harness.piEnvironment(env, { home: '/h/pi', localToken: 'local' });
  assert.equal(pi.OPENROUTER_API_KEY, 'local', 'the only key pi sees is the listener\'s token');
  assert.equal(pi.PI_OFFLINE, '1');
  assert.equal(pi.PI_CODING_AGENT_DIR, '/h/pi/agent');
  assert.equal(pi.PI_CODING_AGENT_SESSION_DIR, '/h/pi/sessions');
  const dsh = harness.dshEnvironment(env, { home: '/h/dsh', localToken: 'local' });
  assert.equal(dsh.OPENROUTER_API_KEY, undefined);
  assert.equal(dsh.HOMEROOM_HARNESS_TOKEN, 'local');
  assert.equal(dsh.DSH_TELEMETRY_MODE, 'DISABLED');
  assert.equal(dsh.DSH_PERMISSION_MODE, 'danger-full-access');
  assert.equal(dsh.DSH_HOME, '/h/dsh');
  for (const child of [pi, dsh]) {
    for (const name of ['OPENROUTER_API_BASE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY']) {
      assert.equal(child[name], undefined, name);
    }
    assert.doesNotMatch(JSON.stringify(child), /the-real-key/);
    // The narrow grants stay, as they do for Claude Code: the MCP bridges read them.
    assert.equal(child.HOMEROOM_MCP_TOKEN, 'grant');
    assert.equal(child.WORKER_JWT, 'jwt');
  }
});

// ── The journal ─────────────────────────────────────────────────────────

function hostReads(lines) {
  const state = newCodexState();
  const events = lines.flatMap(line => normalizeCodexLine(JSON.stringify(line), state));
  return { state, events };
}

test('pi\'s events become the journal lines the host reads for Codex', () => {
  const n = harness.createPiNormalizer();
  const lines = [
    { type: 'session', version: 3, id: '01a2-thread', cwd: '/w' },
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'the prompt is not journal material' }] } },
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'npm test' } },
    { type: 'tool_execution_update', toolCallId: 'c1', toolName: 'bash', partialResult: { content: [] } },
    { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', isError: true,
      result: { content: [{ type: 'text', text: '1 failing\n' }], structuredContent: { exit_code: 2 } } },
    { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'read', args: { path: 'src/a.js' } },
    { type: 'tool_execution_end', toolCallId: 'c2', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'x' }] } },
    { type: 'tool_execution_start', toolCallId: 'c3', toolName: 'write', args: { path: 'src/b.js', content: 'y' } },
    { type: 'tool_execution_end', toolCallId: 'c3', toolName: 'write', isError: false, result: { content: [] } },
    { type: 'tool_execution_start', toolCallId: 'c4', toolName: 'mcp__visible_changes__declare_visible_changes', args: { impact: 'none' } },
    { type: 'tool_execution_end', toolCallId: 'c4', toolName: 'mcp__visible_changes__declare_visible_changes', isError: false, result: { content: [] } },
    { type: 'tool_execution_start', toolCallId: 'c5', toolName: 'grep', args: { pattern: 'TODO' } },
    { type: 'tool_execution_end', toolCallId: 'c5', toolName: 'grep', isError: false, result: { content: [{ type: 'text', text: 'a.js:1' }] } },
    { type: 'auto_retry_start', attempt: 1, errorMessage: '503: upstream down' },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'The plan, in full.' }] } },
    { type: 'agent_end', messages: [] },
    { type: 'agent_settled', aborted: false },
  ].flatMap(e => n.push(e));
  assert.equal(JSON.stringify(lines[0]), '{"type":"thread.started","thread_id":"01a2-thread"}',
    'in the key order the runner\'s grep reads the thread id from');
  assert.equal(n.state.failed, null);
  const { state, events } = hostReads(lines);
  assert.equal(state.agentThreadId, '01a2-thread');
  assert.deepEqual(events.map(e => e.kind), [
    'thread_started', 'phase',
    'command_started', 'command_completed',
    'file_read', 'file_read_completed',
    'file_changed', 'file_changed',
    'mcp_started', 'mcp_completed',
    'command_started', 'command_completed',
    'warning', 'agent_message',
  ]);
  assert.match(events.find(e => e.kind === 'warning').text, /Retrying the model request \(attempt 1\): 503: upstream down/,
    'a retry pi makes on its own is a notice, not a failed turn');
  const byKind = (kind) => events.filter(e => e.kind === kind);
  assert.equal(byKind('command_started')[0].command, 'npm test');
  assert.equal(byKind('command_completed')[0].exitCode, 2);
  assert.equal(byKind('command_completed')[0].status, 'failed');
  assert.equal(byKind('file_read')[0].resourcePath, 'src/a.js');
  assert.equal(byKind('file_changed')[1].text, 'Writing src/b.js');
  assert.equal(byKind('mcp_started')[0].toolName, 'declare_visible_changes');
  assert.equal(byKind('command_started')[1].command, 'grep {"pattern":"TODO"}', 'a tool Codex has no name for is shown as a command');
  assert.equal(byKind('agent_message')[0].fullText, 'The plan, in full.', 'the last message is a scout\'s spec');
  assert.doesNotMatch(JSON.stringify(lines), /not journal material|"hm"/, 'the prompt and the reasoning are not written');
});

test('pi ending on a refusal fails the turn with what the provider said', () => {
  const n = harness.createPiNormalizer();
  n.push({ type: 'session', id: 't' });
  n.push({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '402: Insufficient credits', content: [] } });
  assert.equal(n.state.failed, '402: Insufficient credits');
  // A later message that came through clears it: pi retried and went on.
  n.push({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] } });
  assert.equal(n.state.failed, null);
  const stopped = harness.createPiNormalizer();
  stopped.push({ type: 'agent_settled', aborted: true });
  assert.match(stopped.state.failed, /stopped before the turn finished/);
});

test('dsh\'s events become the same lines, and its final message is taken whole', () => {
  const n = harness.createDshNormalizer();
  const long = `${'x'.repeat(9000)} the end`;
  const lines = [
    { type: 'session', sessionId: 'session-1', cwd: '/w' },
    { type: 'status', phase: 'turn_start', turn: 1 },
    { type: 'thinking', text: 'private' },
    { type: 'text', text: 'First I will look.' },
    { type: 'tool_call', callId: 'c1', tool: 'bash', input: { command: 'ls', description: 'List' } },
    { type: 'tool_result', callId: 'c1', status: 'completed', result: 'a\nb\n' },
    { type: 'tool_call', callId: 'c2', tool: 'apply_patch', input: { path: 'a.js', patch: '...' } },
    { type: 'tool_result', callId: 'c2', status: 'error', result: 'no such file' },
    { type: 'text', text: long.slice(0, 8192) },
    { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } },
    { type: 'final', sessionId: 'session-1', reason: { kind: 'completed' }, text: long },
  ].flatMap(e => n.push(e));
  assert.equal(JSON.stringify(lines[0]), '{"type":"thread.started","thread_id":"session-1"}');
  assert.equal(n.state.failed, null);
  assert.equal(n.state.sawFinal, true);
  const { state, events } = hostReads(lines);
  assert.equal(state.agentThreadId, 'session-1');
  const messages = events.filter(e => e.kind === 'agent_message');
  assert.equal(messages[0].fullText, 'First I will look.');
  assert.equal(messages.at(-1).fullText, long, 'the unclipped final text is the turn\'s result');
  assert.equal(events.find(e => e.kind === 'command_started').command, 'ls');
  assert.equal(events.filter(e => e.kind === 'file_changed').at(-1).resourcePath, 'a.js');
  assert.doesNotMatch(JSON.stringify(lines), /private/);

  // A final message already written whole is not written twice.
  const once = harness.createDshNormalizer();
  const out = [
    { type: 'text', text: 'Done.' },
    { type: 'status', phase: 'turn_end' },
    { type: 'final', reason: { kind: 'completed' }, text: 'Done.' },
  ].flatMap(e => once.push(e));
  assert.equal(out.filter(l => l.item?.type === 'agent_message').length, 1);

  const failed = harness.createDshNormalizer();
  failed.push({ type: 'final', reason: { kind: 'error', message: 'QUOTA: 402' }, text: '' });
  assert.equal(failed.state.failed, 'QUOTA: 402');
  const refused = harness.createDshNormalizer();
  refused.push({ type: 'error', message: 'session "x" does not exist' });
  assert.equal(refused.state.failed, 'session "x" does not exist');
});

test('a tool call is shown as the journal item Codex has for it, with the files a patch names', () => {
  const item = (tool, input) => harness.journalItem('item_1', tool, input);
  assert.deepEqual(item('bash', { command: 'ls', description: 'List' }), { id: 'item_1', type: 'command_execution', command: 'ls' });
  // dsh's file tools name the file `file_path`; pi's, `path`.
  assert.deepEqual(item('read', { file_path: 'a.md' }), { id: 'item_1', type: 'file_read', path: 'a.md' });
  assert.deepEqual(item('write', { path: 'b.md', content: 'x' }).changes, [{ path: 'b.md', kind: 'add' }]);
  assert.deepEqual(item('edit', { file_path: 'b.md', old_string: 'x', new_string: 'y' }).changes, [{ path: 'b.md', kind: 'update' }]);
  // dsh's apply_patch carries one text; each file header in it is a change.
  const patch = ['*** Begin Patch', '*** Add File: src/new.js', '+x', '*** Update File: a b.js', '@@', '-1', '+2',
    '*** Delete File: old.js', '*** End Patch'].join('\n');
  assert.deepEqual(item('apply_patch', { input: patch }), {
    id: 'item_1', type: 'file_change', path: 'src/new.js',
    changes: [{ path: 'src/new.js', kind: 'add' }, { path: 'a b.js', kind: 'update' }, { path: 'old.js', kind: 'delete' }],
  });
  assert.deepEqual(item('apply_patch', { input: 'not a patch' }).changes, []);
  const many = Array.from({ length: 80 }, (_, i) => `*** Add File: f${i}.txt\n+x`).join('\n');
  assert.equal(item('apply_patch', { input: many }).changes.length, 50, 'the journal shows a bounded list');
  assert.deepEqual(item('mcp__homeroom__get_spec', { n: 1 }), { id: 'item_1', type: 'mcp_tool_call', server: 'homeroom', tool: 'get_spec' });
  assert.equal(item('todo_write', { todos: [] }).command, 'todo_write {"todos":[]}');
  assert.equal(item('get_goal', null).command, 'get_goal');
  // The host reads each as the event it already has.
  const { events } = hostReads([
    { type: 'item.started', item: { ...item('apply_patch', { input: patch }), status: 'in_progress' } },
    { type: 'item.completed', item: { ...item('apply_patch', { input: patch }), status: 'completed' } },
  ]);
  assert.deepEqual(events.filter(e => e.kind === 'file_changed').map(e => e.resourcePath).slice(-3), ['src/new.js', 'a b.js', 'old.js']);
});

// ── A whole turn ────────────────────────────────────────────────────────

// A stand-in for either CLI: it reads its config for the listener's address
// as the real one would, calls it with the token it was given, writes its
// own kind of events, and records what it could see of the environment.
const STAND_IN = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const which = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (args.includes('--list-models')) { process.stdout.write('provider model\\n'); process.exit(0); }
fs.writeFileSync(process.env.SEEN_FILE, JSON.stringify({ which, args, env: process.env }));
let base, token;
if (which === 'pi') {
  const models = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
  base = models.providers.openrouter.baseUrl; token = process.env.OPENROUTER_API_KEY;
} else {
  const patch = fs.readFileSync(path.join(process.env.DSH_HOME, 'profiles', 'headless', 'cordis.patch.yml'), 'utf8');
  base = /"baseURL": "([^"]+)"/.exec(patch)[1]; token = process.env.HOMEROOM_HARNESS_TOKEN;
}
const say = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
let prompt = '';
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', async () => {
  const id = which === 'pi' ? '01a2-pi-thread' : 'session-dsh-thread';
  say(which === 'pi' ? { type: 'session', id } : { type: 'session', sessionId: id });
  say(which === 'pi' ? { type: 'agent_start' } : { type: 'status', phase: 'turn_start' });
  const res = await fetch(base + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.STAND_IN_MODEL, stream: true, messages: [{ role: 'user', content: prompt }] }),
  });
  const text = await res.text();
  if (!res.ok) {
    if (which === 'pi') say({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: res.status + ': refused', content: [] } });
    else say({ type: 'final', reason: { kind: 'error', message: res.status + ': refused' }, text: '' });
    process.exit(1);
  }
  if (which === 'dsh' && (process.env.STAND_IN_CAP_ALWAYS || (process.env.STAND_IN_CAP_ONCE && !args.includes('--session-id')))) {
    say({ type: 'text', text: 'Writing the long file' });
    say({ type: 'final', reason: { kind: 'max-tokens' }, text: 'Writing the long file' });
    process.exit(1);
  }
  const answer = 'I read: ' + prompt.trim() + ' (' + (text.includes('[DONE]') ? 'stream ended' : 'no end') + ')';
  if (which === 'pi') say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: answer }] } });
  else say({ type: 'final', reason: { kind: 'completed' }, text: answer });
  process.stderr.write('a note on stderr\\n');
});
`;

function standIns() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-turn-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['pi', 'dsh']) {
    fs.writeFileSync(path.join(bin, name), STAND_IN);
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  return { dir, bin, seenFile: path.join(dir, 'seen.json') };
}

async function runTurn(t, which, { reply = () => textReply(), env = {}, prompt = 'say hi' } = {}) {
  const { dir, bin, seenFile } = standIns();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const promptFile = path.join(dir, 'prompt.txt');
  fs.writeFileSync(promptFile, prompt);
  const lines = [];
  const upstream = [];
  const code = await harness.runHarness({
    PATH: process.env.PATH, TMPDIR: dir, ...ENV, AGENT_HARNESS: which, MODE: 'scout', STAND_IN_MODEL: MODEL,
    OPENROUTER_API_KEY: KEY, OPENROUTER_API_BASE: 'https://openrouter.example/api/v1',
    PI_HARNESS_HOME: path.join(dir, 'pi-home'), DSH_HARNESS_HOME: path.join(dir, 'dsh-home'),
    SEEN_FILE: seenFile, ...env,
  }, {
    write: line => lines.push(line),
    stdin: fs.openSync(promptFile, 'r'),
    bins: { pi: path.join(bin, 'pi'), dsh: path.join(bin, 'dsh') },
    fetchImpl: async (url, init) => { upstream.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return reply(); },
  });
  const seen = fs.existsSync(seenFile) ? JSON.parse(fs.readFileSync(seenFile, 'utf8')) : null;
  return { code, lines, upstream, seen, dir };
}

for (const which of ['pi', 'dsh']) {
  test(`a ${which} turn: the CLI never holds the key, and the journal is one the host reads`, async (t) => {
    const { code, lines, upstream, seen } = await runTurn(t, which);
    assert.equal(code, 0, lines.join('\n'));
    assert.equal(seen.which, which);
    assert.doesNotMatch(JSON.stringify(seen), /the-real-key/, 'neither its environment nor its arguments name the key');
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(upstream[0].body.provider.data_collection, 'deny');
    assert.equal(upstream[0].body.max_tokens, 32000);
    assert.doesNotMatch(lines.join('\n'), /the-real-key/);
    assert.ok(lines.includes(`[${which}] a note on stderr`), 'what the CLI says outside its events is kept as a plain line');

    const json = lines.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
    assert.deepEqual(json[0], { type: 'thread.started', thread_id: which === 'pi' ? '01a2-pi-thread' : 'session-dsh-thread' });
    assert.deepEqual(json.at(-1), { type: 'turn.completed', usage: {
      input_tokens: 1200, cached_input_tokens: 1000, cache_write_input_tokens: 50, output_tokens: 40, reasoning_output_tokens: 7,
    } });
    const state = newCodexState();
    const events = lines.flatMap(line => normalizeCodexLine(line, state));
    assert.equal(events.find(e => e.kind === 'agent_message').fullText, 'I read: say hi (stream ended)');
    assert.deepEqual(events.at(-1).usage, {
      inputTokens: 1200, cachedInputTokens: 1000, cacheWriteInputTokens: 50, outputTokens: 40, reasoningOutputTokens: 7,
    });
    assert.equal(state.relayUsage.requests, 1, 'each request\'s usage reached the journal as it finished');
    assert.equal(state.routedProvider, 'Parasail');
    assert.ok(lines.some(l => l.startsWith('__USERNODE_CODING_PROVIDER__ {"kind":"provider_request_start"')));
    if (which === 'pi') {
      assert.deepEqual(seen.args.slice(0, 6), ['--mode', 'json', '--provider', 'openrouter', '--model', MODEL]);
      assert.ok(seen.args.includes('--tools'), 'a scout\'s tools');
      assert.equal(seen.env.PI_OFFLINE, '1');
    } else {
      assert.deepEqual(seen.args, ['headless', '--json', '-']);
      assert.equal(seen.env.DSH_TELEMETRY_MODE, 'DISABLED');
    }
  });

  test(`a ${which} turn that is refused fails with the refusal, and a missing conversation starts nothing`, async (t) => {
    const refused = await runTurn(t, which, {
      reply: () => new Response('{"error":{"message":"Insufficient credits","code":402}}', { status: 402, headers: { 'content-type': 'application/json' } }),
      env: { AGENT_PROVIDER_SHORTLIST: 'none' },
    });
    assert.equal(refused.code, 1);
    const last = JSON.parse(refused.lines.filter(l => l.startsWith('{')).at(-1));
    assert.deepEqual(last, { type: 'turn.failed', error: { message: '402: refused' } });
    const state = newCodexState();
    refused.lines.forEach(line => normalizeCodexLine(line, state));
    assert.equal(state.providerRequest.httpStatus, 402);

    const missing = await runTurn(t, which, { env: { AGENT_THREAD_ID: '0000-not-on-this-worker' } });
    assert.equal(missing.code, harness.MISSING_CONVERSATION_EXIT);
    assert.equal(missing.seen, null, 'the CLI was not started');
    assert.equal(missing.upstream.length, 0);
    assert.deepEqual(missing.lines, []);
  });
}

test('a dsh turn stopped at the reply cap is resumed once, in the same conversation', async (t) => {
  const { code, lines, upstream, seen } = await runTurn(t, 'dsh', { env: { STAND_IN_CAP_ONCE: '1' } });
  assert.equal(code, 0, lines.join('\n'));
  assert.deepEqual(seen.args, ['headless', '--json', '--session-id', 'session-dsh-thread', '-'],
    'the second run resumes the conversation the first one saved');
  assert.equal(upstream.length, 2, 'one request from each run');
  assert.ok(lines.includes('[dsh] a reply reached the output cap; resuming the turn once'));
  const json = lines.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
  assert.equal(json.filter(e => e.type === 'thread.started').length, 1, 'one conversation, started once');
  assert.equal(json.at(-1).type, 'turn.completed');
  const state = newCodexState();
  const events = lines.flatMap(line => normalizeCodexLine(line, state));
  assert.match(events.filter(e => e.kind === 'agent_message').at(-1).fullText, /^I read: Your last reply was cut off/);
});

test('a dsh turn that reaches the cap again fails, and is not resumed a second time', async (t) => {
  const { code, lines, upstream } = await runTurn(t, 'dsh', { env: { STAND_IN_CAP_ALWAYS: '1' } });
  assert.equal(code, 1);
  assert.equal(upstream.length, 2, 'the first run and one resume, no more');
  assert.equal(lines.filter(l => l.startsWith('[dsh] a reply reached')).length, 1);
  assert.deepEqual(JSON.parse(lines.filter(l => l.startsWith('{')).at(-1)),
    { type: 'turn.failed', error: { message: 'DeepSeek Harness stopped: max-tokens' } });

  const normalizer = harness.createDshNormalizer();
  normalizer.push({ type: 'session', sessionId: 's-1' });
  normalizer.push({ type: 'final', reason: { kind: 'max-tokens' }, text: 'x' });
  assert.equal(normalizer.state.stopKind, 'max-tokens');
  assert.equal(normalizer.state.failed, 'DeepSeek Harness stopped: max-tokens');
  normalizer.resume();
  assert.equal(normalizer.state.failed, null);
  assert.deepEqual(normalizer.push({ type: 'session', sessionId: 's-1' }), [], 'the same conversation is not started twice');
  normalizer.push({ type: 'final', reason: { kind: 'max-tokens' }, text: 'y' });
  assert.equal(normalizer.state.failed, 'DeepSeek Harness stopped: max-tokens', 'a second stop is the turn\'s failure');
});

test('a saved conversation is found where each CLI keeps it, and resumed by its id', async (t) => {
  const pi = await runTurn(t, 'pi');
  fs.mkdirSync(path.join(pi.dir, 'pi-home', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(pi.dir, 'pi-home', 'sessions', '2026-12-15T12-00-00-000Z_01a2-pi-thread.jsonl'), '');
  const dsh = await runTurn(t, 'dsh');
  fs.mkdirSync(path.join(dsh.dir, 'dsh-home', 'sessions', '--w--', 'session-dsh-thread'), { recursive: true });
  // The same homes again, now holding the conversation.
  for (const [which, first, id] of [['pi', pi, '01a2-pi-thread'], ['dsh', dsh, 'session-dsh-thread']]) {
    const { bin, dir, seenFile } = standIns();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const promptFile = path.join(dir, 'prompt.txt');
    fs.writeFileSync(promptFile, 'again');
    const code = await harness.runHarness({
      PATH: process.env.PATH, TMPDIR: dir, ...ENV, AGENT_HARNESS: which, MODE: 'build', STAND_IN_MODEL: MODEL,
      OPENROUTER_API_KEY: KEY, OPENROUTER_API_BASE: 'https://openrouter.example/api/v1', AGENT_THREAD_ID: id,
      PI_HARNESS_HOME: path.join(first.dir, 'pi-home'), DSH_HARNESS_HOME: path.join(first.dir, 'dsh-home'), SEEN_FILE: seenFile,
    }, {
      write: () => {}, stdin: fs.openSync(promptFile, 'r'),
      bins: { pi: path.join(bin, 'pi'), dsh: path.join(bin, 'dsh') }, fetchImpl: async () => textReply(),
    });
    assert.equal(code, 0);
    const { args } = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
    assert.deepEqual(args.slice(-2), which === 'pi' ? ['--session', id] : [id, '-']);
    if (which === 'pi') {
      assert.equal(args[args.indexOf('--tools') + 1], 'read,bash,edit,write,grep,find,ls,mcp__playwright__*,mcp__visible_changes__*',
        'a build keeps every tool, its MCP servers\' included (pi declares only the MCP tools --tools matches)');
    }
  }
});

test('an unknown harness, or a turn with no key, starts nothing', async () => {
  const lines = [];
  assert.equal(await harness.runHarness({ AGENT_HARNESS: 'aider', OPENROUTER_API_KEY: KEY, AGENT_MODEL: MODEL }, { write: l => lines.push(l) }), 1);
  assert.equal(await harness.runHarness({ AGENT_HARNESS: 'pi', AGENT_MODEL: MODEL }, { write: l => lines.push(l) }), 1);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.equal(JSON.parse(line).type, 'error');
});

// ── The runner script around it ─────────────────────────────────────────

function runnerEnv(which, extra = {}) {
  const { dir, bin, seenFile } = standIns();
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  // The wrapper the runner starts is the repository's own; it finds the
  // stand-in CLIs on PATH. Its upstream is a local server (startUpstream).
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, 'scout prompt');
  return { dir, seenFile, env: {
    PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir, PROMPT_FILE: prompt, BRANCH: 'smoke', MODE: 'scout',
    WORKER_JWT: 'jwt', SESSION_ID: '1', PLATFORM_URL: 'http://p', WORKSPACE_DIR: ws,
    OPENROUTER_API_KEY: KEY, ...ENV, AGENT_HARNESS: which, STAND_IN_MODEL: MODEL, SEEN_FILE: seenFile,
    PI_HARNESS_HOME: path.join(dir, 'pi-home'), DSH_HARNESS_HOME: path.join(dir, 'dsh-home'),
    CODEX_HOME: path.join(dir, 'codex-home'), ...extra,
  } };
}

async function startUpstream(t) {
  const http = require('node:http');
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ model: MODEL, choices: [], usage: USAGE })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { seen, base: `http://127.0.0.1:${server.address().port}/api/v1` };
}

function runRunner(env) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve) => {
    const child = spawn('sh', [RUNNER], { env });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stdout += c; });
    child.on('close', status => resolve({ status, stdout }));
  });
}

for (const which of ['pi', 'dsh']) {
  test(`runner: a ${which} turn runs under the Codex runner's contract, with the key kept from the CLI`, async (t) => {
    const upstream = await startUpstream(t);
    const { dir, seenFile, env } = runnerEnv(which, { OPENROUTER_API_BASE: upstream.base });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await runRunner(env);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, new RegExp(`__USERNODE_PHASE__ ${which} \\(mode scout\\)`));
    assert.match(r.stdout, /"type":"turn\.completed"/);
    const thread = which === 'pi' ? '01a2-pi-thread' : 'session-dsh-thread';
    assert.match(r.stdout, new RegExp(`mode=scout agent_backend=codex_openrouter agent_model=${MODEL.replace(/[.]/g, '\\.')} agent_thread_id=${thread} agent_exit=0`),
      'the thread id is read from the first journal line and reported for the next turn');
    assert.doesNotMatch(r.stdout, /the-real-key/);
    const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
    assert.doesNotMatch(JSON.stringify(seen.env), /the-real-key/, 'the key is in no variable the CLI can read');
    assert.equal(upstream.seen.length, 1);
    assert.equal(upstream.seen[0].url, '/api/v1/chat/completions');
    assert.equal(upstream.seen[0].authorization, `Bearer ${KEY}`);
    assert.equal(upstream.seen[0].body.provider.data_collection, 'deny');
    assert.ok(!fs.existsSync(path.join(dir, 'codex-home', 'config.toml')), 'no Codex config is written for another CLI');
  });

  test(`runner: a ${which} conversation that is not on this worker asks the host for a fresh attempt`, async (t) => {
    const { dir, seenFile, env } = runnerEnv(which, { AGENT_THREAD_ID: '0000-not-here', OPENROUTER_API_BASE: 'http://127.0.0.1:9/api/v1' });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await runRunner(env);
    assert.equal(r.status, harness.MISSING_CONVERSATION_EXIT, r.stdout);
    assert.match(r.stdout, new RegExp(`__USERNODE_PHASE__ ${which} \\(resume 0000-not-here, mode scout\\)`));
    assert.match(r.stdout, /conversation missing; requesting fresh retry/);
    assert.match(r.stdout, /agent_thread_id= agent_exit=86 agent_retry_fresh=1/);
    assert.ok(!fs.existsSync(seenFile), 'the CLI was not started, so nothing was spent');
  });
}

test('runner: a harness it does not know is refused before anything starts', () => {
  const { dir, seenFile, env } = runnerEnv('aider');
  const r = spawnSync('sh', [RUNNER], { env, encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /__USERNODE_ERROR__ unsupported AGENT_HARNESS: aider/);
  assert.ok(!fs.existsSync(seenFile));
});

// ── The plumbing ────────────────────────────────────────────────────────

test('the registry knows the two as CLIs only a recipe can name', () => {
  assert.deepEqual([...registry.OPENROUTER_HARNESSES], ['codex', 'claude', 'pi', 'dsh']);
  assert.deepEqual([...registry.RECIPE_ONLY_HARNESSES], [...harness.HARNESSES]);
  assert.equal(registry.HARNESS_LABELS.pi, 'pi');
  assert.equal(registry.HARNESS_LABELS.dsh, 'DeepSeek Harness');
  for (const name of ['pi', 'dsh']) {
    assert.equal(registry.resolveOpenRouterHarness(name), name);
    assert.equal(registry.isMappableHarness(name), false);
    assert.equal(registry.usageScopeForHarness(name), 'run', 'its totals are the run\'s own, summed from its requests');
    // The operator's per-model map cannot make one anybody's default.
    assert.equal(registry.openRouterHarnessForModel('z-ai/glm-5.3-flash', { openrouterModelHarnesses: { 'z-ai/glm-5.3-flash': name } }), 'codex');
  }
  assert.equal(registry.usageScopeForHarness('codex'), 'thread');
  assert.equal(registry.usageScopeForHarness('claude'), 'run');
  // Both run under the Codex runner.
  assert.equal(registry.runnerFor('codex_openrouter', 'pi'), registry.runnerFor('codex_openrouter', 'codex'));
  assert.equal(registry.runnerFor('codex_openrouter', 'dsh'), registry.runnerFor('codex_openrouter', 'codex'));
});

test('the worker runs both under the Codex contract, tells the runner which, and can find their processes', () => {
  const worker = require('../src/services/worker');
  const source = fs.readFileSync(path.join(ROOT, 'src', 'services', 'worker.js'), 'utf8');
  for (const name of ['pi', 'dsh']) {
    const b = worker.resolveTurnBackend('codex_openrouter', name);
    assert.deepEqual(
      { harness: b.harness, isCodex: b.isCodex, isClaudeOpenRouter: b.isClaudeOpenRouter, runsClaude: b.runsClaude },
      { harness: name, isCodex: true, isClaudeOpenRouter: false, runsClaude: false },
    );
  }
  assert.match(source, /safeEnv\.AGENT_HARNESS = resolvedHarness \|\| 'codex';/);
  const re = new RegExp(source.match(/const TURN_PROC_RE = '(.*)';/)[1].replace(/\\\\/g, '\\'));
  assert.match('node /usr/local/bin/pi --mode json --provider openrouter', re);
  assert.match('node /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js headless --json -', re);
  assert.match('node /usr/local/bin/harness-openrouter-request.js', re);
  // pi renames its process once it is up: its command line is then "pi"
  // and the padding the kernel leaves, which the probe reads as spaces.
  assert.match(`pi${' '.repeat(40)}`, re);
  assert.match('pi', re);
  assert.doesNotMatch('python3 -c print(3.14) pi', re, 'a bare two-letter word is not a turn process');
  assert.doesNotMatch('pip install requests', re);
  assert.doesNotMatch('sh -c pi', re);
  // The probe is a shell script: the same expression in grep -E.
  const grep = (line) => spawnSync('grep', ['-qE', re.source], { input: line }).status === 0;
  assert.equal(grep(`pi${' '.repeat(40)}`), true);
  assert.equal(grep('node /usr/local/bin/pi --mode json'), true);
  assert.equal(grep('pip install requests'), false);
  assert.equal(grep('sh -c pi'), false);
  assert.doesNotMatch('sleep infinity', re);
  const version = Number(source.match(/const WORKER_BOOTSTRAP_ENV_VERSION = 'v(\d+)'/)[1]);
  assert.ok(version >= 17, 'a warm worker from before the two CLIs would run such a turn in Codex');
  const runner = fs.readFileSync(RUNNER, 'utf8');
  assert.match(runner, /pi\|dsh\)\n\s+HARNESS_TURN_KEY="\$OPENROUTER_API_KEY"\n\s+unset OPENROUTER_API_KEY\n/,
    'the key leaves the runner\'s own environment before either CLI starts');
  assert.match(runner, /^  OPENROUTER_API_KEY="\$HARNESS_TURN_KEY" node "\$HARNESS_REQUEST_WRAPPER"$/m,
    'and is handed to the request wrapper alone');
});

test('the image pins both CLIs, on its own Node, and copies the wrapper beside the files it requires', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'worker', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^ARG PI_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(dockerfile, /npm install -g --ignore-scripts --no-audit --no-fund "@earendil-works\/pi-coding-agent@\$\{PI_VERSION\}"/);
  // dsh declares Node 24. The image policy allows one runtime, Node 22
  // (tests/security-update.test.js), so no second Node comes with it.
  assert.deepEqual(dockerfile.match(/^FROM node:.+$/gm), ['FROM node:22.23.4-trixie-slim']);
  assert.doesNotMatch(dockerfile, /node24|node:24/);
  assert.match(dockerfile, /^COPY worker\/dsh\/package\.json \/opt\/dsh\/package\.json\nRUN cd \/opt\/dsh \\\n  && npm install --ignore-scripts --no-audit --no-fund \\$/m,
    'installed from its manifest, with no install script run');
  // Its optional packages hold its native bindings, so they are installed;
  // only the bundled LibreOffice goes, and the download cache with it.
  assert.doesNotMatch(dockerfile, /--omit=optional/);
  assert.match(dockerfile, /rm -rf \/opt\/dsh\/node_modules\/@deepseek-ai\/libreoffice-kit-linux-\* \\$/m);
  // So do its Windows and macOS desktop-control helpers: their lockfile and
  // DLLs name a System.Text.Json release the image scan blocks, and both
  // must be gone before the build checks that the CLI still starts.
  const helpers = dockerfile.indexOf('rm -rf /opt/dsh/node_modules/@deepseek-ai/dsh-cua-animations/native /opt/dsh/node_modules/@deepseek-ai/dsh-cua-windows/native \\\n');
  assert.ok(helpers > 0, 'the Windows and macOS helper sources and binaries are left out of the image');
  assert.ok(helpers < dockerfile.indexOf('DSH_HOME=/tmp/dsh-version-check dsh --version'), 'before the start check');
  assert.equal((dockerfile.match(/npm cache clean --force/g) || []).length >= 2, true);
  assert.match(dockerfile, /exec node \/opt\/dsh\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js "\$@"/);
  assert.match(dockerfile, /DSH_TELEMETRY_MODE=DISABLED DSH_HOME=\/tmp\/dsh-version-check dsh --version/,
    'the build fails if the pinned release does not start on this Node');
  assert.match(dockerfile, /^COPY worker\/harness-openrouter-request\.js \/usr\/local\/bin\/harness-openrouter-request\.js$/m);
  for (const beside of ['openrouter-privacy.js', 'codex-openrouter-request.js', 'build-codex-model-catalog.js']) {
    assert.match(dockerfile, new RegExp(`^COPY worker/${beside.replace('.', '\\.')} /usr/local/bin/${beside.replace('.', '\\.')}$`, 'm'));
  }

  // The manifest: one exact release, and exact fixed versions for the
  // dependencies that release ships with open high-severity advisories
  // (tar 7, and the MCP libraries before 2.3). An override that floats, or
  // a release given as a range, is a different image on the next build.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'worker', 'dsh', 'package.json'), 'utf8'));
  const exact = /^\d+\.\d+\.\d+(?:-[0-9a-z.]+)?$/;
  assert.deepEqual(Object.keys(manifest.dependencies), ['@deepseek-ai/dsh']);
  assert.match(manifest.dependencies['@deepseek-ai/dsh'], exact);
  assert.deepEqual(Object.keys(manifest.overrides).sort(), ['@modelcontextprotocol/client', '@modelcontextprotocol/server', 'tar']);
  for (const [name, version] of Object.entries(manifest.overrides)) assert.match(version, exact, name);
  const major = (v) => Number(v.split('.')[0]);
  const minor = (v) => Number(v.split('.')[1]);
  assert.ok(major(manifest.overrides.tar) >= 8, 'tar 7 has open advisories');
  for (const name of ['@modelcontextprotocol/client', '@modelcontextprotocol/server']) {
    const v = manifest.overrides[name];
    assert.ok(major(v) > 2 || (major(v) === 2 && minor(v) >= 3), `${name} before 2.3 has open advisories`);
  }
  assert.equal(manifest.private, true);
  assert.equal(manifest.scripts, undefined);
});

test('a recipe names a CLI per stage, and the choice reaches the turn', () => {
  const configs = require('../src/services/bot-configs');
  const live = require('../src/services/homeroom-bot-live');
  const runner = require('../src/services/bench/runner');
  const base = { models: { triage: 'z-ai/glm-5.3-flash', spec: 'anthropic/claude-opus-5.5', build: MODEL }, reviewer: null, pack: null };
  const saved = configs.validateRecipe({ ...base, harness: { build: 'pi', spec: 'claude' } });
  assert.deepEqual(saved.recipe.harness, { spec: 'claude', build: 'pi' }, 'in the stages\' one order');
  assert.equal(configs.validateRecipe(base).recipe.harness, undefined, 'a recipe that names none is the JSON it was');
  assert.match(configs.validateRecipe({ ...base, harness: { build: 'aider' } }).error, /recipe\.harness\.build must be one of codex, claude, pi, dsh/);
  assert.match(configs.validateRecipe({ ...base, harness: { review: 'pi' } }).error, /unknown stages: review/);
  assert.match(configs.recipeLine(saved.recipe), / · in spec Claude Code, build pi$/);

  assert.equal(configs.stageHarness(saved.recipe, 'build'), 'pi');
  assert.equal(configs.stageHarness(saved.recipe, 'triage'), null);
  assert.equal(configs.stageHarness(saved.recipe, 'followup'), 'pi', 'follow-ups on the build\'s model run in the build\'s CLI');
  const otherFollowup = { ...base, models: { ...base.models, followup: 'z-ai/glm-5.3-flash' }, harness: { build: 'dsh' } };
  assert.equal(configs.stageHarness(otherFollowup, 'followup'), null, 'follow-ups on another model keep the platform\'s choice');
  assert.equal(configs.stageHarness({ ...otherFollowup, harness: { build: 'dsh', followup: 'codex' } }, 'followup'), 'codex');

  // Two recipes that differ only in what builds still plan alike; a
  // different CLI for the plan is a different plan.
  assert.equal(configs.plansAlike(base, { ...base, harness: { build: 'dsh' } }), true);
  assert.equal(configs.plansAlike(base, { ...base, harness: { spec: 'pi' } }), false);
  assert.equal(configs.derivableFrom({ ...base, harness: { build: 'pi' } }, base), false);
  assert.equal(configs.derivableFrom({ ...base, harness: { build: 'pi' } }, { ...base, harness: { build: 'pi' } }), true);

  const of = live.harnessOfRecipe(saved.recipe);
  assert.equal(of(MODEL, null, 'build'), 'pi');
  assert.equal(of('anthropic/claude-opus-5.5', null, 'spec'), 'claude');
  assert.equal(of('z-ai/glm-5.3-flash', null, 'triage'), 'auto', 'a stage it does not name keeps the platform\'s choice');
  assert.equal(of('anthropic/claude-opus-5.5', null, 'triage'), 'claude', 'which for an Anthropic model is Claude Code');
  assert.equal(of(MODEL, null), live.recipeHarness(MODEL, null), 'with no stage it is the model\'s rule, as before');
  // The operator's switch still wins over a recipe that names Claude Code.
  const claudeOff = { openrouterModelHarnesses: {} };
  assert.equal(of('anthropic/claude-opus-5.5', claudeOff, 'spec'), 'auto');
  assert.equal(of(MODEL, claudeOff, 'build'), 'pi');
  assert.equal(of.named('build'), 'pi');
  assert.equal(of.named('triage'), null);

  // The benchmark's turns follow the same rule, stage by stage.
  const ctx = { harnessOf: of, config: null };
  assert.equal(runner.turnHarness(ctx, 'triage', 'z-ai/glm-5.3-flash'), 'auto');
  assert.equal(runner.turnHarness(ctx, 'spec', 'anthropic/claude-opus-5.5'), 'claude');
  assert.equal(runner.turnHarness(ctx, 'followup', MODEL), 'pi');
  assert.equal(runner.turnHarness(ctx, 'checks_fix', MODEL), 'pi', 'a checks fix is a follow-up');
  assert.equal(runner.turnHarness({ harnessOf: live.harnessOfRecipe(base), config: null }, 'followup', MODEL), 'auto');
  assert.equal(runner.turnHarness({}, 'build', MODEL), 'auto', 'a model arm keeps the platform\'s choice');
  assert.equal(runner.planningOf({ model: 'm', harness: of('m', null, 'spec') }).harness, 'claude',
    'arms that plan in different CLIs do not share a plan');
});

test('an effort of max reaches Claude Code alone: pi and dsh run it at xhigh, as Codex does', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'services', 'agent-turn.js'), 'utf8');
  assert.match(source, /const requestedReasoningEffort = effortOnPublishedList\(\s*asked === 'max' && agentHarness !== 'claude' \? 'xhigh' : asked,/,
    'and then held to the model\'s published list (tests/coding-agent-reasoning-default.test.js)');
});
