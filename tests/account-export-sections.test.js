'use strict';

// The data download's section list (#6048), with no database: the list is
// pinned, every query reads only the account's own rows up to the limit and
// names no secret column, and what the builder does with the rows (keeps the
// mapped fields, says when a section was cut, says apps are not included) is
// run against a pool that answers every query with rows full of secrets.

const test = require('node:test');
const assert = require('node:assert/strict');

const accountExport = require('../src/services/account-export');

test('the section list is pinned', () => {
  assert.deepEqual([...accountExport.SECTION_NAMES], [
    'settings.notificationPreferences',
    'identities.signIn',
    'identities.accounts',
    'identities.phones',
    'pins.home',
    'pins.sidebar',
    'favorites',
    'communities',
    'emailSubscriptions',
    'requests',
    'votes.requests',
    'votes.changes',
    'messages',
    'points.activities',
    'points.allocations',
    'devices.browsers',
    'devices.phones',
  ]);
  assert.equal(new Set(accountExport.SECTION_NAMES).size, accountExport.SECTION_NAMES.length);
  assert.equal(accountExport.EXPORT_VERSION, 2);
  assert.equal(accountExport.SECTION_LIMIT, 5000);
});

// The column that says whose row it is, per table a section reads from.
const OWNER = /\b(?:[a-z]+\.)?(?:user_id|sender_id|created_by) = \$1\b/;
const SECRET = /password|\btoken\b|_token\b|token_hash|secret|_enc\b|_hash\b|subject|firebase_uid|metadata|added_by|\*/i;

test('every query is the account\'s own rows, bounded, with no secret column', async () => {
  const queries = accountExport.SECTIONS.filter((section) => section.rows);
  assert.equal(queries.length, accountExport.SECTIONS.length - 2, 'only the two device sections read another way');
  for (const { name, rows, map } of queries) {
    const seen = [];
    await rows({ query: async (sql, params) => { seen.push({ sql, params }); return { rows: [] }; } }, 7, 11);
    assert.equal(seen.length, 1, `${name} is one query`);
    const [{ sql, params }] = seen;
    assert.deepEqual(params, [7, 11], `${name} is given the account and the limit`);
    assert.match(sql, OWNER, `${name} filters on the account`);
    assert.equal(sql.split('$1').length, 2, `${name} names the account once`);
    assert.match(sql, /LIMIT \$2\s*$/, `${name} is bounded`);
    assert.doesNotMatch(sql, SECRET, `${name} selects no secret column`);
    assert.equal(typeof map, 'function', `${name} names its fields`);
  }
});

// A row carrying every column a table could hold, secrets included: only
// what a section's `map` names may reach the file.
function loadedRow() {
  return {
    id: 1, username: 'owner', display_name: 'Owner', email: 'owner@example.com', email_confirmed: true,
    password: 'LEAK-password', password_reset_token_hash: 'LEAK-reset', email_confirmation_token: 'LEAK-confirm',
    anthropic_key_enc: 'LEAK-key', github_oauth_token_enc: 'LEAK-github', wallet_link_token: 'LEAK-wallet',
    two_factor_secret: 'LEAK-totp', token: 'LEAK-session', subject: 'LEAK-subject', provider_subject: 'LEAK-subject-2',
    firebase_uid: 'LEAK-firebase', metadata: { note: 'LEAK-metadata' }, added_by: 'LEAK-admin',
    provider: 'github', handle: 'owner-hub', phone_e164: '+15550100', conversation_id: 42, content: 'hello',
    points: '5.00', activity_type: 'challenge', created_at: new Date('2026-12-01T00:00:00Z'),
  };
}

function fakePool(rowsPerQuery) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      const wanted = /FROM users/.test(sql) ? 1 : Math.min(rowsPerQuery, params[1] ?? rowsPerQuery);
      return { rows: Array.from({ length: wanted }, loadedRow) };
    },
  };
}

test('only mapped fields reach the file, and it says what it leaves out', async () => {
  const pool = fakePool(2);
  const data = await accountExport.buildExport(pool, 7);
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /LEAK-/);
  assert.equal(data.export.version, 2);
  assert.deepEqual(data.export.cut, []);
  assert.deepEqual(data.apps, { included: false, note: accountExport.APPS_NOTE.note });
  assert.match(data.apps.note, /^Not included yet\./);
  assert.deepEqual(data.identities.accounts[0], { provider: 'github', handle: 'owner-hub', linkedAt: null });
  assert.equal(data.messages[0].conversationId, 42);
  assert.equal(data.points.activities[0].points, '5.00');
  for (const call of pool.calls) assert.equal(call.params[0], 7, 'every read is for the signed-in account');
  // Every section has its place in the file.
  for (const name of accountExport.SECTION_NAMES) {
    const value = name.split('.').reduce((node, key) => node?.[key], data);
    assert.ok(Array.isArray(value), `${name} is a list in the file`);
  }
});

test('a section with more rows than the limit is cut and named', async () => {
  const pool = fakePool(10);
  const data = await accountExport.buildExport(pool, 7, { limit: 3 });
  assert.equal(data.messages.length, 3);
  const cut = data.export.cut.map((entry) => entry.section);
  assert.ok(cut.includes('messages'));
  assert.ok(cut.includes('points.activities'));
  assert.deepEqual(data.export.cut.find((entry) => entry.section === 'messages'),
    { section: 'messages', kept: 3, note: 'This section has more rows. Only 3 of them are in this file.' });
  for (const call of pool.calls.filter((c) => /LIMIT \$2/.test(c.sql))) assert.equal(call.params[1], 4);
});

test('a section that cannot be read is named, and the rest still comes out', async () => {
  const pool = fakePool(1);
  const query = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (/FROM user_activities/.test(sql)) throw new Error('relation does not exist');
    return query(sql, params);
  };
  const data = await accountExport.buildExport(pool, 7);
  assert.deepEqual(data.unavailable.filter((name) => name.startsWith('points')), ['points.activities']);
  assert.deepEqual(data.points.activities, []);
  assert.equal(data.messages.length, 1);
});
