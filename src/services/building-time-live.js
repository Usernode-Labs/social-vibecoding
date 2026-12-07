'use strict';

// #7484: push the payer's building time while their build is still running.
//
// The "Homeroom bot building time" card on Settings read
// /api/me/building-time once, when the section showed, and nothing repainted
// it afterwards: build_cost_usd was written only when a build ended, so an
// open page kept the old figure until it was opened again. The running total
// lived only in memory inside homeroom-bot-live.js buildAndPropose.
//
// Every running cost now lands in homeroom_bot_runs.live_cost_usd
// (noteRunCost) and the payer's week is pushed over their per-user socket
// (publish), the same socket services/budget-live.js already uses for the AI
// allowance. The week is read from services/building-time.js, which folds
// live_cost_usd into its display (it never changes what a build costs or
// whether one may start).
//
// This never throws: a failed write, read or push is logged and the build
// goes on. A display figure must not be what stops the build that paid for
// it.

const log = require('./logger');

// The payer of a charged run: who asked, else who it is billed to. The same
// rule services/building-time.js REQUESTS_SQL and homeroom-bot-dm.js
// weeklySpentCents apply.
const PAYER_SQL = `
  SELECT COALESCE(r.payer_user_id, q.user_id) AS payer
    FROM homeroom_bot_runs r
    LEFT JOIN homeroom_bot_requesters q ON q.app_id = r.app_id AND q.issue_number = r.issue_number
   WHERE r.id = $1 AND r.charged`;

// The two collaborators, resolved lazily and through one object, as
// budget-live.js does: services/building-time.js and services/ws.js are not
// pulled in until they are needed, and a test can observe what would be
// pushed (or read) through `_deps`.
const deps = {
  readWeek: (pool, userId) => require('./building-time').weekFor(pool, userId),
  push: (userId, payload) => require('./ws').pushToUser(userId, payload),
};

function validId(id) {
  const value = Number(id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Record a live build's spend so far, then push the payer's refreshed week.
 * Only ever goes up: two turn reports can arrive out of order, and a figure
 * that walks backwards reads as a bug. Never throws.
 */
async function noteRunCost(pool, runId, usd) {
  const id = validId(runId);
  const value = Number(usd);
  if (!id || !pool || !Number.isFinite(value)) return null;
  try {
    await pool.query(
      `UPDATE homeroom_bot_runs
          SET live_cost_usd = GREATEST(COALESCE(live_cost_usd, 0), $2)
        WHERE id = $1 AND charged`,
      [id, value],
    );
  } catch (err) {
    log.warn('building-time-live', 'Could not record a build\'s running cost', { runId: id, err: err.message });
    return null;
  }
  return publish(pool, id);
}

/**
 * Push the payer of a charged run their week, with the running cost folded
 * in. No payer (an uncharged run, or one with no requester row) pushes
 * nothing. Never throws.
 */
async function publish(pool, runId) {
  const id = validId(runId);
  if (!id || !pool) return null;
  let payer = null;
  try {
    const { rows: [row] = [] } = await pool.query(PAYER_SQL, [id]);
    payer = validId(row?.payer);
    if (!payer) return null;
    const week = await deps.readWeek(pool, payer);
    if (!week || !Array.isArray(week.requests)) return null;
    deps.push(payer, { type: 'building_time_updated', week });
    return week;
  } catch (err) {
    log.warn('building-time-live', 'Building time read or push failed; no push', {
      runId: id, userId: payer || null, err: err.message,
    });
    return null;
  }
}

module.exports = {
  noteRunCost,
  publish,
  // Test seam — see the `deps` comment above. Not for production callers.
  _deps: deps,
};
