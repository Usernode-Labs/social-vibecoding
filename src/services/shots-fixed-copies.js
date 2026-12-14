'use strict';

// Leaner copies for read-only fixed shots (#7795), off until an admin
// switches it on (one platform_settings row, `shots_fixed_copies`, read once
// as a run's copies are built, as shots_replay is).
//
// What the request asked for, and what this does instead. It asked that a
// run whose every change is a fixed shot with no fill deploy no copies: the
// proposal's check preview as the after side, and one copy per base commit,
// shared across runs and proposals, as the before side. Neither is safe on
// this platform today:
// - Both copies are cloned from ONE redacted snapshot made for the run
//   (shots-environment.js preparePair/resetPair), and a run is refused when
//   they do not match it (shots-orchestrator.js sameProvenance). The check
//   preview runs on its own staging database, which its checks and earlier
//   shots wrote to; shot beside a fresh before copy, the two would differ
//   in their data, not only in the change's code.
// - There is no copy per base commit to reuse: every runtime and database
//   is labelled with its run and removed with it (shots.cleanup,
//   shots-gc.js). A shared one needs a lifetime, a lease and its own
//   cleanup, and even a read-only visit writes (signing in makes a session).
//
// So the fresh pair stays, and what this switches off is only what such a
// run cannot use: on Homeroom's own pair, the hosted-app fixture (a third
// runtime deployed after the pair, needed only by a change that opens
// /app/@shots-app) and the invited and newcomer fixtures (needed only by
// those personas). Everything both sides share (the snapshot, the change's
// seeds, the full admin, the demo states) is installed as before.

const visibleChanges = require('./visible-changes');

const KEY = 'shots_fixed_copies';
const CACHE_MS = 10_000;
const OPT_IN_PERSONAS = new Set(['invited_member', 'invited_member_listed', 'caught_up_member', 'newcomer', 'newcomer_waitlist']);
const SHOTS_APP = /^\/app\/@shots-app(?:[/?#]|$)/;

let cached = null;

async function enabled(pool, { now = Date.now() } = {}) {
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const { rows } = await pool.query('SELECT value FROM platform_settings WHERE key = $1', [KEY]);
  const value = rows[0]?.value === 'on';
  cached = { at: now, value };
  return value;
}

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

/**
 * Whether a run's copies may leave out the fixtures none of its changes
 * can use: `{ lean: true }`, or `{ lean: false, reason }`. Every change must
 * be a read-only fixed shot (visible-changes.readOnlyShot: intent.shot with
 * no fill, no setup, no controlled request, not motion), for a persona that
 * needs no opt-in fixture, on a path that is not the shots app's.
 */
function leanFor(intent) {
  const stories = Array.isArray(intent?.stories) ? intent.stories : [];
  if (!stories.length) return { lean: false, reason: 'no_changes' };
  for (const story of stories) {
    if (!visibleChanges.readOnlyShot(story)) return { lean: false, reason: 'not_read_only_shot' };
    if (OPT_IN_PERSONAS.has(story.persona)) return { lean: false, reason: 'persona' };
    if (SHOTS_APP.test(String(story.intent?.startPath || '')) || SHOTS_APP.test(String(story.intent?.shot?.path || ''))) {
      return { lean: false, reason: 'shots_app' };
    }
  }
  return { lean: true };
}

module.exports = { KEY, CACHE_MS, enabled, enabledOrOff, setEnabled, invalidate, leanFor };
