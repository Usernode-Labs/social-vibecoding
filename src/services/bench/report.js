'use strict';

// #3654: a benchmark run's results, per stage and model, and its trials as
// a CSV. Everything is computed from the trials and their grades
// (services/bench/stats.js), never stored, so a late grade or a person's
// override changes the report the next time it is read.
//
// What is kept apart, because folding it in would mislead:
//   * platform faults (infra_fail) are not the model's: excluded from
//     accuracy, reported as their own rate;
//   * a task that could not start (base_missing: the commit it is pinned to
//     is not in its app's repository, runner.baseMissingOf) is no attempt
//     at all: kept out of accuracy, pass^k, the paired differences, cost per
//     attempt and the fault rate, and counted apart (couldNotStart), so the
//     results say how many tasks the comparison does not rest on;
//   * a timeout IS the model's (it ran out the clock the bot gives it):
//     counted as a fail, and reported as its own rate too;
//   * not applicable (the model cannot take the task) and skipped at the cap
//     are counted, never graded;
//   * cost includes every attempt, failed ones too, so "$ per successful
//     build" is what a passing build really cost, as estimated: every
//     dollar is the agent turns' tokens at the requested model's catalog
//     price (COST_BASIS), not what the host that served them billed, which
//     is kept beside it where OpenRouter's replies said (serving.billed).
//   * a DM task's answer is the requester's real one or one written for them
//     (services/bench/core.js resolveDm): the `answer_source` slice keeps
//     the two apart as "real" and "scripted".
//   * who served each cell (servingOf): the hosts and the model ids
//     OpenRouter's replies named for the coding agent's turns, from the turn
//     ledger, so a comparison says what it measured, and a flag when a turn
//     was answered by a model other than the one it asked for.

const graders = require('./graders');
const stats = require('./stats');
const log = require('../logger');

// `template`: the starter a first-version task's first commit came from
// (services/bench/taste.js tagsFor), so with and without a game starter
// read side by side.
const SLICE_KEYS = Object.freeze(['verdict', 'repo_size', 'request_type', 'difficulty', 'app_slug', 'known_outcome', 'answer_source', 'template']);
// A first version (#3737) is built `repeats` times, so pass^k reads how
// reliably each brief comes out well, as the research behind it asks.
const REPEATED_STAGES = Object.freeze(['triage', 'dm', 'followup', 'checks_fix', 'first_version']);

/**
 * Whose answer a DM trial's simulated requester gave: 'scripted' when it was
 * written for them, 'real' otherwise (a DM task made from a run has its
 * requester's own answer); null for any other stage. Pure.
 */
function answerSource(t) {
  if (t.stage !== 'dm') return null;
  return t.dm_answer_source === 'scripted' || t.tags?.answer_source === 'scripted' ? 'scripted' : 'real';
}

/**
 * Accuracy per stage, model and value of one slice key. Pure over trials
 * (runTrials' rows). `answer_source` reads real or scripted off the task,
 * not the raw tag, so a DM task made before the tag existed still counts.
 */
function sliceGroups(trials, key) {
  const groups = new Map();
  for (const t of trials) {
    let value;
    if (key === 'app_slug') value = t.appSlug;
    else if (key === 'answer_source') value = t.answerSource ?? 'none';
    else value = t.tags?.[key] ?? 'none';
    const id = `${t.stage}|${t.model}|${value}`;
    if (!groups.has(id)) groups.set(id, { stage: t.stage, model: t.model, value: String(value), pass: 0, fail: 0 });
    const g = groups.get(id);
    if (t.final === 'pass') g.pass += 1;
    if (t.final === 'fail') g.fail += 1;
  }
  const slices = [...groups.values()].map((g) => ({ ...g, n: g.pass + g.fail, accuracy: g.pass + g.fail ? g.pass / (g.pass + g.fail) : null }));
  slices.sort((a, b) => a.stage.localeCompare(b.stage) || a.value.localeCompare(b.value) || a.model.localeCompare(b.model));
  return slices;
}

/**
 * A trial's ARM: its model, or for the App bench studio (services/bench/
 * studio.js) its model with its context pack ("<model> + <pack> v<n>"), or
 * a reference build's label (its model, "reference:<label>"). A run with no
 * packs and no references has exactly one arm per model, as before. Pure.
 */
function armKey(t) {
  const pack = t.context_pack_id ? ` + ${t.pack_name || `pack ${t.context_pack_id}`}${t.pack_version ? ` v${t.pack_version}` : ''}` : '';
  return `${t.model}${pack}`;
}

/** The arms a stage's trials ran in: the run's models first, as launched, then the rest in order. Pure. */
function armsOf(models, trials) {
  const present = [...new Set(trials.map((t) => t.arm || t.model))];
  const first = (models || []).filter((m) => present.includes(m));
  return [...first, ...present.filter((a) => !first.includes(a)).sort()];
}

async function runTrials(pool, runId) {
  const { rows } = await pool.query(
    `SELECT tr.id, tr.task_id, tr.model, tr.attempt, tr.status, tr.cost_usd::float8 AS cost_usd,
            tr.input_tokens, tr.output_tokens, tr.duration_ms, tr.deterministic, tr.error,
            tr.build_branch, tr.build_sha, tr.build_commits, tr.created_at, tr.finished_at,
            tk.stage, tk.tags, tk.issue_number, a.slug AS app_slug,
            tk.reference->'dm_script'->>'source' AS dm_answer_source,
            CASE WHEN tk.stage IN ('first_version', 'capture') THEN tr.capture END AS capture,
            CASE WHEN tk.stage IN ('first_version', 'capture') THEN sn.extra->>'appName' END AS taste_app_name,
            tr.context_pack_id, tr.reference_label, p.name AS pack_name, p.version AS pack_version,
            CASE WHEN jsonb_typeof(tr.parsed->'costParts') = 'object' THEN tr.parsed->'costParts' END AS cost_parts,
            CASE WHEN jsonb_typeof(tr.parsed->'sharedPlan') = 'object' THEN tr.parsed->'sharedPlan' END AS shared_plan,
            CASE WHEN jsonb_typeof(tr.parsed->'recordedPlan') = 'object' THEN tr.parsed->'recordedPlan' END AS recorded_plan
       FROM bench_trials tr
       JOIN bench_tasks tk ON tk.id = tr.task_id
       LEFT JOIN apps a ON a.id = tk.app_id
       LEFT JOIN homeroom_bot_run_snapshots sn ON sn.id = tk.snapshot_id
       LEFT JOIN bench_context_packs p ON p.id = tr.context_pack_id
      WHERE tr.run_id = $1
      ORDER BY tr.id`,
    [Number(runId)],
  );
  const { rows: grades } = await pool.query(
    `SELECT g.id, g.trial_id, g.grader, g.verdict, g.criteria, g.created_at
       FROM bench_grades g JOIN bench_trials tr ON tr.id = g.trial_id
      WHERE tr.run_id = $1`,
    [Number(runId)],
  );
  const byTrial = new Map();
  for (const g of grades) {
    if (!byTrial.has(g.trial_id)) byTrial.set(g.trial_id, []);
    byTrial.get(g.trial_id).push(g);
  }
  return rows.map((t) => {
    const gs = byTrial.get(t.id) || [];
    const latest = (kind) => gs.filter((g) => g.grader === kind)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || b.id - a.id)[0];
    return {
      ...t,
      arm: armKey(t),
      appSlug: t.app_slug || '?',
      tags: t.tags || {},
      answerSource: answerSource(t),
      final: graders.finalVerdict({ status: t.status, deterministic: t.deterministic, grades: gs }),
      opus: latest('opus')?.verdict || null,
      human: latest('human')?.verdict || null,
      // The rubric's criteria as the grade that counts recorded them: a
      // person's over the judge's.
      criteria: (latest('human') && Object.keys(latest('human').criteria || {}).length ? latest('human') : latest('opus'))?.criteria || null,
    };
  });
}

// ── The taste eval's averages (#3737) ─────────────────────────────────────

function mean(values) {
  const v = values.filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/**
 * One taste cell's averages, for comparing arms: each rubric criterion's
 * share of true among the grades that answered it, the share of trials whose
 * app booted, and each automatic check and tell as a mean over the trials
 * that measured it. Pure over runTrials' rows.
 */
function tasteAggregates(trials) {
  const done = trials.filter((t) => t.status === 'ok');
  const criteria = {};
  for (const t of done) {
    for (const [id, value] of Object.entries(t.criteria || {})) {
      if (typeof value !== 'boolean') continue;
      if (!criteria[id]) criteria[id] = { yes: 0, n: 0 };
      criteria[id].n += 1;
      if (value) criteria[id].yes += 1;
    }
  }
  const caps = done.map((t) => t.capture).filter(Boolean);
  const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const avg = (pick) => {
    const m = mean(caps.map((c) => num(pick(c))));
    return m == null ? null : Math.round(m * 100) / 100;
  };
  return {
    trials: done.length,
    criteria: Object.fromEntries(Object.entries(criteria).map(([id, c]) => [id, { rate: c.yes / c.n, n: c.n }])),
    bootedRate: caps.length ? caps.filter((c) => c.booted).length / caps.length : null,
    checks: {
      consoleErrors: avg((c) => c.checks?.consoleErrors?.count),
      overflowAt360px: avg((c) => c.checks?.overflow360?.worst),
      tapTargetsUnder44px: avg((c) => c.checks?.smallTapTargets?.small),
      lowContrastLight: avg((c) => c.checks?.lowContrast?.light?.low),
      lowContrastDark: avg((c) => c.checks?.lowContrast?.dark?.low),
      cardsNestedInCards: avg((c) => c.checks?.nestedCards?.worst),
    },
    tells: {
      emojiIcons: avg((c) => c.tells?.emojiIcons?.count),
      uppercaseEyebrows: avg((c) => c.tells?.uppercaseEyebrows?.count),
      arbitraryTextSizes: avg((c) => c.tells?.arbitraryTextSizes?.count),
      hexColours: avg((c) => c.tells?.hexColours?.count),
    },
  };
}

/**
 * A taste run's trials one by one, for the console's side-by-side view: the
 * app, the arm (the stage, and the model for a first version), what happened,
 * the screenshots the judge was shown, and how many of the rubric's criteria
 * the grade that counts said held. The console's view only: runAggregates
 * copies its fields by name and never reaches this, so nothing here names a
 * trial to the connector. Pure over runTrials' rows.
 */
function tasteTrials(trials) {
  const { pickShots } = require('./capture');
  return trials.filter((t) => t.stage === 'first_version' || t.stage === 'capture').map((t) => {
    const answered = Object.values(t.criteria || {}).filter((v) => typeof v === 'boolean');
    return {
      trialId: t.id,
      stage: t.stage,
      model: t.arm || t.model,
      attempt: t.attempt,
      status: t.status,
      appSlug: t.appSlug,
      appName: t.taste_app_name || t.appSlug,
      booted: t.capture ? t.capture.booted === true : null,
      shots: t.capture ? pickShots(t.capture).chosen.map((sh) => ({ caption: sh.caption, artifactId: sh.artifactId })) : [],
      criteria: answered.length ? { held: answered.filter(Boolean).length, of: answered.length } : null,
    };
  });
}

// The statuses of a trial that started: its task's commit was there and a
// stage ran on it. A trial that could not start (base_missing) is none.
const STARTED_STATUSES = Object.freeze(['ok', 'model_fail', 'timeout', 'infra_fail']);

/** One cell of the results table: a stage on a model. */
function summarize(trials, { stage, k }) {
  const by = (s) => trials.filter((t) => t.status === s).length;
  const pass = trials.filter((t) => t.final === 'pass').length;
  const fail = trials.filter((t) => t.final === 'fail').length;
  const attempted = by('ok') + by('model_fail') + by('timeout') + by('infra_fail');
  const costed = trials.filter((t) => Number.isFinite(t.cost_usd));
  const cost = costed.reduce((s, t) => s + t.cost_usd, 0);
  const tasks = new Set(trials.filter((t) => ['ok', 'model_fail', 'timeout', 'infra_fail'].includes(t.status)).map((t) => t.task_id));
  const attempts = new Map();
  for (const t of trials) {
    if (!attempts.has(t.task_id)) attempts.set(t.task_id, []);
    attempts.get(t.task_id).push(t.final);
  }
  const durations = trials.filter((t) => ['ok', 'model_fail', 'timeout'].includes(t.status)).map((t) => Number(t.duration_ms));
  return {
    trials: trials.length,
    graded: pass + fail,
    pass,
    fail,
    pending: trials.filter((t) => t.final === 'pending').length,
    unlabelled: trials.filter((t) => t.final === 'unlabelled').length,
    notApplicable: by('not_applicable'),
    skippedCap: by('skipped_cap'),
    // Trials, and their tasks, that could not start: never attempts.
    baseMissing: by('base_missing'),
    baseMissingTasks: new Set(trials.filter((t) => t.status === 'base_missing').map((t) => t.task_id)).size,
    accuracy: pass + fail ? pass / (pass + fail) : null,
    passK: stats.passHatK(attempts, k),
    costUsd: cost,
    // Per task counts all k of a task's attempts; per attempt is the unit a
    // success is counted in, so the two read side by side: a success costs
    // at least an attempt, failed attempts included.
    costPerTask: tasks.size ? cost / tasks.size : null,
    costPerAttempt: attempted ? cost / attempted : null,
    costPerSuccess: pass ? cost / pass : null,
    p50Ms: stats.percentile(durations, 50),
    p95Ms: stats.percentile(durations, 95),
    timeoutRate: attempted ? by('timeout') / attempted : null,
    infraRate: attempted ? by('infra_fail') / attempted : null,
    inputTokens: trials.reduce((s, t) => s + (Number(t.input_tokens) || 0), 0),
    outputTokens: trials.reduce((s, t) => s + (Number(t.output_tokens) || 0), 0),
    stage,
  };
}

/** Each task's score for one model: the mean of its graded attempts. */
function taskScores(trials) {
  const out = new Map();
  for (const t of trials) {
    if (t.final !== 'pass' && t.final !== 'fail') continue;
    if (!out.has(t.task_id)) out.set(t.task_id, { app: t.appSlug, n: 0, pass: 0 });
    const s = out.get(t.task_id);
    s.n += 1;
    if (t.final === 'pass') s.pass += 1;
  }
  return new Map([...out].map(([task, s]) => [task, { app: s.app, score: s.pass / s.n }]));
}

/**
 * The tasks of a run that could not start (base_missing), and the apps they
 * are on, beside the tasks that did: the comparison rests on those. A task
 * is counted once however many of its trials could not start. Pure over
 * runTrials' rows.
 */
function couldNotStart(trials) {
  const missing = trials.filter((t) => t.status === 'base_missing');
  return {
    trials: missing.length,
    tasks: new Set(missing.map((t) => t.task_id)).size,
    apps: [...new Set(missing.map((t) => t.appSlug))].sort(),
    startedTasks: new Set(trials.filter((t) => STARTED_STATUSES.includes(t.status)).map((t) => t.task_id)).size,
  };
}

// ── Who served a run (Dec 2026) ─────────────────────────────────────────
//
// Each agent turn of a run's trials, from the turn ledger (agent_turns, by
// the trials' sessions): the model it asked for, the model OpenRouter's
// replies named (routed_model, and every one in metadata.routed_models;
// worker.js noteRoutedModel), and its hosts (routed_provider, and every one
// in metadata.routed_providers). Only the coding agent's turns are in the
// ledger: a reviewer's or a plan's helper calls are not. Quantization is not
// recorded: OpenRouter's replies do not name it, and a host's name does not
// say which of its endpoints served (agent-turn.js routedProvidersOf).
// And what OpenRouter's replies said they billed for a turn
// (metadata.billed_cost_usd, agent-turn.js billedCostOf), beside the ledger's
// estimate for the same turn (estimated_cost_usd, at the requested model's
// catalog price), which stays the figure every cost and the cap are read from.
const SERVING_SQL = `SELECT tr.id AS trial_id, t.requested_model, t.routed_model, t.routed_provider,
            CASE WHEN jsonb_typeof(t.metadata->'routed_providers') = 'array' THEN t.metadata->'routed_providers' END AS routed_providers,
            CASE WHEN jsonb_typeof(t.metadata->'routed_models') = 'array' THEN t.metadata->'routed_models' END AS routed_models,
            CASE WHEN jsonb_typeof(t.metadata->'billed_cost_usd') = 'number' THEN (t.metadata->>'billed_cost_usd')::float8 END AS billed_cost_usd,
            t.estimated_cost_usd::float8 AS estimated_cost_usd
       FROM bench_trials tr
       JOIN agent_turns t ON t.session_id = ANY(array_append(tr.session_ids, tr.session_id))
      WHERE tr.run_id = $1`;
const SERVING_PROVIDER_RE = /^[a-zA-Z0-9 ._:/()-]{1,80}$/;
const SERVING_MODEL_RE = /^[\w./:@+-]{1,160}$/;
const SERVING_HOSTS_MAX = 12;
const SERVING_MODELS_MAX = 8;
const SERVING_NOTE = 'Hosts and routed models are what OpenRouter\'s replies named for the coding agent\'s turns, '
  + 'counted per turn (a turn can use several); a reviewer\'s or a plan\'s helper calls are not counted. '
  + 'Quantization is not recorded: the replies do not name it. '
  + 'billed is what OpenRouter\'s replies said they billed for the turns that said, beside the estimate for those same turns.';
// What every dollar figure of a run is (lane.recordTrial): the agent turns'
// tokens at the requested model's catalog price, from the turn's pricing
// snapshot (agent-turn.js estimateRequestedModelCost), and a reviewer's or a
// plan's helper calls at OpenRouter's own figure where it gave one
// (openrouter-mayor.js estimateCostCents). Not what the serving host billed.
const COST_BASIS = 'Dollars are estimates: an agent turn\'s tokens at the requested model\'s catalog price, '
  + 'not what the host that served it billed; a reviewer\'s or a plan\'s helper calls count OpenRouter\'s own figure where it gave one. '
  + 'The spend and the cap are read from these estimates.';

/** Every turn of a run's trials, grouped by trial id; null when the ledger could not be read. Never throws. */
async function servingTurns(pool, runId) {
  try {
    const res = await pool.query(SERVING_SQL, [Number(runId)]);
    const byTrial = new Map();
    for (const row of (Array.isArray(res?.rows) ? res.rows : [])) {
      if (!byTrial.has(row.trial_id)) byTrial.set(row.trial_id, []);
      byTrial.get(row.trial_id).push(row);
    }
    return byTrial;
  } catch (err) {
    log.warn('bench', 'Could not read who served a run\'s turns', { runId, err: err.message });
    return null;
  }
}

// ── What each part of a trial cost and took (Dec 2026) ──────────────────
//
// A build trial is two turns on what may be two models: the spec (the plan)
// and the build. Its total said nothing of which one the money and the time
// went on, and on the live bot the plan is most of both. Each trial already
// keeps its parts (runner.buildStage's `parsed.costParts`, stage-costs.js:
// spec, build, and a review's reviewer calls and fixes, each with its model,
// tokens and turn ids); this adds them up per stage and arm.
//
// In a run that shares its plans (runner.sharedLaterBuild) only the trial
// that wrote a plan paid for it. A trial that built from another trial's
// plan counts that plan's cost and time under its own spec part too
// (`shared`), so every arm reads as what one build of it costs, plan
// included, whichever trial happened to write the plan.
//
// A trial built from its task's RECORDED plan (runner.recordedPlanFor) paid
// for none either: that plan's turns are on the live build's session, which
// the trial names (`parsed.recordedPlan.sessionId`). Their times are read
// from there, so the plan's part and the arm's time with its plan (withPlan
// p50Ms/p95Ms) count the planning the run itself did not do.
const PART_NAMES = Object.freeze(['triage', 'spec', 'build', 'review_reviewer', 'review_fixes', 'other']);
const PART_TIMES_SQL = `SELECT t.logical_turn_id::text AS id,
            EXTRACT(EPOCH FROM (MAX(t.completed_at) - MIN(t.started_at))) * 1000 AS ms
       FROM bench_trials tr
       JOIN agent_turns t ON t.session_id = ANY(array_append(array_append(tr.session_ids, tr.session_id),
              CASE WHEN tr.parsed->'recordedPlan'->>'sessionId' ~ '^[0-9]{1,9}$'
                   THEN (tr.parsed->'recordedPlan'->>'sessionId')::int END))
      WHERE tr.run_id = $1 AND t.logical_turn_id IS NOT NULL AND t.completed_at IS NOT NULL
      GROUP BY t.logical_turn_id`;

/** How long each logical turn of a run's trials took, by its ledger id (lower-case); an empty map when it could not be read. Never throws. */
async function partTimes(pool, runId) {
  try {
    const res = await pool.query(PART_TIMES_SQL, [Number(runId)]);
    return new Map((Array.isArray(res?.rows) ? res.rows : [])
      .filter((r) => r.id && Number.isFinite(Number(r.ms)) && Number(r.ms) >= 0)
      .map((r) => [String(r.id).toLowerCase(), Number(r.ms)]));
  } catch (err) {
    log.warn('bench', 'Could not read how long a run\'s turns took', { runId, err: err.message });
    return new Map();
  }
}

/**
 * The plan turns of each recorded plan a run's trials built from whose
 * record names no turns (a trial from before recordedPlanCost kept them):
 * the spec part's turn ids on the live build's session, as
 * stage-costs.js ledgerParts reads them, by that session's id. An empty
 * map when there are none or they could not be read. Never throws.
 */
async function recordedPlanTurns(pool, trials) {
  const sessions = new Set();
  for (const t of trials || []) {
    const kept = t.recorded_plan;
    if (!kept || kept.used !== true || !kept.cost || Array.isArray(kept.cost.turnIds)) continue;
    const id = Number(kept.sessionId);
    if (Number.isInteger(id) && id > 0) sessions.add(id);
  }
  const out = new Map();
  if (!sessions.size) return out;
  const stageCosts = require('../stage-costs');
  for (const id of sessions) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const spec = (await stageCosts.ledgerParts(pool, id)).parts.spec;
      if (Array.isArray(spec?.turnIds) && spec.turnIds.length) out.set(String(id), spec.turnIds);
    } catch (err) {
      log.warn('bench', 'Could not read a recorded plan\'s turns', { sessionId: id, err: err.message });
    }
  }
  return out;
}

/**
 * The parts of one cell's trials, added up: per part { trials, usd, avgUsd,
 * avgMs (over the trials whose turns' times are known, else null),
 * inputTokens, outputTokens, models, shared (the trials whose part is
 * another trial's plan) }, and `withPlan`: { trials, usd, avgUsd }, each
 * trial's own cost plus the plan it built from but did not pay for: another
 * trial's, or the plan its task's recorded build built from, at what that
 * build paid for it (runner.js recordedPlanFor). With any trial built from
 * a recorded plan, `recordedPlans` too: { trials, priced }, how many were,
 * and how many of those plans have a cost on record (the rest were approved
 * or posted before their build, so `withPlan` counts nothing for them).
 * Null when no trial of the cell kept its parts (a triage, a run from
 * before they were kept). `withPlan` also carries, where any trial's time
 * is known, `p50Ms` and `p95Ms`: how long a trial took from start to
 * finish with the plan it built from but did not write added (its turns'
 * time), over the `timed` trials whose plan time is known or that wrote
 * their own. `byId` is every trial of the run by id, for the maker of a
 * shared plan; `turnMs` is partTimes' map; `recordedTurns` is
 * recordedPlanTurns' map, for a recorded plan whose record names no
 * turns. Pure.
 */
function stageParts(trials, byId = new Map(), turnMs = new Map(), recordedTurns = new Map()) {
  const parts = {};
  // How long a part's turns took, or null when none of its turns' times is known.
  const msOf = (part) => {
    const times = (Array.isArray(part?.turnIds) ? part.turnIds : []).map((id) => turnMs.get(String(id).toLowerCase())).filter((ms) => Number.isFinite(ms));
    return times.length ? times.reduce((a, b) => a + b, 0) : null;
  };
  const add = (name, part, { shared = false } = {}) => {
    const cost = Number(part?.usd);
    if (!PART_NAMES.includes(name) || !Number.isFinite(cost)) return 0;
    const p = parts[name] || (parts[name] = { trials: 0, usd: 0, ms: 0, timed: 0, inputTokens: 0, outputTokens: 0, models: new Set(), shared: 0 });
    p.trials += 1;
    p.usd += cost;
    if (shared) p.shared += 1;
    p.inputTokens += Number(part.inputTokens) || 0;
    p.outputTokens += Number(part.outputTokens) || 0;
    if (typeof part.model === 'string' && part.model) p.models.add(part.model);
    const ms = msOf(part);
    if (ms != null) { p.ms += ms; p.timed += 1; }
    return cost;
  };
  let withPlanUsd = 0;
  let withPlanTrials = 0;
  const withPlanMs = [];
  let any = false;
  const recorded = { trials: 0, priced: 0 };
  for (const t of trials) {
    const own = t.cost_parts && typeof t.cost_parts === 'object' ? t.cost_parts : null;
    let borrowed = 0;
    // The plan this trial built from but did not write: 0 when it wrote
    // its own or built from none, null when its time is not known.
    let borrowedMs = 0;
    if (own) {
      any = true;
      for (const [name, part] of Object.entries(own)) add(name, part);
    }
    // Built from a plan another trial of the run wrote: that plan's part.
    const plan = t.shared_plan;
    if (plan && plan.made === false && !(own && own.spec)) {
      borrowedMs = null;
      const maker = byId.get(Number(plan.makerTrialId));
      const spec = maker && maker.cost_parts ? maker.cost_parts.spec : null;
      if (spec) { any = true; borrowed = add('spec', spec, { shared: true }); borrowedMs = msOf(spec); }
    }
    // Built from the plan its task's recorded build built from: what that
    // build paid for it, where its ledger says.
    const kept = t.recorded_plan;
    if (kept && kept.used === true && !(own && own.spec)) {
      recorded.trials += 1;
      borrowedMs = null;
      if (kept.cost && Number.isFinite(Number(kept.cost.usd))) {
        any = true;
        recorded.priced += 1;
        const turnIds = Array.isArray(kept.cost.turnIds) ? kept.cost.turnIds : recordedTurns.get(String(kept.sessionId));
        const recordedSpec = turnIds ? { ...kept.cost, turnIds } : kept.cost;
        borrowed = add('spec', recordedSpec);
        borrowedMs = msOf(recordedSpec);
      }
    }
    if (Number.isFinite(t.cost_usd)) { withPlanUsd += t.cost_usd + borrowed; withPlanTrials += 1; }
    const ran = ['ok', 'model_fail', 'timeout'].includes(t.status) && t.duration_ms != null && Number.isFinite(Number(t.duration_ms));
    if (ran && borrowedMs != null) withPlanMs.push(Number(t.duration_ms) + borrowedMs);
  }
  if (!any) return null;
  const round = (n) => Math.round(n * 1e6) / 1e6;
  const out = {};
  for (const name of PART_NAMES) {
    const p = parts[name];
    if (!p) continue;
    out[name] = {
      trials: p.trials, usd: round(p.usd), avgUsd: round(p.usd / p.trials),
      avgMs: p.timed ? Math.round(p.ms / p.timed) : null,
      inputTokens: p.inputTokens, outputTokens: p.outputTokens,
      models: [...p.models].sort(), shared: p.shared,
    };
  }
  return {
    parts: out,
    withPlan: withPlanTrials ? {
      trials: withPlanTrials, usd: round(withPlanUsd), avgUsd: round(withPlanUsd / withPlanTrials),
      ...(withPlanMs.length ? {
        timed: withPlanMs.length,
        p50Ms: Math.round(stats.percentile(withPlanMs, 50)),
        p95Ms: Math.round(stats.percentile(withPlanMs, 95)),
      } : {}),
    } : null,
    ...(recorded.trials ? { recordedPlans: recorded } : {}),
  };
}

/**
 * The model a turn asked for and one a reply named, compared without a
 * `:variant` (`:nitro`, `:free`) and without the date OpenRouter's canonical
 * id ends in: a reply to `vendor/model` may name `vendor/model-20261001`,
 * and a reply to a dated snapshot asked for by month and day
 * (`vendor/model-1017`) may name it with the year (`vendor/model-20261017`).
 * Both are the model that was asked for. Any other difference, a renamed id
 * of the same weights included, counts as a different model: the ids are
 * shown beside the flag for that reason. Pure.
 */
function modelStem(id) {
  return String(id).toLowerCase().replace(/:[\w.-]+$/, '').replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
}
// A model id without its variant, and with a trailing full date
// (`-20261017`, `-2026-10-17`) cut down to its month and day (`-1017`).
function modelSnapshot(id) {
  return String(id).toLowerCase().replace(/:[\w.-]+$/, '')
    .replace(/-\d{4}-?(\d{2})-?(\d{2})$/, '-$1$2');
}
function sameModel(requested, routed) {
  return modelStem(requested) === modelStem(routed) || modelSnapshot(requested) === modelSnapshot(routed);
}

function namesOf(list, one, re) {
  const out = [];
  for (const v of (Array.isArray(list) && list.length ? list : [one])) {
    if (typeof v === 'string' && re.test(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

function countedList(counts, max, key) {
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max)
    .map(([name, turns]) => ({ [key]: name, turns }));
}

/**
 * Who served one cell's turns (servingTurns' rows for its trials): the
 * hosts and the routed model ids, each with how many turns named it, the
 * turns that named none, and `routedDiffers`: true when a turn's reply named
 * a model other than the one it asked for (sameModel), false when every turn
 * that named one named its own, null when none named one. Null when the
 * ledger could not be read. Pure.
 */
function servingOf(turns) {
  if (!Array.isArray(turns)) return null;
  const hosts = new Map();
  const models = new Map();
  let hostUnknown = 0;
  let modelUnknown = 0;
  let compared = 0;
  let differing = 0;
  const billed = { usd: 0, turns: 0, estimateUsd: 0, estimatedTurns: 0 };
  for (const t of turns) {
    const paid = Number(t.billed_cost_usd);
    if (t.billed_cost_usd != null && Number.isFinite(paid) && paid >= 0) {
      billed.usd += paid;
      billed.turns += 1;
      const est = Number(t.estimated_cost_usd);
      if (t.estimated_cost_usd != null && Number.isFinite(est)) {
        billed.estimateUsd += est;
        billed.estimatedTurns += 1;
      }
    }
    const hs = namesOf(t.routed_providers, t.routed_provider, SERVING_PROVIDER_RE);
    if (!hs.length) hostUnknown += 1;
    for (const h of hs) hosts.set(h, (hosts.get(h) || 0) + 1);
    const ms = namesOf(t.routed_models, t.routed_model, SERVING_MODEL_RE);
    if (!ms.length) modelUnknown += 1;
    for (const m of ms) models.set(m, (models.get(m) || 0) + 1);
    const asked = typeof t.requested_model === 'string' && SERVING_MODEL_RE.test(t.requested_model) ? t.requested_model : null;
    if (asked && ms.length) {
      compared += 1;
      if (ms.some((m) => !sameModel(asked, m))) differing += 1;
    }
  }
  return {
    turns: turns.length,
    hosts: countedList(hosts, SERVING_HOSTS_MAX, 'name'),
    hostUnknownTurns: hostUnknown,
    routedModels: countedList(models, SERVING_MODELS_MAX, 'id'),
    routedModelUnknownTurns: modelUnknown,
    routedDiffers: compared ? differing > 0 : null,
    routedDiffersTurns: differing,
    // What OpenRouter's replies said they billed, on the turns that said,
    // and the ledger's estimate for those same turns (null when one had
    // none); null when no turn said.
    billed: billed.turns ? {
      usd: Math.round(billed.usd * 1e6) / 1e6,
      turns: billed.turns,
      estimateUsd: billed.estimatedTurns === billed.turns ? Math.round(billed.estimateUsd * 1e6) / 1e6 : null,
    } : null,
  };
}

/**
 * The whole report for a run: rows per stage and model, each model's
 * paired difference against the baseline per stage, slices by a tag, and
 * the cost-vs-quality points with their Pareto frontier.
 */
async function runReport(pool, runId, { slice = 'verdict', trials: loaded = null } = {}) {
  const { rows: [run] } = await pool.query(
    `SELECT r.id, r.suite_id, r.models, r.baseline_model, r.stages, r.repeats, r.status, r.created_at, r.started_at,
            r.finished_at, r.cap_usd::float8 AS cap_usd, r.spent_usd::float8 AS spent_usd, s.name AS suite_name, s.version AS suite_version,
            s.frozen_at AS suite_frozen_at
       FROM bench_runs r JOIN bench_suites s ON s.id = r.suite_id WHERE r.id = $1`,
    [Number(runId)],
  );
  if (!run) return null;
  const trials = loaded || await runTrials(pool, runId);
  const served = await servingTurns(pool, runId);
  const turnMs = await partTimes(pool, runId);
  const recordedTurns = await recordedPlanTurns(pool, trials);
  const byId = new Map(trials.map((t) => [Number(t.id), t]));
  const rows = [];
  const paired = [];
  const points = [];
  for (const stage of run.stages) {
    const ofStage = trials.filter((t) => t.stage === stage);
    // pass^k counts the attempts a stage was actually given: a launch can
    // repeat triage and run the other stages once (lane.attemptsFor).
    const given = Math.max(1, ...ofStage.map((t) => Number(t.attempt) || 1));
    const k = REPEATED_STAGES.includes(stage) ? Math.min(run.repeats, given) : 1;
    if (!ofStage.length) continue;
    const armOf = (t) => t.arm || t.model;
    const arms = armsOf(run.models, ofStage);
    for (const arm of arms) {
      const mine = ofStage.filter((t) => armOf(t) === arm);
      if (!mine.length) continue;
      const reference = !!mine[0].reference_label;
      const row = {
        stage, model: arm, baseline: arm === run.baseline_model, ...summarize(mine, { stage, k }),
        ...(stage === 'first_version' || stage === 'capture' ? { taste: tasteAggregates(mine) } : {}),
        serving: served ? servingOf(mine.flatMap((t) => served.get(t.id) || [])) : null,
        // What its spec, its build and its review each cost and took.
        stageParts: stageParts(mine, byId, turnMs, recordedTurns),
        ...(reference ? { reference: true } : {}),
        ...(mine[0].context_pack_id ? { packId: Number(mine[0].context_pack_id) } : {}),
      };
      rows.push(row);
      // A reference build is the target, never a candidate: it is shown
      // beside the arms and kept out of the comparisons.
      if (reference) continue;
      points.push({ key: `${stage}|${arm}`, stage, model: arm, cost: row.costPerAttempt, accuracy: row.accuracy });
      // Each arm against its own model without a pack when it has one (what
      // the pack changed), else against the run's baseline.
      const own = mine[0].context_pack_id && arms.includes(mine[0].model) ? mine[0].model : run.baseline_model;
      if (arm === own) continue;
      const base = taskScores(ofStage.filter((t) => armOf(t) === own));
      if (!base.size && own !== run.baseline_model) continue;
      const scores = taskScores(mine);
      const pairs = [...scores].filter(([task]) => base.has(task))
        .map(([task, s]) => ({ task, app: s.app, a: s.score, b: base.get(task).score }));
      paired.push({ stage, model: arm, baselineModel: own, ...stats.pairedDiff(pairs, { seed: 3654 + Number(runId) }) });
    }
  }
  const frontier = new Set();
  for (const stage of run.stages) {
    for (const key of stats.paretoFrontier(points.filter((p) => p.stage === stage))) frontier.add(key);
  }
  const key = SLICE_KEYS.includes(slice) ? slice : 'verdict';
  const slices = sliceGroups(trials, key);
  return {
    run: {
      id: run.id, suiteId: run.suite_id, suiteName: run.suite_name, suiteVersion: run.suite_version,
      suiteFrozen: !!run.suite_frozen_at, models: run.models, baseline: run.baseline_model, stages: run.stages,
      repeats: run.repeats, capUsd: run.cap_usd, spentUsd: run.spent_usd, status: run.status,
      createdAt: run.created_at, startedAt: run.started_at, finishedAt: run.finished_at,
    },
    couldNotStart: couldNotStart(trials),
    costBasis: COST_BASIS,
    servingNote: SERVING_NOTE,
    rows,
    paired,
    slice: { key, keys: SLICE_KEYS, groups: slices },
    pareto: points.map((p) => ({ ...p, frontier: frontier.has(p.key) })),
    tasteTrials: tasteTrials(trials),
  };
}

// ── The connector's view of a run (get_bench_run) ─────────────────────────
//
// The same report, with nothing in it that names one trial. A session that
// grades blind items (services/bench/grading.js) can also read a run, so
// what it reads is counted per stage and model and never per trial: no trial
// or task id, no item token, no issue number, no branch, no app. The slices
// leave out app_slug for the same reason, and a failure reason is the
// trial's error with its numbers, branch names and SHAs taken out, so that
// reasons group and none of them points back at one trial.

const CONNECTOR_SLICE_KEYS = Object.freeze(SLICE_KEYS.filter((k) => k !== 'app_slug'));
const FAILURE_STATUSES = Object.freeze(['model_fail', 'infra_fail', 'base_missing', 'timeout', 'not_applicable', 'skipped_cap', 'cancelled']);
// A trial that could not start says which app in its error (runner.js
// baseMissingReason): the connector is told this instead, the same for each.
const BASE_MISSING_REASON = "Could not start: the commit the task is pinned to is not in its app's repository on Homeroom's git host";
const MAX_REASON_CHARS = 200;
const MAX_REASONS_PER_CELL = 10;
const SAFE_TAG_RE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * A trial's error as a reason that can be grouped and shown: whitespace
 * collapsed, `bench/` branch names, SHAs and every run of digits replaced,
 * cut to 200 characters. Pure.
 */
function reasonText(error) {
  const text = String(error == null ? '' : error)
    .replace(/\s+/g, ' ')
    .replace(/\bbench\/[^\s'"`,;)]+/g, 'bench/…')
    .replace(/\b[0-9a-f]{7,40}\b/gi, (m) => (/\d/.test(m) ? '<sha>' : m))
    .replace(/\d+/g, 'N')
    .trim();
  if (!text) return '(no reason recorded)';
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

/** Trial counts by status, and failure reasons grouped by (status, reason). Pure. */
function statusAndReasons(trials) {
  const statuses = {};
  const reasons = new Map();
  for (const t of trials) {
    statuses[t.status] = (statuses[t.status] || 0) + 1;
    if (!FAILURE_STATUSES.includes(t.status)) continue;
    const reason = t.status === 'base_missing' ? BASE_MISSING_REASON : reasonText(t.error);
    const key = `${t.status}\u0000${reason}`;
    if (!reasons.has(key)) reasons.set(key, { status: t.status, reason, count: 0 });
    reasons.get(key).count += 1;
  }
  const all = [...reasons.values()].sort((a, b) => b.count - a.count || a.status.localeCompare(b.status) || a.reason.localeCompare(b.reason));
  return { statuses, failureReasons: all.slice(0, MAX_REASONS_PER_CELL), moreReasons: Math.max(0, all.length - MAX_REASONS_PER_CELL) };
}

/**
 * A slice's groups with any value that is not a plain tag folded into
 * '(other)': a tag is written by whoever labelled the task. Pure.
 */
function safeGroups(groups) {
  const out = new Map();
  for (const g of groups) {
    const value = SAFE_TAG_RE.test(g.value) ? g.value : '(other)';
    const id = `${g.stage}|${g.model}|${value}`;
    if (!out.has(id)) out.set(id, { stage: g.stage, model: g.model, value, pass: 0, fail: 0 });
    out.get(id).pass += g.pass;
    out.get(id).fail += g.fail;
  }
  return [...out.values()].map((g) => ({ ...g, n: g.pass + g.fail, accuracy: g.pass + g.fail ? g.pass / (g.pass + g.fail) : null }));
}

/**
 * What the connector says of a run's tasks that could not start: counts
 * only (no app is named), and the sentence that says what the comparison
 * rests on; a null note when every task started. Pure over couldNotStart's.
 */
function couldNotStartNote(c) {
  if (!c || !c.tasks) return null;
  const tasks = c.tasks === 1 ? '1 task' : `${c.tasks} tasks`;
  const apps = c.apps === 1 ? '1 app' : `${c.apps} apps`;
  return `${tasks} on ${apps} could not start (${c.trials === 1 ? '1 trial' : `${c.trials} trials`}): `
    + "the commit each is pinned to is not in its app's repository on Homeroom's git host. "
    + `They are no attempts: accuracy, pass^k, the paired differences and cost per attempt rest on the ${c.startedTasks} tasks that started.`;
}

/**
 * A run's results as aggregates only: per stage and model, trial counts by
 * status, the graded pass/fail and accuracy, cost, and failure reasons; the
 * paired difference against the baseline with its interval; one slice; the
 * judge's agreement with people. Every field is copied by name, so a field
 * added to the report later does not reach the connector by accident.
 * Null when there is no such run.
 */
async function runAggregates(pool, runId, { slice = 'verdict', agreement = null } = {}) {
  const trials = await runTrials(pool, runId);
  const key = CONNECTOR_SLICE_KEYS.includes(slice) ? slice : 'verdict';
  const report = await runReport(pool, runId, { slice: key, trials });
  if (!report) return null;
  const frontier = new Set(report.pareto.filter((p) => p.frontier).map((p) => p.key));
  const cells = report.rows.map((r) => {
    const mine = trials.filter((t) => t.stage === r.stage && (t.arm || t.model) === r.model);
    return {
      stage: r.stage,
      model: r.model,
      baseline: r.baseline,
      trials: r.trials,
      ...statusAndReasons(mine),
      graded: r.graded,
      pass: r.pass,
      fail: r.fail,
      pendingJudge: r.pending,
      unlabelled: r.unlabelled,
      accuracy: r.accuracy,
      passK: { k: r.passK.k, tasks: r.passK.tasks, passAll: r.passK.passAll, value: r.passK.value },
      costUsd: r.costUsd,
      costPerAttempt: r.costPerAttempt,
      costPerSuccess: r.costPerSuccess,
      timeoutRate: r.timeoutRate,
      infraRate: r.infraRate,
      couldNotStart: { trials: r.baseMissing, tasks: r.baseMissingTasks },
      // Who served the cell's turns (servingOf): hosts and model ids are
      // OpenRouter's names, never a trial's.
      serving: r.serving ? {
        turns: r.serving.turns,
        hosts: r.serving.hosts.map((h) => ({ name: h.name, turns: h.turns })),
        hostUnknownTurns: r.serving.hostUnknownTurns,
        routedModels: r.serving.routedModels.map((m) => ({ id: m.id, turns: m.turns })),
        routedModelUnknownTurns: r.serving.routedModelUnknownTurns,
        routedDiffers: r.serving.routedDiffers,
        routedDiffersTurns: r.serving.routedDiffersTurns,
        billed: r.serving.billed
          ? { usd: r.serving.billed.usd, turns: r.serving.billed.turns, estimateUsd: r.serving.billed.estimateUsd } : null,
      } : null,
      p50Ms: r.p50Ms,
      p95Ms: r.p95Ms,
      // Each part of the cell's trials (stageParts): sums and averages per
      // stage and arm, with model ids and no trial's.
      stageParts: r.stageParts || null,
      paretoFrontier: frontier.has(`${r.stage}|${r.model}`),
      ...(r.taste ? { taste: r.taste } : {}),
    };
  });
  const run = report.run;
  const overall = statusAndReasons(trials);
  const notStarted = {
    trials: report.couldNotStart.trials, tasks: report.couldNotStart.tasks,
    apps: report.couldNotStart.apps.length, startedTasks: report.couldNotStart.startedTasks,
  };
  return {
    run: {
      id: run.id, suiteId: run.suiteId, suiteName: run.suiteName, suiteVersion: run.suiteVersion, suiteFrozen: run.suiteFrozen,
      status: run.status, models: run.models, baseline: run.baseline, stages: run.stages, repeats: run.repeats,
      capUsd: run.capUsd, spentUsd: run.spentUsd, createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
    },
    trials: trials.length,
    statuses: overall.statuses,
    couldNotStart: { ...notStarted, note: couldNotStartNote(notStarted) },
    costBasis: report.costBasis,
    servingNote: report.servingNote,
    pendingJudge: cells.reduce((s, c) => s + c.pendingJudge, 0),
    cells,
    paired: report.paired.map((p) => ({
      stage: p.stage, model: p.model, baselineModel: p.baselineModel, n: p.n, apps: p.apps, diff: p.diff, low: p.low, high: p.high,
      // What the interval resampled, and why (stats.pairedDiff).
      method: p.method, methodWhy: p.methodWhy,
    })),
    slice: {
      key: report.slice.key,
      keys: CONNECTOR_SLICE_KEYS,
      groups: safeGroups(report.slice.groups),
    },
    agreement: agreement ? {
      n: agreement.n, agreement: agreement.agreement, tpr: agreement.tpr, tnr: agreement.tnr,
      positives: agreement.positives, negatives: agreement.negatives,
    } : null,
  };
}

const CSV_COLUMNS = Object.freeze([
  'trial_id', 'run_id', 'task_id', 'stage', 'app_slug', 'issue_number', 'model', 'attempt', 'status', 'final_verdict',
  'deterministic_pass', 'opus_verdict', 'human_verdict', 'cost_usd', 'input_tokens', 'output_tokens', 'duration_ms',
  'build_branch', 'build_sha', 'build_commits', 'tag_verdict', 'tag_repo_size', 'tag_request_type', 'tag_difficulty',
  'answer_source', 'error', 'created_at', 'finished_at',
]);

/** A run's trials as CSV rows, in CSV_COLUMNS order. */
async function csvRows(pool, runId) {
  const trials = await runTrials(pool, runId);
  return trials.map((t) => {
    const flat = {
      trial_id: t.id, run_id: Number(runId), task_id: t.task_id, stage: t.stage, app_slug: t.appSlug,
      issue_number: t.issue_number, model: t.model, attempt: t.attempt, status: t.status, final_verdict: t.final,
      deterministic_pass: t.deterministic ? t.deterministic.pass : null, opus_verdict: t.opus, human_verdict: t.human,
      cost_usd: t.cost_usd, input_tokens: t.input_tokens, output_tokens: t.output_tokens, duration_ms: t.duration_ms,
      build_branch: t.build_branch, build_sha: t.build_sha, build_commits: t.build_commits,
      tag_verdict: t.tags.verdict, tag_repo_size: t.tags.repo_size, tag_request_type: t.tags.request_type,
      tag_difficulty: t.tags.difficulty, answer_source: t.answerSource, error: t.error, created_at: t.created_at, finished_at: t.finished_at,
    };
    return CSV_COLUMNS.map((c) => {
      const v = flat[c];
      if (v == null) return '';
      if (v instanceof Date) return v.toISOString();
      return v;
    });
  });
}

module.exports = {
  SLICE_KEYS,
  CONNECTOR_SLICE_KEYS,
  FAILURE_STATUSES,
  STARTED_STATUSES,
  BASE_MISSING_REASON,
  CSV_COLUMNS,
  runTrials,
  armKey,
  armsOf,
  summarize,
  couldNotStart,
  couldNotStartNote,
  SERVING_NOTE,
  COST_BASIS,
  servingOf,
  PART_NAMES,
  partTimes,
  recordedPlanTurns,
  stageParts,
  sameModel,
  answerSource,
  sliceGroups,
  tasteAggregates,
  tasteTrials,
  taskScores,
  runReport,
  reasonText,
  statusAndReasons,
  runAggregates,
  csvRows,
};
