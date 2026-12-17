'use strict';

// The routes for the one-project notifications view: GET /api/notifications
// ?app=<slug> and POST /api/notifications/read { app_slug }.
//
// An unknown or forbidden slug answers the same empty 200 on GET and
// cleared: 0 on POST, so nothing discloses whether the project exists.
//
// Run with: node --test tests/notifications-project-route.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const poolMod = require('../src/db/pool');
let poolQueryHandler = async () => ({ rows: [], rowCount: 0 });
let queries = [];
const pool = {
  query: (...args) => poolQueryHandler(...args),
};

function reset() {
  queries = [];
  poolQueryHandler = async () => ({ rows: [], rowCount: 0 });
}

const routePath = require.resolve('../src/routes/notifications');
const prevGetPool = poolMod.getPool;
poolMod.getPool = () => pool;
const { notificationsRoutes } = require(routePath);
poolMod.getPool = prevGetPool;

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 5, username: 'alice' };
    next();
  });
  app.use(notificationsRoutes({}));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const urlFor = (server, path) => `http://127.0.0.1:${server.address().port}${path}`;

const ROW = {
  id: 7, kind: 'issue_opened', read_at: null, created_at: '2026-02-01T00:00:00Z',
  app_id: 42, app_slug: 'plant-pal', app_name: 'Plant Pal',
};

function installPool({ slug = 'plant-pal', visibility = 'public', rows = [ROW], counts = { m: 0, c: 1 }, cleared = 1 } = {}) {
  queries = [];
  poolQueryHandler = async (sql, params) => {
    queries.push({ sql, params });
    if (/FROM apps WHERE slug = \$1/.test(sql)) {
      if (slug === 'unknown' || (params && params[0] !== 'plant-pal')) return { rows: [] };
      return {
        rows: [{
          id: 42, slug: 'plant-pal', name: 'Plant Pal', created_by: 9,
          self_hosted: false, collab_visibility: 'private', view_visibility: visibility,
          moderation_suspended_at: null, is_admin: false,
        }],
        rowCount: 1,
      };
    }
    if (/UPDATE notifications AS n/.test(sql)) return { rows: [], rowCount: cleared };
    if (/COUNT\(\*\) FILTER/.test(sql)) {
      // Project count carries the app id as its third parameter.
      if (params.length >= 3) return { rows: [{ m: 0, c: 1 }], rowCount: 1 };
      return { rows: [counts], rowCount: 1 };
    }
    if (/FROM notifications n/.test(sql)) return { rows, rowCount: rows.length };
    if (/user_app_blocks/.test(sql)) return { rows: [], rowCount: 0 };
    if (/app_collaborators/.test(sql)) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  };
}

test('GET ?app= answers identically for unknown, malformed and forbidden slugs', async () => {
  const server = await startServer();
  try {
    // Unknown slug.
    installPool({ slug: 'unknown' });
    const unknownRes = await fetch(urlFor(server, '/api/notifications?app=unknown'));
    const unknownText = await unknownRes.text();
    assert.equal(unknownRes.status, 200);

    // Malformed slug.
    installPool({ slug: 'plant-pal' });
    const badRes = await fetch(urlFor(server, '/api/notifications?app=Bad_Slug!'));
    const badText = await badRes.text();
    assert.equal(badRes.status, 200);

    // Forbidden (private, not a collaborator).
    installPool({ slug: 'plant-pal', visibility: 'private' });
    const forbiddenRes = await fetch(urlFor(server, '/api/notifications?app=plant-pal'));
    const forbiddenText = await forbiddenRes.text();
    assert.equal(forbiddenRes.status, 200);

    assert.equal(unknownText, badText);
    assert.equal(unknownText, forbiddenText);
    assert.deepEqual(JSON.parse(unknownText), {
      notifications: [], hasMore: false, nextBefore: null,
      project: null, unread: 0, messageUnread: 0,
    });
  } finally {
    server.close();
  }
});

test('GET ?app= returns the project and filtered counts, with no account aggregates', async () => {
  const server = await startServer();
  try {
    installPool({ visibility: 'public', rows: [ROW], counts: { m: 1, c: 5 } });
    const res = await fetch(urlFor(server, '/api/notifications?app=plant-pal&kind=conversation&unread=1'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.project, { id: 42, slug: 'plant-pal', name: 'Plant Pal' });
    assert.equal(body.notifications.length, 1);
    assert.equal(body.unread, 1);
    assert.equal(body.messageUnread, 0);
    assert.equal(body.pendingInvites, undefined, 'no account invites in project mode');
    assert.equal(body.savedMessages, undefined, 'no account saved sections in project mode');
    assert.equal(body.savedNotifications, undefined);
    const list = queries.find((q) => /FROM notifications n/.test(q.sql) && /LIMIT/.test(q.sql));
    assert.ok(list, 'the list query ran');
    assert.ok(list.params.includes(42), 'filtered by the resolved app id');
    assert.match(list.sql, /n\.app_id = \$/, 'the project predicate is in SQL');
    assert.match(list.sql, /NOT \(n\.kind = 'channel_message'/, 'plain messages are excluded');
  } finally {
    server.close();
  }
});

test('POST { app_slug } clears and returns account and project counts', async () => {
  const server = await startServer();
  try {
    installPool({ visibility: 'public', counts: { m: 1, c: 8 }, cleared: 2 });
    const res = await fetch(urlFor(server, '/api/notifications/read'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_slug: 'plant-pal' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      unread: 8, messageUnread: 1, cleared: 2,
      project: { unread: 1, messageUnread: 0 },
    });
    const update = queries.find((q) => /UPDATE notifications AS n/.test(q.sql));
    assert.ok(update, 'markReadForApp ran');
    assert.match(update.sql, /n\.app_id = \$2/, 'the shared project predicate is used');
  } finally {
    server.close();
  }
});

test('POST { app_slug } for an unknown or forbidden slug clears nothing', async () => {
  const server = await startServer();
  try {
    installPool({ slug: 'unknown', counts: { m: 0, c: 4 } });
    const res = await fetch(urlFor(server, '/api/notifications/read'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_slug: 'unknown' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      unread: 4, messageUnread: 0, cleared: 0,
      project: { unread: 0, messageUnread: 0 },
    });
    assert.ok(!queries.some((q) => /UPDATE notifications/.test(q.sql)), 'nothing marked read');
  } finally {
    server.close();
  }
});

test('older_than_days with app_slug is refused', async () => {
  const server = await startServer();
  try {
    reset();
    const res = await fetch(urlFor(server, '/api/notifications/read'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true, older_than_days: 7, app_slug: 'plant-pal' }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Invalid older_than_days' });
  } finally {
    server.close();
  }
});
