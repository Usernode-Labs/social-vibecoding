'use strict';

// Direct visits: people who open a project's app by its own address
// (<slug>.<apps domain>, or its custom domain) rather than inside Homeroom.
// Plays (app-popularity.js) count only the second kind.
//
// COUNTED AT THE DOOR. The app-host gate (edge-gate.js) is asked about every
// request to an app's address before the app sees it, so a visit is counted
// there. Nothing is added to the app or its page and the browser sends
// nothing for it: apps carry no trackers, and this is not one.
//
// WHAT THAT MISSES. A browser keeps an app's page for 30 days
// (offline-cache.js), and a page opened from that copy never reaches the
// gate. So these figures are people ARRIVING, not every time they come back,
// and the Usage sheet says so. Moving between screens inside an app is not a
// page load either.
//
// WHAT IS KEPT: one number per app, day and key, in app_direct_visits.
//   visit  one per source per day, the rule plays follow (the same keyed,
//          day-scoped hash, its mark deleted two days on);
//   page   the address opened, without its query, each part that looks like
//          an id or a secret written as *;
//   from   the site the link was on: its host, nothing more.
// No row says who opened what. What keeps one person from counting the same
// page over and over in a day is held in this process's memory and never
// stored, so each running copy of the platform may count them once.

const { clientIp, normalizeIp } = require('./client-ip');
const log = require('./logger');

const MAX_KEYS = 200;      // distinct pages (or sites) kept per app per day
const MAX_URI = 500;
const MAX_PATH = 120;
const MAX_SEEN = 50_000;
const TOP = 5;
// A page or a site is named in the sheet once this many opened it on ONE day,
// so neither a link one person was sent nor the private site it was on is
// shown to the project's members. One day, not the window's sum: a person is
// told apart only within a day, so their visits on five days would add up.
const MIN_NAMED_VISITS = 5;

const BOT = /bot\b|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|monitor|curl|python|wget/i;
const SECRET_PART = /^(?:\d{4,}|[0-9a-f]{12,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=.*\d)(?=.*[A-Z])[\w-]{12,}|.*(?:@|%40).*|.{60,})$/;

const toCount = (value) => Math.max(0, parseInt(value, 10) || 0);

/** The page a request opens, as it is counted; null for a file or a platform path. */
function pageOf(uri) {
  // Cut before anything reads it: the address is whatever the visitor sent.
  let path = String(uri || '/').slice(0, MAX_URI).split(/[?#]/)[0] || '/';
  if (!path.startsWith('/')) return null;
  if (/^\/(?:__|usernode-|api\/)/.test(path)) return null;
  path = path.split('/').map((part) => (SECRET_PART.test(part) ? '*' : part)).join('/');
  if (/\.[a-z0-9]{1,8}$/i.test(path) && !/\.html?$/i.test(path)) return null;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  path = path.slice(0, end);
  return path.slice(0, MAX_PATH);
}

/** The site a visit came from: its host, or null (none, this app, or Homeroom itself). */
function siteOf(referer, ownHosts = []) {
  let url;
  try { url = new URL(String(referer || '')); } catch (_) { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!host.includes('.') || host.length > 100) return null;
  if (ownHosts.some((own) => own && host === String(own).toLowerCase().replace(/:\d+$/, ''))) return null;
  return host;
}

/**
 * The visitor's address. The Kubernetes gate adds its own peer to the list
 * the cluster's ingress wrote, so the visitor is the entry before the last.
 */
function visitorIp(req) {
  if (String(req.headers['x-usernode-gate'] || '') === 'kubernetes') {
    const list = String(req.headers['x-forwarded-for'] || '').split(',').map((v) => normalizeIp(v.trim()));
    if (list.length > 1) return list[list.length - 2];
  }
  return clientIp(req);
}

let seenDay = '';
let seen = new Set();
// True the first time this process sees the pair today. Memory only.
function firstToday(key, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (day !== seenDay || seen.size >= MAX_SEEN) { seenDay = day; seen = new Set(); }
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

const VISIT_SQL = `
  WITH mark AS (
    INSERT INTO app_visitor_play_marks (app_id, day, source)
    VALUES ($1, CURRENT_DATE, $2)
    ON CONFLICT (app_id, day, source) DO NOTHING
    RETURNING app_id
  )
  INSERT INTO app_direct_visits (app_id, day, kind, key, visits)
  SELECT app_id, CURRENT_DATE, 'visit', '', 1 FROM mark
  ON CONFLICT (app_id, day, kind, key) DO UPDATE SET visits = app_direct_visits.visits + 1`;

// A new key is taken only while the app has room for it that day.
const KEY_SQL = `
  INSERT INTO app_direct_visits (app_id, day, kind, key, visits)
  SELECT $1, CURRENT_DATE, $2, $3, 1
   WHERE EXISTS (SELECT 1 FROM app_direct_visits
                  WHERE app_id = $1 AND day = CURRENT_DATE AND kind = $2 AND key = $3)
      OR (SELECT COUNT(*) FROM app_direct_visits
           WHERE app_id = $1 AND day = CURRENT_DATE AND kind = $2) < ${MAX_KEYS}
  ON CONFLICT (app_id, day, kind, key) DO UPDATE SET visits = app_direct_visits.visits + 1`;

/**
 * One top-level visit to an app's address. `arrived` is false for the
 * request that only starts the sign-in hop: its page is not served yet, but
 * it alone still says which site the person came from.
 */
async function record(pool, req, { appId, host, platformHost = null, uri, key = null, arrived = true, now = Date.now() }) {
  if (!appId || BOT.test(String(req.headers['user-agent'] || 'bot'))) return;
  const page = pageOf(uri);
  if (!page) return;
  const source = require('./ui-telemetry').anonymousSource(visitorIp(req), { key, now });
  const site = siteOf(req.headers.referer, [host, platformHost]);
  if (site && firstToday(`${appId}|from|${site}|${source}`, now)) await pool.query(KEY_SQL, [appId, 'from', site]);
  if (!arrived || !firstToday(`${appId}|page|${page}|${source}`, now)) return;
  await pool.query(KEY_SQL, [appId, 'page', page]);
  await pool.query(VISIT_SQL, [appId, `direct:${source}`]);
}

/** record(), never awaited and never in the way of the page. */
function note(pool, req, visit) {
  record(pool, req, visit).catch((err) => {
    log.warn('direct-visits', 'A direct visit was not counted', { appId: visit.appId, message: err.message });
  });
}

const READ_SQL = `
  SELECT kind, key, SUM(visits) AS visits, MAX(visits) AS busiest
    FROM app_direct_visits
   WHERE app_id = $1 AND day > CURRENT_DATE - $2::int AND day <= CURRENT_DATE
   GROUP BY kind, key
   ORDER BY SUM(visits) DESC, key`;

/** What a project's Usage sheet shows of them over the last `days` days. */
async function forApp(pool, appId, days) {
  const { rows } = await pool.query(READ_SQL, [appId, days]);
  const of = (kind) => rows.filter((r) => r.kind === kind).map((r) => ({ key: r.key, visits: toCount(r.visits), busiest: toCount(r.busiest) }));
  const named = (kind) => of(kind).filter((r) => r.busiest >= MIN_NAMED_VISITS).slice(0, TOP);
  return {
    visits: of('visit').reduce((sum, r) => sum + r.visits, 0),
    pages: named('page').map((r) => ({ path: r.key, visits: r.visits })),
    from: named('from').map((r) => ({ site: r.key, visits: r.visits })),
  };
}

module.exports = {
  MAX_KEYS, MIN_NAMED_VISITS, TOP,
  pageOf, siteOf, visitorIp, record, note, forApp,
  _resetForTest: () => { seenDay = ''; seen = new Set(); },
};
