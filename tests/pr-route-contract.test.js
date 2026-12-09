// The gates every vote-gated dapp.json settings route shares, as ONE
// contract run over each route. The three routes all live in
// src/routes/apps.js and open their PR through src/services/github.js:
//
//   POST /api/apps/:slug/admins-pr      (tests/admins-pr-route.test.js)
//   POST /api/apps/:slug/governance-pr  (tests/governance-pr-route.test.js)
//   POST /api/apps/:slug/visibility-pr  (tests/visibility-pr-route.test.js)
//
// For each target the contract asserts:
//   - a non-creator non-admin gets 403 (with the route's own wording),
//   - GitHub disabled means 503,
//   - no repo_url means 400,
//   - a full platform admin can propose on an app they did not create (201,
//     and the route's own PR-title check where its file had one).
//
// The per-route files keep what is particular to each route (validation,
// dedupe, the success artifacts, invites, ...). A new PR-opening settings
// route joins TARGETS here instead of copying these four tests.
//
// Harness: the same as the per-route files — express + the routes from
// src/routes/apps.js, a mocked pool (overridden BEFORE requiring the route
// module: apps.js destructures getPool at require time), a stubbed GitHub
// service, and settings operations run inline (tests/lib/inline-operations).
//
// Run with: node --test tests/pr-route-contract.test.js

const { test } = require('node:test');
const assert = require('node:assert');

const poolMod = require('../src/db/pool');
let poolQueryHandler = async () => ({ rows: [] });
poolMod.getPool = () => ({ query: (sql, params) => poolQueryHandler(sql, params) });

let currentUser;
let appRow;
let target;
require('./lib/inline-operations').inlineOperations({ pool: () => poolMod.getPool(), user: () => currentUser, app: () => appRow });

const github = require('../src/services/github');
let ghCalls;
let ghEnabled = true;
github.isEnabled = () => ghEnabled;
github.hasWriteAccess = () => ghEnabled;
github.getFileContent = async () => target.manifestOnMain;
github.createBranch = async (owner, repo, branch) => { ghCalls.push({ op: 'branch', branch }); };
github.pushFiles = async (owner, repo, files, opts) => { ghCalls.push({ op: 'push', files, opts }); };
github.createPR = async (owner, repo, { branch, title, body }) => {
  ghCalls.push({ op: 'pr', branch, title, body });
  return { number: 777, html_url: 'https://github.com/o/r/pull/777' };
};

const appAdminsSvc = require('../src/services/app-admins');
const { appRoutes } = require('../src/routes/apps');
const express = require('express');

const BASE_ROW = {
  slug: 'demo',
  name: 'Demo',
  created_by: 1,
  self_hosted: false,
  repo_url: 'https://github.com/o/r',
  collab_visibility: 'public',
  view_visibility: 'public',
};

const TARGETS = [
  {
    name: 'admins-pr',
    path: '/api/apps/demo/admins-pr',
    row: { id: 21, admin_usernames: [] },
    // The admins route reads the row through a narrower SELECT list.
    appRowSql: /FROM apps WHERE slug = \$1/,
    openSessionSql: /branch_name LIKE 'admins\/%'/,
    sessionId: 5151,
    manifestOnMain: JSON.stringify({
      name: 'Demo',
      secrets: [{ key: 'FOO_KEY', description: 'x' }],
      visibility: { build: 'public', view: 'public' },
    }),
    body: { admins: ['alice'] },
    forbiddenError: /app creator or an app admin/,
    adminBody: { admins: ['alice'] },
    checkAdminPr: null,
  },
  {
    name: 'governance-pr',
    path: '/api/apps/demo/governance-pr',
    row: { id: 11, approver_policy: 'anyone', approvals_required: null },
    appRowSql: /SELECT \* FROM apps WHERE slug = \$1/,
    openSessionSql: /branch_name LIKE 'governance\/%'/,
    sessionId: 4243,
    manifestOnMain: JSON.stringify({ name: 'Demo', secrets: [{ key: 'FOO_KEY', description: 'x' }] }),
    body: { approverPolicy: 'invited', approvalsRequired: 1 },
    forbiddenError: /app creator or an admin can propose a governance change/,
    adminBody: { approverPolicy: 'invited', approvalsRequired: 2 },
    checkAdminPr: (pr) => assert.match(pr.title, /at least 2 approvals/),
  },
  {
    name: 'visibility-pr',
    path: '/api/apps/demo/visibility-pr',
    row: { id: 11 },
    appRowSql: /SELECT \* FROM apps WHERE slug = \$1/,
    openSessionSql: /branch_name LIKE 'visibility\/%'/,
    sessionId: 4242,
    manifestOnMain: JSON.stringify({ name: 'Demo', secrets: [{ key: 'FOO_KEY', description: 'x' }] }),
    body: { collabVisibility: 'private', viewVisibility: 'public' },
    forbiddenError: /app creator or an admin can propose a visibility change/,
    // Full admin (canAdminWrite): the visibility-pr gate is full-admin-or-
    // creator since issue #311; a view-only admin would not pass it.
    adminBody: { collabVisibility: 'private', viewVisibility: 'private' },
    checkAdminPr: (pr) => assert.equal(pr.title, 'Make this app private (collaborators only)'),
  },
];

function handlerFor(t) {
  return async (sql) => {
    if (t.appRowSql.test(sql)) return { rows: appRow ? [appRow] : [] };
    if (t.openSessionSql.test(sql)) return { rows: [] };
    if (/INSERT INTO chat_sessions/.test(sql)) return { rows: [{ id: t.sessionId }] };
    if (/COUNT\(DISTINCT a\.user_id\) AS cnt/.test(sql)) return { rows: [{ cnt: '3' }] };
    return { rows: [] };
  };
}

let server;
let base;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = currentUser; next(); });
  app.use(appRoutes({ jwtSecret: 'test' }));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server && server.close());

function arrange(t) {
  target = t;
  ghCalls = [];
  ghEnabled = true;
  appRow = { ...BASE_ROW, ...t.row };
  currentUser = { id: 1, username: 'creator', isAdmin: false };
  poolQueryHandler = handlerFor(t);
  appAdminsSvc.invalidateAppAdmins(appRow.id);
}

function propose(t, body) {
  return fetch(`${base}${t.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

for (const t of TARGETS) {
  test(`${t.name}: non-creator non-admin gets 403`, async () => {
    arrange(t);
    currentUser = { id: 99, username: 'rando', isAdmin: false };
    const res = await propose(t, t.body);
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, t.forbiddenError);
  });

  test(`${t.name}: GitHub disabled means 503`, async () => {
    arrange(t);
    ghEnabled = false;
    const res = await propose(t, t.body);
    assert.equal(res.status, 503);
  });

  test(`${t.name}: no repo_url means 400`, async () => {
    arrange(t);
    appRow.repo_url = null;
    const res = await propose(t, t.body);
    assert.equal(res.status, 400);
  });

  test(`${t.name}: a full platform admin can propose on apps they did not create`, async () => {
    arrange(t);
    currentUser = { id: 50, username: 'boss', isAdmin: true, canAdminWrite: true };
    const res = await propose(t, t.adminBody);
    assert.equal(res.status, 201);
    if (t.checkAdminPr) t.checkAdminPr(ghCalls.find((c) => c.op === 'pr'));
  });
}
