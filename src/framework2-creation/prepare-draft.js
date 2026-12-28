'use strict';

const drafts = require('./drafts');
const release = require('../framework2-platform/release');
const manager = require('../services/db-manager');
const workflow = require('../workflow/first-build-draft/machine.ts');
const planning = require('./planning');
const journey = require('./journey');

// Called inside the checkpoint transaction. Never adopt historical
// nominations or infer work from optional journey events.
async function request(db, key) {
  if (process.env.USERNODE_ENV === 'staging') return false;
  const { rowCount } = await db.query(`INSERT INTO first_build_drafts
      (app_id, creator_id, run_id, session_id, sha, preparation_requested_at)
    SELECT app_id, creator_id, run_id, session_id, sha, now() FROM first_build_draft_sources
    WHERE app_id=$1 AND run_id=$2 AND session_id=$3 AND sha=$4 AND current_build
    ON CONFLICT (session_id) DO NOTHING`, values(key));
  if (rowCount) await workflow.enqueue(db, key);
  return !!rowCount;
}

async function reconcile(pool) {
  if (process.env.USERNODE_ENV === 'staging') return { skipped: true };
  const { rows } = await pool.query(`SELECT d.app_id AS "appId", d.session_id AS "sessionId", d.run_id AS "runId", d.sha
    FROM first_build_drafts d
    WHERE d.preparation_requested_at IS NOT NULL AND d.prepared_at IS NULL AND d.retired_at IS NULL
      AND d.reserved_at > now() - interval '1 hour'
      AND NOT EXISTS (SELECT 1 FROM wf_instances i WHERE i.machine=$1 AND i.key='session:' || d.session_id)
      AND NOT EXISTS (SELECT 1 FROM wf_events e WHERE e.machine=$1 AND e.key='session:' || d.session_id)
    ORDER BY d.session_id LIMIT 25`, [workflow.MACHINE]);
  for (const key of rows) await workflow.enqueue(pool, key);
  return { requested: rows.length };
}

function values({ appId, runId, sessionId, sha }) { return [appId, runId, sessionId, sha]; }
class Stale extends Error {}

// The row lock also serializes provisioning with cleanup. Do not hold it
// while fetching the commit or running the Vite job.
async function locked(pool, key, steps, fn) {
  return drafts.transaction(pool, async db => {
    const args = values(key);
    const { rowCount } = await db.query(`SELECT session_id FROM first_build_drafts
      WHERE app_id=$1 AND run_id=$2 AND session_id=$3 AND sha=$4 FOR UPDATE`, args);
    if (!rowCount) throw new Stale();
    steps.fence();
    const { rows: [d] } = await db.query(`SELECT d.draft_db, d.verify_db, d.prepared_release, d.prepared_at,
        a.id, a.slug, a.name, a.repo_url, a.framework, a.tables_starter, r.plan
      FROM first_build_drafts d JOIN current_first_build_drafts c USING (session_id)
      JOIN apps a ON a.id=d.app_id JOIN homeroom_bot_runs r ON r.id=d.run_id
      WHERE d.app_id=$1 AND d.run_id=$2 AND d.session_id=$3 AND d.sha=$4
        AND d.preparation_requested_at IS NOT NULL AND c.current_build AND d.ready_at IS NULL`, args);
    if (!d || !planning.approved(d.plan, { version: 2 }) || drafts.checkOf(d.plan) === undefined) throw new Stale();
    const result = await fn(db, d);
    steps.fence();
    return result;
  });
}

async function prepare(config, pool, key, steps, signal) {
  if (process.env.USERNODE_ENV === 'staging') return { skipped: true };
  const lock = fn => locked(pool, key, steps, fn);
  try {
    const app = await lock((_db, d) => d);
    if (app.prepared_at) return { release: app.prepared_release };
    if (!manager.previewServerConfigured() || manager.previewServerDraining()) throw new Error('Draft server unavailable');
    if (!app.prepared_release) {
      const source = await release.io.readCommit(config, app, { sha: key.sha });
      if (source.sha !== key.sha) throw new Stale();
      await lock((_db, d) => { if (d.repo_url !== app.repo_url) throw new Stale(); });
      const base = await release.currentRelease(pool, key.appId);
      await release.buildRelease(config, pool, { app, source, base, isProduction: false, sessionId: key.sessionId, signal,
        // A crash after the release insert must never allocate a second sequence.
        recordDraft: insert => lock(async (db, d) => {
          if (d.repo_url !== app.repo_url) throw new Stale();
          if (d.prepared_release) return d.prepared_release;
          const seq = await insert(db);
          await db.query('UPDATE first_build_drafts SET prepared_release=$2 WHERE session_id=$1', [key.sessionId, seq]);
          return seq;
        }),
      });
    }
    const seq = await lock((_db, d) => d.prepared_release);
    const row = await release.releaseRow(pool, key.appId, seq);
    if (!row || row.commitSha !== key.sha) throw new Stale();
    for (const field of ['verify_db', 'draft_db']) {
      await steps.once(field, () => lock(async (_db, d) => {
        if (d.prepared_at || d.prepared_release !== seq) throw new Stale();
        const options = { server: manager.PREVIEW_SERVER };
        await manager.createFramework2Database(d[field], options);
        steps.fence();
        await manager.applyFramework2Schema(d[field], {
          declarations: row.declarations, declHash: row.declHash, release: seq,
        }, options);
        return true;
      }));
    }
    await lock(async (db, d) => {
      if (d.prepared_release !== seq) throw new Stale();
      await db.query('UPDATE first_build_drafts SET prepared_at=COALESCE(prepared_at,now()) WHERE session_id=$1', [key.sessionId]);
    });
    return { release: seq };
  } catch (err) {
    steps.fence();
    const refused = err instanceof release.ReleaseRefused;
    if (!refused && !(err instanceof Stale) && steps.triesLeft > 0) throw err;
    // Never retire a completed or unrelated reservation on a late failure.
    await pool.query(`UPDATE first_build_drafts SET retired_at=now()
      WHERE app_id=$1 AND run_id=$2 AND session_id=$3 AND sha=$4 AND retired_at IS NULL
        AND preparation_requested_at IS NOT NULL AND prepared_at IS NULL AND ready_at IS NULL`, values(key));
    if (err instanceof Stale) return { stale: true };
    await journey.draftFailed(pool, key, refused ? err.code : 'prepare');
    if (refused) return { refused: err.code };
    throw err;
  }
}

module.exports = { request, reconcile, prepare };
