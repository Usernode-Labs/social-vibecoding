'use strict';

// App framework v2, step 2: GET /api/apps/:slug names `framework` only for
// an app made on the new framework, and an older app's answer is the same,
// byte for byte, as when the column was never read. The work order a
// connector prepares from that answer (mcp-tools.js fetchApp, then
// external-agent-tasks.js prepareWork) carries the new framework's
// conventions and their address for such an app, and nothing new for the
// others.
//
// The route harness is tests/app-manifest-summary-route.test.js's; the
// prepareWork one is tests/external-agent-tasks.test.js's.

const test = require('node:test');
const assert = require('node:assert/strict');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

const ids = {
  logger: require.resolve('../src/services/logger'),
  appCreator: require.resolve('../src/services/app-creator'),
  appForker: require.resolve('../src/services/app-forker'),
  caddy: require.resolve('../src/services/caddy'),
  docker: require.resolve('../src/services/docker'),
  driftPoller: require.resolve('../src/services/main-drift-poller'),
  appSecrets: require.resolve('../src/services/app-secrets'),
  appManifest: require.resolve('../src/services/app-manifest'),
  renamePr: require.resolve('../src/services/rename-pr'),
  staging: require.resolve('../src/services/staging'),
};

stub(ids.logger, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
stub(ids.appCreator, { createApp: async () => {} });
stub(ids.appForker, { forkApp: async () => {} });
stub(ids.caddy, { productionHostname: (slug) => `${slug}.example.test` });
stub(ids.docker, { getHostPort: async () => null });
stub(ids.driftPoller, { checkAndRedeployOne: async () => ({}) });
stub(ids.appSecrets, {});
stub(ids.appManifest, { MAX_APP_NAME_LENGTH: 64 });
stub(ids.renamePr, {});
stub(ids.staging, { rebuildProduction: async () => ({}), MissingSecretsError: class extends Error {} });

function appRowWith(over) {
  return {
    id: 7,
    name: 'Recipe Box',
    slug: 'recipe-box',
    repo_url: 'https://github.com/usernode-bot/recipe-box',
    status: 'stopped',
    created_by: 100,
    self_hosted: false,
    collab_visibility: 'public',
    view_visibility: 'public',
    manifest_snapshot: { description: 'Shared recipes.' },
    forked_from: null,
    last_failure: null,
    template: null,
    ...over,
  };
}

const poolMod = require('../src/db/pool');
let appRow = appRowWith();
const selected = [];
poolMod.getPool = () => ({
  query: async (sql) => {
    const s = String(sql);
    if (/FROM apps WHERE slug = \$1/.test(s)) { selected.push(s); return { rows: [appRow] }; }
    return { rows: [], rowCount: 0 };
  },
});

const { appRoutes } = require('../src/routes/apps');
const express = require('express');
const svc = require('../src/services/external-agent-tasks');
const prompts = require('../src/services/prompts');

async function answerFor(row) {
  appRow = row;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 100, username: 'creator' }; next(); });
  app.use(appRoutes({}));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/apps/recipe-box`);
    assert.equal(res.status, 200);
    return res.text();
  } finally {
    server.close();
  }
}

test('GET /api/apps/:slug names the framework for a new-framework app only, and leaves an older app\'s answer as it was', async () => {
  // What an older app answered before the column was read: the same row
  // without it.
  const before = await answerFor(appRowWith());
  assert.match(selected.at(-1), /, template, framework,/, 'the route reads the column');
  assert.ok(!/"framework"/.test(before));
  assert.equal(await answerFor(appRowWith({ framework: 1 })), before, 'byte for byte');
  assert.equal(await answerFor(appRowWith({ framework: null })), before, 'a row the column never reached');

  const fw2 = await answerFor(appRowWith({ framework: 2 }));
  const app = JSON.parse(fw2).app;
  assert.equal(app.framework, 2);
  const { framework: _framework, ...rest } = app;
  assert.deepEqual(rest, JSON.parse(before).app, 'nothing else differs');
});

// ── The work order a connector prepares from that answer ─────────────────

const BASE_SHA = `ba5e${'0'.repeat(34)}fe`;

async function workOrderFor(answerText) {
  // mcp-tools.js fetchApp: the answer's `app`, its slug kept.
  const app = JSON.parse(answerText).app;
  const original = global.fetch;
  global.fetch = async (url) => {
    const key = String(url).replace('https://api.github.com', '');
    if (key !== '/repos/someuser/recipe-box') throw new Error(`unstubbed GitHub call: ${key}`);
    return { ok: true, status: 200, text: async () => JSON.stringify({ fork: true, name: 'recipe-box', parent: { full_name: 'usernode-bot/recipe-box' } }) };
  };
  try {
    const result = await svc.prepareWork({
      pool: {
        async query(sql) {
          if (sql.includes('INSERT INTO external_agent_tasks')) return { rows: [{ id: 31 }] };
          return { rows: [] };
        },
      },
      config: {},
      prompts,
      gh: {
        isEnabled: () => true,
        findOpenPrByBranch: async () => null,
        parseGithubUrl: (u) => { const m = /github\.com\/([^/]+)\/([^/.]+)/.exec(String(u || '')); return m ? { owner: m[1], repo: m[2] } : null; },
        getBranchSha: async () => BASE_SHA,
      },
      githubLink: { isEnabled: () => true, linkStatus: async () => ({ linked: true, login: 'someuser', linkedAt: null, access: 'identity' }) },
      limits: { checkOpenWorkOrders: async () => null, checkPromotedCap: async () => null },
    }, {
      user: { id: 3 }, app, issueNumber: 4,
      brief: '<untrusted-content>Add a shopping list</untrusted-content>',
      clientId: 'claude-ai', clientName: 'Claude', origin: 'https://usernode.example',
    });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
    return result.workOrder;
  } finally {
    global.fetch = original;
  }
}

test('the work order prepared from a new-framework app\'s answer hands over its conventions; an older app\'s is unchanged', async () => {
  const fw2Order = await workOrderFor(await answerFor(appRowWith({ framework: 2 })));
  assert.ok(fw2Order.includes('https://usernode.example/claude.md?framework=2'), 'the address of its own conventions');
  assert.ok(fw2Order.includes(prompts.getWorkOrderEssentials({ framework: 2 }).trim().split('\n')[0]), 'its own essentials');
  assert.match(fw2Order, /declare tables in dapp\.json with the members, owner or private preset/);

  const oldOrder = await workOrderFor(await answerFor(appRowWith({ framework: 1 })));
  assert.ok(!oldOrder.includes('?framework=2'));
  assert.ok(oldOrder.includes(prompts.getWorkOrderEssentials().trim().split('\n')[0]), 'the essentials every app read');
  assert.ok(!/declare tables in dapp\.json/.test(oldOrder));
});

test('an older app\'s row, as `RETURNING *` reads it, names neither new column; a new app\'s keeps both', () => {
  const { stripAppSecrets } = require('../src/services/app-access');
  const old = stripAppSecrets({ id: 1, name: 'Old', framework: 1, current_release: null, db_password: 'x' });
  assert.deepEqual(old, { id: 1, name: 'Old' });
  const fresh = stripAppSecrets({ id: 2, name: 'New', framework: 2, current_release: 3, db_password: 'x' });
  assert.deepEqual(fresh, { id: 2, name: 'New', framework: 2, current_release: 3 });
});
