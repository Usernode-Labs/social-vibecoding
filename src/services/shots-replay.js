'use strict';

// Whether before/after shots start with the deterministic first pass
// (worker/shots-replay.js): each declared change's steps followed with plain
// Playwright, no model, before the shots agent's turn. A change it cannot
// shoot with certainty (a step in words it does not read, expected words the
// after side does not show, any refusal from Homeroom) is left to the model,
// and when it shoots every change the model's turn is skipped.
//
// Off until an admin switches it on: the pass has not yet run in the worker
// image against real copies, and a run started while it is off is taken by
// the model alone, exactly as before. The shots machine reads it once as a
// run's copies are built (shots-orchestrator.js, the run's `agent`), so a
// run never changes its mind halfway. Each run's trace says what the pass
// did (`replay`: the path taken, the changes it shot, why it left the
// others, and its time, also `timingsMs.replay`), so its hit rate can be read.
//
// One platform_settings row: 'on' switches it on, anything else or no row is
// off. Read through a short cache, as the other platform settings are.

const KEY = 'shots_replay';
const CACHE_MS = 10_000;

let cached = null;

async function enabled(pool, { now = Date.now() } = {}) {
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const { rows } = await pool.query('SELECT value FROM platform_settings WHERE key = $1', [KEY]);
  const value = rows[0]?.value === 'on';
  cached = { at: now, value };
  return value;
}

// Never fails a run: a setting that cannot be read is off, today's shots.
async function enabledOrOff(pool) {
  try { return await enabled(pool); } catch { return false; }
}

async function setEnabled(pool, on, userId = null) {
  if (on) {
    await pool.query(
      `INSERT INTO platform_settings (key, value, updated_at, updated_by)
       VALUES ($1, 'on', NOW(), $2)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
      [KEY, userId]
    );
  } else {
    await pool.query('DELETE FROM platform_settings WHERE key = $1', [KEY]);
  }
  invalidate();
  return on === true;
}

function invalidate() {
  cached = null;
}

module.exports = { KEY, CACHE_MS, enabled, enabledOrOff, setEnabled, invalidate };
