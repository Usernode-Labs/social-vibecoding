'use strict';

// The platform's decision for an app made on the new framework (framework
// v2, step 2: app-reviews/STEP2-BUILD-CONTRACT.md sections 1, 2 and 7;
// STEP2-BACKEND-DESIGN.md B3, B7, B11 and B14; STEP2-FRONTEND-DESIGN.md A1
// to A4). services/edge-gate.js decides WHETHER a request may reach the app
// and WHO is asking, exactly as it does for every app, and hands an allowed
// request of such an app to `answer` instead of its own 2xx. Nothing here
// runs for any other app: edge-gate.js reads which framework an app is on
// from the row it already loads (app-access.js getHostVisibility), so an old
// app's decision makes exactly today's queries, and calls in here only for
// `apps.framework = 2` (set when the project is made from the new starter,
// never from dapp.json).
//
// What the answer carries, for scripts/app-gate.js:
//
//   X-Usernode-Framework  2
//   X-Usernode-Kind       the kind of path it is for (framework2/routes.js);
//                         the gate uses it for that kind only
//   X-Usernode-Upstream   the service for that kind: the frontend server
//                         (the gate reaches it by GATE_FRONTEND_URL), the
//                         table service, or the runners (a room's: its own
//                         group of them in production). Absent for `people`,
//                         which this answers itself (framework2/people.js): the list is
//                         this answer's body, and the gate hands it on
//   X-Usernode-Pass       ONLY the pass for that kind: a frontend pass
//                         (frontend-pass.js) for a file, `tables` for a
//                         table call and /me, `watch` for /live, `fn` for a
//                         function, `room` for a room. The gate never holds a pass it does not
//                         need (B14).
//   X-Usernode-Release    the release's seq (production: apps.current_release;
//                         a preview: chat_sessions.release_seq)
//   X-Usernode-Api-Oldest the oldest API version the release serves; the
//                         gate answers 426 below it (part A4)
//   X-Usernode-Spa        1 when the release declares a single-page app
//
// and never an identity token (`X-Usernode-Identity`): a new app's backend
// never receives one. The person rides only in the pass, with their role
// (B3): `guest` (nobody), `signed_in` (an account that has not joined),
// `member` (in the app's community), `admin` (a member who is an app admin
// or the app's creator; Homeroom's own administrators are not app admins).
// On a preview the shots' fixture accounts are a member and an admin.

const PRIVATE_API_REFUSAL = Object.freeze({
  error: { code: 'forbidden', message: 'Open this app from Homeroom to use it.' },
});
const NOT_FOUND = Object.freeze({ error: { code: 'not_found', message: 'Not found.' } });

// The services each kind goes to, beside the runners (wasm-previews.js and
// wasm-production.js RUNNER_NAME). The frontend server is one for previews
// and production (it holds no person's data and serves only what a pass
// names); the gate reaches it by its own address, so this name only marks
// the answer. The table services follow the runners' and the data services'
// names, previews' and production's apart (B1).
const FRONTEND_UPSTREAM = 'usernode-frontend';
const TABLES_UPSTREAM = Object.freeze({ preview: 'usernode-wasm-tables', production: 'usernode-wasm-prod-tables' });

// The shots' fixture accounts (services/visuals.js), on previews only.
const CAPTURE_ROLES = new Map([['usernode-capture', 'member'], ['usernode-capture-admin', 'admin']]);

// A preview of a new app is its own release on its own address,
// `<slug>--s<session>`; no twin or other suffix serves one.
const PREVIEW_LABEL_RE = /^([a-z0-9-]+?)--s(\d+)$/;
const HASH_RE = /^[0-9a-f]{64}$/;

const ROLE_TTL_MS = 5 * 1000;
const CACHE_MAX = 5000;

// How long an API call's decision may use the release pointer it read last
// for the same app and side (releaseOf). Reading it fresh for every table
// read was the one cost that put a 200-row read at Node's line (1.01 times,
// wasm-bench/TABLES-CPU-RESULTS.md); a second is a few requests of a busy
// app. Pages and files still read it fresh.
const POINTER_TTL_MS = 1000;

const releaseRows = new Map(); // `${appId}:${seq}` -> release (rows never change)
const pointers = new Map(); // `${appId}:${sessionId}` -> { at, seq, db }
const roles = new Map(); // `${appId}:${uid}:${preview}` -> { at, value }

function boundedSet(map, key, value) {
  if (map.size >= CACHE_MAX) map.clear();
  map.set(key, value);
}

function resetForTest() {
  releaseRows.clear();
  pointers.clear();
  roles.clear();
}

/**
 * The release an address serves now, with what a pass needs from it, or
 * null. For a page or a file the pointer is read fresh every time: it moves
 * with the oldest served API version in one transaction (part A4), so a page
 * reloaded after a 426 never gets a frontend that is still too old. An API
 * call (`kept`) may use the pointer read for the same app and side within
 * POINTER_TTL_MS: a call sent with the release before, as the pointer moves,
 * meets a renamed or dropped column, is answered 503 and is retried with a
 * fresh decision (B8; app-gate.js forgetDecision). The release row itself
 * never changes once made, so it is kept.
 *
 * The declarations stay out of it: their readers fetch them by hash.
 * `module` is the SHA-256 of the release's functions module, null for a
 * release with no server functions, and `spa` is true for a frontend that
 * declares itself a single-page app (part A2).
 */
async function releaseOf(pool, { appId, sessionId = null, kept = false }) {
  let seq = null;
  let db = null;
  const pointerKey = `${appId}:${sessionId ?? ''}`;
  const hit = kept ? pointers.get(pointerKey) : null;
  const fromKept = !!hit && Date.now() - hit.at < POINTER_TTL_MS;
  if (fromKept) {
    ({ seq, db } = hit);
  } else if (sessionId == null) {
    const { rows } = await pool.query('SELECT current_release FROM apps WHERE id = $1', [appId]);
    seq = rows[0]?.current_release ?? null;
  } else {
    const { rows } = await pool.query(
      `SELECT release_seq, wasm_twin ->> 'db' AS db FROM chat_sessions WHERE id = $1 AND app_id = $2`,
      [sessionId, appId]);
    seq = rows[0]?.release_seq ?? null;
    // A preview's database is named as a twin's is (B11), and recorded where
    // the preview machine records a twin's (chat_sessions.wasm_twin).
    db = rows[0]?.db || null;
  }
  if (!fromKept) boundedSet(pointers, pointerKey, { at: Date.now(), seq, db });
  if (!Number.isSafeInteger(Number(seq)) || Number(seq) <= 0) return null;
  const key = `${appId}:${Number(seq)}`;
  let release = releaseRows.get(key);
  if (!release) {
    const { rows } = await pool.query(
      "SELECT to_jsonb(r) - 'declarations' AS release FROM releases r WHERE app_id = $1 AND seq = $2", [appId, Number(seq)]);
    const r = rows[0]?.release;
    if (!r) return null;
    release = Object.freeze({
      seq: Number(r.seq),
      frontendHash: String(r.frontend_hash || ''),
      declarationsHash: String(r.declarations_hash || ''),
      apiVersion: Number(r.api_version),
      oldest: Number(r.oldest_api_version),
      spa: r.spa === true,
      module: r.module || null,
    });
    boundedSet(releaseRows, key, release);
  }
  return { ...release, db };
}

/**
 * Who is asking, as the role a pass carries (B3), for a person the decision
 * already let in (`uid`, or null for nobody). `{ role, user, username }`,
 * or `{ refused: true }` for somebody a private app does not let in.
 *
 * Who is let in at all is today's check (app-access.js isViewMember: not
 * blocked, the app not suspended, a member or a platform administrator on a
 * private app). Then: a person blocked from a public app, a synthetic
 * account, and a provisional username on a public app are nobody, as the
 * app's identity token withholds them (edge-gate.js mintIdentity); a member
 * of the app's community is a member (communities.isMember), and an admin
 * when they are an app admin (app_admins, from dapp.json `admins`) or its
 * creator (app-admins.js canManageApp without its platform-admin clause);
 * anyone else is signed in. An admin who has not joined is only signed in.
 */
async function roleFor(pool, { appId, viewPrivate, isProduction, uid }) {
  const nobody = { role: 'guest', user: null, username: null };
  if (!Number.isInteger(uid)) return nobody;
  const key = `${appId}:${uid}:${isProduction ? 'p' : 's'}:${viewPrivate ? 1 : 0}`;
  const hit = roles.get(key);
  if (hit && Date.now() - hit.at < ROLE_TTL_MS) return hit.value;
  const { rows } = await pool.query(
    `SELECT u.username, u.is_synthetic,
            u.username_provisional_since IS NOT NULL AS provisional,
            EXISTS (SELECT 1 FROM community_members m
                     WHERE m.community_id = a.community_id AND m.user_id = u.id) AS member,
            (COALESCE(a.created_by = u.id, false)
              OR EXISTS (SELECT 1 FROM app_admins x WHERE x.app_id = a.id AND x.user_id = u.id)) AS app_admin
       FROM users u JOIN apps a ON a.id = $1
      WHERE u.id = $2`,
    [appId, uid]);
  const row = rows[0];
  let value;
  const capture = !isProduction && row ? CAPTURE_ROLES.get(row.username) : null;
  if (!row) {
    value = viewPrivate ? { refused: true } : nobody;
  } else if (capture) {
    value = { role: capture, user: uid, username: row.username };
  } else if (!await require('../services/app-access').isViewMember(pool, appId, uid)) {
    value = viewPrivate ? { refused: true } : nobody;
  } else if (row.is_synthetic || (!viewPrivate && row.provisional)) {
    value = nobody;
  } else {
    const role = row.member ? (row.app_admin ? 'admin' : 'member') : 'signed_in';
    value = { role, user: uid, username: row.username };
  }
  boundedSet(roles, key, { at: Date.now(), value });
  return value;
}

function sendJson(res, status, body) {
  return res.status(status).type('application/json').send(JSON.stringify(body));
}

const outside = (role) => role !== 'member' && role !== 'admin';

/**
 * The pass for an API kind, signed by the side the address is on: a
 * preview's with the previews' key (wasm-previews.js), production's with
 * production's (wasm-production.js), as every Wasm pass is (contract 2).
 */
function apiPass({ kind, appId, sessionId, release, who }) {
  const scope = kind === 'live' ? 'watch' : kind;
  // Whoever the decision let in without being in the project: the app is shared with them.
  const visitor = (kind === 'tables' || kind === 'room') && outside(who.role);
  const claims = {
    appId, db: release.db, scope, role: who.role, userId: who.user,
    ...(who.username ? { username: who.username } : {}),
    ...(kind === 'live' ? {} : { declHash: release.declarationsHash }),
    ...(kind === 'fn' || kind === 'room' ? { moduleHash: release.module } : {}),
    ...(kind === 'room' ? { release: release.seq } : {}),
    ...(visitor ? { visitor } : {}),
  };
  return sessionId == null
    ? require('../services/wasm-production').signPass(claims)
    : require('../services/wasm-previews').signPass({ ...claims, sessionId });
}

/**
 * Answers an allowed request of a new-framework app (edge-gate.js `allow`).
 * `person` is the user id the decision verified for this request, or null.
 */
async function answer(pool, res, { vis, slug, label, isProduction, uri, ws = false, person = null, cacheApp = true, visit = null, visitor = false }) {
  const routes = require('../framework2/routes');
  const kind = routes.kindOf(uri);
  // A new app's one WebSocket is a room's; its lists have /live (B7).
  if (ws && kind !== 'room') return res.status(404).send('Not found');
  if (kind === 'none') return sendJson(res, 404, NOT_FOUND);

  let sessionId = null;
  if (!isProduction) {
    const m = PREVIEW_LABEL_RE.exec(String(label || ''));
    if (!m || m[1] !== slug) return res.status(404).send('Not found');
    sessionId = Number(m[2]);
  }

  const who = await roleFor(pool, { appId: vis.appId, viewPrivate: vis.viewPrivate, isProduction, uid: person });
  if (who.refused) return sendJson(res, 403, PRIVATE_API_REFUSAL);
  // A private app's files open to whoever the door let in; its data and its
  // functions only to a person the decision knows, or to somebody the
  // community lets look at it (`visitor`: a public link, edge-gate.js). They
  // are the guest a public app's visitor is.
  if (vis.viewPrivate && who.role === 'guest' && kind !== 'file' && !visitor) return sendJson(res, 403, PRIVATE_API_REFUSAL);

  const release = await releaseOf(pool, { appId: vis.appId, sessionId, kept: kind !== 'file' });
  if (!release || !HASH_RE.test(release.frontendHash)) {
    return kind === 'file' ? res.status(404).send('Not found') : sendJson(res, 404, NOT_FOUND);
  }

  return serve(pool, res, { vis, slug, kind, uri, sessionId, release, who, isProduction, cacheApp, visit });
}

// The verified view and the live login were checked on this request.
// The creator is a community member and the project admin, as in roleFor.
function creatorDraft(pool, res, d, { kind, uri, visit = null }) {
  return serve(pool, res, { vis: { appId: d.app_id }, sessionId: d.session_id, kind, uri, visit, creator: true, isProduction: false,
    who: { user: d.creator_id, role: 'admin', username: d.username },
    release: { seq: d.release_seq, frontendHash: d.frontend_hash, declarationsHash: d.declarations_hash,
      oldest: d.oldest_api_version, spa: d.spa, module: d.module, db: d.draft_db } });
}

// The probe has already checked its address, attempt and current reservation.
// It can only use the preview signer and the verifier database, for the
// release's server functions too.
function probe(res, { appId, sessionId, release, kind, uri, user }) {
  if (!['file', 'tables', 'people', 'fn'].includes(kind)) return res.status(404).send('Not found');
  return serve(null, res, { vis: { appId }, sessionId, release, kind, uri, isProduction: false,
    who: { user, role: 'member', username: 'probe' + user },
    // The check's two members are the whole project it sees.
    members: [1, 2].map(id => ({ id, username: 'probe' + id })) });
}

// A shots run's copy has checked its address, its run and who is asking
// (shots.js), and names its own people. `person` is null for a guest.
function shots(res, { appId, sessionId, release, kind, uri, person, members }) {
  return serve(null, res, { vis: { appId }, sessionId, release, kind, uri, isProduction: false,
    who: person ? { user: person.id, role: person.role, username: person.username } : { user: null, role: 'guest', username: null },
    members: members.map(({ id, username }) => ({ id, username })) });
}

async function serve(pool, res, { vis, slug, kind, uri, sessionId, release, who, isProduction, cacheApp, visit, members = null, creator = false }) {
  if (visit && sessionId && kind === 'tables' && who.user) {
    const proofs = require('../framework2-creation/preview-journey').writeReceipts(visit, who.user, sessionId, release.seq, creator ? ['creator'] : []);
    if (proofs) res.set('X-Usernode-Write-Proofs', proofs);
  }
  res.set('X-Usernode-Framework', '2');
  res.set('X-Usernode-Kind', kind);
  res.set('X-Usernode-Release', String(release.seq));
  res.set('X-Usernode-Api-Oldest', String(release.oldest));
  if (release.spa) res.set('X-Usernode-Spa', '1');

  if (kind === 'file') {
    res.set('X-Usernode-Upstream', FRONTEND_UPSTREAM);
    res.set('X-Usernode-Pass', require('./frontend-pass').signPass({ appId: vis.appId, release: release.frontendHash }));
    // Offline apps: the same rule an old app's answer carries (edge-gate.js
    // `allow`), for its files only. Each file's address is its own already
    // (content-hashed names), so no asset version is sent.
    const offlineCache = require('../services/offline-cache');
    if (isProduction && offlineCache.enabled() && cacheApp && !vis.viewPrivate) {
      const facts = await require('../services/app-access').offlineCacheFacts(pool, vis.appId);
      if (!facts.off) res.set(offlineCache.DECISION_HEADER, offlineCache.DECISION_APP);
    }
    return res.status(200).send('ok');
  }

  if (kind === 'people') {
    const people = require('../framework2/people');
    const { status, body } = await people.answer({
      role: who.role, visitor: outside(who.role), uri,
      lookup: members ? people.among(members)
        : (q) => require('../services/user-directory').listAppMembers(pool, vis.appId, q.limit, q),
    });
    return sendJson(res.set('Cache-Control', 'no-store'), status, body);
  }
  if ((kind === 'fn' || kind === 'room') && !release.module) {
    return sendJson(res, 404, { error: { code: 'not_found', message: `This app has no ${kind === 'fn' ? 'functions' : 'rooms'}.` } });
  }
  const previews = require('../services/wasm-previews');
  const production = require('../services/wasm-production');
  if (sessionId == null) {
    release.db = production.productionDb(slug);
  } else if (!previews.isTwinDb(release.db)) {
    release.db = null;
  }
  if (!release.db) {
    res.set('Retry-After', '5');
    return sendJson(res, 503, { error: { code: 'unavailable', message: 'This app is starting. Try again shortly.' } });
  }
  const side = sessionId == null ? 'production' : 'preview';
  res.set('X-Usernode-Upstream', kind === 'room' && sessionId == null ? production.ROOMS_NAME
    : kind === 'fn' || kind === 'room' ? (sessionId == null ? production : previews).RUNNER_NAME : TABLES_UPSTREAM[side]);
  res.set('X-Usernode-Pass', apiPass({ kind, appId: vis.appId, sessionId, release, who }));
  return res.status(200).send('ok');
}

module.exports = {
  POINTER_TTL_MS,
  FRONTEND_UPSTREAM, TABLES_UPSTREAM, CAPTURE_ROLES,
  creatorDraft,
  releaseOf, roleFor, answer, probe, shots, resetForTest,
};
