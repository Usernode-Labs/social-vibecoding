// POST /api/admin/release-stall/rerun (routes/admin-workflow.js): the
// Workshop banner's Re-run release for a stalled release of Homeroom itself.
// Full admins only, same-origin browser requests only, and on a conductor it
// makes the same GitHub call as the watch's one automatic retry
// (services/release-watch.js rerunNow); on web it asks a conductor to.
//
// Run with: node --test tests/release-stall-rerun-route.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

stub(require.resolve('../src/db/pool'), { getPool: () => ({ query: async () => ({ rows: [] }) }) });
const asked = [];
stub(require.resolve('../src/services/release-watch'), {
  rerunNow: async (pool, { userId }) => { asked.push(['conductor', userId]); return { ok: true, outcome: 'requested' }; },
});
stub(require.resolve('../src/services/platform-operations'), {
  request: async (p) => { asked.push(['web', p.op, p.userId]); return { ok: false, status: 409, code: 'forbidden', error: 'GitHub did not allow Homeroom to re-run it. Re-run it on GitHub instead.' }; },
});
let role = 'all';
stub(require.resolve('../src/services/process-role'), {
  processRole: () => role,
  runsWorkflow: (r) => r !== 'web',
});

const express = require('express');
const { adminWorkflowRoutes } = require('../src/routes/admin-workflow');

async function call(user, headers = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use(adminWorkflowRoutes({}));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/release-stall/rerun`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin', ...headers },
      body: '{}',
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    server.close();
  }
}

const FULL = { id: 3, isAdmin: true, canAdminWrite: true };
const VIEW_ONLY = { id: 4, isAdmin: true, canAdminWrite: false };
const MEMBER = { id: 5, isAdmin: false, canAdminWrite: false };

test('a member or a view-only admin is refused, and nothing is asked of GitHub', async () => {
  asked.length = 0;
  assert.equal((await call(MEMBER)).status, 403);
  assert.equal((await call(VIEW_ONLY)).status, 403);
  assert.equal((await call(null)).status, 403);
  assert.deepEqual(asked, []);
});

test('a full admin re-runs it, on a conductor directly and from web through one', async () => {
  asked.length = 0;
  role = 'all';
  const done = await call(FULL);
  assert.deepEqual([done.status, done.body], [200, { ok: true, outcome: 'requested' }]);
  role = 'web';
  const refused = await call(FULL);
  assert.equal(refused.status, 409, 'GitHub\'s refusal is the answer');
  assert.equal(refused.body.code, 'forbidden');
  assert.deepEqual(asked, [['conductor', 3], ['web', 'release.rerun', 3]]);
  role = 'all';
});

test('the gate is the admin routes\' own: admin, full admin, same-origin browser', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'admin-workflow.js'), 'utf8');
  assert.match(src, /router\.post\('\/api\/admin\/release-stall\/rerun', adminMiddleware, requireAdminWrite, sameOriginBrowserOnly,/);
  const ops = fs.readFileSync(path.join(__dirname, '..', 'src', 'workflow', 'platform-operation', 'machine.ts'), 'utf8');
  assert.match(ops, /'release\.rerun'/, 'a typed platform operation');
  const op = require('../src/services/release-rerun-operation');
  return Promise.all([
    op.authorize({}, {}, { canAdminWrite: false }).then((r) => assert.equal(r.status, 403)),
    op.authorize({}, {}, { canAdminWrite: true }).then((r) => assert.equal(r, null)),
  ]);
});
