'use strict';

const crypto = require('node:crypto');
const routes = require('../framework2/routes');
const decision = require('../framework2-platform/decision');

const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const hostname = (slug, session, seq) => require('../services/caddy').stagingHostname(slug, 's' + session + '--v' + seq);

// No token in a URL, cookie, app script, workflow event or database. The
// browser driver adds the credential only to this attempt's exact origin.
async function answer(pool, res, { host, slug, uri, method, authorization, ws }) {
  const deny = () => res.status(404).send('Not found');
  const token = /^DraftProbe ([0-9a-f]{64})$/.exec(authorization || '');
  const label = /--s([1-9]\d{0,9})--v([1-9]\d{0,9})\./.exec(host);
  const kind = routes.kindOf(uri);
  if (!token || !label || ws || process.env.USERNODE_ENV === 'staging'
      || !['file', 'tables', 'people', 'fn'].includes(kind) || !['GET', 'POST', 'PATCH'].includes(method)
      || (kind === 'fn' ? method !== 'POST' : method !== 'GET' && kind !== 'tables')) return deny();
  const sessionId = Number(label[1]), seq = Number(label[2]);
  if (sessionId > 2147483647 || seq > 2147483647 || host !== hostname(slug, sessionId, seq)) return deny();
  const { rows: [r] } = await pool.query(`SELECT d.app_id, d.verify_db, d.probe_writer=$4 AS writer,
      l.frontend_hash, l.declarations_hash, l.oldest_api_version, l.spa, l.module
    FROM current_first_build_drafts c JOIN first_build_drafts d USING(session_id)
    JOIN apps a ON a.id=d.app_id JOIN releases l ON l.app_id=d.app_id AND l.seq=d.prepared_release AND l.commit_sha=d.sha
    WHERE a.slug=$1 AND d.session_id=$2 AND l.seq=$3 AND c.current_build AND d.ready_at IS NULL
      AND d.prepared_at IS NOT NULL AND d.probe_until>now() AND $4 IN (d.probe_writer,d.probe_reader)`,
  [slug, sessionId, seq, digest(token[1])]);
  // A function may be what shows the reader a list, and it is always called
  // with POST. What it could change is the check's own database.
  if (!r || (!r.writer && method !== 'GET' && kind !== 'fn')) return deny();
  return decision.probe(res, { appId: r.app_id, sessionId, kind, uri, user: r.writer ? 1 : 2,
    release: { seq, frontendHash: r.frontend_hash, declarationsHash: r.declarations_hash,
      oldest: r.oldest_api_version, spa: r.spa, module: r.module, db: r.verify_db } });
}

module.exports = { answer, digest, hostname };
