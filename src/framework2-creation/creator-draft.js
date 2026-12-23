'use strict';

const { createHash, randomBytes } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { readSessionCookie } = require('../services/browser-session-cookies');
const { stagingHostname, USERNODE_DOMAIN } = require('../services/caddy');
const routes = require('../framework2/routes');
const decision = require('../framework2-platform/decision');
const { nativeWebSessionIsLive } = require('../services/web-session-auth');
const metrics = require('./creator-delivery');

const COOKIE = '__Host-hr_draft';
const START = '/_homeroom/draft-start';
const hostname = (slug, session, release) => stagingHostname(slug, 's' + session + '--d' + release);
const digest = token => createHash('sha256').update(token).digest('hex');
function sign(data, purpose, seconds) {
  return jwt.sign(data, process.env.EDGE_JWT_SECRET, { algorithm: 'HS256', audience: 'creator-draft-' + purpose,
    expiresIn: seconds, jwtid: randomBytes(16).toString('hex') });
}
function read(token, purpose, host) {
  try {
    const c = jwt.verify(token, process.env.EDGE_JWT_SECRET, {
      algorithms: ['HS256'], audience: 'creator-draft-' + purpose,
    });
    return c.host === host ? c : null;
  } catch { return null; }
}

// Neither the current build session nor its mutable staging pointer identifies
// the draft. A verified prior attempt may still own the temporary database.
async function discover(pool, appId, userId) {
  const { rows: [d] } = await pool.query(`SELECT session_id AS "sessionId", release_seq AS release, sha
    FROM verified_first_build_drafts WHERE app_id=$1 AND creator_id=$2`, [appId, userId]);
  return d || null;
}

async function current(pool, { sessionId, release, sha, uid, sid }) {
  const { rows: [d] } = await pool.query(`SELECT d.*, a.slug, u.username,
      l.frontend_hash, l.declarations_hash, l.oldest_api_version, l.spa, l.module
    FROM verified_first_build_drafts d JOIN apps a ON a.id=d.app_id
    JOIN users u ON u.id=d.creator_id
    JOIN releases l ON l.app_id=d.app_id AND l.seq=d.release_seq AND l.commit_sha=d.sha
    WHERE d.session_id=$1 AND d.release_seq=$2 AND d.sha=$3 AND d.creator_id=$4
      AND (a.view_visibility <> 'public' OR u.username_provisional_since IS NULL)
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=d.creator_id
        AND s.expires_at>now() AND ${nativeWebSessionIsLive('s')} AND encode(sha256(s.token::bytea),'hex')=$5)`,
  [sessionId, release, sha, uid, sid]);
  return d;
}

async function launch(pool, req, res) {
  res.set('Cache-Control', 'no-store');
  const deny = () => res.sendStatus(404);
  const sessionId = Number(req.params.id);
  const { release, sha, kind } = req.body || {};
  const token = readSessionCookie(req);
  if (process.env.USERNODE_ENV === 'staging' || req.query.demo || req.headers.authorization
      || req.headers['sec-fetch-site'] !== 'same-origin' || !token || !req.user?.id
      || !Number.isSafeInteger(sessionId) || !Number.isSafeInteger(release)
      || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) return deny();
  const identity = { sessionId, release, sha, uid: req.user.id, sid: digest(token) };
  const d = await current(pool, identity);
  if (!d) return deny();
  if (kind === 'observe') {
    await metrics.observe(pool, d, req.body).catch(() => {});
    return res.sendStatus(204);
  }
  if (kind !== 'open') return deny();
  const host = hostname(d.slug, sessionId, release);
  const visit = await metrics.visit(pool, d).catch(() => null);
  const grant = sign({ ...identity, host, app: d.app_id, run: d.run_id }, 'launch', 45);
  return res.json({ url: 'https://' + host + START, grant, visit });
}

// A platform-owned document trades a one-time grant before loading any app
// code. No credential in navigation history, query logs or referrers.
function bootstrap(res) {
  const origin = 'https://' + USERNODE_DOMAIN;
  const nonce = randomBytes(18).toString('base64');
  res.set('Content-Security-Policy', "default-src 'none'; connect-src 'self'; script-src 'nonce-" + nonce
    + "'; base-uri 'none'; frame-ancestors " + origin);
  res.set('X-Usernode-Draft-Start', '1');
  return res.status(200).type('html').send(`<!doctype html><script nonce="${nonce}">
    const channel = new MessageChannel();
    channel.port1.onmessage = async ({data}) => {
      channel.port1.close();
      try {
        const response = await fetch(location.pathname, {method:'POST', redirect:'manual',
          headers:{Authorization:'DraftLaunch '+data.grant}});
        if (response.type === 'opaqueredirect' && (await fetch('/_homeroom/v1/me', {cache:'no-store'})).ok) {
          parent.postMessage({draftAccepted:true}, ${JSON.stringify(origin)});
          location.replace(data.observe ? '/?un-observe=1' : '/');
          return;
        }
      } catch {}
      parent.postMessage({draftFailed:true}, ${JSON.stringify(origin)});
    };
    parent.postMessage({draftStart:true}, ${JSON.stringify(origin)}, [channel.port2]);
  </script>`);
}

// After verification, measure only HEAD of this exact index. This credential
// cannot read a body, reach a table, or turn into a creator cookie.
async function measure(pool, key, slug, get = fetch) {
  const { sessionId, release, appId, runId, sha } = key;
  if (!await metrics.record(pool, sessionId, 'creator_ready')) return;
  const host = hostname(slug, sessionId, release);
  const token = sign({ host, sessionId, release, appId, runId, sha }, 'clock', 10);
  const response = await get('https://' + host + '/?un-observe=1', {
    method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: 'DraftClock ' + token, 'cache-control': 'no-cache' },
  });
  if (response.status === 200 && response.headers.get('server-timing') === 'hr-release;desc="' + release + '"') {
    await metrics.record(pool, sessionId, 'creator_servable');
  }
}

async function answer(pool, req, res, { host, slug, uri, method, ws }) {
  const deny = () => res.status(404).send('Not found');
  if (ws || process.env.USERNODE_ENV === 'staging' || req.headers['x-usernode-gate'] !== 'draft-v1'
      || req.headers['service-worker'] || req.headers['sec-fetch-dest'] === 'serviceworker') return deny();
  res.set('X-Usernode-Draft', '1');
  res.set('Referrer-Policy', 'no-referrer');
  if (uri === START && method === 'GET') return bootstrap(res);
  if (method === 'HEAD' && uri === '/?un-observe=1' && req.headers.authorization) {
    const clock = read(/^DraftClock (\S+)$/.exec(req.headers.authorization)?.[1], 'clock', host);
    if (!clock || hostname(slug, clock.sessionId, clock.release) !== host) return deny();
    const { rows: [d] } = await pool.query(`SELECT d.app_id,d.session_id,d.release_seq,l.frontend_hash,l.oldest_api_version
      FROM verified_first_build_drafts d JOIN releases l ON l.app_id=d.app_id AND l.seq=d.release_seq AND l.commit_sha=d.sha
      JOIN apps a ON a.id=d.app_id
      WHERE d.app_id=$1 AND d.run_id=$2 AND d.session_id=$3 AND d.sha=$4 AND d.release_seq=$5 AND a.slug=$6`,
    [clock.appId, clock.runId, clock.sessionId, clock.sha, clock.release, slug]);
    if (!d) return deny();
    return decision.creatorDraft(pool, res, d, { kind: 'file', uri });
  }
  const exchange = uri === START && method === 'POST';
  const kind = routes.kindOf(uri);
  const write = !['GET','HEAD'].includes(method);
  if (write && req.headers.origin !== 'https://' + host) return deny();
  if (!exchange && (!['file','tables','people','live','fn'].includes(kind) || (write && !['tables','fn'].includes(kind))
      || req.headers.authorization || req.headers['x-usernode-token'])) return deny();
  const c = exchange ? read(/^DraftLaunch (\S+)$/.exec(req.headers.authorization || '')?.[1], 'launch', host)
    : read(req.cookies?.[COOKIE], 'access', host);
  if (!c || hostname(slug, c.sessionId, c.release) !== host) return deny();
  const d = await current(pool, c);
  if (!d || d.slug !== slug || d.app_id !== c.app || d.run_id !== c.run) return deny();
  if (exchange) {
    if (!await require('../services/edge-gate').redeemOnce(pool, c.jti, c.exp)) return deny();
    const { sessionId, release, sha, uid, sid, app, run } = c;
    res.cookie(COOKIE, sign({ sessionId, release, sha, uid, sid, app, run, host }, 'access', 3600),
      { secure: true, httpOnly: true, path: '/', sameSite: 'none', partitioned: true, maxAge: 3600000 });
    return res.redirect(303, '/');
  }
  return decision.creatorDraft(pool, res, d, { kind, uri, visit: req.headers['x-homeroom-visit'] });
}

module.exports = { START, answer, discover, launch, hostname, measure };
