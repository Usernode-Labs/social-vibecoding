'use strict';

// The model's path, remembered (#7795). When the shots agent reaches a
// declared change and Homeroom accepts its after screen, the shots bridge
// sends the structured actions its browser took to get there (the page it
// opened, then each click by role and name, each fill, each key; recorded
// by worker/shots-browser-observer.js). They are kept on the run's row
// (shot_runs.replay_plan, a column the shots table always had and never
// filled) as that change's plan for that screen, keyed by the change's whole
// declaration: the next run of the SAME proposal hands them to the first
// pass (worker/shots-replay.js, context.learnedPlans), which replays them
// with no model. A declaration that changed in any way is a new key, and the
// model finds its way again.
//
// replay_plan: { version: 1, stories: { <change id>: { key, screens: {
//   <screen name>: { path, actions } } } } }

const crypto = require('node:crypto');
const planContract = require('./visible-changes');

const VERSION = 1;
const MAX_ACTIONS = 20;
const KEY_RE = /^[0-9a-f]{64}$/;
const SCREEN_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
const ROLE_RE = /^[a-z]{2,32}$/;

// The key a change's plan is kept under: its whole declaration.
function storyKey(story) {
  return crypto.createHash('sha256').update(planContract.canonicalJson(story || null)).digest('hex');
}

function singleLine(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

// One action the model's browser took, in the fixed shapes the first pass
// reads: a click or a fill by role and name, or a key. Null when it is not.
function learnedAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1) return null;
  const [kind] = keys;
  const value = raw[kind];
  if (kind === 'press') {
    const parsed = planContract.shotAction({ press: value });
    return parsed.value || null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!ROLE_RE.test(String(value.role || '')) || !singleLine(value.name, 256)) return null;
  if (kind === 'click') {
    return Object.keys(value).length === 2 ? { click: { role: value.role, name: value.name } } : null;
  }
  if (kind === 'fill') {
    if (Object.keys(value).length !== 3 || typeof value.text !== 'string' || value.text.length > 500) return null;
    if (planContract.credentialLike(value.text)) return null;
    return { fill: { role: value.role, name: value.name, text: value.text } };
  }
  return null;
}

// A screen's plan as the bridge sent it: a same-origin path and at most
// MAX_ACTIONS actions. Null when any part is not one the pass can replay.
function normalizePlan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!planContract.validRelativePath(raw.path) || planContract.credentialLike(raw.path)) return null;
  const list = raw.actions == null ? [] : raw.actions;
  if (!Array.isArray(list) || list.length > MAX_ACTIONS) return null;
  const actions = list.map(learnedAction);
  if (!actions.every(Boolean)) return null;
  return { path: raw.path, actions };
}

/**
 * Keep one screen's plan for a declared change on run `runId`. Returns
 * whether it was kept.
 */
async function record(db, { runId, sessionId, story, screen, plan }) {
  const normal = normalizePlan(plan);
  if (!normal || !story?.id || !SCREEN_RE.test(String(screen || ''))) return false;
  if (!(story.viewports || []).some((viewport) => viewport?.name === screen)) return false;
  const key = storyKey(story);
  const { rowCount } = await db.query(
    `UPDATE shot_runs
        SET replay_plan = jsonb_set(
              jsonb_build_object('version', 1, 'stories', COALESCE(replay_plan->'stories', '{}'::jsonb)),
              ARRAY['stories', $2::text],
              CASE WHEN replay_plan->'stories'->$2::text->>'key' = $3::text
                   THEN jsonb_set(replay_plan->'stories'->$2::text, ARRAY['screens', $4::text], $5::jsonb)
                   ELSE jsonb_build_object('key', $3::text, 'screens', jsonb_build_object($4::text, $5::jsonb)) END),
            updated_at = NOW()
      WHERE id = $1 AND session_id = $6`,
    [runId, story.id, key, screen, JSON.stringify(normal), Number(sessionId)]);
  return rowCount > 0;
}

// The plans of `intent`'s changes from what earlier runs of this proposal
// kept: for each change, the newest whose key is its declaration's and that
// has a plan for every screen it declares.
function plansFor(intent, rows) {
  const out = {};
  for (const story of intent?.stories || []) {
    const key = storyKey(story);
    const names = (story.viewports || []).map((viewport) => viewport.name);
    for (const row of rows) {
      const kept = row?.replay_plan?.stories?.[story.id];
      if (!kept || kept.key !== key || !KEY_RE.test(String(kept.key))) continue;
      const screens = {};
      for (const name of names) {
        const plan = normalizePlan(kept.screens?.[name]);
        if (plan) screens[name] = plan;
      }
      if (names.length && names.every((name) => screens[name])) {
        out[story.id] = { key, screens };
        break;
      }
    }
  }
  return out;
}

/**
 * The plans this run's first pass may replay, read from the proposal's
 * earlier runs and carried onto this run's row, so they last as long as the
 * declaration does. Never fails a run: plans that cannot be read are none.
 */
async function forRun(pool, { runId, sessionId, intent }) {
  try {
    const { rows } = await pool.query(
      `SELECT replay_plan FROM shot_runs
        WHERE session_id = $1 AND id <> $2 AND replay_plan IS NOT NULL
        ORDER BY created_at DESC LIMIT 10`,
      [Number(sessionId), runId]);
    const plans = plansFor(intent, rows);
    if (!Object.keys(plans).length) return {};
    await pool.query(
      `UPDATE shot_runs SET replay_plan = $2::jsonb WHERE id = $1 AND replay_plan IS NULL`,
      [runId, JSON.stringify({ version: VERSION, stories: plans })]);
    return Object.fromEntries(Object.entries(plans).map(([id, plan]) => [id, { screens: plan.screens }]));
  } catch {
    return {};
  }
}

module.exports = { VERSION, MAX_ACTIONS, storyKey, learnedAction, normalizePlan, record, plansFor, forRun };
