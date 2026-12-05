'use strict';

// "Export my data" (request #7283) against a real PostgreSQL: the file holds
// the account's own rows and none of the secrets that let somebody in.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@localhost:5432/postgres';

const DDL = `
  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(255) UNIQUE NOT NULL,
    password VARCHAR(255) NOT NULL DEFAULT '',
    email VARCHAR(255),
    email_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    display_name VARCHAR(255),
    bio TEXT,
    locale VARCHAR(32),
    timezone VARCHAR(64),
    anthropic_key_enc TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE communities (id SERIAL PRIMARY KEY);
  CREATE TABLE apps (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    slug VARCHAR(255) UNIQUE NOT NULL,
    community_id INTEGER REFERENCES communities(id) ON DELETE SET NULL
  );
  CREATE TABLE community_members (
    community_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (community_id, user_id)
  );
  CREATE TABLE home_community_pins (
    community_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    pinned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE community_pins (
    community_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    pinned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE app_favorites (
    app_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (app_id, user_id)
  );
  CREATE TABLE issues (
    id SERIAL PRIMARY KEY,
    app_id INTEGER,
    title VARCHAR(512) NOT NULL,
    description TEXT,
    kind VARCHAR(32) NOT NULL DEFAULT 'general',
    status VARCHAR(32) NOT NULL DEFAULT 'open',
    created_by INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE issue_votes (
    id SERIAL PRIMARY KEY,
    issue_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    vote VARCHAR(10) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE pr_votes (
    id SERIAL PRIMARY KEY,
    session_id INTEGER,
    user_id INTEGER,
    vote VARCHAR(10) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE conversation_messages (
    id SERIAL PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    sender_id INTEGER,
    content TEXT NOT NULL DEFAULT '',
    msg_type VARCHAR(24) NOT NULL DEFAULT 'message',
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE notification_preferences (
    user_id INTEGER NOT NULL,
    app_id INTEGER,
    category VARCHAR(32) NOT NULL,
    enabled BOOLEAN NOT NULL
  );
  CREATE TABLE sessions (
    token VARCHAR(64) PRIMARY KEY,
    user_id INTEGER,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_agent_class TEXT,
    last_seen_at TIMESTAMPTZ,
    native_session_incarnation_id VARCHAR(47)
  );
  CREATE TABLE native_session_credentials (
    credential_reference VARCHAR(47) PRIMARY KEY,
    user_id INTEGER,
    installation_id VARCHAR(47),
    mobile_auth_token_id BIGINT,
    state VARCHAR(16) DEFAULT 'valid',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE mobile_auth_tokens (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER,
    last_used_at TIMESTAMPTZ
  );
  CREATE TABLE mobile_push_registrations (
    native_session_credential_reference VARCHAR(47),
    user_id INTEGER,
    platform VARCHAR(16),
    last_seen_at TIMESTAMPTZ
  );
`;

async function withDatabase(t, run) {
  const admin = new Client({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch (error) {
    await admin.end().catch(() => {});
    return t.skip(`no postgres reachable at ${DSN}: ${error.message || error.code || error}`);
  }
  const schema = `account_export_test_${process.pid}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    connectionString: DSN,
    connectionTimeoutMillis: 3000,
    options: `-c search_path=${schema}`,
  });
  try {
    await pool.query(DDL);
    await run(pool);
  } finally {
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
}

test('export holds the account\'s own data and none of its secrets', async (t) => {
  await withDatabase(t, async (pool) => {
    const accountExport = require('../src/services/account-export');

    const { rows: users } = await pool.query(
      `INSERT INTO users (username, password, email, email_confirmed, display_name, bio, locale, timezone, anthropic_key_enc)
       VALUES ('owner', 'HASHED-PASSWORD', 'owner@example.com', TRUE, 'Owner', 'A bio', 'en', 'Europe/Paris', 'sk-secret'),
              ('other', 'HASHED-OTHER', 'other@example.com', TRUE, 'Other', NULL, 'en', NULL, NULL)
       RETURNING id, username`,
    );
    const owner = users[0];
    const other = users[1];

    const first = await pool.query('INSERT INTO communities DEFAULT VALUES RETURNING id');
    const second = await pool.query('INSERT INTO communities DEFAULT VALUES RETURNING id');
    const communities = [first.rows[0], second.rows[0]];
    const { rows: apps } = await pool.query(
      `INSERT INTO apps (name, slug, community_id) VALUES ('Plant Pal', 'plant-pal', $1), ('Other Project', 'other-project', $2)
       RETURNING id, community_id`,
      [communities[0].id, communities[1].id],
    );
    await pool.query(
      `INSERT INTO community_members (community_id, user_id) VALUES ($1, $3), ($2, $4)`,
      [communities[0].id, communities[1].id, owner.id, other.id],
    );
    await pool.query(
      `INSERT INTO home_community_pins (community_id, user_id) VALUES ($1, $2), ($3, $4)`,
      [communities[0].id, owner.id, communities[1].id, other.id],
    );
    await pool.query(
      `INSERT INTO community_pins (community_id, user_id) VALUES ($1, $2)`,
      [communities[0].id, owner.id],
    );
    await pool.query(
      `INSERT INTO app_favorites (app_id, user_id) VALUES ($1, $2), ($3, $4)`,
      [apps[0].id, owner.id, apps[1].id, other.id],
    );
    const { rows: issues } = await pool.query(
      `INSERT INTO issues (app_id, title, created_by) VALUES ($1, 'Mine', $2), ($1, 'Theirs', $3)
       RETURNING id, title`,
      [apps[0].id, owner.id, other.id],
    );
    await pool.query(
      `INSERT INTO issue_votes (issue_id, user_id, vote) VALUES ($1, $2, 'yes'), ($3, $4, 'no')`,
      [issues[0].id, owner.id, issues[1].id, other.id],
    );
    await pool.query(
      `INSERT INTO pr_votes (user_id, vote) VALUES ($1, 'yes')`,
      [owner.id],
    );
    await pool.query(
      `INSERT INTO conversation_messages (conversation_id, sender_id, content)
       VALUES (1, $1, 'my own message'), (1, $2, 'someone else private message')`,
      [owner.id, other.id],
    );
    await pool.query(
      `INSERT INTO notification_preferences (user_id, app_id, category, enabled) VALUES ($1, NULL, 'votes', TRUE)`,
      [owner.id],
    );
    await pool.query(
      `INSERT INTO sessions (token, user_id, expires_at, user_agent_class)
       VALUES ('token-owner', $1, NOW() + INTERVAL '1 day', 'chrome/mac')`,
      [owner.id],
    );

    const data = await accountExport.buildExport(pool, owner.id);
    assert.equal(data.export.version, 1);
    assert.equal(data.profile.username, 'owner');
    assert.equal(data.profile.email, 'owner@example.com');
    assert.equal(data.profile.timeZone, 'Europe/Paris');
    assert.deepEqual(data.requests.map((r) => r.title), ['Mine']);
    assert.deepEqual(data.messages.map((m) => m.content), ['my own message']);
    assert.deepEqual(data.votes.requests.map((v) => v.vote), ['yes']);
    assert.deepEqual(data.votes.changes.map((v) => v.vote), ['yes']);
    assert.deepEqual(data.favorites.map((f) => f.slug), ['plant-pal']);
    assert.deepEqual(data.pins.home.map((p) => p.name), ['Plant Pal']);
    assert.deepEqual(data.pins.sidebar.map((p) => p.name), ['Plant Pal']);
    assert.deepEqual(data.communities.map((c) => c.name), ['Plant Pal']);
    assert.equal(data.settings.notificationPreferences.length, 1);
    assert.equal(data.devices.browsers.length, 1);
    assert.equal(data.devices.browsers[0].browser, 'chrome');
    assert.equal(data.devices.browsers[0].os, 'mac');

    const text = JSON.stringify(data);
    assert.doesNotMatch(text, /HASHED-PASSWORD|HASHED-OTHER|sk-secret/);
    assert.doesNotMatch(text, /someone else private message/);
    assert.doesNotMatch(text, /Theirs/);
    assert.equal(accountExport.filenameFor(data.profile), 'homeroom-data-owner.json');
  });
});
