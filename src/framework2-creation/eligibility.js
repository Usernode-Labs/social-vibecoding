'use strict';

const VARIANT = 'v2-access-a3';

function reactTables(app) {
  return Number(app?.framework) === 2 && app.tables_starter === 'react-vite';
}

// Only the creation transaction reads this allowlist. The existing admin pilot
// gate and the creator's explicit selection have already been checked there.
function assignment(app, userId, ids = process.env.HOMEROOM_V2_ACCESS_USER_IDS || '') {
  return reactTables(app) && Number(userId) > 0 && ids.split(',').some(id => id.trim() === String(userId))
    ? VARIANT : null;
}

async function resolve(pool, app, issueNumber = null) {
  if (!reactTables(app)) return null;
  return resolveStored(pool, app.id, issueNumber);
}

async function resolveStored(pool, appId, issueNumber) {
  const { rows: [row] } = await pool.query(
    `SELECT f.user_id, a.framework, a.tables_starter
       FROM homeroom_bot_first_versions f JOIN apps a ON a.id = f.app_id
      WHERE f.app_id = $1 AND f.bot_builds AND f.creation_variant = $2
        AND ($3::int IS NULL OR f.issue_number = $3)`,
    [appId, VARIANT, issueNumber]);
  if (!row || !reactTables(row)) return null;
  const membership = await require('../services/communities').getMembership(pool, { id: appId }, row.user_id);
  return { variant: VARIANT, audience: membership?.is_member ? membership.audience : 'invited' };
}

// Recheck assignment at the tap. A change in membership cannot change the
// policy. Only a card explicitly covering current and future members is valid.
async function current(pool, appId, issueNumber, question) {
  const context = await resolveStored(pool, appId, issueNumber);
  return !!context && question?.question === require('./access').statement(question?.solo);
}

async function currentRun(pool, runId, question) {
  const { rows: [run] } = await pool.query(
    'SELECT app_id, issue_number FROM homeroom_bot_runs WHERE id = $1', [runId]);
  return !!run && current(pool, run.app_id, run.issue_number, question);
}

module.exports = { VARIANT, assignment, resolve, current, currentRun };
