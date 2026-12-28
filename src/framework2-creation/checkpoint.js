'use strict';

// The build may nominate one commit. Where it nominated none, its first
// finished build is that commit (finished). The conductor owns the destination,
// checks the current claim and publishes only that SHA. This is internal
// evidence from an untrusted worker, never permission to serve the result.
const fs = require('node:fs');
const path = require('node:path');
const { assignment, VERSION, RECOVERY_GUIDE } = require('./eligibility');
const { parse } = require('./main-action');
const { SHA } = require('./journey');
const access = require('./access');
const agreedRules = require('../framework2/agreed-rules');

const command = '/tmp/usernode-live/first-action.cjs';

function instructions(action, notices) {
  return [
    'First implement this planned main action, its access note and project tests. Defer optional polish.',
    ...(notices ? ['Keep the single visible access notice supplied in src/routes/__root.tsx on the home page. Use retry from useLiveRows for failed reads without remounting the form.'] : []),
    'Use these exact accessible names as data, only where consistent with the approved choices and access:',
    JSON.stringify(action),
    'On the home page show each saved name in one list item, table row or article. Keep any transition button and resulting status inside that row.',
    'Before polish, stage just those project files with git add and run node ' + command + ' from the project root.',
    'This runs social-vibecoding app test and a fresh member browser flow. On success the harness commits the tested files.',
    'Do not push. Continue the full build, staging any additional new files. A failed or inapplicable checkpoint must never prevent finishing the approved plan.',
  ].join('\n');
}

async function eligible(pool, { runId, session, action = null, app, finished = false }, sha = null) {
  // Re-evaluate the claim at receipt time as well as before a push.
  const { rowCount, rows } = await pool.query(`
    WITH claim AS (
    SELECT r.id, cs.id AS session_id, f.guidance_version FROM homeroom_bot_runs r
      JOIN chat_sessions cs ON cs.id = r.build_session_id JOIN apps a ON a.id = cs.app_id
      JOIN homeroom_bot_first_versions f ON f.app_id = a.id AND f.user_id = a.created_by
     WHERE r.id = $1 AND r.app_id = $2 AND r.issue_number = f.issue_number AND r.mode = 'live'
       AND r.build_session_id = cs.id AND cs.id = $3 AND cs.app_id = r.app_id AND cs.status = 'active'
       AND cs.branch_name = $6 AND cs.user_id = $7 AND a.repo_url = $8
       AND r.build_ok IS NULL AND r.proposal_session_id IS NULL AND ($10 OR r.plan->'mainAction' = $4::jsonb)
       AND r.plan->>'accessDecision' = r.plan #>> '{questions,0,accessId}'
       AND r.plan #>> '{access,preset}' IN ('members','rules') AND r.plan->'access'->'version' = to_jsonb($9::int)
       AND cs.created_from_issue_number = r.issue_number AND r.go_ahead_at IS NOT NULL
       AND f.creation_contract_version = $9 AND f.bot_builds AND f.status = 'filed'
       AND a.framework = 2 AND a.tables_starter = 'react-vite' AND NOT a.self_hosted
       AND r.plan #>> '{checkpoint,sessionId}' IS DISTINCT FROM cs.id::text
       AND NOT EXISTS (SELECT 1 FROM homeroom_bot_runs n WHERE n.app_id = r.app_id
                       AND n.issue_number = r.issue_number AND n.mode = 'live' AND n.id > r.id)
     FOR UPDATE OF r
    ), saved AS (
      UPDATE homeroom_bot_runs r
         SET plan = jsonb_set(r.plan, '{checkpoint}', jsonb_build_object(
           'runId', r.id, 'sessionId', c.session_id, 'sha', $5::text, 'at', clock_timestamp())
           || CASE WHEN $10 THEN '{"finished":true}'::jsonb ELSE '{}'::jsonb END)
        FROM claim c WHERE c.id = r.id AND $5::text IS NOT NULL
    ) SELECT r.id, c.guidance_version, r.plan->'access' AS access FROM claim c JOIN homeroom_bot_runs r ON r.id = c.id`,
  [runId, app.id, session.id, action, sha, session.branch_name, session.user_id, app.repo_url, VERSION, finished]);
  if (rowCount !== 1) return null;
  const [row] = rows || [];
  if (row?.guidance_version !== RECOVERY_GUIDE) return { notices: null };
  // The first line the starter's footer shows (framework2/access-lines.js). An
  // app whose data is all shared shows the other one once a table leaves
  // something to server functions.
  const agreed = access.agreedOf({ access: row.access });
  return { notices: agreed && agreedRules.restricts(agreed) ? [agreedRules.HEADING] : [access.POLICY, agreedRules.HEADING] };
}

// Give the draft steps this exact commit. Each build session has one.
async function save(ctx, sha) {
  const { pool, session, app, steps } = ctx;
  return require('./drafts').transaction(pool, async db => {
    if (!await eligible(db, ctx, sha)) return false;
    steps.fence();
    await require('./prepare-draft').request(db, { appId: app.id, sessionId: session.id, runId: ctx.runId, sha });
    return true;
  });
}

async function publish(ctx, sha) {
  const { pool, worker, session, app, steps, measure } = ctx;
  if (typeof sha !== 'string' || !SHA.test(sha) || !await eligible(pool, ctx)) return false;
  steps.fence();
  const pushed = await worker.execPushFromWorker(session.id, session.branch_name, {
    expectedSha: sha, expectedRepoUrl: app.repo_url, expectedAppId: app.id, expectedUserId: session.user_id,
    checkpoint: true,
  });
  steps.fence();
  if (pushed?.sha !== sha) return false;
  if (!await save(ctx, sha)) return false;
  if (measure) await measure(session.id, 'checkpoint_saved', sha);
  return true;
}

function canHaveDraft({ app, session, origin }) {
  return !!assignment(app) && !app.self_hosted && origin?.lane === 'live'
    && Number.isSafeInteger(origin.runId) && Number.isSafeInteger(session.id)
    && !!session.branch_name && !!session.user_id && !!app.repo_url;
}

/**
 * The first finished build, already pushed, as the draft of a build whose
 * agent saved no version of its own: with a review still to come, it is what
 * the creator can try meanwhile. Its plan may have no main action, so it is
 * only opened, not used, before the creator gets it (verify-draft.js).
 * Answers whether it was handed over.
 */
async function finished({ session, app, origin, mainAction, sha, steps, pool, measure }) {
  if (typeof sha !== 'string' || !SHA.test(sha) || !canHaveDraft({ app, session, origin })) return false;
  steps.fence();
  if (!await save({ pool, session, app, steps, runId: origin.runId, finished: true }, sha.toLowerCase())) return false;
  if (measure) await measure(session.id, 'draft_from_build', sha, null, { why: parse(mainAction) ? 'not_saved' : 'no_main_action' });
  return true;
}

async function install({ worker, containerName, session, app, origin, mainAction, steps, pool, measure }) {
  const action = parse(mainAction);
  if (!action || !canHaveDraft({ app, session, origin }) || !containerName
      || !worker.runLiveScript || !worker.execPushFromWorker) return null;
  const ctx = { worker, app, session, runId: origin.runId, action, pool, steps, measure };
  const claim = await eligible(pool, ctx);
  if (!claim) return null;
  const notices = claim.notices || undefined;
  steps.fence();
  const receipt = '/tmp/usernode-live/main-' + session.id + '-' + origin.runId;
  const source = fs.readFileSync(path.join(__dirname, '../../worker/first-action.cjs'), 'utf8');
  const args = JSON.stringify({ action, notices, branch: session.branch_name, receipt });
  await worker.runLiveScript(containerName, 'true', { files: [{ path: command, content:
    source + '\nnominate(' + args + ').catch(e => { console.error(e.message); process.exitCode = 1; });\n' }] });
  let active = true;
  const watch = async () => {
    while (active) {
      steps.fence();
      const out = await worker.runLiveScript(containerName,
        'for n in 1 2 3 4 5 6 7 8 9 10; do if [ -f "$1" ]; then head -c 41 "$1"; touch "$1.seen"; break; fi; sleep 1; done',
        { args: [receipt], timeoutMs: 15000, maxBuffer: 4096 });
      if (!active) return;
      if (out) return publish(ctx, out);
    }
  };
  return { prompt: instructions(action, notices), watch, stop() { active = false; } };
}

module.exports = { install, publish, finished };
