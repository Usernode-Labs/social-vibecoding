'use strict';

// The before and after copies of a shots run (services/shots-environment.js),
// for an app made on the new framework (`apps.framework = 2`).
//
// An older app's copies are two containers over two clones of production's
// database. A new app has neither an image nor a database that can be cloned
// (its functions are walled off from every login: framework2/schema/wall.js),
// and needs neither: what serves it is a release, its stored frontend and its
// declared tables. So each side is made the way a preview is (release.js):
//
//   * the release of the side's exact commit. The preview made the after
//     side's and production the before side's, so a run usually builds
//     nothing; a commit with no release yet gets one;
//   * an empty database of the side's own on the preview server, with that
//     release's tables. A preview starts empty too, so the shots agent makes
//     what it needs in the app, the same way on both sides;
//   * an address of the side's own, `<slug>--s<session>--b<run>` for before
//     and `--h<run>` for after (`<run>` is the run id's first 8 characters),
//     behind the app gate like every new app's address. The shots browser
//     opens it under a private name instead (BROWSER_DOMAIN), which its
//     proxy sends on to this address.
//
// Nothing records the pair: the address names its run and side, the run's row
// names the commit, and the database's name comes from both. So the address
// answers only while its run is under way, and whatever a process that died
// left is found again by name.
//
// Three people exist there: the run's fixture accounts (services/
// shots-identities.js). They are who may sign in and all the project's people
// list names, so no real member is ever in a shot.

const crypto = require('crypto');

const SIDES = Object.freeze(['base', 'head']);
const LETTER = Object.freeze({ base: 'b', head: 'h' });
const LABEL_RE = /--s([1-9]\d{0,9})--([bh])([0-9a-f]{8})$/;
const RUN_RE = /^[0-9a-f]{32}$/;
const MAX_LABEL = 63;
// The domain the shots browser opens the copies under. A copy answers over
// https only, and the browser must open it over http, for its proxy to read
// each request and sign it in. Chromium never asks for http on a domain in
// its HSTS preload list, which holds whole top-level domains (.dev, .app):
// the first run on Homeroom's own previews domain, 21 Dec 2026, went to
// https and never signed in. A private name is on no such list; the proxy
// sends it on to the copy's real address (worker/shots-origin-proxy.js
// SHOTS_PAIR_DOMAIN).
const BROWSER_DOMAIN = 'shots.internal';

// Every run under way with the commits it compares: a proposal's own, and a
// shots eval's trial (its attempt id names its copies).
const ACTIVE_RUNS = `
  SELECT id, session_id, base_sha, head_sha FROM shot_runs
   WHERE state IN ('planned', 'provisioning', 'exploring', 'replaying', 'reviewing')
  UNION ALL
  SELECT attempt_id, session_id, base_sha, head_sha FROM shots_eval_trials
   WHERE state IN ('provisioning', 'exploring', 'reviewing') AND attempt_id IS NOT NULL`;

const dbManager = () => require('../services/db-manager');
const release = () => require('./release');

function checked(runId, side) {
  if (!RUN_RE.test(String(runId || '')) || !SIDES.includes(side)) throw new Error('A shots copy needs a run and a side');
}

/** The side's address label after the project's slug. */
function suffix(sessionId, runId, side) {
  checked(runId, side);
  return `s${Number(sessionId)}--${LETTER[side]}${runId.slice(0, 8)}`;
}

function hostname(slug, sessionId, runId, side) {
  const tail = suffix(sessionId, runId, side);
  if (`${slug}--${tail}`.length > MAX_LABEL) throw new Error('This project\'s address is too long for before and after copies');
  return require('../services/caddy').stagingHostname(slug, tail);
}

/** The domain the copies' real addresses are on, which the shots proxy sends their private names to. */
function upstreamDomain() {
  const caddy = require('../services/caddy');
  return caddy.USERNODE_PREVIEWS_DOMAIN || caddy.USERNODE_APPS_DOMAIN;
}

/** The address the shots browser opens a side at: its own label, on the private domain. */
function browserOrigin(host) {
  return `http://${String(host).split('.')[0]}.${BROWSER_DOMAIN}`;
}

/** `{ sessionId, side, run }` (`run`: 8 characters of its id), or null for any other address. */
function readLabel(label) {
  const m = LABEL_RE.exec(String(label || ''));
  return m ? { sessionId: Number(m[1]), side: m[2] === 'b' ? 'base' : 'head', run: m[3] } : null;
}

/** The side's database, named as a preview's is (wasm-previews.js): the pass and the data service take no other. */
function databaseName(slug, sessionId, runId, side) {
  checked(runId, side);
  // A name made from less would be nobody's, and removing it would look like a cleanup.
  if (!slug || !(Number(sessionId) > 0)) throw new Error('A shots copy needs its project and session');
  const tag = crypto.createHash('sha256').update(`shots:${runId}:${side}`).digest('hex').slice(0, 6);
  const name = require('../services/wasm-previews')
    .twinDb(`app_${String(slug).toLowerCase().replace(/[^a-z0-9_]/g, '_')}_staging_s${Number(sessionId)}_${tag}`);
  if (!name) throw new Error('This project\'s name leaves no room for a shots database');
  return name;
}

/** The databases of the runs under way, which the sweep of unused preview databases leaves alone. */
async function activeDatabases(pool) {
  const { rows } = await pool.query(
    `SELECT r.id, r.session_id, a.slug FROM (${ACTIVE_RUNS}) r
       JOIN chat_sessions s ON s.id = r.session_id JOIN apps a ON a.id = s.app_id
      WHERE a.framework = 2`);
  return rows.filter((r) => RUN_RE.test(r.id))
    .flatMap((r) => SIDES.map((side) => databaseName(r.slug, r.session_id, r.id, side)));
}

// ── Making the pair ──────────────────────────────────────────────────────

/**
 * The release of a commit: the newest the project has of it (one whose
 * functions module was swept is made again), else one made
 * now. It is compared with nothing: what a change may do to the release
 * serving now is the preview's and production's to judge, and an older
 * commit would be refused for it.
 */
async function releaseOfCommit(config, pool, appId, sha) {
  const { rows: [app] } = await pool.query(
    'SELECT id, slug, name, repo_url, framework, tables_starter FROM apps WHERE id = $1', [appId]);
  const { rows: [known] } = await pool.query(
    `SELECT seq FROM releases r WHERE app_id = $1 AND commit_sha = $2
        AND (module IS NULL OR EXISTS (SELECT 1 FROM wasm_modules m WHERE m.sha256 = r.module))
      ORDER BY seq DESC LIMIT 1`, [appId, sha]);
  let seq = known ? Number(known.seq) : null;
  if (!seq) {
    const source = await release().io.readCommit(config, app, { sha });
    seq = (await release().buildRelease(config, pool, { app, source, base: undefined, isProduction: false })).seq;
  }
  return release().releaseRow(pool, appId, seq);
}

/** What each side is, before anything is made: its release, database and address. */
async function prepare(config, pool, { app, session, runId, shas }) {
  if (require('../services/application-runtime').mode(config) !== 'kubernetes') {
    throw new Error('An app on the new framework has before and after copies only on Kubernetes');
  }
  const sides = {};
  for (const side of SIDES) {
    const made = await releaseOfCommit(config, pool, app.id, shas[side]);
    sides[side] = {
      release: made,
      dbName: databaseName(app.slug, session.id, runId, side),
      host: hostname(app.slug, session.id, runId, side),
      // What was served, as an image's digest says it for an older app.
      imageDigest: `sha256:${made.frontendHash}`,
    };
  }
  return sides;
}

// A new address takes a few seconds to be routed. The page itself says which
// release answered, so an address that still serves something else waits.
async function reachable(side, token, { signal, get = fetch, pause, tries = 60 }) {
  for (let i = 0; i < tries; i += 1) {
    signal?.throwIfAborted();
    try {
      const response = await get(`https://${side.host}/?un-observe=1`, {
        headers: { 'x-usernode-token': token }, redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
      if (response.status === 200 && response.headers.get('server-timing') === `hr-release;desc="${side.release.seq}"`) return;
    } catch { /* Not routed yet. */ }
    await pause(1000);
  }
  throw new Error('The before and after copies did not answer at their addresses');
}

/**
 * Both databases, made new with their release's tables, and both addresses
 * answering. `guard` is asked before each step that makes something. Answers
 * the origins the shots browser opens: plain http under the private domain,
 * which its proxy sends on to the real https address (BROWSER_DOMAIN).
 */
async function start(config, pool, { app, sessionId, runId, sides }, {
  guard = null, onProgress = null, signal = null,
  get = fetch, pause = require('node:timers/promises').setTimeout,
} = {}) {
  const dbm = dbManager();
  if (!dbm.previewServerConfigured()) throw new Error('The preview database server is not taking copies');
  const server = dbm.PREVIEW_SERVER;
  for (const side of SIDES) {
    await guard?.(`create_${side}`);
    onProgress?.({ stage: `create_${side}` });
    const { dbName, release: r } = sides[side];
    try {
      await dbm.dropDatabase(dbName, { strict: true, server, framework: 2 });
      await dbm.createFramework2Database(dbName, { server });
      await dbm.applyFramework2Schema(dbName, { declarations: r.declarations, declHash: r.declHash, release: r.seq }, { server });
    } catch (err) {
      // The database server's failure, not the change's: the run may be tried again.
      throw require('../services/shots-environment').platformFaultError(err, 'database');
    }
  }
  await guard?.('deploy_pair');
  onProgress?.({ stage: 'deploy_pair' });
  const { member } = await require('../services/shots-identities').mintShotsAuthTokens(pool, app.id);
  await Promise.all(SIDES.map(async (side) => {
    await require('../services/kubernetes').applyShotsIngress(config, {
      app, sessionId, runId, side, hostname: sides[side].host,
    });
    await reachable(sides[side], member, { signal, get, pause });
  }));
  return Object.fromEntries(SIDES.map((side) => [side, browserOrigin(sides[side].host)]));
}

/** Everything run `runId` may have left, by name. Answers the errors; what is already gone is not one. */
async function remove(config, { runId, slug, sessionId }) {
  const environment = require('../services/shots-environment');
  const errors = [];
  for (const side of SIDES) {
    await environment.removeRuntime(config, {
      runtimeKind: 'kubernetes', runtimeName: environment.runtimeName(runId, side, 'kubernetes'),
    }).catch((err) => errors.push(err));
    await dbManager().dropDatabase(databaseName(slug, sessionId, runId, side), { strict: true, framework: 2 })
      .catch((err) => errors.push(err));
  }
  return errors;
}

// ── The app gate's answer ────────────────────────────────────────────────

/**
 * The people of a copy, by id, as the pass and the people list name them: a
 * member, the project's admin, and a second member for what one person shares
 * with another. The third is in no table (services/shots-fixtures.js).
 */
async function people(pool) {
  const visuals = require('../services/visuals');
  const fixtures = require('../services/shots-fixtures');
  const { rows } = await pool.query('SELECT id, username FROM users WHERE username = ANY($1::text[])',
    [[visuals.CAPTURE_USERNAME, visuals.CAPTURE_ADMIN_USERNAME]]);
  return new Map([
    ...rows.map((r) => ({ id: Number(r.id), username: r.username,
      role: r.username === visuals.CAPTURE_ADMIN_USERNAME ? 'admin' : 'member' })),
    { id: fixtures.FULL_ADMIN_USER_ID, username: fixtures.FULL_ADMIN_USERNAME, role: 'member' },
  ].map((p) => [p.id, p]));
}

/**
 * Whether this request may reach a copy, and as whom (services/edge-gate.js
 * hands it every request for one). The identity is the run's own token, a
 * preview identity for this project (platform-jwt.js): any other person's is
 * nobody here. Nobody is a guest of a public project and refused on a private
 * one, as on the project's own address.
 */
async function answer(pool, req, res, { slug, label, uri, ws }) {
  const deny = () => res.status(404).send('Not found');
  const named = readLabel(label);
  const kind = require('../framework2/routes').kindOf(uri);
  if (!named || (ws && kind !== 'room') || kind === 'none' || named.sessionId > 2147483647) return deny();
  const { rows: [r] } = await pool.query(
    `SELECT a.id AS app_id, a.view_visibility, r.id AS run, l.seq, l.frontend_hash, l.declarations_hash,
            l.oldest_api_version, l.spa, l.module
       FROM (${ACTIVE_RUNS}) r
       JOIN chat_sessions s ON s.id = r.session_id
       JOIN apps a ON a.id = s.app_id
       JOIN LATERAL (SELECT * FROM releases WHERE app_id = a.id
                      AND commit_sha = CASE WHEN $4 = 'base' THEN r.base_sha ELSE r.head_sha END
                      ORDER BY seq DESC LIMIT 1) l ON true
      WHERE r.session_id = $2 AND left(r.id, 8) = $3 AND a.slug = $1 AND a.framework = 2
        AND a.moderation_suspended_at IS NULL`,
    [slug, named.sessionId, named.run, named.side]);
  if (!r) return deny();
  const jwt = require('../services/platform-jwt');
  const token = req.headers['x-usernode-token'] || new URL(uri, 'http://app.invalid').searchParams.get('token') || '';
  const claims = token ? jwt.orNull(() => jwt.verifyAppIdentityToken(String(token), { appId: r.app_id, previewOnly: true })) : null;
  const everyone = await people(pool);
  const person = claims ? everyone.get(claims.id) || null : null;
  if (!person && r.view_visibility !== 'public') return res.status(403).send('Forbidden');
  return require('./decision').shots(res, {
    appId: r.app_id, sessionId: named.sessionId, kind, uri, person, members: [...everyone.values()],
    release: { seq: Number(r.seq), frontendHash: r.frontend_hash, declarationsHash: r.declarations_hash,
      oldest: Number(r.oldest_api_version), spa: r.spa === true, module: r.module, db: databaseName(slug, named.sessionId, r.run, named.side) },
  });
}

module.exports = {
  SIDES, BROWSER_DOMAIN, hostname, upstreamDomain, browserOrigin, readLabel, databaseName, activeDatabases, releaseOfCommit, prepare, start, remove, people, answer,
};
