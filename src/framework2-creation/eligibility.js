'use strict';

const VARIANT = 'v2-access-a3';

// The old label remains readable by older workers during deployment. A null
// version is never upgraded by a retry or by a later change to the pilot grant.
// Keep the static SQL predicates in journey, preview and Vite reads in
// sync with version(). COALESCE falls back only for unversioned records.
const VERSION = 2;
function version(row) {
  if (row?.creation_contract_version != null) return row.creation_contract_version === VERSION ? VERSION : null;
  return row?.creation_variant === VARIANT ? 1 : null;
}

function reactTables(app) {
  return Number(app?.framework) === 2 && app.tables_starter === 'react-vite';
}

// The create route checks the Admin grant under lock before inserting this
// project. Persist its selection once, including on the post-commit fallback.
// Retries resolve the stored variant without consulting the current grant.
function assignment(app) {
  return reactTables(app) ? VARIANT : null;
}

// A template revision, never a rollout setting. Earlier projects must
// keep their original files and guidance even after a setup retry.
const RECOVERY_GUIDE = 2;

function usesReactGuide(row) {
  return [1, RECOVERY_GUIDE].includes(row?.guidance_version) && version(row) === VERSION && reactTables(row);
}

async function usesRecoveryStarter(pool, app) {
  if (!reactTables(app) || app.self_hosted) return false;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM homeroom_bot_first_versions f JOIN apps a ON a.id = f.app_id
      WHERE f.app_id = $1 AND f.user_id = a.created_by AND f.bot_builds
        AND f.creation_contract_version = $2 AND f.guidance_version = $3
        AND a.framework = 2 AND a.tables_starter = 'react-vite' AND NOT a.self_hosted`,
    [app.id, VERSION, RECOVERY_GUIDE]);
  return rowCount === 1;
}

async function resolve(pool, app, issueNumber = null) {
  if (!reactTables(app)) return null;
  return resolveStored(pool, app.id, issueNumber);
}

// Design threads can supply a minimal app projection. Resolve against the
// actual app, including when its first design precedes the issue link.
async function resolveStored(pool, appId, issueNumber, firstDesign = false) {
  const { rows: [row] } = await pool.query(
    `SELECT f.user_id, f.issue_number, f.creation_variant, f.creation_contract_version, f.guidance_version, a.framework, a.tables_starter
       FROM homeroom_bot_first_versions f JOIN apps a ON a.id = f.app_id
      WHERE f.app_id = $1 AND f.bot_builds AND COALESCE(f.creation_contract_version = 2, f.creation_variant = $2)
        AND ($3::int IS NULL OR f.issue_number = $3 OR ($4 AND f.issue_number IS NULL))`,
    [appId, VARIANT, issueNumber, firstDesign]);
  if (!row || !reactTables(row)) return null;
  const membership = await require('../services/communities').getMembership(pool, { id: appId }, row.user_id);
  const agreed = version(row) === VERSION ? await agreedFor(pool, appId, row.issue_number) : null;
  return { variant: VARIANT, version: version(row), ...(agreed ? { agreed } : {}), ...(usesReactGuide(row) ? { reactGuide: true } : {}), audience: membership?.is_member ? membership.audience : 'invited' };
}

// The rules the first version's newest go-ahead was given for, null when its
// data is shared or nothing was agreed yet.
async function agreedFor(pool, appId, issueNumber) {
  if (issueNumber == null) return null;
  const { rows } = await pool.query(
    `SELECT plan->'access' AS access FROM homeroom_bot_runs
      WHERE app_id = $1 AND issue_number = $2 AND mode = 'live' AND plan ? 'access'
      ORDER BY id DESC LIMIT 1`, [appId, issueNumber]);
  return require('./access').agreedOf({ access: rows?.[0]?.access });
}

// A worker from the preceding release can issue this same policy without
// version fields during a rolling deployment. Never downgrade a tagged card.
function priorCard(q) {
  return !!q && !Object.hasOwn(q, 'contractVersion') && !Object.hasOwn(q, 'preset')
    && typeof q.solo === 'boolean' && q.question === require('./access').statement(q.solo)
    && Array.isArray(q.answers) && q.answers.length === 2
    && q.answers[0] === 'Change my request' && q.answers[1] === 'Use shared data';
}

// Recheck assignment at the tap. A change in membership cannot change the
// policy. Only a card exactly as the server writes one is valid.
async function current(pool, appId, issueNumber, question) {
  const context = await resolveStored(pool, appId, issueNumber);
  const access = require('./access');
  if (!context || !question) return null;
  if (context.version !== VERSION) {
    return !question.contractVersion && question.question === access.statement(question.solo) ? context.version : null;
  }
  return (question.contractVersion === VERSION && access.isCard(question)) || priorCard(question) ? VERSION : null;
}

async function currentRun(pool, runId, question) {
  const { rows: [run] } = await pool.query(
    'SELECT app_id, issue_number FROM homeroom_bot_runs WHERE id = $1', [runId]);
  return !!run && current(pool, run.app_id, run.issue_number, question);
}

// The creation versions a project made from a brief records today
// (homeroom-bot-dm.js, both first-version inserts): none for a project that
// is not React tables.
function briefVersions(app) {
  const variant = assignment(app);
  return {
    creation_variant: variant,
    creation_contract_version: variant ? VERSION : null,
    guidance_version: variant ? RECOVERY_GUIDE : null,
  };
}

// What resolveStored would answer for a React tables project its creator
// made from a brief today, with no record to read: the App bench studio's
// v2 trials (services/bench/runner.js) plan and build as that project does.
// Null for any other project.
function briefContext(app) {
  const row = { ...briefVersions(app), framework: app?.framework, tables_starter: app?.tables_starter };
  if (!reactTables(row)) return null;
  return {
    variant: VARIANT, version: version(row),
    ...(usesReactGuide(row) ? { reactGuide: true } : {}),
    audience: 'solo',
  };
}

// The build flags a resolved context gives a build (homeroom-bot-live.js
// buildAndPropose): member access for any, and for a first version of this
// contract its structured access, the rules agreed to and React guide. The live
// bot (homeroom-bot.js) and the App bench studio read them here.
function buildFlags(context, { firstVersion = false } = {}) {
  if (!context) return {};
  if (!firstVersion || context.version !== VERSION) return { memberAccess: true };
  return {
    memberAccess: true, structuredAccess: true, ...(context.agreed ? { agreed: context.agreed } : {}),
    ...(context.reactGuide ? { reactGuide: true } : {}),
  };
}

module.exports = { briefVersions, briefContext, buildFlags, VERSION, RECOVERY_GUIDE, usesRecoveryStarter, version, usesReactGuide, VARIANT, assignment, resolve, resolveStored, priorCard, current, currentRun };
