'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const manager = require('../services/db-manager');
const schema = require('../framework2/schema');
const { run } = require('../framework2/schema/run');
const drafts = require('./drafts');
const access = require('./probe-access');
const planning = require('./planning');
const { isShared } = require('../framework2/sharing');

/** The tables whose rows a member who has nothing to do with them does not see, which the second person of the browser check must not. */
function hiddenTables({ tables }) {
  return Object.keys(tables).filter((name) => {
    const { read, access: rights } = tables[name];
    return isShared(tables[name]) ? !rights.read.any.includes('members') : read !== 'members';
  });
}

async function clean(db, release, hash, declarations) {
  if (!manager.previewServerConfigured() || !require('../services/wasm-previews').isTwinDb(db)) return false;
  return manager.withAdminClient(db, client => schema.apply.asOwner(client, db, async () => {
    const { rows: [last] } = await run(client, `SELECT release, decl FROM public."_homeroom_schema"
      WHERE kind='switch' ORDER BY id DESC LIMIT 1`);
    if (!last || Number(last.release) !== release || last.decl !== hash) return false;
    for (const name of ['_ops', ...Object.keys(declarations.tables)]) {
      if ((await run(client, 'SELECT 1 FROM ' + schema.names.table(name) + ' LIMIT 1')).rowCount) return false;
    }
    return true;
  }), { server: manager.PREVIEW_SERVER });
}

async function browser(config, sessionId, spec, signal) {
  const script = fs.readFileSync(path.join(__dirname, '../../worker/verify-first-build.cjs'), 'utf8');
  const name = 'sv-draft-' + crypto.randomBytes(6).toString('hex');
  const options = {
    sessionId, namePrefix: name, image: process.env.UNIT_SUITE_IMAGE || 'usernode-worker:latest',
    cmd: ['node', '-e', script + '\nmain().catch(() => { process.exitCode = 1; });'],
    env: { DRAFT_PROBE: JSON.stringify(spec) }, signal, timeoutMs: 120000, maxBuffer: 16384, memory: '2g', cpus: '2',
  };
  try {
    const result = config.workerRuntime === 'kubernetes'
      ? await require('../services/kubernetes').runUnitSuiteJob(config, options)
      : await require('../services/docker').runOneShot(name, options);
    return result.stdout.trim() === 'VERIFIED ' + spec.challenge;
  } catch (err) {
    signal?.throwIfAborted();
    // Never persist job arguments, logs, credentials or app content.
    const failure = /^FAILED (startup|navigation|opening|form|create|reload|transition|result|sharing)$/.exec(String(err?.stdout || '').trim());
    const at = failure?.[1] || 'job';
    throw Object.assign(new Error('Draft browser check failed at ' + at), { stage: 'check_' + at });
  }
}

async function verify(config, pool, key, steps, signal) {
  if (process.env.USERNODE_ENV === 'staging') return { skipped: true };
  steps.fence();
  const { appId, runId, sessionId, sha, release } = key;
  const writer = crypto.randomBytes(32).toString('hex');
  const reader = crypto.randomBytes(32).toString('hex');
  const attempt = access.digest(writer);
  const { rows: [target] } = await pool.query(`UPDATE first_build_drafts d
    SET probe_writer=$6, probe_reader=$7, probe_until=now()+interval '3 minutes',
        probe_started_at=now(), probe_finished_at=NULL
    FROM current_first_build_drafts c JOIN apps a ON a.id=c.app_id
      JOIN homeroom_bot_runs r ON r.id=c.run_id
      JOIN releases l ON l.app_id=c.app_id AND l.commit_sha=c.sha AND l.seq=$5
    WHERE d.session_id=c.session_id AND c.app_id=$1 AND c.run_id=$2 AND c.session_id=$3 AND c.sha=$4
      AND c.current_build AND d.prepared_at IS NOT NULL AND d.prepared_release=l.seq
      AND d.ready_at IS NULL AND d.retired_at IS NULL
    RETURNING d.creator_id, a.slug, l.declarations, l.declarations_hash, r.plan`,
  [appId, runId, sessionId, sha, release, attempt, access.digest(reader)]);
  if (!target) return { skipped: true };
  let passed = false, why = 'outdated';
  try {
    if (!manager.previewServerConfigured() || manager.previewServerDraining()) throw new Error('Draft server unavailable');
    if (!planning.approved(target.plan, { version: 2 })) throw new Error('Missing draft approval');
    passed = await drafts.ready(pool, { ...key, creatorId: target.creator_id }, async input => {
      steps.fence();
      const spec = { url: 'https://' + access.hostname(target.slug, sessionId, release) + '/',
        action: input.action, hidden: hiddenTables(target.declarations), writer, reader, challenge: crypto.randomUUID() };
      await require('./draft-routes').ensure(config, key, target.slug, spec, signal);
      steps.fence();
      if (!await browser(config, sessionId, spec, signal)) throw new Error('Unconfirmed draft check');
      steps.fence();
      const cleanBinding = await clean(input.draftDb, release, target.declarations_hash, target.declarations);
      steps.fence();
      if (!cleanBinding) throw new Error('Draft database does not match the clean release');
      return { ...input, attempt, cleanBinding, accessible: true,
        ...(input.action ? { actionPassed: true, persisted: true, shared: true } : { opened: true }) };
    });
    if (passed) await require('./creator-draft').measure(pool, key, target.slug).catch(() => {});
    return { verified: passed };
  } catch (err) {
    why = err?.stage || 'verify';
    throw err;
  } finally {
    const last = !passed && !steps.triesLeft && !signal?.aborted;
    await pool.query(`UPDATE first_build_drafts SET probe_writer=NULL, probe_reader=NULL, probe_until=NULL,
        probe_finished_at=now(), retired_at=CASE WHEN $3 AND ready_at IS NULL THEN COALESCE(retired_at,now()) ELSE retired_at END
      WHERE session_id=$1 AND probe_writer=$2`, [sessionId, attempt, last]);
    if (last) await require('./journey').draftFailed(pool, key, why);
  }
}

module.exports = { verify, clean, hiddenTables };
