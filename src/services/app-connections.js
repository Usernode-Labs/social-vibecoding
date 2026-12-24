'use strict';

// One app of a community reading another (docs/plans/community-apps.md,
// "Connected apps").
//
// An app says in its dapp.json what another app of its community may read
// (`offers`) and what it would like to read itself (`reads`):
//
//   "offers": [{ "key": "upcoming", "name": "Upcoming runs", "path": "/api/offers/upcoming" }]
//   "reads":  [{ "offer": "upcoming", "why": "To list them in each issue" }]
//
// Neither grants anything. A member asks for one connection, the app being
// read decides by its own rule (community-decisions.js), and any member turns
// it off again without a vote. A read goes through Homeroom: the reader never
// learns the other app's address or key, and the connection, the community
// and the offer are checked each time (`read`). Only GET, only JSON.

const log = require('./logger');
const decisions = require('./community-decisions');
const communities = require('./communities');
const platformJwt = require('./platform-jwt');

const MAX_DECLARED = 10;
const KEY_RE = /^[a-z][a-z0-9-]{0,39}$/;
// Printable, absolute, no query, no `..`, nothing a URL parser reads twice.
const PATH_RE = /^\/(?!\/)[A-Za-z0-9._~/-]{1,199}$/;
const QUERY_MAX = 500;
const ANSWER_MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 8000;

const line = (raw, max) => (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** dapp.json `offers`, held to its shape. An entry that breaks it is dropped. */
function cleanOffers(raw) {
  const out = new Map();
  for (const o of Array.isArray(raw) ? raw : []) {
    const name = line(o?.name, 60);
    if (!name || !KEY_RE.test(o.key) || typeof o.path !== 'string' || !PATH_RE.test(o.path) || o.path.split('/').includes('..')) continue;
    const description = line(o.description, 200);
    if (out.size < MAX_DECLARED && !out.has(o.key)) out.set(o.key, { key: o.key, name, path: o.path, ...(description ? { description } : {}) });
  }
  return [...out.values()];
}

/** dapp.json `reads`: the offers an app has a use for, and what for. */
function cleanReads(raw) {
  const out = new Map();
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!KEY_RE.test(r?.offer)) continue;
    if (out.size < MAX_DECLARED && !out.has(r.offer)) out.set(r.offer, { offer: r.offer, why: line(r.why, 200) || null });
  }
  return [...out.values()];
}

/** Every app of a community, with what its live version offers and reads. */
async function membersOf(db, homeId) {
  const { rows } = await db.query(
    `SELECT a.id, a.slug, a.name, a.status, a.framework, a.icon_image_id, a.icon_emoji, a.icon_color,
            a.manifest_snapshot -> 'offers' AS offers, a.manifest_snapshot -> 'reads' AS reads
       FROM apps a WHERE (a.id = $1 OR a.home_app_id = $1)
      ORDER BY (a.home_app_id IS NOT NULL), a.id`, [homeId]);
  return rows.map((a) => ({ ...a, offers: Number(a.framework) === 2 ? [] : cleanOffers(a.offers), reads: cleanReads(a.reads) }));
}

const appFace = (a) => ({
  slug: a.slug, name: a.name, icon_url: a.icon_image_id ? `/app-icons/${a.icon_image_id}` : null,
  icon_emoji: a.icon_emoji || null, icon_color: a.icon_color || null,
});

/**
 * What the community's apps may read from each other: one row per offer and
 * app that has a use for it, or that already reads it.
 * `status`: 'on' | 'asked' | 'off'.
 */
async function forCommunity(pool, { home, user }) {
  const apps = await membersOf(pool, home.id);
  const byId = new Map(apps.map((a) => [Number(a.id), a]));
  const [{ rows: on }, { rows: open }, member] = await Promise.all([
    pool.query(
      `SELECT provider_app_id, reader_app_id, offer_key, created_at FROM app_connections
        WHERE turned_off_at IS NULL AND provider_app_id = ANY($1::int[])`, [[...byId.keys()]]),
    pool.query(
      `SELECT id, app_id, payload FROM issues
        WHERE kind = 'app_connection' AND status = 'open' AND app_id = ANY($1::int[])`, [[...byId.keys()]]),
    communities.isMember(pool, home.id, user.id),
  ]);
  const rows = [];
  for (const provider of apps) {
    for (const offer of provider.offers) {
      for (const reader of apps) {
        if (reader.id === provider.id) continue;
        const live = on.find((c) => c.provider_app_id === provider.id && c.reader_app_id === reader.id && c.offer_key === offer.key);
        const wants = reader.reads.find((r) => r.offer === offer.key);
        const asked = open.find((i) => i.app_id === provider.id
          && Number(i.payload?.readerAppId) === reader.id && i.payload?.offer === offer.key);
        if (!live && !wants && !asked) continue;
        rows.push({
          provider: appFace(provider), reader: appFace(reader),
          offer: offer.key, name: offer.name, description: offer.description || null, why: wants?.why || null,
          status: live ? 'on' : asked ? 'asked' : 'off',
          since: live?.created_at || null,
          href: asked ? decisions.pagePath(provider.slug, asked.id) : null,
        });
      }
    }
  }
  return { canAsk: member || !!user.isAdmin, connections: rows };
}

/** Both apps, in one community, or null. */
async function pair(pool, { home, providerSlug, readerSlug }) {
  const apps = await membersOf(pool, home.id);
  const provider = apps.find((a) => a.slug === providerSlug);
  const reader = apps.find((a) => a.slug === readerSlug);
  return provider && reader && provider.id !== reader.id ? { provider, reader } : null;
}

async function ask(pool, { home, user, providerSlug, readerSlug, offer: key, deps }) {
  if (!(await communities.isMember(pool, home.id, user.id))) {
    return { ok: false, status: 403, error: 'Join the community to connect its apps.', code: 'join_required' };
  }
  const both = await pair(pool, { home, providerSlug, readerSlug });
  const offer = both?.provider.offers.find((o) => o.key === key);
  if (!offer) return { ok: false, status: 404, error: 'That is not something one of these apps offers the other.', code: 'no_such_offer' };
  const { provider, reader } = both;
  const same = (p) => Number(p?.readerAppId) === reader.id && p?.offer === offer.key;
  return decisions.ask(pool, {
    app: provider, user, deps, kind: 'app_connection',
    title: `Let ${reader.name} read ${offer.name} from ${provider.name}`,
    description: [offer.description, reader.reads.find((r) => r.offer === key)?.why].filter(Boolean).join('\n\n') || null,
    payload: { readerAppId: reader.id, readerName: reader.name, offer: offer.key, offerName: offer.name },
    refuse: async (db, open) => {
      const waiting = open.find((i) => same(i.payload));
      if (waiting) return { status: 409, code: 'already_asked', error: 'That is already being voted on.', href: decisions.pagePath(provider.slug, waiting.id) };
      const why = await require('../workflow/rules/app-connections.ts').connectionRefusal(db, provider.id, { readerAppId: reader.id, offer: key });
      return why === 'connection_is_on' ? { status: 409, code: why, error: 'It can read that already.' } : null;
    },
  });
}

/** Any member, at once: stopping one is never harder than allowing it was. */
async function turnOff(pool, { home, user, providerSlug, readerSlug, offer }) {
  if (!user.isAdmin && !(await communities.isMember(pool, home.id, user.id))) {
    return { ok: false, status: 403, error: 'Only a member can disconnect these apps.' };
  }
  const both = await pair(pool, { home, providerSlug, readerSlug });
  if (!both) return { ok: false, status: 404, error: 'Not found' };
  const { rowCount } = await pool.query(
    `UPDATE app_connections SET turned_off_at = NOW(), turned_off_by = $4
      WHERE provider_app_id = $1 AND reader_app_id = $2 AND offer_key = $3 AND turned_off_at IS NULL`,
    [both.provider.id, both.reader.id, String(offer), user.id]);
  if (rowCount) {
    log.info('app-connections', 'Connection turned off', { provider: providerSlug, reader: readerSlug, offer, by: user.username });
    require('./ws').pushAppUpdate({ action: 'community_apps_changed', appId: both.provider.id, slug: both.provider.slug });
  }
  return { ok: true, turnedOff: rowCount };
}

/** What an app may ask for, as its own server sees it: the other apps of its community and their offers. */
async function offersFor(pool, readerId) {
  const { rows: [me] } = await pool.query('SELECT COALESCE(home_app_id, id) AS home FROM apps WHERE id = $1', [readerId]);
  if (!me) return [];
  const apps = (await membersOf(pool, me.home)).filter((a) => a.id !== readerId);
  const { rows: on } = await pool.query(
    'SELECT provider_app_id, offer_key FROM app_connections WHERE reader_app_id = $1 AND turned_off_at IS NULL', [readerId]);
  return apps.map((a) => ({
    app: a.slug, name: a.name,
    offers: a.offers.map((o) => ({
      key: o.key, name: o.name, description: o.description || null,
      allowed: on.some((c) => c.provider_app_id === a.id && c.offer_key === o.key),
    })),
  }));
}

const fail = (status, code, message) => ({ status, body: { ok: false, code, message } });

/** At most ANSWER_MAX_BYTES of a response's body, as text, or null when there is more. */
async function bodyOf(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > ANSWER_MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * One read, for the reader's server. Resolves { status, body } to answer it
 * with: the other app's JSON as `data`, or why there is none.
 */
async function read(pool, config, { readerId, providerSlug, offer: key, query = '' }, { fetchImpl = globalThis.fetch, runtime = require('./application-runtime'), sleep = require('./production-sleep') } = {}) {
  const { rows: [row] } = await pool.query(
    `SELECT p.id, p.slug, p.name, p.status, p.runtime_kind, p.runtime_name, p.framework, p.moderation_suspended_at,
            p.manifest_snapshot -> 'offers' AS offers, r.slug AS reader_slug, r.name AS reader_name
       FROM app_connections c
       JOIN apps p ON p.id = c.provider_app_id
       JOIN apps r ON r.id = c.reader_app_id
      WHERE c.reader_app_id = $1 AND p.slug = $2 AND c.offer_key = $3 AND c.turned_off_at IS NULL
        AND p.community_id = r.community_id`, [readerId, String(providerSlug), String(key)]);
  if (!row) return fail(403, 'not_connected', 'This community has not let this app read that.');
  const offer = cleanOffers(row.offers).find((o) => o.key === key);
  if (!offer || Number(row.framework) === 2) return fail(404, 'offer_gone', 'The other app does not offer that any more.');
  if (row.moderation_suspended_at || row.status !== 'running') return fail(503, 'app_unavailable', 'The other app is not running.');
  if (query.length > QUERY_MAX) return fail(400, 'bad_request', 'The query is too long.');
  const awake = await sleep.access(pool, row.id, offer.path, { config, request: { method: 'GET' } });
  if (!awake.ready) return fail(503, 'app_starting', 'The other app is starting. Try again shortly.');
  const target = await runtime.productionTarget(config, pool, row).catch(() => null);
  if (!target) return fail(503, 'app_unavailable', 'The other app is not running.');
  let response;
  let text;
  try {
    response = await fetchImpl(`${target.origin}${offer.path}${query ? `?${query}` : ''}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        ...target.headers, accept: 'application/json',
        'x-usernode-platform-token': platformJwt.signAppReadToken({
          appId: row.id, offer: key, reader: { id: readerId, slug: row.reader_slug, name: row.reader_name } }),
      },
    });
    text = await bodyOf(response);
  } catch {
    return fail(504, 'app_unavailable', 'The other app did not answer.');
  }
  if (!response.ok) return fail(502, 'offer_failed', `The other app answered ${response.status}.`);
  if (text === null) return fail(502, 'offer_too_large', `An answer may be at most ${ANSWER_MAX_BYTES / 1024} KB.`);
  try {
    return { status: 200, body: { ok: true, app: row.slug, offer: key, data: JSON.parse(text) } };
  } catch {
    return fail(502, 'offer_not_json', 'The other app did not answer with JSON.');
  }
}

module.exports = { cleanOffers, cleanReads, forCommunity, ask, turnOff, offersFor, read, ANSWER_MAX_BYTES };
