#!/usr/bin/env node
'use strict';

// A coding turn on pi or on DeepSeek's harness (dsh), over OpenRouter.
//
// run-codex-agent.sh starts this file instead of Codex when a bot
// configuration names one of the two (AGENT_HARNESS). It does three things
// the two CLIs cannot be trusted or expected to do themselves:
//
// 1. It keeps the OpenRouter key. Both CLIs run the model's shell commands
//    in their own process environment, so a key handed to them is a key the
//    model can print. The key stays here; the CLI is given a random token
//    that is good for one thing, this turn's listener on 127.0.0.1, and the
//    listener swaps it for the key on the way out (as
//    claude-openrouter-request.js does for Claude Code).
// 2. It holds every request to the platform's rules: the selected model and
//    no other, the reply cap, the hosts the model's shortlist names, and no
//    host that trains on prompts (openrouter-privacy.js).
// 3. It writes the turn's journal in the shape the host already reads for
//    Codex (src/agents/codex-openrouter.js normalizeCodexLine): the CLI's
//    own JSON events are translated line by line, so the host's progress,
//    usage and failure handling need no second parser.
//
// Nothing here calls a model on its own. Each CLI's telemetry and uploads
// are turned off in the config and environment written below, and the only
// model endpoint either is given is the local listener.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { constants: { signals } } = require('node:os');
const { performance } = require('node:perf_hooks');
const { createInterface } = require('node:readline');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { StringDecoder } = require('node:string_decoder');
const { withNoTraining } = require('./openrouter-privacy');
const {
  providerRoutingFor, withoutShortlist, parseShortlist, SHORTLIST_FALLBACK_STATUSES, routeFromResponse,
} = require('./codex-openrouter-request');
const { buildCodexModelCatalog, AUTO_COMPACT_TOKEN_LIMIT } = require('./build-codex-model-catalog');

const HARNESSES = Object.freeze(['pi', 'dsh']);
// The saved conversation the turn was asked to continue is not on this
// worker. Nothing ran and no model was called: run-codex-agent.sh asks the
// host for a fresh attempt, as it does for a missing Codex thread.
const MISSING_CONVERSATION_EXIT = 86;
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_OBSERVED_EVENT_BYTES = 4 * 1024 * 1024;
const MAX_OBSERVED_BODY_BYTES = 8 * 1024 * 1024;
// A command's output and a tool's arguments, as kept in the journal. The
// model saw all of it; the journal needs enough to show what happened.
const MAX_JOURNAL_OUTPUT = 16 * 1024;
const MAX_JOURNAL_COMMAND = 4 * 1024;
// A patch's files shown in the journal; a patch that names more still applies.
const MAX_PATCH_FILES = 50;
const MAX_STDERR_LINE = 2000;
// Both CLIs compact a conversation as it nears the model's context window.
// A window of a million tokens is never neared, and a long change then
// resends its whole history on every request (change 4971, the reason for
// Codex's AUTO_COMPACT_TOKEN_LIMIT). So each is told a window whose own
// 90% mark is that same limit, when the real one is larger.
const HARNESS_CONTEXT_WINDOW_CAP = Math.round(AUTO_COMPACT_TOKEN_LIMIT / 0.9);
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-length', 'host',
]);
const SAFE_PROVIDER_NAME = /^[a-zA-Z0-9 ._:/()-]{1,80}$/;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function count(n) {
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function readBounded(stream, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function replyError(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message, code: status } }));
}

function safeRequestId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(value) ? value : null;
}

/**
 * One request's token usage, from a chat completion's `usage`. Counts only.
 * `prompt_tokens` includes cached reads, as the Codex listener's
 * `input_tokens` does, so the host totals both the same way.
 */
function usageFromChat(usage) {
  if (!isPlainObject(usage)) return null;
  const inputTokens = count(usage.prompt_tokens);
  const outputTokens = count(usage.completion_tokens);
  if (inputTokens == null && outputTokens == null) return null;
  const cost = usage.cost;
  const billed = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost <= 1000 ? cost : null;
  const cacheWrite = count(usage.prompt_tokens_details?.cache_write_tokens);
  return {
    inputTokens,
    cachedInputTokens: count(usage.prompt_tokens_details?.cached_tokens),
    ...(cacheWrite != null ? { cacheWriteInputTokens: cacheWrite } : {}),
    outputTokens,
    reasoningOutputTokens: count(usage.completion_tokens_details?.reasoning_tokens),
    ...(billed != null ? { billedCostUsd: billed } : {}),
  };
}

// One parsed chunk or body of a chat completion: its usage, who answered
// it, and its error if it carries one.
function observeChatJson(parsed, seen, hooks) {
  if (!isPlainObject(parsed)) return;
  if (parsed.error && hooks.recordError) hooks.recordError(parsed.error);
  if (!seen.route) {
    const route = routeFromResponse(parsed);
    if (route && hooks.onRoute) {
      seen.route = true;
      try { hooks.onRoute(route); } catch { /* Telemetry cannot affect the request. */ }
    }
  }
  if (!seen.usage) {
    const usage = usageFromChat(parsed.usage);
    if (usage && hooks.onUsage) {
      seen.usage = true;
      try { hooks.onUsage(usage); } catch { /* Telemetry cannot affect the request. */ }
    }
  }
}

// The bytes pass through untouched. Each event is read for the three facts
// above and nothing else; an event too large to be one is skipped.
async function* observeChatStream(body, hooks) {
  const decoder = new StringDecoder('utf8');
  const seen = { usage: false, route: false };
  let pending = '';
  let oversized = false;
  let scanFrom = 0;
  const boundaryRe = /\r?\n\r?\n/g;
  for await (const chunk of body) {
    pending += decoder.write(Buffer.from(chunk));
    boundaryRe.lastIndex = scanFrom;
    let boundary;
    while ((boundary = boundaryRe.exec(pending))) {
      const event = pending.slice(0, boundary.index);
      pending = pending.slice(boundary.index + boundary[0].length);
      boundaryRe.lastIndex = 0;
      if (!oversized && (!seen.usage || !seen.route || event.includes('"error"'))) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n');
        try { observeChatJson(JSON.parse(data), seen, hooks); } catch { /* [DONE] and comments pass through. */ }
      }
      oversized = false;
    }
    if (pending.length > MAX_OBSERVED_EVENT_BYTES) {
      pending = pending.slice(-3);
      oversized = true;
    }
    scanFrom = Math.max(0, pending.length - 3);
    yield chunk;
  }
}

// A reply that is not a stream (an error envelope, or a CLI's one-shot
// call): forwarded as it arrives, and read once it has ended if it is small.
async function* observeChatBody(body, hooks) {
  let chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes <= MAX_OBSERVED_BODY_BYTES) chunks.push(Buffer.from(chunk));
    else chunks = [];
    yield chunk;
  }
  if (bytes > MAX_OBSERVED_BODY_BYTES) return;
  try {
    observeChatJson(JSON.parse(Buffer.concat(chunks).toString()), { usage: false, route: false }, hooks);
  } catch { /* A body that is not JSON alters nothing. */ }
}

/**
 * The turn's listener: one route, POST /v1/chat/completions, answered from
 * OpenRouter. It is given the real key and a local token; a request must
 * carry the token, and only the key is ever sent upstream.
 */
async function startChatAdapter({
  baseUrl, apiKey, localToken, model, maxOutputTokens, providerShortlist = null,
  onRequest = () => {}, onUsage = null, onRoute = null, onTiming = null, timingIntervalMs = 15_000,
  fetchImpl = fetch,
}) {
  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('invalid_provider_url');
  }
  if (!apiKey || !localToken || localToken === apiKey || !model
      || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) {
    throw new Error('invalid_request_adapter_config');
  }
  const upstreamBase = base.href.replace(/\/+$/, '');
  const expected = Buffer.from(`Bearer ${localToken}`);
  const authorized = (header) => {
    const got = Buffer.from(String(header || ''));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };
  const active = new Set();
  let requestOrdinal = 0;
  const listenerStartedAt = performance.now();
  const server = http.createServer(async (req, res) => {
    const route = String(req.url || '').split('?')[0];
    if (req.method !== 'POST' || (route !== '/v1/chat/completions' && route !== '/chat/completions')) {
      replyError(res, 404, 'Unsupported OpenRouter adapter route');
      return;
    }
    if (!authorized(req.headers.authorization)) {
      replyError(res, 401, 'OpenRouter adapter authentication failed');
      return;
    }
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
      replyError(res, 415, 'Unsupported OpenRouter request encoding');
      return;
    }
    const controller = new AbortController();
    active.add(controller);
    res.on('close', () => controller.abort());
    let timing = null;
    const emitTiming = (event) => {
      if (!onTiming) return;
      try { onTiming(event); } catch { /* Telemetry cannot affect the provider request. */ }
    };
    try {
      let body;
      try {
        body = JSON.parse((await readBounded(req, MAX_REQUEST_BYTES)).toString());
      } catch {
        replyError(res, 400, 'Invalid OpenRouter request body');
        return;
      }
      if (!isPlainObject(body) || body.model !== model) {
        replyError(res, 400, 'OpenRouter request model does not match the selected model');
        return;
      }
      // Whichever field the CLI caps its reply with is held to the turn's
      // cap; a request that names neither is given it.
      for (const field of ['max_completion_tokens', 'max_tokens']) {
        if (body[field] == null) continue;
        if (!Number.isSafeInteger(body[field]) || body[field] < 1) {
          replyError(res, 400, 'Invalid OpenRouter output limit');
          return;
        }
        body[field] = Math.min(maxOutputTokens, body[field]);
      }
      if (body.max_completion_tokens == null && body.max_tokens == null) body.max_tokens = maxOutputTokens;
      const replyCap = body.max_completion_tokens ?? body.max_tokens;
      // What the request cost comes back on its last chunk only when asked.
      if (body.stream === true) {
        body.stream_options = { ...(isPlainObject(body.stream_options) ? body.stream_options : {}), include_usage: true };
      }
      body.usage = { ...(isPlainObject(body.usage) ? body.usage : {}), include: true };
      const askedProvider = isPlainObject(body.provider) ? { ...body.provider } : {};
      body.provider = providerRoutingFor(model, askedProvider, { shortlist: providerShortlist });
      const serializedBody = JSON.stringify(withNoTraining(body));
      const payloadBytes = Buffer.byteLength(serializedBody);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages.filter(m => m?.role === 'system' || m?.role === 'developer');
      const inputBytes = Buffer.byteLength(JSON.stringify(messages));
      if (onTiming) {
        const ordinal = ++requestOrdinal;
        const startedAt = performance.now();
        // Counts of the wire request, never its content.
        timing = { ordinal, startedAt, stage: 'await_headers', status: null,
          responseBytes: 0, chunks: 0, outcome: 'ok' };
        emitTiming({ kind: 'provider_request_start', requestOrdinal: ordinal,
          atMs: Math.max(0, Math.round(startedAt - listenerStartedAt)),
          payloadBytes, inputBytes,
          instructionBytes: system.length ? Buffer.byteLength(JSON.stringify(system)) : 0,
          toolBytes: body.tools == null ? 0 : Buffer.byteLength(JSON.stringify(body.tools)),
          inputItems: messages.length, previousResponseLinked: false,
          maxOutputTokens: replyCap });
        timing.interval = setInterval(() => emitTiming({
          kind: 'provider_request_pending', requestOrdinal: ordinal,
          stage: timing.stage,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          responseBytes: Math.min(timing.responseBytes, 10_000_000),
          chunkCount: Math.min(timing.chunks, 1000),
        }), timingIntervalMs);
        timing.interval.unref?.();
      }
      // The CLI's own headers are not forwarded: its Authorization is the
      // local token, and nothing else it sends is OpenRouter's to read.
      const headers = {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : 'application/json',
        'accept-encoding': 'identity',
      };
      const send = (payload) => fetchImpl(`${upstreamBase}/chat/completions`, {
        method: 'POST', headers, body: payload, redirect: 'error', signal: controller.signal,
      });
      let response = await send(serializedBody);
      // The shortlist's safety net (PROVIDER_ROUTING_BY_MODEL): a request it
      // refuses is sent once more without it, to every host.
      const plain = withoutShortlist(body.provider, askedProvider);
      let shortlistFallback = false;
      if (plain && SHORTLIST_FALLBACK_STATUSES.has(response.status)) {
        try { await response.body?.cancel(); } catch { /* the refusal is not forwarded */ }
        body.provider = plain;
        shortlistFallback = true;
        response = await send(JSON.stringify(withNoTraining(body)));
      }
      if (timing) {
        timing.status = response.status;
        timing.stage = 'await_first_byte';
        timing.outcome = response.status >= 400 ? 'http_error' : 'ok';
        emitTiming({ kind: 'provider_response_headers', requestOrdinal: timing.ordinal,
          httpStatus: response.status,
          durationMs: Math.max(0, Math.round(performance.now() - timing.startedAt)) });
      }
      const diagnostic = {
        model, maxOutputTokens: replyCap, inputBytes, inputItems: messages.length,
        httpStatus: response.status,
        requestId: safeRequestId(response.headers.get('x-request-id') || response.headers.get('x-openrouter-request-id')),
      };
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter && /^\d+$/.test(retryAfter) && Number.isSafeInteger(Number(retryAfter))) {
        diagnostic.retryAfterSeconds = Number(retryAfter);
      }
      // A refusal's host, and whether it was the key's money that ran out:
      // the same facts the Codex listener records, on a second line.
      const recordError = (error) => {
        if (!isPlainObject(error)) return;
        const metadata = error.metadata;
        let changed = false;
        const host = metadata?.provider_name;
        if (typeof host === 'string' && SAFE_PROVIDER_NAME.test(host) && !diagnostic.providerName) {
          diagnostic.providerName = host;
          changed = true;
        }
        const limitSource = ['openrouter_credits', 'openrouter_key_limit', 'openrouter_in_flight_budget']
          .includes(metadata?.limit_source) ? metadata.limit_source : null;
        if ((response.status === 402 || Number(error.code) === 402 || limitSource) && !diagnostic.providerErrorStatus) {
          diagnostic.providerErrorStatus = 402;
          if (limitSource) diagnostic.limitSource = limitSource;
          changed = true;
        }
        if (changed) onRequest({ ...diagnostic });
      };
      onRequest(shortlistFallback ? { ...diagnostic, shortlistFallback: true } : { ...diagnostic });
      const responseHeaders = {};
      for (const [name, value] of response.headers) {
        if (!HOP_HEADERS.has(name) && name !== 'content-encoding' && name !== 'set-cookie') responseHeaders[name] = value;
      }
      res.writeHead(response.status, responseHeaders);
      if (response.body) {
        const hooks = { recordError, onUsage, onRoute };
        const isEventStream = response.headers.get('content-type')?.includes('text/event-stream');
        const bodyStream = Readable.from(isEventStream
          ? observeChatStream(response.body, hooks)
          : observeChatBody(response.body, response.status >= 400 ? { recordError } : hooks));
        async function* observeTransfer() {
          for await (const chunk of bodyStream) {
            if (timing) {
              timing.responseBytes += chunk.length;
              timing.chunks += 1;
              if (timing.stage === 'await_first_byte') {
                timing.stage = 'streaming';
                emitTiming({ kind: 'provider_response_first_byte', requestOrdinal: timing.ordinal,
                  durationMs: Math.max(0, Math.round(performance.now() - timing.startedAt)) });
              }
            }
            yield chunk;
          }
        }
        await pipeline(Readable.from(observeTransfer()), res);
      } else res.end();
    } catch {
      if (timing) timing.outcome = controller.signal.aborted ? 'cancelled'
        : timing.stage === 'await_headers' ? 'network_error' : 'stream_error';
      if (!res.headersSent && !res.destroyed) replyError(res, 502, 'OpenRouter request transport failed');
      else res.destroy();
    } finally {
      if (timing) {
        clearInterval(timing.interval);
        const endedAt = performance.now();
        emitTiming({ kind: 'provider_request_end', requestOrdinal: timing.ordinal,
          atMs: Math.max(0, Math.round(endedAt - listenerStartedAt)),
          outcome: timing.outcome, stage: timing.stage,
          ...(timing.status != null ? { httpStatus: timing.status } : {}),
          durationMs: Math.max(0, Math.round(endedAt - timing.startedAt)),
          responseBytes: Math.min(timing.responseBytes, 10_000_000),
          chunkCount: Math.min(timing.chunks, 1000),
        });
      }
      active.delete(controller);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    // With /v1, as both CLIs expect of an OpenAI-style base URL.
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    activeRequestCount() { return active.size; },
    async close() {
      for (const controller of active) controller.abort();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// ── The model, as each CLI is told about it ──────────────────────────────

/**
 * Pure: the selected model's facts, resolved by the one rule the Codex
 * catalog uses (build-codex-model-catalog.js), so a turn's reply cap and
 * effort list do not depend on which CLI runs it.
 */
function modelFactsFromEnvironment(env) {
  const [entry] = buildCodexModelCatalog({
    modelId: env.AGENT_MODEL,
    displayName: env.AGENT_MODEL_NAME,
    contextWindow: env.AGENT_MODEL_CONTEXT_WINDOW,
    supportsReasoning: env.AGENT_MODEL_SUPPORTS_REASONING,
    reasoningEfforts: env.AGENT_MODEL_REASONING_EFFORTS,
    selectedReasoningEffort: env.AGENT_REASONING_EFFORT,
    maxOutputTokens: env.AGENT_MODEL_MAX_OUTPUT_TOKENS,
    supportsImages: env.AGENT_MODEL_SUPPORTS_IMAGES,
  }).models;
  const efforts = entry.supported_reasoning_levels.map(level => level.effort);
  const asked = String(env.AGENT_REASONING_EFFORT || '');
  return {
    id: entry.slug,
    name: entry.display_name,
    contextWindow: Math.min(entry.context_window, HARNESS_CONTEXT_WINDOW_CAP),
    maxOutputTokens: entry.max_output_tokens,
    efforts,
    // The level this turn runs at: the one asked for when the model takes
    // it, else none, which leaves the CLI's own default.
    effort: efforts.includes(asked) ? asked : null,
    images: entry.input_modalities.includes('image'),
  };
}

/**
 * Pure: the MCP servers a turn is given, the same ones the Codex config
 * names for the same mode (run-codex-agent.sh). Each bridge limits its own
 * tools. `env` values are the NAMES of environment variables the bridge
 * reads, never their values: a grant is not written to a file.
 */
function mcpServersFor(env) {
  const mode = env.MODE;
  const firstVersion = mode === 'build' && env.BUILD_PROFILE === 'first_version';
  const servers = [];
  if (mode === 'build') {
    servers.push({
      name: 'playwright',
      command: '/usr/local/bin/playwright-mcp',
      args: ['--browser', 'chromium', '--headless', '--isolated', '--no-sandbox',
        '--config', env.BROWSER_PW_CONFIG || '/home/node/.usernode-playwright.json',
        '--output-dir', env.BROWSER_OUTPUT_DIR || '/tmp/usernode-playwright-output',
        '--file-paths', 'absolute'],
      envNames: [],
      values: {},
    });
    if (!firstVersion) {
      servers.push({
        name: 'visible_changes',
        command: 'node',
        args: ['/usr/local/bin/visible-changes-mcp.js'],
        envNames: ['WORKER_JWT', 'SESSION_ID', 'PLATFORM_URL'],
        values: {},
      });
    }
  }
  if (env.HOMEROOM_MCP_TOKEN && (mode === 'build' || mode === 'scout')) {
    servers.push({
      name: 'homeroom',
      command: 'node',
      args: ['/usr/local/bin/homeroom-read-mcp.js'],
      envNames: ['HOMEROOM_MCP_TOKEN', 'PLATFORM_URL'],
      values: {
        HOMEROOM_READ_TOOLS: firstVersion
          ? 'get_platform_conventions'
          : 'get_platform_conventions,get_app,list_requests,get_request,get_proposal,get_change',
      },
    });
  }
  return servers;
}

function writePrivateFile(file, text, secrets) {
  for (const secret of secrets) {
    // Anything shorter is no credential, and would match by accident.
    if (secret && secret.length >= 8 && text.includes(secret)) {
      throw new Error('refusing a harness config containing a credential');
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ── pi ───────────────────────────────────────────────────────────────────

/**
 * Pure: pi's models.json. The built-in "openrouter" provider is kept, so pi
 * goes on treating the endpoint as OpenRouter (its reasoning and caching
 * fields), with its address moved to the listener. A model pi's own catalog
 * lists keeps pi's entry; one it does not list is described here.
 */
function piModelsConfig({ baseUrl, facts, knownToPi }) {
  const provider = { baseUrl };
  // pi offers "xhigh" only to a model whose map names it, and sends what
  // the map says. "minimal" is hidden from a model that does not take it.
  const thinkingLevelMap = {
    ...(facts.efforts.includes('xhigh') ? { xhigh: 'xhigh' } : {}),
    ...(facts.efforts.length && !facts.efforts.includes('minimal') ? { minimal: null } : {}),
  };
  const levels = Object.keys(thinkingLevelMap).length ? { thinkingLevelMap } : {};
  if (!knownToPi) {
    provider.models = [{
      id: facts.id,
      name: facts.name,
      reasoning: facts.efforts.length > 0,
      input: facts.images ? ['text', 'image'] : ['text'],
      contextWindow: facts.contextWindow,
      maxTokens: facts.maxOutputTokens,
      // The platform prices a turn from OpenRouter's own usage; pi's
      // estimate is read by nothing.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...levels,
    }];
  } else {
    provider.modelOverrides = {
      [facts.id]: { contextWindow: facts.contextWindow, maxTokens: facts.maxOutputTokens, ...levels },
    };
  }
  return { providers: { openrouter: provider } };
}

/** Pure: pi's mcp.json. Every tool is declared to the model directly. */
function piMcpConfig(servers) {
  const mcpServers = {};
  for (const server of servers) {
    const env = { ...server.values };
    // pi fills ${NAME} from its own environment when it starts the bridge.
    for (const name of server.envNames) env[name] = `\${${name}}`;
    mcpServers[server.name] = {
      command: server.command, args: server.args, env, exposure: 'direct', timeout: 60,
    };
  }
  return { autoEnableCodemode: false, mcpServers };
}

// pi's effort names are the platform's, plus "off".
function piThinking(facts) {
  if (!facts.efforts.length) return 'off';
  return facts.effort;
}

/**
 * Pure: the --tools entries for the turn's MCP servers, one pattern a
 * server. pi declares an MCP tool to the model only when a --tools entry
 * names or matches it, so a plain list of built-in names alone hides every
 * MCP tool (the browser, visible changes, Homeroom's read tools). The
 * namespace is pi's own: `mcp__<server>`, with `-` read as `_`.
 */
function piMcpToolPatterns(servers) {
  return (servers || []).map(server => `mcp__${String(server.name).replace(/-/g, '_')}__*`);
}

/** Pure: pi's command line for one turn. The prompt arrives on stdin. */
function piArgs({ facts, mode, sessionId, sessionDir, servers = [] }) {
  const args = ['--mode', 'json', '--provider', 'openrouter', '--model', facts.id, '--session-dir', sessionDir];
  const thinking = piThinking(facts);
  if (thinking) args.push('--thinking', thinking);
  // A scout reads and writes nothing: pi's edit and write tools are left
  // out. Its shell is not, so run-codex-agent.sh still puts the tree back.
  // pi's default set is read, bash, edit and write. Its search tools (grep,
  // find, ls) are built in but off unless named: a build gets them too, so
  // it searches the repository with a tool rather than through bash.
  // Every MCP server the turn is given is named too: see piMcpToolPatterns.
  const builtIn = mode === 'scout' ? ['read', 'bash', 'grep', 'find', 'ls'] : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
  args.push('--tools', [...builtIn, ...piMcpToolPatterns(servers)].join(','));
  if (sessionId) args.push('--session', sessionId);
  return args;
}

function piSessionExists(sessionDir, sessionId) {
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(String(sessionId || ''))) return false;
  try {
    return fs.readdirSync(sessionDir).some(name => name.endsWith(`_${sessionId}.jsonl`));
  } catch { return false; }
}

// Whether pi's own catalog lists the model under its OpenRouter provider.
// Asked of pi itself, offline, against an empty config directory. pi lists
// a provider's models only when it has a key for it, so the probe is given
// a placeholder; nothing is sent anywhere.
function piKnowsModel(bin, model, env) {
  return new Promise((resolve) => {
    let probeDir;
    try { probeDir = fs.mkdtempSync(path.join(env.TMPDIR || '/tmp', 'pi-probe-')); } catch { resolve(false); return; }
    execFile(bin, ['--list-models', model], {
      env: { ...env, OPENROUTER_API_KEY: 'probe', PI_CODING_AGENT_DIR: probeDir, PI_OFFLINE: '1' },
      timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => {
      try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch { /* a leftover probe dir is harmless */ }
      if (error) { resolve(false); return; }
      resolve(String(stdout).split('\n').some((line) => {
        const [provider, id] = line.trim().split(/\s+/);
        return provider === 'openrouter' && id === model;
      }));
    });
  });
}

function clip(text, limit) {
  const s = typeof text === 'string' ? text : text == null ? '' : JSON.stringify(text);
  return s.length > limit ? `${s.slice(0, limit)}\n… ${s.length - limit} more characters` : s;
}

// A tool call, as the Codex journal names the same act. A tool Codex has no
// name for (a search, a listing, a CLI's own planner) is shown as the
// command line it amounts to.
function journalItem(id, tool, input) {
  const args = isPlainObject(input) ? input : {};
  const file = [args.path, args.file_path, args.filePath, args.file].find(v => typeof v === 'string' && v) || '';
  const name = String(tool || 'tool');
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { id, type: 'mcp_tool_call', server: mcp[1], tool: mcp[2] };
  if (name === 'bash' || name === 'shell') {
    return { id, type: 'command_execution', command: clip(args.command, MAX_JOURNAL_COMMAND) };
  }
  if (name === 'read' || name === 'read_image') return { id, type: 'file_read', path: file };
  if (name === 'apply_patch') {
    // A patch names its files in its own text (dsh: `input`), one header a file.
    const text = [args.input, args.patch].find(v => typeof v === 'string' && v) || '';
    const kinds = { Add: 'add', Update: 'update', Delete: 'delete' };
    const changes = [...text.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)]
      .slice(0, MAX_PATCH_FILES).map(m => ({ path: clip(m[2].trim(), MAX_JOURNAL_COMMAND), kind: kinds[m[1]] }));
    if (!changes.length && file) changes.push({ path: file, kind: 'update' });
    return { id, type: 'file_change', path: changes[0]?.path || '', changes };
  }
  if (name === 'edit' || name === 'write') {
    return { id, type: 'file_change', path: file, changes: file ? [{ path: file, kind: name === 'write' ? 'add' : 'update' }] : [] };
  }
  let said = '';
  try { said = JSON.stringify(args); } catch { /* arguments that cannot be shown are left out */ }
  return { id, type: 'command_execution', command: clip(said && said !== '{}' ? `${name} ${said}` : name, MAX_JOURNAL_COMMAND) };
}

function completedItem(item, { output, failed, exitCode = null }) {
  if (item.type === 'command_execution') {
    return { ...item, aggregated_output: clip(output, MAX_JOURNAL_OUTPUT), exit_code: exitCode ?? (failed ? 1 : 0),
      status: failed ? 'failed' : 'completed' };
  }
  return { ...item, status: failed ? 'failed' : 'completed' };
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
}

/**
 * pi's `--mode json` events, turned into Codex journal lines. `push` takes
 * one parsed event and returns the lines it becomes; `finish` closes the
 * turn. State is the open tool calls and whether the turn failed.
 */
function createPiNormalizer() {
  const open = new Map();
  let items = 0;
  let started = false;
  const state = { threadId: null, failed: null, lastText: null };
  return {
    state,
    push(event) {
      if (!isPlainObject(event)) return [];
      if (event.type === 'session' && typeof event.id === 'string') {
        state.threadId = event.id;
        return [{ type: 'thread.started', thread_id: event.id }];
      }
      if (event.type === 'agent_start' && !started) {
        started = true;
        return [{ type: 'turn.started' }];
      }
      if (event.type === 'tool_execution_start') {
        const item = journalItem(`item_${++items}`, event.toolName, event.args);
        open.set(event.toolCallId, item);
        return [{ type: 'item.started', item: { ...item, status: 'in_progress' } }];
      }
      if (event.type === 'tool_execution_end') {
        const item = open.get(event.toolCallId) || journalItem(`item_${++items}`, event.toolName, null);
        open.delete(event.toolCallId);
        const exit = event.result?.structuredContent?.exit_code;
        return [{ type: 'item.completed', item: completedItem(item, {
          output: textOfContent(event.result?.content),
          failed: event.isError === true,
          exitCode: Number.isSafeInteger(exit) ? exit : null,
        }) }];
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        const out = [];
        const text = textOfContent(event.message.content).trim();
        if (text) {
          state.lastText = text;
          out.push({ type: 'item.completed', item: { id: `item_${++items}`, type: 'agent_message', text } });
        }
        // pi ends a message it could not get with the provider's refusal.
        if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
          state.failed = String(event.message.errorMessage || `pi stopped: ${event.message.stopReason}`);
        } else if (event.message.stopReason) {
          state.failed = null;
        }
        return out;
      }
      if (event.type === 'auto_retry_start') {
        const attempt = count(event.attempt);
        const reason = typeof event.errorMessage === 'string' ? `: ${event.errorMessage.slice(0, 300)}` : '';
        return [{ type: 'item.completed', item: { id: `item_${++items}`, type: 'error',
          message: `Retrying the model request${attempt ? ` (attempt ${attempt})` : ''}${reason}` } }];
      }
      if (event.type === 'agent_settled' && event.aborted === true && !state.failed) {
        state.failed = 'pi stopped before the turn finished';
      }
      return [];
    },
  };
}

// ── DeepSeek's harness ───────────────────────────────────────────────────

// A value written into dsh's profile patch. JSON is YAML, so every string
// is a JSON string and nothing a model id or a path contains can add a
// key. `{ fromEnv: NAME }` becomes dsh's own expression tag: the value is
// read from the CLI's environment when it starts and is never in the file.
function yamlFlow(value) {
  if (isPlainObject(value) && typeof value.fromEnv === 'string' && Object.keys(value).length === 1) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(value.fromEnv)) throw new Error('invalid environment name');
    return `!!js ${JSON.stringify(`process.env.${value.fromEnv}`)}`;
  }
  if (Array.isArray(value)) return `[${value.map(yamlFlow).join(', ')}]`;
  if (isPlainObject(value)) {
    return `{${Object.entries(value).map(([key, v]) => `${JSON.stringify(key)}: ${yamlFlow(v)}`).join(', ')}}`;
  }
  return JSON.stringify(value);
}

// dsh compacts at the smaller of 80% of the window and what is left once a
// request's reply cap and 64K of headroom for the summary are set aside.
// Against the window it is told (HARNESS_CONTEXT_WINDOW_CAP, ~222K) and the
// 32K reply cap, that left ~122K: a conversation was summarized long before
// Codex (200K) or pi (~206K) would summarize the same one. With 16K of
// headroom, which also caps the summary itself, it compacts at ~174K, the
// most the window leaves once a reply's cap is reserved.
const DSH_COMPACTION = Object.freeze({ headroomTokens: 16_384, maxTokens: 16_384 });

/**
 * Pure: dsh's headless profile patch, one entry per line.
 *
 * The model is served by a route of our own ("homeroom") that points at the
 * listener and speaks the chat completions protocol in OpenRouter's dialect:
 * dsh's built-in "openrouter" route refuses a model its installed catalog
 * does not list. Session-log upload is switched off outright (it would only
 * ever go to a deepseek.com endpoint, which this route is not), the title
 * model is not called, and usage telemetry is off in the environment
 * (DSH_TELEMETRY_MODE, dshEnvironment below).
 */
function dshProfilePatch({ baseUrl, facts, servers }) {
  const reasoningEfforts = Object.fromEntries(facts.efforts.map(effort => [effort, effort]));
  const model = {
    id: facts.id,
    name: facts.name,
    contextWindow: facts.contextWindow,
    maxTokens: facts.maxOutputTokens,
    input: facts.images ? ['text', 'image'] : ['text'],
    ...(facts.efforts.length ? { reasoningEfforts } : {}),
  };
  const entries = [
    { id: 'agent-default-model', config: {
      provider: 'homeroom', model: facts.id, ...(facts.effort ? { reasoningEffort: facts.effort } : {}),
    } },
    { id: 'llm-pi-ai', config: { providers: { homeroom: {
      displayName: 'Homeroom',
      apiKeyEnv: 'HOMEROOM_HARNESS_TOKEN',
      api: 'openai-completions',
      baseURL: baseUrl,
      compat: { thinkingFormat: 'openrouter' },
      models: [model],
    } } } },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'session-title-llm', disabled: true },
    { id: 'compaction-basic', config: DSH_COMPACTION },
  ];
  // A row the profile does not have yet is added with `insert`; the rows
  // above change ones it ships with.
  if (servers.length) {
    entries.push({ insert: servers.map(server => ({
      id: `mcp-${server.name.replace(/_/g, '-')}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: server.name,
        transport: 'stdio',
        command: server.command,
        args: server.args,
        env: { ...server.values, ...Object.fromEntries(server.envNames.map(name => [name, { fromEnv: name }])) },
        toolCallTimeoutMs: 60_000,
        startupTimeoutMs: 30_000,
      },
    })) });
  }
  return `${entries.map(entry => `- ${yamlFlow(entry)}`).join('\n')}\n`;
}

// What a turn that stopped at the reply cap is told when it is resumed.
const DSH_CONTINUE = 'Your last reply was cut off at the output limit. Continue the task from where it stopped; keep each reply shorter.\n';

/** Pure: dsh's command line for one turn. The prompt arrives on stdin. */
function dshArgs({ sessionId }) {
  return ['headless', '--json', ...(sessionId ? ['--session-id', sessionId] : []), '-'];
}

// dsh files a conversation under a folder named for the directory it ran in.
function dshSessionExists(home, sessionId) {
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(String(sessionId || ''))) return false;
  try {
    return fs.readdirSync(path.join(home, 'sessions'))
      .some(folder => fs.existsSync(path.join(home, 'sessions', folder, sessionId)));
  } catch { return false; }
}

/**
 * dsh's `headless --json` events, turned into Codex journal lines. A text
 * event is held until the next event, because dsh clips the text it
 * streams and gives the last message in full only on `final`.
 */
function createDshNormalizer() {
  const open = new Map();
  let items = 0;
  let heldText = null;
  const state = { threadId: null, failed: null, lastText: null, sawFinal: false, stopKind: null };
  const message = (text) => {
    state.lastText = text;
    return { type: 'item.completed', item: { id: `item_${++items}`, type: 'agent_message', text } };
  };
  const flush = () => {
    if (heldText == null) return [];
    const text = heldText;
    heldText = null;
    return [message(text)];
  };
  const reasonText = (reason) => {
    if (!isPlainObject(reason)) return 'DeepSeek Harness stopped before the turn finished';
    const said = [reason.message, reason.error?.message, reason.error, reason.code]
      .find(v => typeof v === 'string' && v);
    return said ? String(said) : `DeepSeek Harness stopped: ${String(reason.kind || 'unknown')}`;
  };
  return {
    state,
    /** Forget the last stop, before the same conversation is resumed. */
    resume() {
      state.failed = null;
      state.sawFinal = false;
      state.stopKind = null;
    },
    push(event) {
      if (!isPlainObject(event)) return [];
      if (event.type === 'text' && typeof event.text === 'string') {
        const out = flush();
        if (event.text.trim()) heldText = event.text.trim();
        return out;
      }
      if (event.type === 'final') {
        state.sawFinal = true;
        state.stopKind = typeof event.reason?.kind === 'string' ? event.reason.kind : null;
        const full = typeof event.text === 'string' ? event.text.trim() : '';
        // The full last message replaces the clipped copy still held, and
        // is not said twice when that copy was whole and already written.
        if (full && full !== state.lastText) heldText = full;
        else if (full) heldText = null;
        const out = flush();
        if (event.reason?.kind !== 'completed') state.failed = reasonText(event.reason);
        else state.failed = null;
        return out;
      }
      const out = flush();
      if (event.type === 'session' && typeof event.sessionId === 'string') {
        // A resumed turn (DSH_CONTINUE below) names the same conversation
        // again; the journal starts it once.
        if (state.threadId !== event.sessionId) out.push({ type: 'thread.started', thread_id: event.sessionId });
        state.threadId = event.sessionId;
      } else if (event.type === 'status' && event.phase === 'turn_start') {
        out.push({ type: 'turn.started' });
      } else if (event.type === 'tool_call') {
        const item = journalItem(`item_${++items}`, event.tool, event.input);
        open.set(event.callId, item);
        out.push({ type: 'item.started', item: { ...item, status: 'in_progress' } });
      } else if (event.type === 'tool_result') {
        const item = open.get(event.callId) || journalItem(`item_${++items}`, 'tool', null);
        open.delete(event.callId);
        out.push({ type: 'item.completed', item: completedItem(item, {
          output: typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? ''),
          failed: event.status !== 'completed',
        }) });
      } else if (event.type === 'error' && typeof event.message === 'string') {
        state.failed = event.message;
      }
      return out;
    },
  };
}

// ── The turn ─────────────────────────────────────────────────────────────

// Names the CLI must not inherit: the key (already absent, said twice), and
// anything that would point its requests somewhere other than the listener.
const CHILD_ENV_DROP = ['OPENROUTER_API_KEY', 'OPENROUTER_API_BASE', 'OPENROUTER_BASE_URL', 'OPENAI_API_KEY',
  'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'];

function childEnvironment(env) {
  const out = { ...env };
  for (const name of CHILD_ENV_DROP) delete out[name];
  return out;
}

function piEnvironment(env, { home, localToken }) {
  return {
    ...childEnvironment(env),
    // The only "key" pi is given: the listener's token for this turn.
    OPENROUTER_API_KEY: localToken,
    PI_CODING_AGENT_DIR: path.join(home, 'agent'),
    PI_CODING_AGENT_SESSION_DIR: path.join(home, 'sessions'),
    // No request to pi.dev at startup: no update check, no catalog refresh.
    PI_OFFLINE: '1',
  };
}

function dshEnvironment(env, { home, localToken }) {
  return {
    ...childEnvironment(env),
    HOMEROOM_HARNESS_TOKEN: localToken,
    DSH_HOME: home,
    // Usage telemetry off (its exporter is dsh-otel-collector.deepseeksvc.com).
    DSH_TELEMETRY_MODE: 'DISABLED',
    // dsh's own sandbox needs user namespaces the worker's kernel does not
    // grant; the worker container is the boundary, as it is for Codex.
    DSH_PERMISSION_MODE: 'danger-full-access',
  };
}

function totalUsage(requests) {
  if (!requests.length) return null;
  const sum = (key) => {
    let total = null;
    for (const usage of requests) if (usage[key] != null) total = (total ?? 0) + usage[key];
    return total;
  };
  return {
    input_tokens: sum('inputTokens') ?? 0,
    cached_input_tokens: sum('cachedInputTokens') ?? 0,
    ...(sum('cacheWriteInputTokens') != null ? { cache_write_input_tokens: sum('cacheWriteInputTokens') } : {}),
    output_tokens: sum('outputTokens') ?? 0,
    reasoning_output_tokens: sum('reasoningOutputTokens') ?? 0,
  };
}

/**
 * Run one turn. Reads the prompt on stdin, writes the journal on stdout and
 * resolves with the exit code run-codex-agent.sh reports.
 *
 * `bins` and `homes` are for tests; in the worker image the CLIs are on
 * PATH and their state is kept in the persistent volume beside Codex's.
 */
async function runHarness(env = process.env, {
  write = (line) => process.stdout.write(`${line}\n`),
  stdin = 'inherit',
  bins = { pi: 'pi', dsh: 'dsh' },
  fetchImpl = fetch,
} = {}) {
  const harness = env.AGENT_HARNESS;
  const emit = (event) => write(JSON.stringify(event));
  if (!HARNESSES.includes(harness)) {
    emit({ type: 'error', message: `Unknown coding harness: ${String(harness).slice(0, 40)}` });
    return 1;
  }
  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey || !env.AGENT_MODEL) {
    emit({ type: 'error', message: 'The coding harness was started without a model or a key' });
    return 1;
  }
  const sessionId = env.AGENT_THREAD_ID || '';
  const home = harness === 'pi'
    ? (env.PI_HARNESS_HOME || '/home/node/.claude/pi-home')
    : (env.DSH_HARNESS_HOME || '/home/node/.claude/dsh-home');
  const sessionDir = path.join(home, 'sessions');
  if (sessionId && !(harness === 'pi' ? piSessionExists(sessionDir, sessionId) : dshSessionExists(home, sessionId))) {
    return MISSING_CONVERSATION_EXIT;
  }
  const facts = modelFactsFromEnvironment(env);
  const localToken = crypto.randomBytes(32).toString('hex');
  const requests = [];
  const adapter = await startChatAdapter({
    baseUrl: env.OPENROUTER_API_BASE || 'https://openrouter.ai/api/v1',
    apiKey, localToken,
    model: env.AGENT_MODEL,
    maxOutputTokens: facts.maxOutputTokens,
    providerShortlist: parseShortlist(env.AGENT_PROVIDER_SHORTLIST),
    fetchImpl,
    onRequest: diagnostic => emit({ type: 'usernode.openrouter.request', diagnostic }),
    onUsage: (usage) => {
      requests.push(usage);
      emit({ type: 'usernode.openrouter.usage', usage });
    },
    onRoute: route => emit({ type: 'usernode.openrouter.route', route }),
    onTiming: diagnostic => write(`__USERNODE_CODING_PROVIDER__ ${JSON.stringify(diagnostic)}`),
  });
  let child;
  let killTimer;
  let idleHeartbeat;
  let stopping = false;
  const onTerm = () => stop('SIGTERM');
  const onInt = () => stop('SIGINT');
  function stop(signal) {
    stopping = true;
    if (!child) return;
    child.kill(signal);
    killTimer ||= setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }
  try {
    const servers = mcpServersFor(env);
    const secrets = [apiKey, localToken, env.HOMEROOM_MCP_TOKEN, env.WORKER_JWT];
    let args;
    let childEnv;
    let normalizer;
    if (harness === 'pi') {
      childEnv = piEnvironment(env, { home, localToken });
      const knownToPi = await piKnowsModel(bins.pi, facts.id, childEnvironment(env));
      writePrivateFile(path.join(home, 'agent', 'models.json'),
        `${JSON.stringify(piModelsConfig({ baseUrl: adapter.baseUrl, facts, knownToPi }), null, 2)}\n`, secrets);
      writePrivateFile(path.join(home, 'agent', 'mcp.json'),
        `${JSON.stringify(piMcpConfig(servers), null, 2)}\n`, secrets);
      fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      args = piArgs({ facts, mode: env.MODE, sessionId, sessionDir, servers });
      normalizer = createPiNormalizer();
    } else {
      childEnv = dshEnvironment(env, { home, localToken });
      writePrivateFile(path.join(home, 'profiles', 'headless', 'cordis.patch.yml'),
        dshProfilePatch({ baseUrl: adapter.baseUrl, facts, servers }), secrets);
      args = dshArgs({ sessionId });
      normalizer = createDshNormalizer();
    }
    let lastOutputAt = performance.now();
    let lastIdleReportAt = null;
    const noteOutput = () => { lastOutputAt = performance.now(); lastIdleReportAt = null; };
    // One run of the CLI. `input` is the prompt when it is not the turn's
    // own stdin (a resume).
    const runChild = (childArgs, input) => {
      child = spawn(bins[harness], childArgs, {
        env: childEnv, stdio: [input == null ? stdin : 'pipe', 'pipe', 'pipe'],
      });
      if (input != null) {
        child.stdin.on('error', () => {}); // A CLI that exits at once closes it first.
        child.stdin.end(input);
      }
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        noteOutput();
        let event;
        try { event = JSON.parse(line); } catch { return; /* Only events are journal material. */ }
        for (const out of normalizer.push(event)) emit(out);
      });
      // What the CLI says outside its events is kept, clipped, as plain lines:
      // the host's parser skips them and a person reading the journal can see
      // why a CLI would not start.
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) => {
        noteOutput();
        if (line.trim()) write(`[${harness}] ${line.slice(0, MAX_STDERR_LINE)}`);
      });
      return new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exit, signal) => resolve(exit ?? (signals[signal] ? 128 + signals[signal] : 1)));
      });
    };
    idleHeartbeat = setInterval(() => {
      const idleMs = Math.max(0, Math.round(performance.now() - lastOutputAt));
      if (idleMs < 60_000 || (lastIdleReportAt != null && idleMs - lastIdleReportAt < 60_000)) return;
      lastIdleReportAt = idleMs;
      write(`__USERNODE_CODING_PROVIDER__ ${JSON.stringify({
        kind: 'codex_output_idle', durationMs: idleMs, activeRequests: adapter.activeRequestCount(),
      })}`);
    }, 15_000);
    idleHeartbeat.unref();
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    let code = await runChild(args);
    // dsh ends the whole turn when one reply reaches its output cap (a
    // "max-tokens" stop), where Codex and pi go on. The conversation is
    // saved, so it is resumed once and told to carry on (DSH_CONTINUE).
    if (harness === 'dsh' && !stopping && normalizer.state.stopKind === 'max-tokens' && normalizer.state.threadId) {
      write('[dsh] a reply reached the output cap; resuming the turn once');
      normalizer.resume();
      code = await runChild(dshArgs({ sessionId: normalizer.state.threadId }), DSH_CONTINUE);
    }
    const { state } = normalizer;
    const failed = state.failed || (code !== 0 ? `${harness} exited with status ${code}` : null)
      || (harness === 'dsh' && !state.sawFinal ? 'DeepSeek Harness ended without a final answer' : null);
    if (failed) {
      emit({ type: 'turn.failed', error: { message: String(failed).slice(0, 2000) } });
      return code !== 0 && code !== MISSING_CONVERSATION_EXIT ? code : 1;
    }
    emit({ type: 'turn.completed', usage: totalUsage(requests) || {} });
    return 0;
  } finally {
    process.removeListener('SIGTERM', onTerm);
    process.removeListener('SIGINT', onInt);
    clearTimeout(killTimer);
    clearInterval(idleHeartbeat);
    await adapter.close();
  }
}

if (require.main === module) {
  runHarness().then((code) => { process.exitCode = code; }).catch(() => {
    process.stdout.write(`${JSON.stringify({ type: 'error', message: 'Could not start the coding harness' })}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  HARNESSES, HARNESS_CONTEXT_WINDOW_CAP, MISSING_CONVERSATION_EXIT,
  startChatAdapter, usageFromChat, modelFactsFromEnvironment, mcpServersFor,
  piModelsConfig, piMcpConfig, piMcpToolPatterns, piArgs, piEnvironment, createPiNormalizer,
  dshProfilePatch, dshArgs, dshEnvironment, createDshNormalizer,
  journalItem, yamlFlow, runHarness,
};
