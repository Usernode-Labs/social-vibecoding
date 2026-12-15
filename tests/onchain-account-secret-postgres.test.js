'use strict';

// #6049 item 9: an on-chain account's secret key is stored encrypted
// (src/services/topochain/account-secret.js). Readers take both forms, an
// unreadable envelope is never handed on, and what was stored plain is
// encrypted a day after the migration that made room for it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const secret = require('../src/services/topochain/account-secret');
const { encrypt } = require('../src/services/secrets');

const KEY = 'synthetic-data-key';
const config = { dataEncryptionKey: KEY };
const url = process.env.TEST_DATABASE_URL;
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('a key is read in either form, and an envelope that does not open is never passed on', () => {
  assert.equal(secret.openAccountSecret('fake-plain-key', KEY), 'fake-plain-key');
  assert.equal(secret.openAccountSecret('', KEY), '', 'a deleted account');
  const sealed = secret.sealAccountSecret('fake-plain-key', KEY);
  assert.ok(secret.isEncrypted(sealed));
  assert.ok(!sealed.includes('fake-plain-key'));
  assert.equal(secret.openAccountSecret(sealed, KEY), 'fake-plain-key');
  for (const [stored, key] of [[sealed, 'another-key'], [sealed, undefined], [`${sealed.slice(0, -6)}AAAAAA`, KEY]]) {
    assert.throws(() => secret.openAccountSecret(stored, key), (err) => {
      assert.equal(err.message, 'onchain_account_secret_unreadable');
      return true;
    });
  }
});

test('both readers open the key: the phone\'s wallet exchange before it writes anything, and the admin page', () => {
  const protocol = read('src/services/topochain/native-session-protocol.js');
  const opened = protocol.indexOf('openAccountSecret(account.secret_key, this.config.dataEncryptionKey)');
  assert.ok(opened > 0 && opened < protocol.indexOf('INSERT INTO mobile_auth_tokens', opened - 2000));
  assert.ok(opened < protocol.indexOf('= buildCredentialPlaintext({'));
  assert.match(read('src/routes/topochain/admin/onchain-accounts.js'),
    /account\.secret_key = openAccountSecret\(rows\[0\]\.secret_key, config\?\.dataEncryptionKey\);/);
});

test('without a data key nothing is read or written', async () => {
  const db = { query: () => { throw new Error('no query expected'); } };
  assert.deepEqual(await secret.encryptStored(db, {}), { skipped: 'no_key' });
});

test('stored plain keys are encrypted once the wait is over, and only those', { skip: !url }, async (t) => {
  const schema = `onchain_secret_${process.pid}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: url, max: 2, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await pool.query('CREATE TABLE onchain_accounts (id BIGSERIAL PRIMARY KEY, secret_key VARCHAR(64) NOT NULL)');
  await pool.query(read('src/db/migrations/onchain-account-secret-text.sql'));
  // The real receipt's age is the database's own; the wait is read through a
  // client that answers it, so the suite never edits the shared ledger.
  const at = (waited) => ({
    query: (sql, params) => (/schema_migrations/.test(sql)
      ? Promise.resolve({ rows: waited ? [{}] : [] }) : pool.query(sql, params)),
  });
  const already = encrypt('fake-key-already', KEY);
  for (const key of ['fake-key-1', '', already, 'fake-key-2', 'fake-key-3']) {
    await pool.query('INSERT INTO onchain_accounts (secret_key) VALUES ($1)', [key]);
  }
  const stored = async () => (await pool.query('SELECT secret_key FROM onchain_accounts ORDER BY id')).rows.map((r) => r.secret_key);
  const before = await stored();

  assert.deepEqual(await secret.encryptStored(at(false), config), { skipped: 'waiting' });
  assert.deepEqual(await stored(), before, 'nothing while an older build may be serving');

  assert.deepEqual(await secret.encryptStored(at(true), config, { batch: 2 }), { encrypted: 3 });
  const after = await stored();
  assert.equal(after[1], '', 'a deleted account keeps its empty key');
  assert.equal(after[2], already, 'an encrypted key is left as it is');
  assert.deepEqual(after.map((v) => secret.openAccountSecret(v, KEY)),
    ['fake-key-1', '', 'fake-key-already', 'fake-key-2', 'fake-key-3']);
  assert.ok([0, 2, 3, 4].every((i) => secret.isEncrypted(after[i])));
  assert.deepEqual(await secret.encryptStored(at(true), config), { encrypted: 0 }, 'a second run finds nothing');

  // An account deleted between the read and the write stays deleted.
  await pool.query("INSERT INTO onchain_accounts (secret_key) VALUES ('fake-key-racing')");
  const racing = at(true);
  const run = racing.query;
  racing.query = async (sql, params) => {
    if (/^UPDATE/.test(sql)) await pool.query("UPDATE onchain_accounts SET secret_key = '' WHERE secret_key = 'fake-key-racing'");
    return run(sql, params);
  };
  assert.deepEqual(await secret.encryptStored(racing, config), { encrypted: 0 });
  assert.equal((await stored()).at(-1), '');
});

test('the wait counts from the migration\'s own receipt', async () => {
  const asked = [];
  const db = { query: async (sql, params) => { asked.push([sql, params]); return { rows: [] }; } };
  assert.equal(await secret.writesEncrypted(db), false);
  assert.match(asked[0][0], /public\.schema_migrations\s+WHERE id = \$1 AND applied_at <= NOW\(\) - make_interval/);
  assert.deepEqual(asked[0][1], ['onchain-account-secret-text', 24]);
  const plan = JSON.parse(read('src/db/migrations/manifest.json'));
  assert.ok((plan.migrations || plan).some((m) => m.id === secret.MIGRATION));
});
