'use strict';

const { setTimeout: pause } = require('node:timers/promises');
const runtime = require('../services/application-runtime');
const kube = require('../services/kubernetes');
const creator = require('./creator-draft');

// The launch document contains no app data and is available before the
// handoff. The signed creator clock still runs only after verification.
async function reachable(url, headers, check, signal, get) {
  try {
    const response = await get(url, { headers, redirect: 'error', signal });
    await response.body?.cancel();
    return response.status === 200 && check(response.headers);
  } catch { return false; }
}

async function ensure(config, key, slug, spec, signal, get = fetch, delay = pause) {
  if (runtime.mode(config) !== 'kubernetes') return;
  signal?.throwIfAborted();
  const host = creator.hostname(slug, key.sessionId, key.release);
  try {
    await kube.ensureDraftIngress(config, key, [new URL(spec.url).hostname, host]);
  } catch { throw new Error('Draft ingress provisioning failed'); }

  // Ingress acceptance precedes TLS and routing propagation. Bound the wait
  // within the three-minute probe lease, leaving two minutes for Chromium.
  const deadline = AbortSignal.timeout(25000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let verifier, launch;
  for (let i = 0; i < 12 && !stop.aborted; i++) {
    const attempt = AbortSignal.any([stop, AbortSignal.timeout(3000)]);
    [verifier, launch] = await Promise.all([
      reachable(spec.url + '?un-observe=1', { authorization: 'DraftProbe ' + spec.writer },
        h => h.get('server-timing') === 'hr-release;desc="' + key.release + '"', attempt, get),
      reachable('https://' + host + creator.START, {},
        h => h.get('content-security-policy')?.includes("default-src 'none'") && h.get('content-type')?.startsWith('text/html'), attempt, get),
    ]);
    if (verifier && launch && !stop.aborted) return;
    if (i < 11) await delay(1000, undefined, { signal: stop }).catch(() => {});
  }
  signal?.throwIfAborted();
  throw new Error(!verifier ? 'Draft verifier route unavailable' : 'Draft creator route unavailable');
}

async function sweep(config, pool) {
  if (runtime.mode(config) !== 'kubernetes') return;
  await kube.sweepDraftIngresses(config, async (app, session, release) => {
    const { rowCount } = await pool.query(`SELECT 1 FROM first_build_drafts WHERE app_id=$1 AND session_id=$2
      AND prepared_release=$3 AND retired_at IS NULL AND cleaned_at IS NULL`, [app, session, release]);
    return rowCount > 0;
  });
}

module.exports = { ensure, sweep };
