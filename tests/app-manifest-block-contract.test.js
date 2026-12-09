// The rules every lenient dapp.json settings block shares, as ONE contract
// run over each block that src/services/app-manifest.js parses:
//
//   admins      (tests/app-manifest-admins.test.js)
//   governance  (tests/app-manifest-governance.test.js)
//   visibility  (tests/app-manifest-visibility.test.js)
//
// Parsing, for every block:
//   - an absent block resolves to null, and so does a block written as
//     null, no dapp.json at all, and an unparseable dapp.json. In every
//     one of those the KEY is still on the result (read()'s early-return
//     literals must agree with the happy path's shape: a missing key would
//     make `manifest.<block>` undefined and silently skip the reconcile);
//   - a block of the wrong shape resolves to null (treated as absent).
//
// Reconcile, for the blocks reconciled in app-manifest.js with the same
// no-op rules (reconcileAppGovernance, reconcileAppVisibility):
//   - a manifest without the block is a no-op that never touches the DB;
//   - a vanished app row is a no-op.
//
// The per-block files keep what is particular to each block (its valid
// values, per-axis fallbacks, wording, reconcile side effects). A new
// settings block joins TARGETS here instead of copying these tests.
//
// Run with: node --test tests/app-manifest-block-contract.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appManifest = require('../src/services/app-manifest');

function withManifest(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-block-'));
  try {
    if (content != null) {
      fs.writeFileSync(path.join(dir, 'dapp.json'),
        typeof content === 'string' ? content : JSON.stringify(content));
    }
    return fn(appManifest.read(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// `wrongShapes`: values of the wrong type for the block. An array is the
// admins block's valid shape and an object the other two's, so each lists
// the other as wrong.
const TARGETS = [
  {
    key: 'admins',
    wrongShapes: ['alice', { users: ['alice'] }, 7, true],
  },
  {
    key: 'governance',
    wrongShapes: ['invited', ['invited'], 7, true],
    reconcile: {
      fn: (...args) => appManifest.reconcileAppGovernance(...args),
      appRowSql: /SELECT id, slug, approver_policy, approvals_required FROM apps/,
      liveRow: { id: 1, slug: 'a', approver_policy: 'anyone', approvals_required: null },
      change: { approvers: 'invited', approvals: 1 },
    },
  },
  {
    key: 'visibility',
    wrongShapes: ['private', ['private'], 7, true],
    reconcile: {
      fn: (...args) => appManifest.reconcileAppVisibility(...args),
      appRowSql: /SELECT id, slug, self_hosted, collab_visibility, view_visibility, repo_url FROM apps/,
      liveRow: { id: 1, slug: 'a', self_hosted: false, collab_visibility: 'public', view_visibility: 'public' },
      change: { build: 'private', view: 'public' },
    },
  },
];

function mockPool(appRowSql, appRow) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (appRowSql.test(sql)) return { rows: appRow ? [appRow] : [] };
      return { rows: [] };
    },
  };
}

for (const t of TARGETS) {
  const isNullKey = (m) => assert.ok(t.key in m && m[t.key] === null, `${t.key} should be a present null`);

  test(`${t.key}: absent block resolves to null (also: no dapp.json, unparseable dapp.json)`, () => {
    withManifest({ secrets: [] }, isNullKey);
    withManifest(null, isNullKey);
    withManifest('{not json', isNullKey);
    withManifest({ [t.key]: null }, isNullKey);
  });

  test(`${t.key}: a block of the wrong shape resolves to null (treated as absent)`, () => {
    for (const bad of t.wrongShapes) {
      withManifest({ [t.key]: bad }, (m) =>
        assert.equal(m[t.key], null, `${JSON.stringify(bad)} should resolve to null`));
    }
  });

  if (!t.reconcile) continue;
  const r = t.reconcile;

  test(`${t.key}: reconcile: manifest without the block is a no-op`, async () => {
    const pool = mockPool(r.appRowSql, r.liveRow);
    assert.equal(await r.fn(pool, { id: 1 }, { [t.key]: null }), false);
    assert.equal(await r.fn(pool, { id: 1 }, {}), false);
    assert.equal(await r.fn(pool, { id: 1 }, null), false);
    assert.equal(pool.calls.length, 0, 'should not even hit the DB');
  });

  test(`${t.key}: reconcile: vanished app row is a no-op`, async () => {
    const pool = mockPool(r.appRowSql, null);
    assert.equal(await r.fn(pool, { id: 9 }, { [t.key]: r.change }), false);
  });
}
