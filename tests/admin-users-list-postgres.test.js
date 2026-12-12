'use strict';

// #3938: the admin Users list (the rows of /#admin/users) reads the podium
// flag off every account, so the Podium column can say yes or no and the
// inline switch can flip it. The list query and the toggle the switch calls
// run here against the full PostgreSQL schema, like the other *-postgres
// tests. TEST_DATABASE_URL selects a local test database.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const express = require('express');

const { adminRoutes } = require('../src/routes/admin');
const { usersAdminRoutes } = require('../src/routes/topochain/admin/users');

test('the admin users list carries each account, and the inline podium switch flips it', { timeout: 120000 }, async (t) => {
  const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
  }
  const name = 'admin_users_list_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = '/' + name;
  const dbUrl = String(url);
  const config = { databaseUrl: dbUrl };
  // The route modules resolve their shared pool on first use, so point it
  // at the scratch database before mounting them.
  const routePool = require('../src/db/pool').getPool(config);
  const schema = fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8');
  const pool = new Pool({ connectionString: dbUrl, max: 8 });
  t.after(async () => {
    await routePool.end();
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  await pool.query(schema);
  await pool.query(
    `INSERT INTO users (id, username, password, is_admin, admin_readonly) VALUES
       (1, 'podium-admin', 'not-a-login', TRUE, FALSE),
       (2, 'podium-ranked', 'not-a-login', FALSE, FALSE),
       (3, 'podium-excluded', 'not-a-login', FALSE, FALSE)`);
  await pool.query('UPDATE users SET exclude_podium = TRUE WHERE id = 3');

  let viewer = { id: 1, username: 'podium-admin', isAdmin: true, canAdminWrite: true, adminReadonly: false };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = viewer;
    next();
  });
  app.use(adminRoutes(config));
  app.use(usersAdminRoutes(config));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body) => {
    const response = await fetch(base + route, {
      method, headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  };
  t.after(() => server.close());

  await t.test('tables framework access defaults off and only a full admin can change it', async () => {
    const access = async () => (await request('GET', '/api/admin/users')).data.find(u => u.id === 1).can_create_tables_projects;
    const grant = (enabled, id = 1) => request('PUT', `/api/admin/users/${id}/tables-framework`, { enabled });
    assert.equal(await access(), false);
    assert.equal((await grant('yes')).status, 400);
    assert.equal((await grant(true, 123456)).status, 404);
    assert.equal((await grant(true)).status, 200);
    assert.equal((await grant(true)).status, 200);
    assert.equal(await access(), true);
    const full = viewer;
    viewer = { ...full, canAdminWrite: false, adminReadonly: true };
    assert.equal((await grant(false)).status, 403);
    viewer = { ...viewer, isAdmin: false };
    const denied = await fetch(base + '/api/admin/users/1/tables-framework', {
      method: 'PUT', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.ok([302, 403].includes(denied.status));
    viewer = full;
    assert.equal(await access(), true);
    assert.equal((await grant(false)).status, 200);
    assert.equal(await access(), false);
  });

  await t.test('tables measurement defaults off, is independent of access and requires a full admin', async () => {
    const user = async () => (await request('GET', '/api/admin/users')).data.find(u => u.id === 1);
    const set = enabled => request('PUT', '/api/admin/users/1/tables-measurement', { enabled });
    assert.equal((await user()).measure_tables_creation, false);
    assert.equal((await set('on')).status, 400);
    const full = viewer;
    viewer = { ...full, canAdminWrite: false, adminReadonly: true };
    try {
      const denied = await fetch(base + '/api/admin/users/1/tables-measurement', {
        method: 'PUT', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.ok([302, 403].includes(denied.status));
    } finally { viewer = full; }
    assert.equal((await set(true)).status, 200);
    assert.equal((await user()).measure_tables_creation, true);
    assert.equal((await user()).can_create_tables_projects, false);
    assert.equal((await set(false)).status, 200);
  });

  const listPodium = async () => {
    const response = await request('GET', '/api/admin/users');
    assert.equal(response.status, 200);
    assert.equal(Array.isArray(response.data), true);
    return new Map(response.data.map((u) => [Number(u.id), u.exclude_podium]));
  };

  await t.test('every row states its podium flag', async () => {
    const podium = await listPodium();
    assert.equal(podium.get(2), false, 'a ranked account reads podium yes');
    assert.equal(podium.get(3), true, 'an excluded account reads podium no');
  });

  await t.test('the inline switch flips the flag and the list follows', async () => {
    const toggle = await request('PATCH', '/api/v4/admin/users/3/toggle-exclude-podium');
    assert.equal(toggle.status, 200);
    assert.equal(toggle.data.success, true);
    assert.equal(toggle.data.data.exclude_podium, false, 'the refreshed row is ranked again');
    const podium = await listPodium();
    assert.equal(podium.get(3), false, 'the next list read shows the flipped value');
    // And back, so the seeded state is left as it started.
    const back = await request('PATCH', '/api/v4/admin/users/3/toggle-exclude-podium');
    assert.equal(back.data.data.exclude_podium, true);
  });
});
