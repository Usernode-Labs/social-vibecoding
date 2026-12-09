'use strict';

// Changes that were never built and went quiet are archived by themselves.
//
// A change (a chat_sessions row) that nobody ever built on stays Underway
// for good: nothing it has can ever settle it. Change 5000 on Homeroom's own
// project is the case that asked for this: untitled, paused, no branch, its
// checks errored once on 28 Sep (there was no commit to check), linked to a
// request that no longer exists, and listed under "Waiting on someone" as
// "Not moving" ever since.
//
// So once an hour (the never-built-archive clock, src/workflow/clock/
// services.ts) a change is archived when all of this holds:
//   - it is open and not up for a vote: status 'active' or 'paused', never
//     promoted, merged, already archived or closed (promoted_at, merged_at);
//   - it was NEVER BUILT: no branch, no pull request, and no commit anywhere
//     a commit is recorded (checks, staging, the reviewed or imported head,
//     a hand-off's commits, a merge commit). That is get_change's hasBranch
//     false and then some;
//   - nothing is running on it (active_turn), nobody voted on it, no durable
//     flow owns it (workflow_owner), it is not a flow's own headless session,
//     and no coding agent holds an open work order on it;
//   - it has been QUIET FOR QUIET_DAYS: its last activity, its newest
//     message, its newest line in its own thread, its creation and its last
//     Unarchive are all older than that.
// It is archived through the same path a person's Archive takes
// (session-lifecycle.js archiveSession, which the change page's ⋯ Archive
// route calls), so archived_at, the close reason, the author's bell and
// every list read it exactly as they read a person's archive; Done then
// shows it under the week it was archived, and Unarchive brings it back.
// Who did it is the system (the close carries no user), and the proposal
// machine leaves one line in the change's own thread (closedLine,
// 'never-built'). Nothing is written to any channel (AGENTS.md: a channel is
// what people said).
//
// At most BATCH_CAP a run, oldest quiet first, so a backlog drains over a
// few hours rather than in one burst. Idempotent: an archived change no
// longer matches. Every run logs what it would archive before it archives.
//
// The admin kill switch is the platform setting KEY: 'off' stops it, and
// 'dry_run' makes each run log what it would archive and archive nothing.
// Nothing stored means on. Read through a 10-second cache, like the other
// platform settings, so a change applies everywhere with no deploy.

const log = require('./logger');

const KEY = 'never_built_archive';
const REASON = 'never-built';
const QUIET_DAYS = 30;
const BATCH_CAP = 50;
const CACHE_TTL_MS = 10 * 1000;
const MODES = Object.freeze(['on', 'off', 'dry_run']);

// $1 quiet days, $2 the cap.
const CANDIDATES_SQL = `
  SELECT cs.id, cs.app_id, cs.status, quiet.at AS quiet_since
    FROM chat_sessions cs
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        cs.created_at,
        cs.last_activity_at,
        (SELECT MAX(m.created_at) FROM chat_session_messages m WHERE m.session_id = cs.id),
        (SELECT MAX(t.created_at) FROM chat_messages t
          WHERE t.thread_type = 'session' AND t.thread_ref = cs.id AND t.app_id = cs.app_id),
        (SELECT (i.data->>'reopenedAt')::timestamptz FROM wf_instances i
          WHERE i.machine = 'proposal' AND i.key = 'session:' || cs.id),
        -- A reopen from before the instance kept reopenedAt, while the event
        -- log still holds it.
        (SELECT MAX(w.created_at) FROM wf_events w
          WHERE w.machine = 'proposal' AND w.key = 'session:' || cs.id AND w.type = 'Reopen')
      ) AS at
    ) quiet
   WHERE cs.status IN ('active', 'paused')
     AND cs.is_headless = FALSE
     AND cs.promoted_at IS NULL AND cs.merged_at IS NULL AND cs.archived_at IS NULL
     AND NULLIF(cs.branch_name, '') IS NULL
     AND cs.pr_number IS NULL AND NULLIF(cs.pr_url, '') IS NULL
     AND cs.checks_commit_sha IS NULL AND cs.staging_commit_sha IS NULL
     AND cs.reviewed_head_sha IS NULL AND cs.imported_pr_head_sha IS NULL
     AND cs.merge_commit_sha IS NULL
     AND cs.handoff_head_sha IS NULL AND cs.handoff_uploaded_sha IS NULL AND cs.handoff_local_commit_sha IS NULL
     AND cs.active_turn IS NULL
     AND cs.workflow_owner IS NULL
     AND NOT EXISTS (SELECT 1 FROM pr_votes v WHERE v.session_id = cs.id)
     AND NOT EXISTS (
       SELECT 1 FROM external_agent_tasks x
        WHERE x.status = 'open' AND (x.origin_session_id = cs.id OR x.session_id = cs.id))
     AND quiet.at IS NOT NULL
     AND quiet.at < NOW() - make_interval(days => $1::int)
   ORDER BY quiet.at, cs.id
   LIMIT $2::int`;

const caches = new WeakMap();

function parseMode(raw) {
  return MODES.includes(raw) ? raw : null;
}

/** The stored mode, or null when none is stored or it is unreadable. Cached per pool. */
async function readSetting(pool) {
  const cached = caches.get(pool);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.setting;
  let setting = null;
  try {
    const { rows } = await pool.query(
      `SELECT s.value, s.updated_at, u.username AS updated_by
         FROM platform_settings s LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.key = $1`, [KEY]);
    const value = parseMode(rows[0] && rows[0].value);
    setting = value ? { value, updatedAt: rows[0].updated_at || null, updatedBy: rows[0].updated_by || null } : null;
  } catch (err) {
    log.warn('never-built-archive', 'Setting read failed; using the default', { err: err.message });
    return null;
  }
  caches.set(pool, { setting, at: Date.now() });
  return setting;
}

function invalidate(pool) {
  if (pool) caches.delete(pool);
}

/** 'on' (the default), 'off' or 'dry_run'. Never throws. */
async function mode(pool) {
  const setting = await readSetting(pool);
  return setting ? setting.value : 'on';
}

/** null when acceptable, else the reason. `null` itself means back to the default. */
function validate(value) {
  if (value === null || MODES.includes(value)) return null;
  return 'mode must be "on", "off", "dry_run", or null for the default.';
}

async function set(pool, { value, actorId = null }) {
  if (value === null) {
    await pool.query('DELETE FROM platform_settings WHERE key = $1', [KEY]);
  } else {
    await pool.query(
      `INSERT INTO platform_settings (key, value, updated_at, updated_by)
       VALUES ($1, $2, NOW(), $3)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
      [KEY, value, actorId]);
  }
  invalidate(pool);
}

/** The changes a run would archive now, oldest quiet first, at most `cap`. */
async function candidates(pool, { quietDays = QUIET_DAYS, cap = BATCH_CAP } = {}) {
  const { rows } = await pool.query(CANDIDATES_SQL, [quietDays, cap]);
  return rows;
}

async function adminPayload(pool) {
  const setting = await readSetting(pool);
  let due = null;
  try { due = (await candidates(pool)).length; } catch { due = null; }
  return {
    mode: setting ? setting.value : 'on',
    source: setting ? 'admin' : 'default',
    setting,
    quietDays: QUIET_DAYS,
    batchCap: BATCH_CAP,
    dueNow: due,
  };
}

/**
 * One run. Resolves { mode, found, archived: [id], skipped: [id] }. Never
 * throws: a change that could not be archived is skipped and tried again on
 * the next run.
 */
async function sweep(pool, { deps = {}, quietDays = QUIET_DAYS, cap = BATCH_CAP } = {}) {
  const out = { mode: 'on', found: 0, archived: [], skipped: [] };
  try {
    out.mode = deps.mode || await mode(pool);
    if (out.mode === 'off') return out;
    const rows = await candidates(pool, { quietDays, cap });
    out.found = rows.length;
    if (!rows.length) return out;
    log.info('never-built-archive', out.mode === 'dry_run' ? 'Would archive (dry run)' : 'Archiving', {
      count: rows.length, sessions: rows.map((r) => Number(r.id)),
    });
    if (out.mode === 'dry_run') return out;
    const lifecycle = deps.sessionLifecycle || require('./session-lifecycle');
    for (const r of rows) {
      const sessionId = Number(r.id);
      let archived = false;
      try {
        ({ archived } = await lifecycle.archiveSession({ pool, sessionId, reason: REASON, from: r.status }));
      } catch (err) {
        log.warn('never-built-archive', 'Archiving a never-built change failed', { sessionId, err: err.message });
      }
      (archived ? out.archived : out.skipped).push(sessionId);
    }
    log.info('never-built-archive', 'Archived never-built quiet changes', {
      archived: out.archived, skipped: out.skipped,
    });
  } catch (err) {
    log.warn('never-built-archive', 'Could not look for never-built changes', { err: err.message });
  }
  return out;
}

module.exports = {
  KEY,
  REASON,
  QUIET_DAYS,
  BATCH_CAP,
  MODES,
  CANDIDATES_SQL,
  CACHE_TTL_MS,
  readSetting,
  invalidate,
  mode,
  validate,
  set,
  candidates,
  adminPayload,
  sweep,
};
