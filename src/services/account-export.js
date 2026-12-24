'use strict';

// "Export my data" (request #7283): one JSON file holding the account's own
// record. It is a copy and nothing else: no row is changed, and none of the
// secrets that let somebody in are in it (password hashes, two-factor codes,
// stored API keys, tokens, session cookies).
//
// The shape is versioned so a later export can change without a reader having
// to guess. Every part is built from the signed-in account's own rows.

const log = require('./logger');
const linkedBrowsers = require('./linked-browsers');
const linkedPhones = require('./linked-phones');

const EXPORT_VERSION = 2;
// The most rows any one section holds. A section with more keeps this many
// and is named in the file's `export.cut`, so a reader never takes a cut
// list for the whole of it.
const SECTION_LIMIT = 5000;

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function profileOf(row) {
  if (!row) return null;
  const pick = (key) => (Object.prototype.hasOwnProperty.call(row, key) ? row[key] : undefined);
  return {
    username: pick('username') ?? null,
    displayName: pick('display_name') ?? null,
    bio: pick('bio') ?? null,
    email: pick('email') ?? null,
    emailVerified: !!pick('email_confirmed'),
    locale: pick('locale') ?? null,
    timeZone: pick('timezone') ?? null,
    createdAt: iso(pick('created_at')),
  };
}

const pinOf = (r) => ({ communityId: r.id, name: r.name, projectSlug: r.slug, position: r.position, pinnedAt: iso(r.pinned_at) });

// THE SECTION LIST (#6048). Every list in the file is one entry here, in the
// file's order, and nothing else adds one: `name` is where it sits in the
// file, `rows` reads the account's own rows ($1 is the account, $2 the row
// limit; each query is written out in place so lint:sql checks it) and `map`
// names each field that goes out, so a column nobody listed never reaches
// the file. The two device sections read through their own services instead
// (`read`). tests/account-export-sections.test.js pins the
// names and holds every query to $1, to the limit and to no secret column.
const SECTIONS = [
  {
    name: 'settings.notificationPreferences',
    rows: (db, userId, max) => db.query(`SELECT category, app_id, enabled
            FROM notification_preferences WHERE user_id = $1
           ORDER BY category, app_id LIMIT $2`, [userId, max]),
    map: (r) => ({ category: r.category, appId: r.app_id, enabled: r.enabled }),
  },
  // How the person signs in and the accounts they linked: the provider and
  // the handle it knows them by. Never the provider's subject id, a token or
  // a Firebase uid.
  {
    name: 'identities.signIn',
    rows: (db, userId, max) => db.query(`SELECT provider, email, created_at, last_used_at
            FROM user_oauth_identities WHERE user_id = $1
           ORDER BY created_at LIMIT $2`, [userId, max]),
    map: (r) => ({ provider: r.provider, handle: r.email ?? null, linkedAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at) }),
  },
  {
    name: 'identities.accounts',
    rows: (db, userId, max) => db.query(`SELECT provider, handle, linked_at
            FROM user_social_identities WHERE user_id = $1
           ORDER BY linked_at LIMIT $2`, [userId, max]),
    map: (r) => ({ provider: r.provider, handle: r.handle, linkedAt: iso(r.linked_at) }),
  },
  {
    name: 'identities.phones',
    rows: (db, userId, max) => db.query(`SELECT phone_e164, created_at, last_used_at
            FROM user_phone_identities WHERE user_id = $1
           ORDER BY created_at LIMIT $2`, [userId, max]),
    map: (r) => ({ provider: 'phone', handle: r.phone_e164, linkedAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at) }),
  },
  {
    name: 'pins.home',
    rows: (db, userId, max) => db.query(`SELECT c.id, COALESCE(c.name, a.name) AS name, a.slug, p.position, p.pinned_at
            FROM home_community_pins p
            JOIN communities c ON c.id = p.community_id
            LEFT JOIN apps a ON a.community_id = c.id AND a.home_app_id IS NULL
           WHERE p.user_id = $1
           ORDER BY p.position, a.name LIMIT $2`, [userId, max]),
    map: pinOf,
  },
  {
    name: 'pins.sidebar',
    rows: (db, userId, max) => db.query(`SELECT c.id, COALESCE(c.name, a.name) AS name, a.slug, p.position, p.pinned_at
            FROM community_pins p
            JOIN communities c ON c.id = p.community_id
            LEFT JOIN apps a ON a.community_id = c.id AND a.home_app_id IS NULL
           WHERE p.user_id = $1
           ORDER BY p.position, a.name LIMIT $2`, [userId, max]),
    map: pinOf,
  },
  {
    name: 'favorites',
    rows: (db, userId, max) => db.query(`SELECT a.slug, a.name, f.created_at
            FROM app_favorites f
            JOIN apps a ON a.id = f.app_id
           WHERE f.user_id = $1
           ORDER BY f.created_at LIMIT $2`, [userId, max]),
    map: (r) => ({ slug: r.slug, name: r.name, addedAt: iso(r.created_at) }),
  },
  {
    name: 'communities',
    rows: (db, userId, max) => db.query(`SELECT c.id, COALESCE(c.name, a.name) AS name, m.joined_at, a.slug AS project_slug
            FROM community_members m
            JOIN communities c ON c.id = m.community_id
            LEFT JOIN apps a ON a.community_id = c.id AND a.home_app_id IS NULL
           WHERE m.user_id = $1
           ORDER BY m.joined_at LIMIT $2`, [userId, max]),
    map: (r) => ({ communityId: r.id, name: r.name, projectSlug: r.project_slug, joinedAt: iso(r.joined_at) }),
  },
  // The apps whose emails they get. Never the code its unsubscribe link carries.
  {
    name: 'emailSubscriptions',
    rows: (db, userId, max) => db.query(`SELECT a.name, a.slug, r.email, r.created_at, r.confirmed_at
            FROM app_mail_subscribers r
            JOIN apps a ON a.id = r.app_id
           WHERE r.user_id = $1
           ORDER BY r.created_at LIMIT $2`, [userId, max]),
    map: (r) => ({ app: r.name, appSlug: r.slug, email: r.email, askedAt: iso(r.created_at), confirmedAt: iso(r.confirmed_at) }),
  },
  {
    name: 'requests',
    rows: (db, userId, max) => db.query(`SELECT i.id, i.title, i.description, i.kind, i.status, i.created_at, a.slug AS app_slug
            FROM issues i
            LEFT JOIN apps a ON a.id = i.app_id
           WHERE i.created_by = $1
           ORDER BY i.created_at DESC LIMIT $2`, [userId, max]),
    map: (r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      kind: r.kind,
      status: r.status,
      project: r.app_slug,
      createdAt: iso(r.created_at),
    }),
  },
  {
    name: 'votes.requests',
    rows: (db, userId, max) => db.query(`SELECT iv.vote, iv.created_at, i.id AS issue_id, i.title, a.slug AS app_slug
            FROM issue_votes iv
            JOIN issues i ON i.id = iv.issue_id
            LEFT JOIN apps a ON a.id = i.app_id
           WHERE iv.user_id = $1
           ORDER BY iv.created_at DESC LIMIT $2`, [userId, max]),
    map: (r) => ({ requestId: r.issue_id, title: r.title, project: r.app_slug, vote: r.vote, at: iso(r.created_at) }),
  },
  {
    name: 'votes.changes',
    rows: (db, userId, max) => db.query(`SELECT vote, created_at, session_id FROM pr_votes
           WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`, [userId, max]),
    map: (r) => ({ changeSessionId: r.session_id, vote: r.vote, at: iso(r.created_at) }),
  },
  // Only what the person wrote. The conversation is named by its id, so
  // their messages can be told apart by where they were said without anybody
  // else's words or names coming with them.
  {
    name: 'messages',
    rows: (db, userId, max) => db.query(`SELECT id, conversation_id, content, created_at
            FROM conversation_messages
           WHERE sender_id = $1 AND deleted_at IS NULL
           ORDER BY created_at DESC LIMIT $2`, [userId, max]),
    map: (r) => ({ id: r.id, conversationId: r.conversation_id, content: r.content, sentAt: iso(r.created_at) }),
  },
  // The points ledger and what a season allocated for it. `metadata` and
  // `added_by` stay out: they are the scorer's and an admin's, not the
  // person's.
  {
    name: 'points.activities',
    rows: (db, userId, max) => db.query(`SELECT ua.id, ua.activity_type, ua.points, ua.description, ua.activity_at,
                 ua.challenge_id, e.name AS event_name
            FROM user_activities ua
            LEFT JOIN season_events e ON e.id = ua.season_event_id
           WHERE ua.user_id = $1
           ORDER BY ua.activity_at DESC LIMIT $2`, [userId, max]),
    map: (r) => ({
      id: r.id,
      kind: r.activity_type,
      points: r.points == null ? null : String(r.points),
      description: r.description ?? null,
      event: r.event_name ?? null,
      challengeId: r.challenge_id ?? null,
      at: iso(r.activity_at),
    }),
  },
  {
    name: 'points.allocations',
    rows: (db, userId, max) => db.query(`SELECT s.name AS season_name, t.total_points, t.total_season_tokens,
                 t.allocated_tokens, t.description, t.updated_at
            FROM token_allocation t
            LEFT JOIN seasons s ON s.id = t.season_id
           WHERE t.user_id = $1
           ORDER BY t.season_id LIMIT $2`, [userId, max]),
    map: (r) => ({
      season: r.season_name ?? null,
      totalPoints: r.total_points == null ? null : String(r.total_points),
      seasonTokens: r.total_season_tokens == null ? null : String(r.total_season_tokens),
      allocatedTokens: r.allocated_tokens == null ? null : String(r.allocated_tokens),
      description: r.description ?? null,
      updatedAt: iso(r.updated_at),
    }),
  },
  { name: 'devices.browsers', read: (pool, userId) => linkedBrowsers.listLinkedBrowsers(pool, userId, {}) },
  { name: 'devices.phones', read: (pool, userId) => linkedPhones.listLinkedPhones(pool, userId, {}) },
];

const SECTION_NAMES = Object.freeze(SECTIONS.map((section) => section.name));

// What the file does not hold yet, said in the file itself. The apps a
// person used keep their own rows in their own databases; collecting each
// app's copy (GET /usernode/user-export, services/app-user-data.js) is not
// built, so the file says so instead of looking complete.
const APPS_NOTE = Object.freeze({
  included: false,
  note: 'Not included yet. Data kept by the apps you used is stored by each app and is not part of this file.',
});

// One section's rows, at most `limit` of them. One more than the limit is
// asked for, which is how a cut is told from an exact fit.
async function readSection(pool, userId, section, limit) {
  let rows;
  if (section.rows) {
    const result = await section.rows(pool, userId, limit + 1);
    rows = result.rows.map(section.map);
  } else {
    const list = await section.read(pool, userId);
    rows = Array.isArray(list) ? list : [];
  }
  return rows.length > limit ? { rows: rows.slice(0, limit), cut: true } : { rows, cut: false };
}

function place(target, name, rows) {
  const keys = name.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) node = node[key] || (node[key] = {});
  node[keys[keys.length - 1]] = rows;
}

async function buildExport(pool, userId, { limit = SECTION_LIMIT } = {}) {
  const { rows: profileRows } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
  const data = {
    export: { version: EXPORT_VERSION, generatedAt: new Date().toISOString(), cut: [] },
    profile: profileOf(profileRows[0]),
  };
  // A section that cannot be read is left empty and named in `unavailable`,
  // rather than failing the whole download: the difference between "one
  // section missing" and "no file at all".
  const unavailable = [];
  for (const section of SECTIONS) {
    let result;
    try {
      result = await readSection(pool, userId, section, limit);
    } catch (error) {
      log.warn('account-export', 'Export part could not be read', { part: section.name, message: error.message });
      unavailable.push(section.name);
      result = { rows: [], cut: false };
    }
    place(data, section.name, result.rows);
    if (result.cut) data.export.cut.push({ section: section.name, kept: limit, note: `This section has more rows. Only ${limit} of them are in this file.` });
  }
  data.apps = APPS_NOTE;
  if (unavailable.length) data.unavailable = unavailable;
  return data;
}

function filenameFor(profile) {
  const slug = String(profile?.username || 'account')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'account';
  return `homeroom-data-${slug}.json`;
}

module.exports = { EXPORT_VERSION, SECTION_LIMIT, SECTION_NAMES, SECTIONS, APPS_NOTE, buildExport, filenameFor };
