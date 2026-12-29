'use strict';

// Internal lifecycle only. No worker, route or provisioner can start a draft
// here. The caller must independently verify the release before marking ready.
const mainAction = require('./main-action');
const manager = require('../services/db-manager');

// How a draft is checked: by the plan's main action for a version the agent
// saved, null (only opened) for a finished build, and undefined for neither.
function checkOf(plan) {
  if (plan?.checkpoint?.finished === true) return null;
  return mainAction.parse(plan?.mainAction) || undefined;
}

async function transaction(pool, fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { db.release(); }
}

// Reserve before creating either database. A retry can recover the same
// pending reservation but cannot reuse a retired session or extend its life.
async function reserve(pool, { runId, sessionId, sha }) {
  const params = [runId, sessionId, sha];
  return transaction(pool, async db => {
    await db.query(`INSERT INTO first_build_drafts (app_id, creator_id, run_id, session_id, sha)
      SELECT app_id, creator_id, run_id, session_id, sha FROM first_build_draft_sources
       WHERE run_id = $1 AND session_id = $2 AND sha = $3 AND current_build
      ON CONFLICT (session_id) DO NOTHING`, params);
    const { rows } = await db.query(`SELECT * FROM current_first_build_drafts
      WHERE run_id = $1 AND session_id = $2 AND sha = $3 AND ready_at IS NULL`, params);
    return rows[0] || null;
  });
}

// Internal lookup only. The future request gate must supply the authenticated
// creator and check its own grant. Never expose the verifier database.
async function verified(pool, { appId, creatorId, runId, sessionId, sha, release }) {
  const { rows } = await pool.query(`SELECT * FROM verified_first_build_drafts
    WHERE app_id=$1 AND creator_id=$2 AND run_id=$3 AND session_id=$4 AND sha=$5 AND release_seq=$6`,
  [appId, creatorId, runId, sessionId, sha, release]);
  return rows[0] || null;
}

// Only a trusted server verifier may supply the probe. A checkpoint, a
// release row or a worker's success flag is insufficient. Never hold locks
// over browser work. Recheck the frozen action and ownership on completion.
async function ready(pool, { appId, creatorId, runId, sessionId, sha, release }, probe) {
  const params = [appId, creatorId, runId, sessionId, sha, release];
  const { rows: [target] } = await pool.query(`SELECT d.draft_db, d.verify_db, d.ready_at,
      r.plan->'mainAction' AS action, r.plan #> '{checkpoint,finished}' AS finished
    FROM current_first_build_drafts d JOIN first_build_drafts owned ON owned.session_id=d.session_id
    JOIN homeroom_bot_runs r ON r.id=d.run_id
    JOIN releases l ON l.app_id=d.app_id AND l.commit_sha=d.sha
    WHERE d.app_id=$1 AND d.creator_id=$2 AND d.run_id=$3 AND d.session_id=$4 AND d.sha=$5
      AND l.seq=$6 AND d.current_build
      AND (owned.preparation_requested_at IS NULL OR (owned.prepared_at IS NOT NULL AND owned.prepared_release=l.seq))`, params);
  if (!target) return false;
  if (target.ready_at) return !!await verified(pool, { appId, creatorId, runId, sessionId, sha, release });
  const action = checkOf({ mainAction: target.action, checkpoint: { finished: target.finished } });
  if (action === undefined || typeof probe !== 'function') return false;
  const binding = { appId, creatorId, runId, sessionId, sha, release,
    draftDb: target.draft_db, verifyDb: target.verify_db };
  const report = await probe({ ...binding, action });
  if (!report || !Object.entries(binding).every(([key, value]) => report[key] === value)
      || (action ? report.actionPassed !== true || report.persisted !== true || report.shared !== true
        : report.opened !== true)
      || report.accessible !== true || report.cleanBinding !== true) return false;

  return transaction(pool, async db => {
    await db.query('SELECT id FROM apps WHERE id=$1 FOR UPDATE', [appId]);
    // Lock the previous and incoming drafts in the same order as revocation,
    // then read a fresh snapshot in case we waited for an access change.
    await db.query(`SELECT session_id FROM first_build_drafts
      WHERE app_id=$1 AND retired_at IS NULL AND cleaned_at IS NULL
      ORDER BY session_id FOR UPDATE`, [appId]);
    const { rows: [candidate] } = await db.query(`SELECT owned.ready_at, owned.verified_at, owned.release_seq
      FROM current_first_build_drafts d JOIN first_build_drafts owned ON owned.session_id=d.session_id
      JOIN homeroom_bot_runs r ON r.id=d.run_id
      JOIN releases l ON l.app_id=d.app_id AND l.commit_sha=d.sha
      WHERE d.app_id=$1 AND d.creator_id=$2 AND d.run_id=$3 AND d.session_id=$4 AND d.sha=$5
        AND l.seq=$6 AND d.current_build AND r.plan->'mainAction' IS NOT DISTINCT FROM $7::jsonb
        AND r.plan #> '{checkpoint,finished}' IS NOT DISTINCT FROM $9::jsonb AND owned.retired_at IS NULL
        AND (owned.preparation_requested_at IS NULL OR
          (owned.prepared_release=l.seq AND owned.probe_writer=$8 AND owned.probe_until>clock_timestamp()))`,
    [...params, target.action, report.attempt || null, target.finished]);
    if (!candidate) return false;
    if (candidate.ready_at) return !!candidate.verified_at && candidate.release_seq === release;
    await db.query(`UPDATE first_build_drafts SET retired_at = now()
      WHERE app_id = $1 AND ready_at IS NOT NULL AND retired_at IS NULL`, [appId]);
    await db.query(`UPDATE first_build_drafts SET ready_at = now(), verified_at = now(), release_seq = $2
      WHERE session_id = $1`, [sessionId, release]);
    return true;
  });
}

async function retire(pool, { runId, sessionId, sha }) {
  await pool.query(`UPDATE first_build_drafts SET retired_at = now()
    WHERE run_id = $1 AND session_id = $2 AND sha = $3 AND retired_at IS NULL`, [runId, sessionId, sha]);
}

// Commit revocation before destructive work. Hold a row lock for each drop
// so concurrent passes skip it. Strict drops also retry partially removed
// roles after a crash. Never use the primary server as a fallback.
async function sweep(pool, dbm = manager) {
  if (process.env.USERNODE_ENV === 'staging' || !dbm.previewServerConfigured()) return;
  await pool.query(`UPDATE first_build_drafts d SET retired_at = now()
    WHERE d.cleaned_at IS NULL AND d.retired_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM current_first_build_drafts c WHERE c.session_id = d.session_id)`);
  const { rows } = await pool.query(`SELECT session_id FROM first_build_drafts
    WHERE cleaned_at IS NULL AND (retired_at IS NOT NULL OR (ready_at IS NOT NULL AND verify_dropped_at IS NULL))
    ORDER BY last_attempt_at NULLS FIRST, session_id LIMIT 10`);
  for (const { session_id: id } of rows) {
    await transaction(pool, async db => {
      const { rows: [d] } = await db.query(`SELECT * FROM first_build_drafts
        WHERE session_id = $1 AND cleaned_at IS NULL AND (retired_at IS NOT NULL OR ready_at IS NOT NULL)
        FOR UPDATE SKIP LOCKED`, [id]);
      if (!d) return;
      const options = { server: dbm.PREVIEW_SERVER, framework: 2, strict: true };
      let verifiedGone = !!d.verify_dropped_at;
      let cleaned = false;
      try {
        if (!verifiedGone) {
          await dbm.dropDatabase(d.verify_db, options);
          verifiedGone = true;
        }
        if (d.retired_at) {
          await dbm.dropDatabase(d.draft_db, options);
          cleaned = true;
        }
      } catch (err) {
        require('../services/logger').warn('first-build-drafts', 'Will retry draft cleanup', { sessionId: id, error: err.message });
      }
      await db.query(`UPDATE first_build_drafts SET last_attempt_at = now(),
          verify_dropped_at = CASE WHEN $2 THEN COALESCE(verify_dropped_at, now()) END,
          cleaned_at = CASE WHEN $3 THEN now() END,
          creator_id = CASE WHEN $3 THEN NULL ELSE creator_id END
        WHERE session_id = $1`, [id, verifiedGone, cleaned]);
    });
  }
}

module.exports = { checkOf, transaction, reserve, ready, verified, retire, sweep };
