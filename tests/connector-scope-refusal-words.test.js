'use strict';

// The connector bearer chain's 403s carry a plain sentence explaining the
// refusal, while keeping the `insufficient_scope` code and the same access
// decisions. Run against a stub pool: the chain itself is real.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');

const { READ_SCOPE, WRITE_SCOPE } = require('../src/services/mcp-connect-constants');

const token = (prefix) => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const NOW = new Date();
const FUTURE = new Date(NOW.getTime() + 600000);

function authRow(overrides = {}) {
  return {
    id: 1,
    user_id: 7,
    client_id: 'svmc_test',
    grant_id: null,
    scopes: [READ_SCOPE, WRITE_SCOPE],
    expires_at: FUTURE,
    revoked_at: null,
    client_name: 'Test client',
    d_grant_id: null,
    d_kind: null,
    d_change_id: null,
    d_app_id: null,
    d_expires_at: null,
    d_revoked_at: null,
    app_slug: null,
    change_user_id: null,
    change_status: null,
    change_app_id: null,
    now: NOW,
    ...overrides,
  };
}

function makePool({ row, sessionAppId = null }) {
  return {
    async query(sql) {
      const text = String(sql);
      if (/FROM mcp_tokens/.test(text)) {
        return row ? { rows: [row] } : { rows: [] };
      }
      if (/FROM users WHERE id = \$1/.test(text)) {
        return {
          rows: [{
            id: 7,
            username: 'alice',
            is_admin: false,
            admin_readonly: false,
            app_quota: 3,
            locale: null,
          }],
        };
      }
      if (/SELECT app_id FROM chat_sessions WHERE id = \$1/.test(text)) {
        return sessionAppId == null ? { rows: [] } : { rows: [{ app_id: sessionAppId }] };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

async function withConnectorApp(poolOptions, run) {
  const poolModule = require('../src/db/pool');
  const originalGetPool = poolModule.getPool;
  poolModule.getPool = () => makePool(poolOptions);
  delete require.cache[require.resolve('../src/routes/cli-auth')];
  const { cliApiBearerAuth } = require('../src/routes/cli-auth');
  const middleware = cliApiBearerAuth({ cliAuthEnabled: true });
  poolModule.getPool = originalGetPool;

  const app = express();
  app.use(middleware);
  app.use((req, res) => res.json({ passed: true, method: req.method, path: req.path }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function request(origin, method, path, bearer) {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: { Authorization: `Bearer ${bearer}` },
  });
  return { status: response.status, body: await response.json() };
}

const APP_BOUND_ROW = () => authRow({
  d_grant_id: 'grant-app',
  d_kind: 'agent_mayor',
  d_app_id: 10,
  app_slug: 'usernode-2d5619',
  d_expires_at: FUTURE,
  d_revoked_at: null,
});

test('another project slug gets a sentence naming both projects', async () => {
  await withConnectorApp({ row: APP_BOUND_ROW() }, async (origin) => {
    const bearer = token('svmcd_');
    for (const path of [
      '/api/apps/snail-derby/github-issues',
      '/api/apps/snail-derby/github-issues?query=original',
    ]) {
      const { status, body } = await request(origin, 'GET', path, bearer);
      assert.equal(status, 403);
      assert.equal(body.error, 'insufficient_scope');
      assert.equal(
        body.message,
        'This connection is tied to the project "usernode-2d5619" and cannot read the project "snail-derby" from here. Nothing in this thread can grant that: open it on that project\'s own page, or ask Homeroom bot in a thread on that project.'
      );
    }
  });
});

test('a change in another project gets a sentence that does not name that project', async () => {
  const expected = 'Change 17582 is not part of the project "usernode-2d5619", which this connection is tied to, so it cannot be read from here. Read it from its own project\'s page, or ask Homeroom bot in a thread on that project.';
  await withConnectorApp({ row: APP_BOUND_ROW(), sessionAppId: 20 }, async (origin) => {
    const { status, body } = await request(origin, 'GET', '/api/sessions/17582', token('svmcd_'));
    assert.equal(status, 403);
    assert.equal(body.error, 'insufficient_scope');
    assert.equal(body.message, expected);
    assert.doesNotMatch(body.message, /snail-derby/);
  });
  // A missing session row is refused the same way, revealing nothing.
  await withConnectorApp({ row: APP_BOUND_ROW(), sessionAppId: null }, async (origin) => {
    const { status, body } = await request(origin, 'GET', '/api/sessions/17582', token('svmcd_'));
    assert.equal(status, 403);
    assert.equal(body.error, 'insufficient_scope');
    assert.equal(body.message, expected);
  });
});

test('an agent_mayor grant bound to one change cannot read another', async () => {
  const row = APP_BOUND_ROW();
  row.d_change_id = 500;
  row.change_id = 500;
  row.change_user_id = 7;
  row.change_status = 'active';
  row.change_app_id = 10;
  await withConnectorApp({ row, sessionAppId: 10 }, async (origin) => {
    const { status, body } = await request(origin, 'GET', '/api/sessions/17582', token('svmcd_'));
    assert.equal(status, 403);
    assert.equal(body.error, 'insufficient_scope');
    assert.equal(body.message, 'This connection is tied to change 500 and cannot read change 17582.');
  });
});

test('missing read and write scopes name the scope and who can grant it', async () => {
  await withConnectorApp(
    { row: authRow({ scopes: [WRITE_SCOPE] }) },
    async (origin) => {
      const { status, body } = await request(origin, 'GET', '/api/apps/recipe-box', token('svmcp_'));
      assert.equal(status, 403);
      assert.equal(body.error, 'insufficient_scope');
      assert.equal(
        body.message,
        'This connection was not given permission to read your apps (usernode:apps:read). The person who connected Homeroom can reconnect it and approve that permission.'
      );
    }
  );
  await withConnectorApp(
    { row: authRow({ scopes: [READ_SCOPE] }) },
    async (origin) => {
      const { status, body } = await request(
        origin,
        'POST',
        '/api/apps/recipe-box/who-decides-pr',
        token('svmcp_')
      );
      assert.equal(status, 403);
      assert.equal(body.error, 'insufficient_scope');
      assert.equal(
        body.message,
        'This connection was not given permission to propose changes (usernode:proposals:write). The person who connected Homeroom can reconnect it and approve the "Propose changes" permission.'
      );
    }
  );
});

test('a route off the allowlist gets one plain sentence', async () => {
  await withConnectorApp({ row: APP_BOUND_ROW() }, async (origin) => {
    const { status, body } = await request(origin, 'GET', '/api/me/profile', token('svmcd_'));
    assert.equal(status, 403);
    assert.equal(body.error, 'insufficient_scope');
    assert.equal(body.message, 'This connection is not allowed to use this Homeroom route.');
  });
  await withConnectorApp({ row: authRow() }, async (origin) => {
    const { status, body } = await request(origin, 'GET', '/api/me/profile', token('svmcp_'));
    assert.equal(status, 403);
    assert.equal(body.error, 'insufficient_scope');
    assert.equal(body.message, 'This connection is not allowed to use this Homeroom route.');
  });
});

test('requests inside the binding still pass through', async () => {
  await withConnectorApp({ row: APP_BOUND_ROW(), sessionAppId: 10 }, async (origin) => {
    const bearer = token('svmcd_');
    const bySlug = await request(origin, 'GET', '/api/apps/usernode-2d5619', bearer);
    assert.equal(bySlug.status, 200);
    assert.equal(bySlug.body.passed, true);
    const bySession = await request(origin, 'GET', '/api/sessions/17582', bearer);
    assert.equal(bySession.status, 200);
    assert.equal(bySession.body.passed, true);
  });
});
