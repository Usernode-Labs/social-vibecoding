// "Nothing kept in memory between requests": does this proposal's server code
// keep a value in memory from one request to the next? One synthetic row in
// the proposal checks run, for an app on the Wasm production list.
//
// Why a check. On Wasm an app runs as several warm instances, each with its
// own module variables, so a value one request leaves in one for the next is
// one copy's (app-reviews/wasm-bench/STATE-PLAN.md, "Guards"). An app on the
// list whose change brings such a value back would go back to Node at its
// release (wasm-production.js reads the same thing before it moves the app
// to a new release). This row says so before the vote, naming each variable
// and where it is written, so the agent moves it to homeroom/state or the
// database while the change is still being made.
//
// What it reads. The proposal's commit, checked out the way the Wasm switch
// checks out a release (wasm-production.js checkoutCommit), read by
// wasm-state-guard.js: the whole server code the module is made of, not only
// the lines the change adds, because a write the change adds may be to a
// variable it did not.
//
// Scope: an app with a row on the Wasm production list (`wasm_production`),
// whether Wasm serves it now or not. Any other app, and the platform's own
// repository, gets no row.
//
// Always blocking, with no off switch, like the build-output row: the code
// would not run right on Wasm. A variable that truly belongs to one copy
// passes with its comment ("// homeroom: per instance, <why>").
//
// Fails OPEN. A checkout error yields a pass row that says it was not
// checked. This row must never turn checks red for infrastructure reasons.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./logger');

const WASM_STATE_CHECK_NAME = 'Nothing kept in memory between requests';
const WASM_STATE_CHECK_PATH = 'server code';
// Synthetic-row index namespace: -1 the missing-advisory rollup, -2 the
// over-ceiling guard (visuals.js), -3 the unit suite, -4 the asset route,
// -5 the Content rules review, -6 render health, -7 the sign-in token order,
// -8 the outside-script check, -9 the build-output check.
const WASM_STATE_CHECK_INDEX = -10;
const REASON_MAX = 900;
const CACHE_MAX = 500;

function clip(text, n = REASON_MAX) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// Pure: the row the checks pipeline consumes. `reason` is the guard's words
// for what it found (null: nothing); a pass says `note` when it is not a
// plain pass.
function shapeRow({ reason = null, note = '', checkedSha = null }) {
  const flagged = !!reason;
  return {
    index: WASM_STATE_CHECK_INDEX,
    name: WASM_STATE_CHECK_NAME,
    path: WASM_STATE_CHECK_PATH,
    status: flagged ? 'fail' : 'pass',
    advisory: !flagged,
    consoleErrors: [],
    failureReason: flagged ? clip(reason) : '',
    summary: flagged ? '' : (note || 'Passes'),
    ...(checkedSha ? { checkedSha: String(checkedSha).toLowerCase() } : {}),
  };
}

const cache = new Map();
function cacheKey(sessionId, sha) { return `${sessionId}:${String(sha).toLowerCase()}`; }
function remember(key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

async function storedVerdict(pool, sessionId, sha) {
  if (!pool || !sessionId || !sha) return null;
  try {
    const { rows } = await pool.query('SELECT test_results FROM chat_sessions WHERE id = $1', [sessionId]);
    const results = Array.isArray(rows[0]?.test_results) ? rows[0].test_results : [];
    return results.find((r) => r && r.name === WASM_STATE_CHECK_NAME
      && r.checkedSha && String(r.checkedSha).toLowerCase() === String(sha).toLowerCase()) || null;
  } catch {
    return null;
  }
}

// Whether the app is on the Wasm production list. A failed read is "no".
async function onWasmList(pool, appId) {
  try {
    const { rows } = await pool.query('SELECT 1 FROM wasm_production WHERE app_id = $1', [appId]);
    return rows.length > 0;
  } catch {
    return false;
  }
}

function isSelfApp(config, appSlug) {
  const slug = String(config?.selfAppSlug || '');
  return !!slug && slug === String(appSlug || '');
}

/**
 * Check one proposal head of `app` ({ id, slug, repo_url }). Returns { row }
 * or null when the check does not apply. Never throws.
 *
 * deps are injectable for tests: { checkout(app, sha, dir), verdict(dir) }.
 */
async function maybeRunWasmStateCheck({ config = null, pool, sessionId, app, commitHash, deps = {} } = {}) {
  try {
    if (!app || !app.id || !commitHash || !app.repo_url) return null;
    if (isSelfApp(config, app.slug)) return null;
    if (!(await onWasmList(pool, app.id))) return null;

    const key = cacheKey(sessionId, commitHash);
    if (cache.has(key)) return { row: cache.get(key) };
    const stored = await storedVerdict(pool, sessionId, commitHash);
    if (stored) {
      remember(key, stored);
      return { row: stored };
    }

    const checkout = deps.checkout || require('./wasm-production').checkoutCommit;
    const verdict = deps.verdict || require('./wasm-state-guard').verdict;
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `usernode-wasm-state-${app.id}-`));
    try {
      try {
        await checkout(app, String(commitHash).toLowerCase(), dir);
      } catch (err) {
        log.warn('wasm-state-check', 'Could not check the commit out (failing open)', { sessionId, err: err.message });
        return { row: shapeRow({ note: 'Passes (not checked: the change could not be read)' }) };
      }
      const reason = verdict(dir);
      const row = shapeRow({ reason, checkedSha: commitHash });
      remember(key, row);
      log.info('wasm-state-check', 'Server code read for state kept between requests', {
        sessionId, app: app.slug, commit: String(commitHash).slice(0, 7), flagged: !!reason,
      });
      return { row };
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    log.warn('wasm-state-check', 'State check failed (failing open)', { sessionId, err: err && err.message });
    return null;
  }
}

function _resetCache() { cache.clear(); }

module.exports = {
  WASM_STATE_CHECK_NAME, WASM_STATE_CHECK_PATH, WASM_STATE_CHECK_INDEX,
  shapeRow, maybeRunWasmStateCheck, _resetCache,
};
