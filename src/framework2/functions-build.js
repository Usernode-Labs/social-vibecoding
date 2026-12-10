'use strict';

// A new-framework release's functions module (app framework v2, step 2:
// build contract section 9). The project's source goes to a runner's
// `/_wasm/build` as a twin's does (services/wasm-runtime.js buildModule),
// marked `x-wasm-framework: 2`: the runner bundles functions/*.js (not
// functions/_lib/) with the platform's entry into one module and answers it,
// with its SHA-256 in `x-module-sha256`. The release's normalized
// declarations travel with it so the build can check that every function
// has a declaration and every declaration a file:
//
//   x-wasm-declarations          the canonical JSON, base64url
//   x-wasm-declarations-sha256   its SHA-256 (the release's declarations_hash)
//
// The module is stored in wasm_modules as a twin's is; the release names it
// (releases.module). What the build warns of (`x-wasm-warning`: two writes
// outside db.tx, which a resend cannot keep to one) is answered with it, for
// the release to record as its event (release.js). Production's are made on production's runners only, as
// for an old app switched to Wasm. A project with no functions/ is never
// sent: its release has no module.

const crypto = require('node:crypto');
const { canonicalJson } = require('./declarations');

const BUILD_TIMEOUT_MS = 5 * 60 * 1000;
// The runner cuts its warning to 1000 characters (runtime/wasm/runner main.rs WARNING_MAX).
const WARNING_MAX = 1000;
const FUNCTIONS_DIR = 'functions/';

/** Whether a commit's tree has functions to build (any file under functions/). */
function hasFunctions(tree) {
  return tree.some((f) => typeof f.path === 'string' && f.path.startsWith(FUNCTIONS_DIR) && f.path.length > FUNCTIONS_DIR.length);
}

function runnerToken({ production = false } = {}) {
  if (production) return require('../services/wasm-production').runnerToken();
  const token = process.env.WASM_RUNNER_TOKEN || '';
  if (token.length < 32) throw new Error('WASM_RUNNER_TOKEN is not set (32 characters at least)');
  return token;
}

async function reasonOf(res) {
  const text = await res.text().catch(() => '');
  return text.slice(0, 600).trim() || `HTTP ${res.status}`;
}

/**
 * Builds and stores the module. `archive` is the commit's tree as a gzip tar
 * (wasm-runtime.sourceArchive). Answers { moduleHash, size, warning }, the
 * warning the build's text or null. A build the
 * runner refuses throws with `refused: true` and the runner's reason, which
 * is the release's failure as it stands.
 */
async function buildFunctions(config, pool, {
  app, archive, declarations, declHash, production = false, signal = null, fetchImpl = fetch,
}) {
  const kubernetes = require('../services/kubernetes');
  const ensure = production ? kubernetes.ensureWasmProduction : kubernetes.ensureWasmBackends;
  if (typeof ensure === 'function') await ensure(config);
  const { bytes, moduleHash, warning } = await compileFunctions({
    origin: kubernetes.wasmRunnerOrigin(config, { production }), token: runnerToken({ production }),
    archive, declarations, declHash, signal, fetchImpl,
  });
  const runtime = require('../services/wasm-runtime').moduleRuntime(bytes);
  await pool.query(
    `INSERT INTO wasm_modules (sha256, bytes, size, app_id, runtime) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (sha256) DO UPDATE SET used_at = NOW(), runtime = EXCLUDED.runtime`,
    [moduleHash, bytes, bytes.length, app.id, runtime]);
  return { moduleHash, size: bytes.length, warning };
}

// Shared by a hosted release and the dev host. Each owns its module store.
async function compileFunctions({ origin, token, archive, declarations, declHash, signal = null, fetchImpl = fetch }) {
  const json = canonicalJson(declarations);
  const res = await fetchImpl(`${origin}/_wasm/build`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/gzip',
      'x-wasm-framework': '2',
      'x-wasm-declarations': Buffer.from(json, 'utf8').toString('base64url'),
      'x-wasm-declarations-sha256': declHash,
    },
    body: archive,
    signal: signal ? AbortSignal.any([AbortSignal.timeout(BUILD_TIMEOUT_MS), signal]) : AbortSignal.timeout(BUILD_TIMEOUT_MS),
  });
  if (res.status === 422) throw Object.assign(new Error(`The functions were refused: ${await reasonOf(res)}`), { refused: true });
  if (!res.ok) throw new Error(`The functions build failed: ${await reasonOf(res)}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const moduleHash = crypto.createHash('sha256').update(bytes).digest('hex');
  const said = String(res.headers.get('x-module-sha256') || '').toLowerCase();
  if (said && said !== moduleHash) throw new Error('The functions build answered a module that does not match its hash');
  const warning = String(res.headers.get('x-wasm-warning') || '').trim().slice(0, WARNING_MAX) || null;
  return { moduleHash, bytes, warning };
}

module.exports = { FUNCTIONS_DIR, hasFunctions, buildFunctions, compileFunctions };
