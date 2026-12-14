'use strict';

// Observe the index only. Never follow a redirect, execute app code, use
// the creator's credentials, or send a credential to a stored URL.
const { setTimeout: delay } = require('node:timers/promises');
const { VARIANT, assignment } = require('./eligibility');
const { revision } = require('./preview-journey');
const { UUID } = require('./journey');

async function probe(pool, app, host, release, signal, get = fetch) {
  const { rows: [user] } = await pool.query(
    'SELECT id, username FROM users WHERE username = $1 AND NOT is_admin',
    [require('../services/edge-gate').CAPTURE_USERNAME]);
  if (!user) return false;
  const token = require('../services/platform-jwt').signAppIdentityToken({
    appId: app.id, user, environment: 'preview', agent: true, ttl: 10,
  });
  const response = await get('https://' + host + '/?un-observe=1&draft-clock=1', {
    redirect: 'error', signal, headers: { 'x-usernode-token': token, 'cache-control': 'no-cache' },
  });
  try {
    return response.status === 200 && response.headers.get('server-timing') === 'hr-release;desc="' + release + '"';
  } finally {
    await response.body?.cancel();
  }
}

// Measurements are subordinate to the original request's erasure lock.
// An attempt can disappear, lose its check or be replaced mid-flight.
// Only a miss may be recorded after the window closes.
async function save(pool, row, ref, workId, kind, runId = null) {
  const verifiedKey = ['draft_servable', ref.sha, ref.release].join(':');
  const key = kind === 'draft_servable' ? verifiedKey : [kind, ref.sha, ref.release, workId].join(':');
  const { rows: [saved] } = await pool.query(`
    WITH eligible AS (
    SELECT a.id AS app_id, u.id AS user_id, u.is_admin AS admin, cs.id AS session_id,
           $5::jsonb || jsonb_build_object('runId', r.id, 'key', r.id::text || ':' || ($5::jsonb->>'key'),
             'measuredAt', clock_timestamp()) AS metadata,
           CASE WHEN $6 = 'draft_published' THEN $7::timestamptz ELSE clock_timestamp() END AS at
      FROM events e JOIN apps a ON a.id = e.app_id AND a.created_by = e.user_id
      JOIN users u ON u.id = a.created_by AND NOT u.is_synthetic
      JOIN homeroom_bot_first_versions f ON f.app_id = a.id AND f.user_id = u.id
      JOIN homeroom_bot_runs r ON r.app_id = a.id AND r.issue_number = f.issue_number
      JOIN chat_sessions cs ON cs.app_id = a.id AND cs.id = r.build_session_id
      JOIN releases l ON l.app_id = a.id AND l.seq = $3 AND l.commit_sha = $2
     WHERE cs.id = $1 AND e.event_type = 'tables_creation' AND e.metadata->>'key' = 'request'
       AND a.framework = 2 AND a.tables_starter = 'react-vite' AND NOT a.self_hosted
       AND f.bot_builds AND f.status = 'filed' AND COALESCE(f.creation_contract_version = 2, f.creation_variant = $4)
       AND r.mode = 'live' AND ($8::bigint IS NULL OR r.id = $8)
       AND NOT EXISTS (SELECT 1 FROM events prior WHERE prior.app_id = a.id AND prior.session_id = cs.id
                       AND prior.event_type = 'tables_creation' AND prior.metadata->>'key' = r.id::text || ':' || $12)
       AND ($6 = 'draft_missed' OR (
         cs.check_state = 'pending' AND cs.live_at IS NULL AND cs.status IN ('active','promoted')
         AND cs.release_seq = $3 AND cs.staging_commit_sha = $2 AND cs.checks_commit_sha = $2
         AND cs.wasm_twin = $9::jsonb AND cs.staging_url = $10
         AND cs.staging_runtime_kind = 'wasm'
         AND cs.reviewed_head_sha IS NOT DISTINCT FROM $13 AND cs.handoff_head_sha IS NOT DISTINCT FROM $14
         AND EXISTS (SELECT 1 FROM wf_work WHERE id = $11 AND status = 'running'
                      AND machine = 'preview' AND kind = 'checks.run' AND key = 'session:' || cs.id::text)
         AND NOT EXISTS (SELECT 1 FROM homeroom_bot_runs newer WHERE newer.app_id = a.id
                          AND newer.issue_number = f.issue_number AND newer.mode = 'live' AND newer.id > r.id)
         AND ($6 <> 'draft_servable' OR (
           a.moderation_suspended_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM user_app_blocks WHERE user_id = u.id AND app_id = a.id)
           AND (a.view_visibility = 'public' OR u.is_admin OR EXISTS (
             SELECT 1 FROM app_collaborators WHERE app_id = a.id AND user_id = u.id AND status = 'member'))
           AND (cs.user_id = u.id OR cs.status = 'promoted' OR cs.shared_at IS NOT NULL)
           AND EXISTS (SELECT 1 FROM community_members WHERE community_id = a.community_id AND user_id = u.id)))))
     FOR SHARE OF e, cs
    ), written AS (
      INSERT INTO events (app_id, user_id, session_id, event_type, metadata, created_at)
      SELECT app_id, user_id, session_id, 'tables_creation', metadata, at FROM eligible
      ON CONFLICT DO NOTHING
    )
    SELECT metadata, user_id, admin FROM eligible`,
  [row.id, ref.sha, ref.release, VARIANT,
    JSON.stringify({ key, kind, ...ref, checkId: workId }), kind, row.wasm_twin.since, runId, row.wasm_twin, row.staging_url, workId,
    verifiedKey, row.reviewed_head_sha, row.handoff_head_sha]);
  return saved;
}

async function measure(pool, app, row, { workId, input, signal }, request = probe) {
  if (process.env.USERNODE_ENV === 'staging' || !assignment(app) || app.self_hosted
      || !UUID.test(workId) || !/^[a-z0-9-]+$/.test(app.slug) || row.app_id !== app.id
      || !Number.isFinite(Date.parse(row.wasm_twin?.since))) return;
  const ref = revision(row);
  if (!ref || input.head !== ref.sha || input.sessionId !== row.id || input.appId !== app.id) return;
  const host = require('../services/caddy').stagingHostname(app.slug, 's' + row.id);
  if (row.staging_url !== 'https://' + host || row.wasm_twin.host !== host) return;
  const start = await save(pool, row, ref, workId, 'draft_published');
  if (!start) return;
  const user = { id: start.user_id, isAdmin: start.admin };
  const access = require('../routes/sessions').previewAccess(pool, {});
  let attempted;
  const verify = async s => {
    if (s.wasm_twin.db !== row.wasm_twin.db || s.staging_url !== row.staging_url
        || Number(s.hub_run_id) !== start.metadata.runId) return { status: 'missing' };
    attempted = true;
    const status = () => require('../services/staging-recovery').tablesPreviewStatus(s, ref.sha);
    if (await status() !== 'ready') return { status: 'missing' };
    const ok = await request(pool, app, host, ref.release, AbortSignal.any([signal, AbortSignal.timeout(2000)]));
    return { status: ok ? await status() : 'missing' };
  };
  for (let i = 0; i < 3 && !signal.aborted; i++) {
    if (i) await delay(250 * i, undefined, { signal }).catch(() => {});
    if (signal.aborted) break;
    attempted = false;
    const result = await require('./hub-preview').inspect(pool, { user },
      { mayOpenPreview: access.mayOpenPreview, inspectPreview: verify }, app.slug, row.id, ref).catch(() => null);
    if (result && !signal.aborted) {
      if (await save(pool, row, ref, workId, 'draft_servable', start.metadata.runId)) return;
      break;
    }
    if (!attempted) break; // No longer the current, entitled preview.
  }
  await save(pool, row, ref, workId, 'draft_missed', start.metadata.runId);
}

module.exports = { measure, probe };
