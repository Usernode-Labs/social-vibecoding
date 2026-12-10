// The second Yes for a new-framework app's data (app framework v2 step 2,
// STEP2-BACKEND-DESIGN.md B8): services/app-admins.js flags a change that
// drops a table or column, opens a table's rule or a function's call wider,
// removes `private`, or adds a data migration, for an app whose
// apps.framework is 2, and nothing of the kind for any other app, whose
// comparison stays the five blocks it always was.
//
// Run with: node --test tests/explicit-approval-declarations.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');

const appAdmins = require('../src/services/app-admins');
const explicitApproval = require('../src/services/explicit-approval');

const BASE_SHA = 'basebasebasebasebasebasebasebasebasebase';
const OLD_APP = { id: 5, slug: 'chess', repo_url: 'https://github.com/bot/chess' };
const NEW_APP = { id: 6, slug: 'grocery', repo_url: 'https://github.com/bot/grocery', framework: 2 };
const json = (obj) => JSON.stringify(obj, null, 2);

// services/github scripted: the compare, each file at each ref
// (`files[ref][path]`), and the trees; every call recorded.
function withGithub({ compare, files = {}, trees = {} }, fn) {
  const key = require.resolve('../src/services/github');
  const original = require.cache[key];
  const calls = [];
  require.cache[key] = {
    id: key, filename: key, loaded: true,
    exports: {
      isEnabled: () => true,
      compareRefs: async (owner, repo, basehead) => {
        calls.push(['compareRefs', basehead]);
        return compare;
      },
      getFileContent: async (owner, repo, file, ref) => {
        calls.push(['getFileContent', file, ref]);
        const at = files[ref === BASE_SHA ? 'base' : 'head'] || {};
        return Object.prototype.hasOwnProperty.call(at, file) ? at[file] : null;
      },
      listRepoFiles: async (owner, repo, ref) => {
        calls.push(['listRepoFiles', ref]);
        return trees[ref === BASE_SHA ? 'base' : 'head'] ?? null;
      },
    },
  };
  return Promise.resolve(fn(calls)).finally(() => {
    if (original) require.cache[key] = original;
    else delete require.cache[key];
  });
}

const complete = (files) => ({ mergeBaseSha: BASE_SHA, files, filesComplete: true });

const TABLES = {
  lists: { preset: 'members', onOwnerDeleted: 'keep', columns: { name: { type: 'text', required: true } } },
  items: { preset: 'members', columns: { list: { type: 'ref', to: 'lists', onDelete: 'cascade' }, title: { type: 'text' } } },
};
const manifest = (extra = {}) => ({ name: 'Grocery', tables: JSON.parse(JSON.stringify(TABLES)), ...extra });

test('the four data reasons fit the stored column and read in plain words', () => {
  assert.deepEqual(explicitApproval.DATA_REASONS, ['data_access', 'data_previews', 'data_drop', 'data_migration']);
  for (const r of explicitApproval.REASONS) assert.ok(Buffer.byteLength(r) <= 32, `${r} fits VARCHAR(32)`);
  assert.deepEqual(explicitApproval.REASONS.slice(0, 5), ['admins', 'governance', 'visibility', 'platform_env', 'secrets'], 'the five keep their order and lead');
  assert.equal(explicitApproval.reasonSentence('data_drop'), 'Changes to which data this app keeps need a Yes from another member.');
  assert.equal(explicitApproval.reasonLine('data_access'), 'It changes who can reach this app’s data');
  assert.equal(explicitApproval.primaryReason(['data_migration', 'secrets', 'data_drop']), 'secrets');
});

test('an older app: declarations in its dapp.json change nothing, its blocks and reasons are the five as before', () => {
  const from = appAdmins.explicitApprovalBlocks(json(manifest()));
  const to = appAdmins.explicitApprovalBlocks(json({ name: 'Grocery', tables: { lists: { preset: 'public' } }, drop: { tables: ['items'] } }));
  assert.deepEqual(Object.keys(from), ['admins', 'governance', 'visibility', 'platform_env', 'secrets']);
  assert.deepEqual(appAdmins.changedReasons(from, to), []);
  assert.deepEqual(appAdmins.changedReasons(from, to, { framework: 1, addedMigrations: ['migrations/a.sql'] }), []);
  const admins = appAdmins.explicitApprovalBlocks(json({ admins: ['jo'] }));
  assert.deepEqual(appAdmins.changedReasons(from, admins), ['admins']);
});

test('an older app: the same verdict and the same GitHub calls as before, whatever its declarations do', () => withGithub({
  compare: complete(['dapp.json', 'migrations/001.sql']),
  files: { base: { 'dapp.json': json({ ...manifest(), admins: ['ann'] }) }, head: { 'dapp.json': json({ admins: ['ann', 'bo'], tables: {} }), 'migrations/001.sql': 'UPDATE x' } },
}, async (calls) => {
  const r = await appAdmins.detectExplicitApprovalChange(OLD_APP, { headRef: 'feat' });
  assert.deepEqual(r, {
    changed: true, reasons: ['admins'], reason: 'admins',
    from: { admins: ['ann'] }, to: { admins: ['ann', 'bo'] }, determinate: true, mergeBaseSha: BASE_SHA,
  });
  assert.deepEqual(calls.map((c) => c[0]), ['compareRefs', 'getFileContent', 'getFileContent'], 'no migration is looked at');
}));

test('an older app whose change touches only migrations/: nothing fetched past the compare', () => withGithub({
  compare: complete(['migrations/001.sql', 'server.js']),
}, async (calls) => {
  const queries = [];
  const pool = { query: async (sql, params) => { queries.push([sql, params]); return { rows: [{ framework: 1 }] }; } };
  const r = await appAdmins.detectExplicitApprovalChange({ ...OLD_APP, app_id: 5, id: 99 }, { headRef: 'feat', pool });
  assert.deepEqual([r.changed, r.determinate, r.reasons], [false, true, []]);
  assert.deepEqual(calls.map((c) => c[0]), ['compareRefs']);
  assert.deepEqual(queries, [['SELECT framework FROM apps WHERE id = $1', [5]]], 'a session row names its app by app_id');
}));

test('the framework is read from apps when the row does not carry it', () => {
  const pool = { query: async () => ({ rows: [{ framework: 2 }] }) };
  const head = manifest();
  delete head.tables.items.columns.title;
  head.drop = { columns: { items: ['title'] } };
  return withGithub({
    compare: complete(['dapp.json']),
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(head) } },
  }, async () => {
    const row = { id: 41, app_id: 6, repo_url: NEW_APP.repo_url };
    const r = await appAdmins.detectExplicitApprovalChange(row, { headRef: 'feat', pool });
    assert.deepEqual(r.reasons, ['data_drop']);
    assert.deepEqual((await appAdmins.detectExplicitApprovalChange(row, { headRef: 'feat', framework: 2 })).reasons, ['data_drop']);
    // Without a pool (no process pool either, in this test) the app is taken as an older one.
    const old = await appAdmins.detectExplicitApprovalChange(row, { headRef: 'feat' });
    assert.deepEqual(old.reasons, []);
  });
});

test('a new-framework app: a drop needs a second Yes, and says what goes', () => {
  const head = manifest();
  delete head.tables.items;
  head.drop = { tables: ['items'] };
  return withGithub({
    compare: complete(['dapp.json']),
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(head) } },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.equal(r.changed, true);
    assert.deepEqual(r.reasons, ['data_drop']);
    assert.equal(r.reason, 'data_drop');
    assert.deepEqual(r.from, { data_drop: null });
    assert.equal(r.to.data_drop.length, 1);
    assert.match(r.to.data_drop[0], /the table "items" and its rows are dropped/);
  });
});

test('a new-framework app: a rule opened wider flags, a narrower one does not', async () => {
  const wider = manifest();
  wider.tables.items.preset = 'public';
  await withGithub({
    compare: complete(['dapp.json']),
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(wider) } },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.deepEqual([r.changed, r.reasons], [true, ['data_access']]);
  });
  const narrower = manifest();
  narrower.tables.items.preset = 'owner';
  await withGithub({
    compare: complete(['dapp.json']),
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(narrower) } },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.deepEqual([r.changed, r.reasons, r.reason], [false, [], null]);
  });
});

test('a new-framework app: the five blocks still count, and lead', () => {
  const base = manifest();
  base.tables.items.private = true;
  const head = manifest({ admins: ['jo'] });
  return withGithub({
    compare: complete(['dapp.json']),
    files: { base: { 'dapp.json': json(base) }, head: { 'dapp.json': json(head) } },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.deepEqual(r.reasons, ['admins', 'data_previews']);
    assert.equal(r.reason, 'admins');
    assert.deepEqual(r.from, { admins: [], data_previews: null });
    assert.deepEqual(r.to.admins, ['jo']);
    assert.match(r.to.data_previews[0], /tables\.items\.private: the table is no longer private/);
  });
});

test('a new-framework app: a new or changed migration flags, a removed one does not; dapp.json untouched is not read', () => withGithub({
  compare: complete(['migrations/001.sql', 'migrations/002.sql', 'migrations/old.sql', 'functions/x.js']),
  files: { head: { 'migrations/001.sql': 'UPDATE items SET done = false', 'migrations/002.sql': 'SELECT 1' } },
}, async (calls) => {
  const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
  assert.deepEqual([r.changed, r.reasons], [true, ['data_migration']]);
  assert.equal(r.to.data_migration.length, 2);
  assert.match(r.to.data_migration[0], /^migrations\/001\.sql: a new data migration/);
  assert.ok(!calls.some((c) => c[1] === 'dapp.json'));
}));

test('a new-framework app: a change too large to list compares the trees, and a tree it cannot read counts as a migration', async () => {
  const tree = (files) => ({ files: Object.entries(files).map(([path, sha]) => ({ path, sha, size: 1 })), truncated: false });
  await withGithub({
    compare: { mergeBaseSha: BASE_SHA, files: [], filesComplete: false },
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(manifest()) } },
    trees: {
      base: tree({ 'migrations/001.sql': 'a', 'dapp.json': 'd' }),
      head: tree({ 'migrations/001.sql': 'a', 'migrations/002.sql': 'b', 'dapp.json': 'd2' }),
    },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.deepEqual(r.reasons, ['data_migration']);
    assert.match(r.to.data_migration[0], /^migrations\/002\.sql/);
  });
  await withGithub({
    compare: { mergeBaseSha: BASE_SHA, files: [], filesComplete: false },
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(manifest()) } },
    trees: { base: tree({}), head: { files: [], truncated: true } },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.deepEqual(r.reasons, ['data_migration']);
  });
  await withGithub({
    compare: { mergeBaseSha: BASE_SHA, files: [], filesComplete: false },
    files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json(manifest()) } },
    trees: { base: tree({ 'migrations/001.sql': 'a' }), head: tree({ 'migrations/001.sql': 'a' }) },
  }, async () => {
    const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
    assert.deepEqual([r.changed, r.determinate], [false, true]);
  });
});

test('a new-framework app whose head declarations do not read: no data reason (the build refuses them)', () => withGithub({
  compare: complete(['dapp.json']),
  files: { base: { 'dapp.json': json(manifest()) }, head: { 'dapp.json': json({ tables: { items: { preset: 'nope' } } }) } },
}, async () => {
  const r = await appAdmins.detectExplicitApprovalChange(NEW_APP, { headRef: 'feat' });
  assert.deepEqual([r.changed, r.reasons], [false, []]);
}));

test('the stamp keeps a data reason', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push(params); return { rows: [] }; } };
  await appAdmins.stampExplicitApproval(pool, 7, true, 'data_migration');
  assert.deepEqual(calls, [[7, true, 'data_migration']]);
});
