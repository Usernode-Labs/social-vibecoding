'use strict';

// Internal lifecycle only. No worker, route or provisioner can start a draft
// here. The caller must independently verify the release before marking ready.
const manager = require('../services/db-manager');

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

async function ready(pool, { runId, sessionId, sha, release }) {
  return transaction(pool, async db => {
    // Serialize replacements for this app. A stale or failed build never
    // removes the last good release. Recheck after acquiring the lock.
    const { rows: [app] } = await db.query(`SELECT a.id FROM apps a JOIN first_build_drafts d ON d.app_id = a.id
      WHERE d.session_id = $1 FOR UPDATE OF a`, [sessionId]);
    if (!app) return false;
    const { rows: [candidate] } = await db.query(`SELECT d.ready_at, d.release_seq
      FROM current_first_build_drafts d JOIN first_build_drafts owned ON owned.session_id = d.session_id
      JOIN releases l ON l.app_id = d.app_id AND l.commit_sha = d.sha
      WHERE d.run_id = $1 AND d.session_id = $2 AND d.sha = $3 AND l.seq = $4 AND d.current_build
      FOR UPDATE OF owned`, [runId, sessionId, sha, release]);
    if (!candidate) return false;
    if (candidate.ready_at) return candidate.release_seq === release;
    await db.query(`UPDATE first_build_drafts SET retired_at = now()
      WHERE app_id = $1 AND ready_at IS NOT NULL AND retired_at IS NULL`, [app.id]);
    await db.query(`UPDATE first_build_drafts SET ready_at = now(), release_seq = $2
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

module.exports = { reserve, ready, retire, sweep };
