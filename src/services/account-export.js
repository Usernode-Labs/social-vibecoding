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

const EXPORT_VERSION = 1;
const MESSAGE_LIMIT = 5000;

// A part that cannot be read is left empty and named in `unavailable`, rather
// than failing the whole download. None of these tables is optional in a
// healthy database; this is the difference between "one section missing" and
// "no file at all".
async function part(name, unavailable, read) {
  try {
    return await read();
  } catch (error) {
    log.warn('account-export', 'Export part could not be read', { part: name, message: error.message });
    unavailable.push(name);
    return [];
  }
}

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

async function buildExport(pool, userId) {
  const unavailable = [];
  const { rows: profileRows } = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
  const profile = profileOf(profileRows[0]);

  const notificationPreferences = await part('notificationPreferences', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT category, app_id, enabled
         FROM notification_preferences WHERE user_id = $1
        ORDER BY category, app_id`,
      [userId]
    );
    return rows.map((r) => ({ category: r.category, appId: r.app_id, enabled: r.enabled }));
  });

  const homePins = await part('homePins', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT c.id, a.name, a.slug, p.position, p.pinned_at
         FROM home_community_pins p
         JOIN communities c ON c.id = p.community_id
         LEFT JOIN apps a ON a.community_id = c.id
        WHERE p.user_id = $1
        ORDER BY p.position, a.name`,
      [userId]
    );
    return rows.map((r) => ({ communityId: r.id, name: r.name, projectSlug: r.slug, position: r.position, pinnedAt: iso(r.pinned_at) }));
  });

  const sidebarPins = await part('sidebarPins', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT c.id, a.name, a.slug, p.position, p.pinned_at
         FROM community_pins p
         JOIN communities c ON c.id = p.community_id
         LEFT JOIN apps a ON a.community_id = c.id
        WHERE p.user_id = $1
        ORDER BY p.position, a.name`,
      [userId]
    );
    return rows.map((r) => ({ communityId: r.id, name: r.name, projectSlug: r.slug, position: r.position, pinnedAt: iso(r.pinned_at) }));
  });

  const favorites = await part('favorites', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT a.slug, a.name, f.created_at
         FROM app_favorites f
         JOIN apps a ON a.id = f.app_id
        WHERE f.user_id = $1
        ORDER BY f.created_at`,
      [userId]
    );
    return rows.map((r) => ({ slug: r.slug, name: r.name, addedAt: iso(r.created_at) }));
  });

  const communities = await part('communities', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT c.id, a.name, m.joined_at, a.slug AS project_slug
         FROM community_members m
         JOIN communities c ON c.id = m.community_id
         LEFT JOIN apps a ON a.community_id = c.id
        WHERE m.user_id = $1
        ORDER BY m.joined_at`,
      [userId]
    );
    return rows.map((r) => ({ communityId: r.id, name: r.name, projectSlug: r.project_slug, joinedAt: iso(r.joined_at) }));
  });

  const requests = await part('requests', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT i.id, i.title, i.description, i.kind, i.status, i.created_at, a.slug AS app_slug
         FROM issues i
         LEFT JOIN apps a ON a.id = i.app_id
        WHERE i.created_by = $1
        ORDER BY i.created_at`,
      [userId]
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      kind: r.kind,
      status: r.status,
      project: r.app_slug,
      createdAt: iso(r.created_at),
    }));
  });

  const requestVotes = await part('requestVotes', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT iv.vote, iv.created_at, i.id AS issue_id, i.title, a.slug AS app_slug
         FROM issue_votes iv
         JOIN issues i ON i.id = iv.issue_id
         LEFT JOIN apps a ON a.id = i.app_id
        WHERE iv.user_id = $1
        ORDER BY iv.created_at`,
      [userId]
    );
    return rows.map((r) => ({ requestId: r.issue_id, title: r.title, project: r.app_slug, vote: r.vote, at: iso(r.created_at) }));
  });

  const changeVotes = await part('changeVotes', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT vote, created_at, session_id FROM pr_votes
        WHERE user_id = $1 ORDER BY created_at`,
      [userId]
    );
    return rows.map((r) => ({ changeSessionId: r.session_id, vote: r.vote, at: iso(r.created_at) }));
  });

  const messages = await part('messages', unavailable, async () => {
    const { rows } = await pool.query(
      `SELECT id, content, created_at
         FROM conversation_messages
        WHERE sender_id = $1 AND deleted_at IS NULL
        ORDER BY created_at DESC
        LIMIT ${MESSAGE_LIMIT}`,
      [userId]
    );
    return rows.map((r) => ({ id: r.id, content: r.content, sentAt: iso(r.created_at) }));
  });

  const browsers = await part('browsers', unavailable, async () => {
    const list = await linkedBrowsers.listLinkedBrowsers(pool, userId, {});
    return Array.isArray(list) ? list : [];
  });

  const phones = await part('phones', unavailable, async () => {
    const list = await linkedPhones.listLinkedPhones(pool, userId, {});
    return Array.isArray(list) ? list : [];
  });

  return {
    export: {
      version: EXPORT_VERSION,
      generatedAt: new Date().toISOString(),
    },
    profile,
    settings: {
      notificationPreferences,
    },
    pins: { home: homePins, sidebar: sidebarPins },
    favorites,
    communities,
    requests,
    votes: { requests: requestVotes, changes: changeVotes },
    messages,
    devices: { browsers, phones },
    ...(unavailable.length ? { unavailable } : {}),
  };
}

function filenameFor(profile) {
  const slug = String(profile?.username || 'account')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'account';
  return `homeroom-data-${slug}.json`;
}

module.exports = { EXPORT_VERSION, buildExport, filenameFor };
