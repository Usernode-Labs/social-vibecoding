'use strict';

// Per-turn agent context resolution + ledger (plan.md §11, §6). Given a
// session, this resolves which backend runs the turn and, for
// codex_openrouter, records each physical Codex invocation as one
// `agent_turns` attempt row (plan §6: one row per physical invocation,
// per-attempt independent start/finish, cumulative provider totals with
// transactional deltas). Claude turns return null context (unchanged
// path); the raw OpenRouter key is returned ONLY for the codex_openrouter
// turn and is injected per-exec, never into the warm container.

const crypto = require('crypto');
const platformJwt = require('./platform-jwt');
const credentialStore = require('./credential-store');
const registry = require('../agents/registry');
const agentModels = require('./agent-models');
const managedOpenRouter = require('./openrouter-managed-keys');
const log = require('./logger');
const turnLifecycle = require('./turn-lifecycle');
const llmTelemetry = require('./llm-telemetry');

// The platform's reasoning-effort scale, weakest first. Order matters: it is
// what picks the strongest level a model advertises when the platform default
// is not one of them.
const REASONING_EFFORT_ORDER = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']);

// Resolve the backend for a turn from the session row (pinned at session
// creation). Falls back to claude_code for legacy sessions.
function backendForSession(session) {
  return registry.resolveBackend(session?.agent_backend || 'claude_code');
}

// Normalize a nonnegative integer, returning null for missing/invalid — a
// missing usage total must remain null, never a false zero (plan 5.6, 6.6).
function normalizeNonNegativeInteger(v) {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0; // provider totals are nonnegative
  return Math.round(n);
}

// A cache price, per million tokens, or null when there is none to apply.
function cachePricePerMillion(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

// What the snapshot's estimate assumes about the cached share of the prompt.
// The last is every snapshot's wording before cache prices were recorded.
function cachePricingAssumption(cacheRead, cacheWrite) {
  if (cacheRead != null && cacheWrite != null) {
    return 'cache reads and cache writes priced at their catalog cache rates';
  }
  if (cacheRead != null) {
    return 'cache reads priced at the catalog cache-read rate; cache writes at ordinary prompt rate';
  }
  if (cacheWrite != null) {
    return 'cache writes priced at the catalog cache-write rate; cache reads at ordinary prompt rate';
  }
  return 'cached input priced at ordinary prompt rate';
}

// Build the immutable pricing snapshot from the sanitized catalog model.
// The cache prices ride along only where the catalog lists them, so a model
// without any gets the snapshot it always did.
function pricingSnapshotForModel(model) {
  if (!model) return null;
  const inP = model.inputPricePerMillion;
  const outP = model.outputPricePerMillion;
  const okIn = inP != null && Number.isFinite(inP);
  const okOut = outP != null && Number.isFinite(outP);
  if (!okIn || !okOut || inP < 0 || outP < 0) return { available: false };
  const cacheRead = cachePricePerMillion(model.cacheReadPricePerMillion);
  const cacheWrite = cachePricePerMillion(model.cacheWritePricePerMillion);
  return {
    available: true,
    model: model.id || null,
    inputPricePerMillion: inP,
    outputPricePerMillion: outP,
    ...(cacheRead != null ? { cacheReadPricePerMillion: cacheRead } : {}),
    ...(cacheWrite != null ? { cacheWritePricePerMillion: cacheWrite } : {}),
    capturedAt: new Date().toISOString(),
    pricingAssumption: cachePricingAssumption(cacheRead, cacheWrite),
  };
}

// Runtime metadata for Codex's per-turn custom model catalog. OpenRouter is
// the source of truth; keep the full executable id while bounding only the
// human-readable name and normalizing numeric/capability fields. A null
// capability means the catalog fetch was unavailable, not that the model
// definitely lacks it.
function runtimeModelMetadataForModel(model, requestedModelId) {
  const positiveInteger = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  };
  const efforts = Array.isArray(model?.reasoningEfforts)
    ? [...new Set(model.reasoningEfforts
      .map((effort) => String(effort || '').trim())
      .filter((effort) => REASONING_EFFORT_ORDER.includes(effort)))]
    : null;
  return {
    name: String(model?.name || requestedModelId || '').trim().slice(0, 300)
      || String(requestedModelId || ''),
    contextWindow: positiveInteger(model?.contextLength),
    maxOutputTokens: positiveInteger(model?.maxOutputTokens),
    supportsReasoning: model ? model.supportsReasoning === true : null,
    reasoningEfforts: efforts,
    supportsTools: model ? model.supportsTools === true : null,
    // #3426: false (text only) unless the catalog says the model takes images.
    supportsImages: model ? model.supportsImages === true : null,
    // #3557: likewise for PDFs, which Claude Code's Read tool sends as documents.
    supportsFiles: model ? model.supportsFiles === true : null,
  };
}

// #2600: the effort a coding turn runs at when nobody has chosen one. The
// platform default is 'xhigh' (config.openrouterDefaultCodexReasoning), which
// is what GLM 5.3 Flash and DeepSeek v4.1 Flash now think at by default.
//
// The one adjustment: when OpenRouter publishes an explicit effort list for
// the model and the platform default is not on it, fall back to the highest
// level the model does advertise rather than sending a level it never
// offered. Most models publish no list at all (the capability is a boolean),
// in which case the default goes through untouched and the Codex runner
// installs it as a supported level. Whatever level is asked, the platform
// default or a user's choice, is then held to that published list by
// effortOnPublishedList below: a level the model never offered is not one
// it can run at.
function defaultReasoningEffortForModel(catalogModel, config = {}) {
  const configured = config.openrouterDefaultCodexReasoning || null;
  if (!configured) return null;
  const advertised = Array.isArray(catalogModel?.reasoningEfforts)
    ? catalogModel.reasoningEfforts.filter((effort) => REASONING_EFFORT_ORDER.includes(effort))
    : null;
  if (!advertised || !advertised.length || advertised.includes(configured)) return configured;
  return advertised.reduce((best, effort) => (
    REASONING_EFFORT_ORDER.indexOf(effort) > REASONING_EFFORT_ORDER.indexOf(best) ? effort : best
  ), advertised[0]);
}

// The effort scale a model's published list is read against, weakest first.
// 'max' sits above 'xhigh': Claude Code can send it, the other tools cannot.
const PUBLISHED_EFFORT_SCALE = Object.freeze([...REASONING_EFFORT_ORDER, 'max']);

// The level a turn is sent at, given the one asked for. When OpenRouter
// publishes the model's own effort list and the asked level is not on it,
// the turn runs at the strongest listed level not above the asked one (the
// weakest listed level when none is that low), never at a level the model
// never offered: DeepSeek v4.1 Flash 1214 lists max, high and low, so a
// session's 'xhigh' runs at 'high', its own default and what DeepSeek's API
// maps 'xhigh' to. A model with no published list gets the asked level
// untouched. `harness` other than 'claude' never moves up to 'max'.
function effortOnPublishedList(asked, catalogModel, harness) {
  if (!asked) return asked;
  const scale = harness === 'claude' ? PUBLISHED_EFFORT_SCALE : REASONING_EFFORT_ORDER;
  const rank = scale.indexOf(asked);
  if (rank < 0) return asked;
  const listed = Array.isArray(catalogModel?.reasoningEfforts)
    ? catalogModel.reasoningEfforts.filter((effort) => scale.includes(effort))
    : [];
  if (!listed.length || listed.includes(asked)) return asked;
  const byRank = [...new Set(listed)].sort((a, b) => scale.indexOf(a) - scale.indexOf(b));
  const below = byRank.filter((effort) => scale.indexOf(effort) <= rank);
  return below.length ? below[below.length - 1] : byRank[0];
}

// Which CLI wrote an OpenRouter thread, read back from the attempt ledger
// that recorded it (#3296). An attempt recorded before harnesses existed ran
// Codex, and so did a thread with no ledger row at all, since Codex was then
// the only runner. A failed read answers "unknown" (null), which the caller
// treats as a mismatch: a fresh start costs one turn of context, a wrong
// resume costs a failed dispatch.
async function threadHarnessFor(pool, sessionId, threadId) {
  try {
    const { rows } = await pool.query(
      `SELECT metadata->>'harness' AS harness
         FROM agent_turns
        WHERE session_id = $1
          AND agent_thread_id = $2
          AND backend = 'codex_openrouter'
        ORDER BY started_at DESC
        LIMIT 1`,
      [sessionId, threadId],
    );
    return registry.resolveOpenRouterHarness(rows[0]?.harness);
  } catch (err) {
    log.warn('agent-turn', 'thread harness lookup failed; starting a fresh thread', {
      sessionId, err: err.message,
    });
    return null;
  }
}

// ── Phase 1: resolve runtime context (no DB writes) ───────────────────
// Called once per logical coding-tool invocation. Checks the feature flag
// + allowlist, loads credential metadata, decrypts the key, resolves the
// model, and fetches the current pricing snapshot. Does NOT insert a
// ledger row (plan 6.1) — that is startCodexAttempt's job, immediately
// before the dispatch, so a later failure to start the attempt does not
// consume a paid provider request.
//
// `harness` picks the CLI (#3296). The default, 'codex', is what a caller
// that names none gets: the CLI every OpenRouter turn ran in before
// harnesses existed. 'auto' asks the platform's per-model map
// (config.openrouterModelHarnesses). Every coding turn of the Homeroom bot
// (its triage, spec, build and follow-up) uses it, and so does a benchmark
// trial that replays them, so GLM
// runs in Claude Code there too and a model the map leaves on Codex stays
// there. Before & after shots do not come through here: they run on Claude
// Code with Anthropic's models.
async function resolveCodexRuntimeContext({
  pool, session, userId, model, reasoningEffort, resumeThreadId, config = {},
  harness = registry.DEFAULT_OPENROUTER_HARNESS,
}) {
  if (registry.resolveBackend(session?.agent_backend) !== 'codex_openrouter') return null;

  // #2568 retired the gradual-rollout allowlist; the emergency switch stays.
  if (!config.codexOpenrouterEnabled) return { error: 'backend_disabled' };

  const meta = await credentialStore.readMetadata({
    pool, userId, provider: 'openrouter', purpose: 'coding_agent',
  });
  if (!meta || meta.status !== 'valid') {
    return { error: 'credential_required' };
  }

  // A continuing session need not visit Settings. Apply changed included
  // allowances here too, so a stale child-key limit is not left in force
  // simply because the user kept the same chat open. Personal keys are
  // outside this management path. Sync failures remain best-effort and are
  // retried after the managed-key service's short backoff.
  if (meta.metadata?.source === managedOpenRouter.MANAGED_SOURCE
      && managedOpenRouter.managedKeysEnabled(config)) {
    try {
      await managedOpenRouter.syncAllowance({
        pool, userId, config,
        state: await managedOpenRouter.stateForUser(pool, userId),
      });
    } catch (err) {
      log.warn('agent-turn', 'included OpenRouter allowance sync unavailable', { sessionId: session.id, err: err.message });
    }
  }

  const resolvedModel = session.agent_model || await require('./default-model').effective(pool, config);
  if (!resolvedModel) {
    return { error: 'model_required' };
  }
  const agentHarness = harness === 'auto'
    ? registry.openRouterHarnessForModel(resolvedModel, config)
    : registry.resolveOpenRouterHarness(harness);

  const configuredBase = String(config.openrouterApiBase || 'https://openrouter.ai/api/v1')
    .replace(/\/+$/, '');
  let openrouterApiBase = configuredBase;
  if (!/^https:\/\//.test(configuredBase) && !config.openrouterAllowInsecureBase) {
    return { error: 'invalid_base_url' };
  }

  let openrouterApiKey = null;
  try {
    openrouterApiKey = await credentialStore.readSecret({
      pool, userId, provider: 'openrouter', purpose: 'coding_agent',
      dataKey: config.dataEncryptionKey, expectedRevision: meta.revision,
    });
  } catch (err) {
    log.error('agent-turn', 'openrouter key decrypt failed; refusing to start turn', { sessionId: session.id, err: err.message });
    return { error: 'credential_required' };
  }
  if (!openrouterApiKey) {
    return { error: 'credential_required' };
  }

  // Immutable pricing snapshot (plan 6.4): snapshot at attempt start so a
  // later price change cannot rewrite the estimate of already-consumed use.
  // If the catalog fetch fails, continue with no pricing → cost_source
  // 'unavailable' (never a guessed price). A fetch failure is NOT a
  // credential/model failure.
  let pricingSnapshot = null;
  let catalogModel = null;
  try {
    catalogModel = await agentModels.resolveModelPricing({
      pool, userId, credentialRevision: meta.revision,
      apiKey: openrouterApiKey, modelId: resolvedModel, config,
    });
    pricingSnapshot = pricingSnapshotForModel(catalogModel);
    if (catalogModel && pricingSnapshot && !pricingSnapshot.available) {
      pricingSnapshot = { available: false, model: resolvedModel };
    }
  } catch (err) {
    log.warn('agent-turn', 'pricing snapshot fetch failed; cost will be unavailable', { sessionId: session.id, err: err.message });
    pricingSnapshot = { available: false };
  }

  // A user's explicit choice — this turn's, or the one stored on the session
  // when it was created — always wins. The platform default only fills a
  // blank, so raising it never overrides anybody's setting (#2600).
  const asked = reasoningEffort
    || session.agent_reasoning_effort
    || defaultReasoningEffortForModel(catalogModel, config);
  // 'max' is Claude Code's level alone (a bot configuration may name it,
  // bot-configs.js EFFORTS); Codex's scale tops out at 'xhigh', and so does
  // the OpenRouter chat API pi and DeepSeek's harness speak.
  // Either is then held to the model's published list, so a session that
  // stored 'xhigh' runs at a level the model offers.
  const requestedReasoningEffort = effortOnPublishedList(
    asked === 'max' && agentHarness !== 'claude' ? 'xhigh' : asked,
    catalogModel,
    agentHarness,
  );

  // A saved thread belongs to the CLI that wrote it: a Codex thread id means
  // nothing to `claude --resume`, and the reverse. When the harness for this
  // model has changed since (an operator moved it), start fresh on purpose
  // instead of paying for a resume the runner is certain to reject.
  const candidateThreadId = resumeThreadId || session.agent_thread_id || null;
  const threadHarness = candidateThreadId
    ? await threadHarnessFor(pool, session.id, candidateThreadId)
    : null;
  const resumeThreadDropped = !!candidateThreadId && threadHarness !== agentHarness;
  return {
    agentBackend: 'codex_openrouter',
    agentHarness,
    agentModel: resolvedModel,
    // Do not send a reasoning parameter to a model OpenRouter explicitly says
    // does not support one. If the catalog was temporarily unavailable, keep
    // the user's existing preference instead of guessing about capability.
    // A Claude-harness turn carries it too: the worker-local adapter sends it
    // as the Messages API's output_config.effort, which OpenRouter maps onto
    // the model's own reasoning effort (#3296).
    agentReasoningEffort: catalogModel?.supportsReasoning === false
      ? null
      : requestedReasoningEffort,
    agentModelMetadata: runtimeModelMetadataForModel(catalogModel, resolvedModel),
    // The hosts this model's turn may use, when the platform overrides the
    // worker listener's own shortlist (config.openrouterProviderShortlists).
    agentProviderShortlist: config.openrouterProviderShortlists?.[resolvedModel] || null,
    openrouterApiKey,
    openrouterApiBase,
    resumeThreadId: resumeThreadDropped ? null : candidateThreadId,
    resumeThreadDropped,
    credentialId: meta.id,
    credentialRevision: meta.revision,
    agentConfigVersion: session.agent_config_version || 1,
    pricingSnapshot: pricingSnapshot || { available: false },
  };
}

// ── Phase 2: start one physical attempt ───────────────────────────────
// Insert one `agent_turns` row (status 'running'), return { turnUuid }.
// Called immediately before every worker.execInWorker(). Records the
// logical turn id, attempt number, credential id/revision, pricing
// snapshot, agent config version, model and reasoning effort.
async function startCodexAttempt({
  pool, session, userId, logicalTurnId, attemptNumber, model,
  reasoningEffort, resumeThreadId, runtimeContext, mode = 'build',
  telemetryComponent = null,
  // A missing-thread retry deliberately keeps attempt one's active_turn
  // until attempt two is durably registered. Only that exact transition
  // may replace an existing record; every ordinary dispatch still fails
  // closed on any active_turn.
  allowRetryPending = false,
  // The work item that runs the turn, when workflow work started it
  // (turn-lifecycle.turnOwner): written with the claim, as execInWorker
  // writes it for a turn it registers itself.
  owner = null,
  // #6602: whose session row this turn locks. It is the account whose key
  // pays (`userId`) but for a turn Homeroom bot runs on a change its author
  // made in another coding tool: that row belongs to the author. The ledger
  // row's user_id stays `userId`, so the cost is still the bot's.
  sessionOwnerId = null,
}) {
  const ctx = runtimeContext || {};
  const turnOwnerRecord = turnLifecycle.turnOwner(owner);
  const turnId = crypto.randomUUID();
  const durableTurnId = logicalTurnId || crypto.randomUUID();
  const journal = turnLifecycle.journalPathForAttempt(turnId);
  const measuredComponent = llmTelemetry.collectionComponent(
    telemetryComponent,
    mode === 'scout' ? 'coding_agent_scout' : 'coding_agent_build',
  );
  const expectedConfigVersion = ctx.agentConfigVersion || session.agent_config_version || 1;
  // plan 8.5 (Commit 6): dispatch-side config-version validation. Lock the
  // session row and verify the backend is still Codex and the config
  // version still matches the context that resolved credentials/model. If
  // a reset happened after runtime context was resolved, refuse to dispatch
  // with stale credentials/model instead of paying for a wrong-thread turn.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT id, agent_backend, agent_config_version, active_turn
         FROM chat_sessions
        WHERE id = $1 AND user_id = $2
        FOR UPDATE`,
      [session.id, sessionOwnerId || userId],
    );
    const sessRow = rows[0];
    if (!sessRow) {
      const err = new Error('session not found for dispatch');
      err.code = 'agent_context_changed';
      throw err;
    }
    if (sessRow.agent_backend !== 'codex_openrouter') {
      const err = new Error('backend changed since context was resolved');
      err.code = 'agent_context_changed';
      throw err;
    }
    if (sessRow.agent_config_version !== expectedConfigVersion) {
      const err = new Error('agent config changed since context was resolved');
      err.code = 'agent_context_changed';
      throw err;
    }
    let activeTurn = sessRow.active_turn || null;
    if (typeof activeTurn === 'string') {
      try { activeTurn = JSON.parse(activeTurn); } catch { activeTurn = null; }
    }
    const replacingPreparedRetry = !!(
      allowRetryPending
      && activeTurn
      && activeTurn.backend === 'codex_openrouter'
      && ['tail_pending', 'tail', 'retry_pending'].includes(activeTurn.phase)
      && activeTurn.retryFresh === true
      && activeTurn.logicalTurnId === durableTurnId
      && Number(activeTurn.attemptNumber || 1) === Number(attemptNumber) - 1
    );
    if (sessRow.active_turn && !replacingPreparedRetry) {
      const err = new Error('session is busy');
      err.code = 'session_busy';
      throw err;
    }

    await client.query(
      `INSERT INTO agent_turns
         (id, session_id, user_id, backend, provider, requested_model,
          reasoning_effort, credential_id, credential_revision,
          agent_thread_id, agent_config_version, status,
          logical_turn_id, attempt_number, metadata)
       VALUES ($1, $2, $3, 'codex_openrouter', 'openrouter', $4,
               $5, $6, $7, $8, $9, 'running',
               $10, $11, $12::jsonb)`,
      [turnId, session.id, userId, model,
       reasoningEffort || null,
       ctx.credentialId || null, ctx.credentialRevision || null,
       resumeThreadId || null,
       expectedConfigVersion,
       durableTurnId, attemptNumber || 1,
       JSON.stringify({
         pricing: ctx.pricingSnapshot || null,
         harness: registry.resolveOpenRouterHarness(ctx.agentHarness),
       })],
    );

    const activeRecord = turnLifecycle.withLifecycle({
      turnId: durableTurnId,
      phase: turnLifecycle.PHASE_DISPATCH_PENDING,
      mode,
      journal,
      backend: 'codex_openrouter',
      // Which CLI is writing this attempt's journal: restart recovery must
      // replay it with the matching parser (#3296).
      harness: registry.resolveOpenRouterHarness(ctx.agentHarness),
      turnUuid: turnId,
      logicalTurnId: durableTurnId,
      attemptNumber: attemptNumber || 1,
      ...(measuredComponent ? { telemetryComponent: measuredComponent } : {}),
      model: model || '',
      startedAt: new Date().toISOString(),
      byok: false,
      ...(turnOwnerRecord ? { owner: turnOwnerRecord } : {}),
    }, { turnId: durableTurnId, phase: turnLifecycle.PHASE_DISPATCH_PENDING });
    const registered = await client.query(
      `UPDATE chat_sessions
          SET active_turn = $2::jsonb
        WHERE id = $1
          AND ${replacingPreparedRetry
            ? `active_turn IS NOT NULL
               AND active_turn->>'backend' = 'codex_openrouter'
               AND active_turn->>'logicalTurnId' = $3
               AND active_turn->>'turnUuid' = $4
               AND COALESCE(active_turn->>'phase', 'executing') = ANY($5::text[])`
            : 'active_turn IS NULL'}
        RETURNING active_turn`,
      replacingPreparedRetry
        ? [
            session.id,
            JSON.stringify(activeRecord),
            durableTurnId,
            activeTurn.turnUuid,
            ['tail_pending', 'tail', 'retry_pending'],
          ]
        : [session.id, JSON.stringify(activeRecord)],
    );
    if ((registered.rowCount ?? registered.rows?.length ?? 0) !== 1) {
      const err = new Error('turn state changed before attempt registration');
      err.code = 'session_busy';
      throw err;
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === 'agent_context_changed' || err.code === 'session_busy') {
      // Structured, non-log-spam surface error for a stale-version race.
      throw err;
    }
    log.error('agent-turn', 'startCodexAttempt insert failed; refusing to start turn', { sessionId: session.id, err: err.message });
    throw err;
  } finally {
    client.release();
  }
  return {
    turnUuid: turnId,
    turnId: durableTurnId,
    logicalTurnId: durableTurnId,
    journal,
  };
}

// Lock the attempt row for transactional completion/reconciliation. Returns
// the row in any state, or null only when the identity is genuinely missing.
async function lockAttempt(client, turnUuid) {
  const { rows } = await client.query(
    `SELECT id, session_id, user_id, backend, requested_model, reasoning_effort,
            agent_thread_id, status, metadata, logical_turn_id, attempt_number,
            input_tokens, cached_input_tokens, cache_write_input_tokens,
            output_tokens, reasoning_output_tokens,
            provider_input_tokens_total,
            provider_cached_input_tokens_total,
            provider_cache_write_input_tokens_total,
            provider_output_tokens_total,
            provider_reasoning_output_tokens_total
       FROM agent_turns
      WHERE id = $1
      FOR UPDATE`,
    [turnUuid]
  );
  return rows[0] || null;
}

// The paths a turn changed after its first browser call, as worker.js keeps
// them: at most 20, each a short plain string, or null for none. Pure.
const CHANGED_PATHS_MAX = 20;
const CHANGED_PATH_MAX_CHARS = 200;
function changedPaths(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const path of value) {
    // eslint-disable-next-line no-control-regex
    if (typeof path !== 'string' || !path || /[\u0000-\u001f]/.test(path)) continue;
    const kept = path.slice(0, CHANGED_PATH_MAX_CHARS);
    if (!out.includes(kept)) out.push(kept);
    if (out.length >= CHANGED_PATHS_MAX) break;
  }
  return out.length ? out : null;
}

// Every upstream provider a turn's requests went to, first seen first, as
// worker.js keeps them (state.routedProviders), and how many of its requests
// the shortlist refused and were sent again to every host
// (state.shortlistFallbacks): run seven (14 Oct 2026) found slow hosts
// serving builds, and the row kept only the last provider, so neither which
// hosts a build used nor how often it left the shortlist could be read back.
// At most eight names, each in a provider name's own shape, or null for none;
// a count, or null when nothing reported one. Pure.
const ROUTED_PROVIDERS_MAX = 8;
const ROUTED_PROVIDER_NAME = /^[a-zA-Z0-9 ._:/()-]{1,80}$/;
function routedProvidersOf(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const name of value) {
    if (typeof name !== 'string' || !ROUTED_PROVIDER_NAME.test(name) || out.includes(name)) continue;
    out.push(name);
    if (out.length >= ROUTED_PROVIDERS_MAX) break;
  }
  return out.length ? out : null;
}
// Every model OpenRouter said answered a turn's requests (their replies'
// `model`), first seen first, as worker.js keeps them (state.routedModels):
// until Dec 2026 no listener read it, so routed_model stayed null on every
// row and a benchmark could not tell what it had measured. At most eight
// ids, each in a model id's own shape, or null for none. Pure.
const ROUTED_MODELS_MAX = 8;
const ROUTED_MODEL_ID = /^[\w./:@+-]{1,160}$/;
function routedModelsOf(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const id of value) {
    if (typeof id !== 'string' || !ROUTED_MODEL_ID.test(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= ROUTED_MODELS_MAX) break;
  }
  return out.length ? out : null;
}
// What OpenRouter said it billed for a turn's requests (worker.js
// noteBilledCost: the sum of each reply's `usage.cost`, and how many replies
// said it), or null. A floor when some requests said nothing or were cut
// off. Kept in the row's metadata (billed_cost_usd, billed_cost_requests)
// beside estimated_cost_usd, which stays the requested model's catalog price
// and is what every budget, credit and cap reads: this is read by the
// benchmark's results alone (bench/report.js servingOf). Pure.
function billedCostOf(value) {
  if (!value || typeof value !== 'object') return null;
  const { requests, usd } = value;
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > 1_000_000) return null;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0 || usd > 1_000_000) return null;
  return { requests, usd: Math.round(usd * 1e8) / 1e8 };
}
function shortlistFallbacksOf(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
}

// ── Phase 3: complete one attempt idempotently ────────────────────────
// Lock the attempt, compute cumulative provider totals (delta vs the latest
// terminal row for the same thread), estimate cost from the immutable pricing
// snapshot, then terminalize. A force-stop may terminalize before the journal
// owner finishes parsing its final usage event; that exact null-usage shape is
// reconcilable once so the later owner can enrich the cancelled row without
// changing its status or double-counting.
// One physical invocation = one attempt; a retry writes a NEW attempt row
// and never overwrites the prior attempt's usage (plan 6.1, 6.5).
//
// `usageScope` says what the reported totals cover. Codex reports totals for
// the whole THREAD, so each attempt's share is the delta from the thread's
// previous attempt. Claude Code reports totals for the one RUN, which are
// already this attempt's share; subtracting a previous run from them would
// undercount every resumed turn (#3296).
async function completeCodexAttempt({
  pool, turnUuid, status = 'completed', threadId = null, usageTotal = null,
  errorCode = null, errorDetail = null, telemetryComponent = null,
  telemetryMetrics = null, usageScope = 'thread', routedProvider = null,
  // Run seven: every provider the turn used and its shortlist fallbacks
  // (routedProvidersOf), kept in the row's metadata beside routed_provider.
  routedProviders = null, shortlistFallbacks = null,
  // The model OpenRouter said answered the turn's last request, and every
  // one its requests named (routedModelsOf): routed_model, and the row's
  // metadata beside it.
  routedModel = null, routedModels = null,
  // What OpenRouter said it billed for the turn's requests (billedCostOf),
  // kept beside the estimate in the row's metadata, never over it.
  billedCost = null,
}) {
  if (!turnUuid) return { updated: false, alreadyTerminal: true };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const row = await lockAttempt(client, turnUuid);
    if (!row) {
      await client.query('COMMIT');
      const err = new Error('agent attempt not found');
      // A durable recovery pointer to a deleted ledger row cannot heal via
      // backoff. Give the recovery scheduler a stable permanent-state code
      // while keeping the generic completion helper useful outside recovery.
      err.code = 'agent_attempt_not_found';
      throw err;
    }
    const current = normalizeCumulativeUsage(usageTotal);
    const providerUsageAlreadyRecorded = [
      row.provider_input_tokens_total,
      row.provider_cached_input_tokens_total,
      row.provider_cache_write_input_tokens_total,
      row.provider_output_tokens_total,
      row.provider_reasoning_output_tokens_total,
    ].some((value) => value != null);
    const tokenDeltaAlreadyRecorded = [
      row.input_tokens,
      row.cached_input_tokens,
      row.cache_write_input_tokens,
      row.output_tokens,
      row.reasoning_output_tokens,
    ].some((value) => Number(value || 0) !== 0);
    const reconcileTerminalUsage = row.status !== 'running'
      && !!current
      && !providerUsageAlreadyRecorded
      && !tokenDeltaAlreadyRecorded;
    const measuredComponent = llmTelemetry.collectionComponent(telemetryComponent);
    if (row.status !== 'running' && !reconcileTerminalUsage) {
      await client.query('COMMIT');
      return { updated: false, alreadyTerminal: true };
    }

    const previous = current && threadId && usageScope !== 'run'
      ? await findPreviousProviderTotal(client, row.session_id, threadId, turnUuid)
      : null;
    const { delta, resetDetected } = computeProviderUsageDelta(current, previous);
    // No provider totals means cost is unknown, not a genuine zero-dollar
    // request. Preserve that distinction even when a pricing snapshot exists.
    const cost = current
      ? estimateRequestedModelCost(delta, row.metadata?.pricing)
      : { costSource: 'unavailable', estimatedCostUsd: null };
    const metadata = row.metadata || {};
    // A stopped Claude Code turn priced from what its requests reported
    // (usageTotalFromResult), and marked so: the sum of the requests that
    // finished, or, without those, a floor from what Claude Code streamed.
    if (usageTotal?.source === 'requests') metadata.usage_source = 'request_sum';
    if (usageTotal?.source === 'stream') metadata.usage_source = 'stream_floor';
    const providers = routedProvidersOf(routedProviders);
    if (providers) metadata.routed_providers = providers;
    const fallbacks = shortlistFallbacksOf(shortlistFallbacks);
    if (fallbacks != null) metadata.shortlist_fallbacks = fallbacks;
    const models = routedModelsOf(routedModels);
    if (models) metadata.routed_models = models;
    const billed = billedCostOf(billedCost);
    if (billed) {
      metadata.billed_cost_usd = billed.usd;
      metadata.billed_cost_requests = billed.requests;
    }
    if (measuredComponent) {
      metadata.telemetry_component = measuredComponent;
      const errorClassByCode = {
        user_cancelled: 'cancelled',
        rate_limited: 'rate_limited',
        timeout: 'timeout',
        credential_failure: 'authentication',
        insufficient_credits: 'billing',
        dispatch_failed: 'worker',
        agent_context_changed: 'worker',
        recovery_abandoned: 'worker',
        worker_lost: 'worker',
      };
      const normalizedMetrics = llmTelemetry.normalizeDiagnostics({
        ...(telemetryMetrics || {}),
        requestMode: telemetryMetrics?.requestMode
          || (row.agent_thread_id ? 'agent_resume' : 'agent_new'),
        reasoningEffort: row.reasoning_effort || null,
        usageResetDetected: resetDetected,
        errorClass: errorClassByCode[errorCode]
          || (status === 'cancelled' ? 'cancelled'
            : status === 'failed' ? 'provider' : null),
      });
      // The paths the turn changed after its first browser call (worker.js
      // noteFileChangeAfterBrowser), at most CHANGED_PATHS_MAX: a path,
      // never what is in it. On this row only: normalizeDiagnostics feeds
      // the content-free llm_invocation ledger too, and keeps no path.
      const afterBrowser = changedPaths(telemetryMetrics?.filesChangedAfterFirstBrowser);
      if (afterBrowser) normalizedMetrics.files_changed_after_first_browser = afterBrowser;
      if (Object.keys(normalizedMetrics).length) {
        metadata.telemetry_metrics = normalizedMetrics;
      }
    }
    if (previous && resetDetected) {
      metadata.usageReset = {
        previous: previous,
        current: current,
      };
    }

    // requested_model records the exact OpenRouter slug dispatched by the
    // runner; routed_model is the one OpenRouter's replies named, as the
    // worker-local listeners read it (worker.js noteRoutedModel), and stays
    // null when no reply named one: it is observed, never copied from the
    // request.
    const servedModel = typeof routedModel === 'string' && ROUTED_MODEL_ID.test(routedModel)
      ? routedModel : (models ? models[models.length - 1] : null);

    await client.query(
      `UPDATE agent_turns SET
         status = CASE WHEN $20::boolean THEN status ELSE $2 END,
         completed_at = COALESCE(completed_at, NOW()),
         error_code = CASE WHEN $20::boolean THEN error_code ELSE COALESCE($3, error_code) END,
         error_detail = CASE WHEN $20::boolean THEN error_detail ELSE COALESCE($4, error_detail) END,
         agent_thread_id = COALESCE($5, agent_thread_id),
         input_tokens = input_tokens + $6,
         cached_input_tokens = cached_input_tokens + $7,
         cache_write_input_tokens = cache_write_input_tokens + $8,
         output_tokens = output_tokens + $9,
         reasoning_output_tokens = reasoning_output_tokens + $10,
         provider_input_tokens_total = $11,
         provider_cached_input_tokens_total = $12,
         provider_cache_write_input_tokens_total = $13,
         provider_output_tokens_total = $14,
         provider_reasoning_output_tokens_total = $15,
         estimated_cost_usd = $16,
         cost_source = $17,
         usage_reset_detected = $18,
         billed_by = 'user_openrouter',
         metadata = $19::jsonb,
         routed_provider = COALESCE($21, routed_provider),
         routed_model = COALESCE($22, routed_model)
       WHERE id = $1
         AND (
           status = 'running'
           OR ($20::boolean
               AND status IN ('completed', 'failed', 'cancelled')
               AND provider_input_tokens_total IS NULL
               AND provider_cached_input_tokens_total IS NULL
               AND provider_cache_write_input_tokens_total IS NULL
               AND provider_output_tokens_total IS NULL
               AND provider_reasoning_output_tokens_total IS NULL
               AND input_tokens = 0
               AND cached_input_tokens = 0
               AND cache_write_input_tokens = 0
               AND output_tokens = 0
               AND reasoning_output_tokens = 0)
         )`,
      [turnUuid, status,
       errorCode || null, errorDetail || null,
       threadId || null,
       delta.inputTokens, delta.cachedInputTokens, delta.cacheWriteInputTokens,
       delta.outputTokens, delta.reasoningOutputTokens,
       current?.inputTokens ?? null,
       current?.cachedInputTokens ?? null,
       current?.cacheWriteInputTokens ?? null,
       current?.outputTokens ?? null,
       current?.reasoningOutputTokens ?? null,
       cost != null ? cost.estimatedCostUsd : null,
       cost != null ? cost.costSource : 'unavailable',
       resetDetected,
       JSON.stringify(metadata),
       reconcileTerminalUsage,
       typeof routedProvider === 'string' && routedProvider ? routedProvider.slice(0, 128) : null,
       servedModel],
    );

    await client.query('COMMIT');
    return {
      updated: true,
      alreadyTerminal: reconcileTerminalUsage,
      reconciled: reconcileTerminalUsage,
      delta,
      estimatedCost: cost,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Find the latest non-null provider total for EACH usage dimension among
// terminal attempts with the same session/thread/backend. A provider may omit
// one dimension from an otherwise valid snapshot; taking every baseline from
// that single row would make the next observed value subtract from zero.
// Terminal rows include failed/cancelled attempts that may have consumed
// tokens. The filtered aggregates keep each dimension's last known total
// without treating an omitted value as an observed zero. Once a counter
// reset has been observed, older provider totals belong to a different
// cumulative epoch and must not supply a missing baseline.
async function findPreviousProviderTotal(client, sessionId, threadId, excludeTurnUuid) {
  const { rows } = await client.query(
    `WITH previous_attempts AS (
       SELECT provider_input_tokens_total,
              provider_cached_input_tokens_total,
              provider_cache_write_input_tokens_total,
              provider_output_tokens_total,
              provider_reasoning_output_tokens_total,
              usage_reset_detected,
              ROW_NUMBER() OVER (
                ORDER BY completed_at DESC NULLS LAST, id DESC
              ) AS recency
         FROM agent_turns
        WHERE session_id = $1
          AND agent_thread_id = $2
          AND backend = 'codex_openrouter'
          AND id <> $3
          AND status IN ('completed', 'failed', 'cancelled')
          AND (provider_input_tokens_total IS NOT NULL
               OR provider_output_tokens_total IS NOT NULL)
     ), current_epoch AS (
       SELECT *
         FROM previous_attempts
        WHERE recency <= COALESCE(
          (SELECT MIN(recency)
             FROM previous_attempts
            WHERE usage_reset_detected),
          recency
        )
     )
     SELECT
            (ARRAY_AGG(provider_input_tokens_total
                       ORDER BY recency ASC)
             FILTER (WHERE provider_input_tokens_total IS NOT NULL))[1]
              AS provider_input_tokens_total,
            (ARRAY_AGG(provider_cached_input_tokens_total
                       ORDER BY recency ASC)
             FILTER (WHERE provider_cached_input_tokens_total IS NOT NULL))[1]
              AS provider_cached_input_tokens_total,
            (ARRAY_AGG(provider_cache_write_input_tokens_total
                       ORDER BY recency ASC)
             FILTER (WHERE provider_cache_write_input_tokens_total IS NOT NULL))[1]
              AS provider_cache_write_input_tokens_total,
            (ARRAY_AGG(provider_output_tokens_total
                       ORDER BY recency ASC)
             FILTER (WHERE provider_output_tokens_total IS NOT NULL))[1]
              AS provider_output_tokens_total,
            (ARRAY_AGG(provider_reasoning_output_tokens_total
                       ORDER BY recency ASC)
             FILTER (WHERE provider_reasoning_output_tokens_total IS NOT NULL))[1]
              AS provider_reasoning_output_tokens_total
       FROM current_epoch`,
    [sessionId, threadId, excludeTurnUuid]
  );
  // pg returns snake_case database columns, while the delta calculator
  // consumes the normalized camelCase usage shape.
  return rows[0] ? normalizeCumulativeUsage(rows[0]) : null;
}

function normalizeCumulativeUsage(u) {
  if (!u) return null;
  const input = normalizeNonNegativeInteger(u.inputTokens ?? u.provider_input_tokens_total);
  const output = normalizeNonNegativeInteger(u.outputTokens ?? u.provider_output_tokens_total);
  if (input == null && output == null) return null;
  return {
    inputTokens: input,
    cachedInputTokens: normalizeNonNegativeInteger(u.cachedInputTokens ?? u.provider_cached_input_tokens_total),
    cacheWriteInputTokens: normalizeNonNegativeInteger(u.cacheWriteInputTokens ?? u.provider_cache_write_input_tokens_total),
    outputTokens: output,
    reasoningOutputTokens: normalizeNonNegativeInteger(u.reasoningOutputTokens ?? u.provider_reasoning_output_tokens_total),
  };
}

function zeroUsage() {
  return {
    inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0,
    outputTokens: 0, reasoningOutputTokens: 0,
  };
}

// Compute per-attempt deltas from cumulative provider totals. A lower new
// total than the previous (new provider thread / provider reset / corrupt
// baseline) resets the baseline rather than producing a negative delta
// (plan 6.6).
function computeProviderUsageDelta(current, previous) {
  if (!current) return { delta: zeroUsage(), resetDetected: false };
  const keys = [
    'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens',
    'outputTokens', 'reasoningOutputTokens',
  ];
  let resetDetected = false;
  if (previous) {
    for (const k of keys) {
      // An omitted dimension is unknown, not zero. Only compare totals the
      // provider supplied in both snapshots when detecting a reset.
      if (current[k] != null && previous[k] != null && current[k] < previous[k]) {
        resetDetected = true;
        break;
      }
    }
  }
  const delta = zeroUsage();
  for (const k of keys) {
    if (current[k] == null) continue;
    const baseline = !resetDetected && previous?.[k] != null ? previous[k] : 0;
    delta[k] = current[k] - baseline;
  }
  return {
    delta,
    resetDetected,
  };
}

// Estimate cost from per-attempt deltas. inputTokens is every prompt token,
// counted the way OpenRouter bills it, with cache reads (cachedInputTokens)
// and cache writes (cacheWriteInputTokens) a share of it: Codex reports it
// so, and a Claude Code turn's three counts are added up to it
// (usageTotalFromResult, streamedUsageFloor). Each share is priced at its own
// catalog rate when the snapshot carries one, and otherwise at the ordinary
// prompt rate, which is all a snapshot recorded before cache prices has; with
// neither rate the figure is exactly the prompt-rate one. Neither share can
// claim more input than there is, so the uncached remainder is never
// negative and no token is priced twice. Reasoning output tokens are already
// included in outputTokens and must not be added again (plan 6.7). Never
// label the estimate exact.
function estimateRequestedModelCost(delta, pricing) {
  const p = pricing;
  if (!p || !p.available) return { costSource: 'unavailable', estimatedCostUsd: null };
  const inP = p.inputPricePerMillion;
  const outP = p.outputPricePerMillion;
  if (!Number.isFinite(inP) || !Number.isFinite(outP)) {
    return { costSource: 'unavailable', estimatedCostUsd: null };
  }
  const readP = cachePricePerMillion(p.cacheReadPricePerMillion);
  const writeP = cachePricePerMillion(p.cacheWritePricePerMillion);
  const inputTokens = delta.inputTokens ?? 0;
  const shareOf = (tokens, room) => Math.min(Math.max(Number(tokens) || 0, 0), Math.max(room, 0));
  const cacheReadTokens = readP == null ? 0 : shareOf(delta.cachedInputTokens, inputTokens);
  const cacheWriteTokens = writeP == null ? 0 : shareOf(delta.cacheWriteInputTokens, inputTokens - cacheReadTokens);
  let estimatedCostUsd =
    ((inputTokens - cacheReadTokens - cacheWriteTokens) / 1_000_000) * inP +
    ((delta.outputTokens ?? 0) / 1_000_000) * outP;
  if (cacheReadTokens > 0) estimatedCostUsd += (cacheReadTokens / 1_000_000) * readP;
  if (cacheWriteTokens > 0) estimatedCostUsd += (cacheWriteTokens / 1_000_000) * writeP;
  return { costSource: 'requested_model_catalog_estimate', estimatedCostUsd: Math.round(estimatedCostUsd * 1e8) / 1e8 };
}

// Back-compat single-attempt path (used by the pre-Commit-5 call sites).
// Resolves the runtime context, immediately starts attempt 1, and returns
// the runtime context PLUS the attempt's turnUuid, mirroring the old
// combined resolveCodexTurn contract so sessions.js/server.js keep working.
// Commit 5 migrates these call sites to the explicit runtime/start/complete
// phases with per-attempt retries.
async function resolveCodexTurn(args) {
  const ctx = await resolveCodexRuntimeContext(args);
  if (!ctx) return null;
  if (ctx.error) return ctx;
  const attempt = await startCodexAttempt({
    pool: args.pool,
    session: args.session,
    userId: args.userId,
    logicalTurnId: null,
    attemptNumber: 1,
    model: ctx.agentModel,
    reasoningEffort: ctx.agentReasoningEffort,
    resumeThreadId: ctx.resumeThreadId,
    runtimeContext: ctx,
    mode: args.mode || 'build',
    telemetryComponent: args.telemetryComponent || null,
  });
  return { ...ctx, ...attempt };
}


// ── Shared backend-aware recovery settlement (plan 7.5) ───────────────
// Used by every recovery of a detached turn (services/turn-recovery.js,
// services/durable-turn.js) so the paths cannot drift. For a
// Codex turn this terminalizes the persisted attempt; for Claude it
// settles Anthropic spend through `limits`. `settleClaude` is injected
// (the caller owns the `limits` module + user context) to avoid a
// circular import here.
async function settleRecoveredAgentAttempt({
  pool, activeTurn, result, settleClaude,
}) {
  if (activeTurn?.backend === 'codex_openrouter' && activeTurn.turnUuid) {
    const failed = !!(result?.fatalError || result?.ccIsError
      || (result?.agentExit != null && result?.agentExit !== 0)
      || (result?.exitCode != null && result?.exitCode !== 0));
    return completeCodexAttempt({
      pool,
      turnUuid: activeTurn.turnUuid,
      status: failed ? 'failed' : 'completed',
      threadId: result?.agentThreadId || activeTurn.threadId || null,
      usageTotal: usageTotalFromResult({ ...(result || {}), agentHarness: activeTurn.harness }),
      usageScope: usageScopeForHarness(activeTurn.harness),
      routedProvider: result?.routedProvider || null,
      routedProviders: result?.routedProviders || null,
      shortlistFallbacks: result?.shortlistFallbacks ?? null,
      routedModel: result?.routedModel || null,
      routedModels: result?.routedModels || null,
      billedCost: result?.billedCost || null,
      telemetryComponent: result?.providerDispatched === true
        ? activeTurn.telemetryComponent || null
        : null,
      telemetryMetrics: result || null,
      errorCode: result?.agentRetryFresh === true ? 'resume_thread_missing'
        : result?.markerlessCause ? 'worker_lost' : null,
    });
  }
  if (typeof settleClaude === 'function') {
    return settleClaude(result);
  }
  return null;
}

// Persist a thread id discovered while replaying a detached Codex journal.
// Live dispatches already do this in sessions.js; recovery must do the same
// before the next turn chooses its resume id. Shared by every recovery path
// so the paths cannot drift again.
async function persistRecoveredAgentThread({ pool, session, result }) {
  const threadId = result?.agentThreadId || null;
  if (!threadId || threadId === session?.agent_thread_id) {
    return { updated: false, threadId };
  }
  await pool.query(
    'UPDATE chat_sessions SET agent_thread_id = $1 WHERE id = $2',
    [threadId, session.id],
  );
  session.agent_thread_id = threadId;
  return { updated: true, threadId };
}

// Read immutable attempt context for diagnostics and rolling-deploy recovery.
// Current restart handling never re-dispatches an ambiguous registered
// attempt: it fails closed and asks the user for an explicit retry. Older
// retry_dispatch_pending records remain readable so they can be terminalized
// safely during the compatibility window.
async function getCodexAttemptRecoveryState({ pool, turnUuid }) {
  if (!turnUuid) return null;
  const { rows } = await pool.query(
    `SELECT status, session_id, user_id, requested_model, reasoning_effort,
            credential_id, credential_revision, agent_thread_id,
            agent_config_version, logical_turn_id, attempt_number
       FROM agent_turns
      WHERE id = $1
        AND backend = 'codex_openrouter'
        AND provider = 'openrouter'`,
    [turnUuid],
  );
  return rows[0] || null;
}

// Extract a cumulative-provider-usage object from a terminal worker result
// (plan 7.3): the thread's CURRENT totals. If none observed, returns null.
//
// The ledger counts input the way OpenRouter bills it: every prompt token,
// with the cached ones a subset of that total. Codex already reports it that
// way. Claude Code reports Anthropic's split instead, where input_tokens
// EXCLUDES cache reads and cache writes, so a Claude-harness turn's total is
// the sum of the three (#3296). Without this nearly all of a resumed turn's
// prompt, which Claude Code caches, would go unpriced.
function usageTotalFromResult(result) {
  const r = result || {};
  const finite = (value) => value != null && Number.isFinite(value);
  let input = r.inputTokens;
  const output = r.outputTokens;
  if (registry.resolveOpenRouterHarness(r.agentHarness) === 'claude'
      && (finite(input) || finite(r.cachedInputTokens) || finite(r.cacheWriteInputTokens))) {
    input = (finite(input) ? input : 0)
      + (finite(r.cachedInputTokens) ? r.cachedInputTokens : 0)
      + (finite(r.cacheWriteInputTokens) ? r.cacheWriteInputTokens : 0);
  }
  if ((input == null || !Number.isFinite(input)) && (output == null || !Number.isFinite(output))) {
    return streamedUsageFloor(r);
  }
  return {
    inputTokens: input != null && Number.isFinite(input) ? input : null,
    cachedInputTokens: r.cachedInputTokens != null && Number.isFinite(r.cachedInputTokens) ? r.cachedInputTokens : null,
    cacheWriteInputTokens: r.cacheWriteInputTokens != null && Number.isFinite(r.cacheWriteInputTokens) ? r.cacheWriteInputTokens : null,
    outputTokens: output != null && Number.isFinite(output) ? output : null,
    reasoningOutputTokens: r.reasoningOutputTokens != null && Number.isFinite(r.reasoningOutputTokens) ? r.reasoningOutputTokens : null,
  };
}

// A Claude Code turn stopped before its result event reports no usage of
// its own: Claude Code totals a run only there. The worker sums what each of
// its model calls streamed instead (relayUsage, finalizeHarnessResult), and
// that is what such a turn is priced from. Before, the ledger recorded it at
// 0 tokens and 'unavailable', so a build the Homeroom bot's clock stopped
// cost "about $0" however long it ran (16 such builds in a week), and an
// included key's allowance was never debited for a stopped turn. The sum is
// of the counts each finished request's reply closed on (source
// 'requests'), or, failing those, of what Claude Code streamed (a floor,
// source 'stream'). Either way the request in flight at the stop is left
// out or counted short.
// Inputs are already totalled the way OpenRouter bills them (cached reads
// a subset). Not for Codex: a Codex turn's totals are a thread's
// running total, which a per-turn sum would corrupt.
function streamedUsageFloor(r) {
  if (registry.usageScopeForHarness(r.agentHarness) !== 'run') return null;
  const relay = r.relayUsage;
  const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
  if (!relay || !(count(relay.requests) > 0)) return null;
  const input = count(relay.inputTokens);
  const output = count(relay.outputTokens);
  if (input == null && output == null) return null;
  return {
    inputTokens: input,
    cachedInputTokens: count(relay.cachedInputTokens),
    cacheWriteInputTokens: count(relay.cacheWriteInputTokens),
    outputTokens: output,
    reasoningOutputTokens: null,
    // pi's and DeepSeek's harness's sums are of finished requests alone
    // (worker/harness-openrouter-request.js): there is no streamed floor.
    source: relay.source === 'requests' || registry.resolveOpenRouterHarness(r.agentHarness) !== 'claude'
      ? 'requests' : 'stream',
  };
}

// What a harness's reported usage totals cover; see completeCodexAttempt.
function usageScopeForHarness(harness) {
  return registry.usageScopeForHarness(harness);
}

// Classify a thrown dispatch error into a terminal status + code (plan 7.2).
// Never leaks the raw error (secret values must not reach the ledger
// error_detail either — plan 1.6).
function classifyErrorCode(err) {
  if (!err) return 'dispatch_failed';
  const code = err.code || err.message || '';
  if (code === 'agent_context_changed') return 'agent_context_changed';
  const text = String(code).toLowerCase();
  if (/credential|api key|401|unauthorized/.test(text)) return 'credential_failure';
  if (/rate|429/.test(text)) return 'rate_limited';
  if (/timeout|etimedout/.test(text)) return 'timeout';
  return 'dispatch_failed';
}

function sanitizeError(err) {
  if (!err) return null;
  const msg = String(err.message || err.code || '');
  // Truncate; a message here may contain a model id but must never carry
  // a secret. We log only the (already-server-side-safe) message.
  return msg.slice(0, 300) || null;
}

module.exports = {
  backendForSession,
  resolveCodexRuntimeContext,
  threadHarnessFor,
  usageScopeForHarness,
  startCodexAttempt,
  completeCodexAttempt,
  changedPaths,
  routedProvidersOf,
  routedModelsOf,
  billedCostOf,
  shortlistFallbacksOf,
  resolveCodexTurn,
  settleRecoveredAgentAttempt,
  persistRecoveredAgentThread,
  getCodexAttemptRecoveryState,
  usageTotalFromResult,
  classifyErrorCode,
  sanitizeError,
  normalizeCumulativeUsage,
  computeProviderUsageDelta,
  estimateRequestedModelCost,
  pricingSnapshotForModel,
  runtimeModelMetadataForModel,
};
