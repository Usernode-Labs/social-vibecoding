'use strict';

// An on-chain account's secret key at rest (#6049 item 9): encrypted with
// DATA_ENCRYPTION_KEY, in the one envelope every stored secret uses
// (services/secrets.js, "v1:<iv>:<tag>:<ciphertext>").
//
// READING takes both forms. A plain key is a key from before this; an
// envelope that does not open is an error, never a value: the phone keeps
// what it is handed as its wallet's key, so it must never be handed
// ciphertext. The message names no key and no account.
//
// WRITING starts WAIT_HOURS after the migration that made room for the
// envelope (onchain-account-secret-text) was applied. Until then a process
// of the build before it may still be serving, and it would read an envelope
// as a key. encryptStored, the clock's work, then encrypts what was stored
// plain, so nothing has to be run by hand. An older build cannot come back
// after that: it refuses a database with a migration it does not know
// (db/schema-migrations.js).

const { encrypt, decrypt } = require('../secrets');

const MIGRATION = 'onchain-account-secret-text';
const WAIT_HOURS = 24;
const BATCH = 200;
const ENVELOPE_RE = /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

const isEncrypted = (stored) => ENVELOPE_RE.test(String(stored ?? ''));

function openAccountSecret(stored, dataKey) {
  if (!isEncrypted(stored)) return stored;
  const plain = decrypt(stored, dataKey);
  if (!plain) throw new Error('onchain_account_secret_unreadable');
  return plain;
}

// The key in its envelope, opened again before it is trusted: a key that
// could not be read back would be a lost wallet.
function sealAccountSecret(plain, dataKey) {
  const sealed = encrypt(plain, dataKey);
  if (decrypt(sealed, dataKey) !== plain) throw new Error('onchain_account_secret_seal_failed');
  return sealed;
}

async function writesEncrypted(db, { waitHours = WAIT_HOURS } = {}) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.schema_migrations
      WHERE id = $1 AND applied_at <= NOW() - make_interval(hours => $2::int)`, [MIGRATION, waitHours]);
  return rows.length > 0;
}

// Every key still stored plain, a batch at a time. Each row is written only
// if it still holds the key that was read, so an account deleted or changed
// meanwhile is left as it is. A deleted account's key is '' and stays ''.
// Safe to run twice and to stop anywhere.
async function encryptStored(pool, config, { waitHours = WAIT_HOURS, batch = BATCH, shouldStop = () => false } = {}) {
  if (!config?.dataEncryptionKey) return { skipped: 'no_key' };
  if (!await writesEncrypted(pool, { waitHours })) return { skipped: 'waiting' };
  let encrypted = 0;
  let after = 0;
  while (!shouldStop()) {
    const { rows } = await pool.query(
      `SELECT id, secret_key FROM onchain_accounts
        WHERE id > $1 AND secret_key <> '' AND secret_key !~ $2
        ORDER BY id LIMIT $3`, [after, ENVELOPE_RE.source, batch]);
    if (!rows.length) break;
    const sealed = rows.map((row) => sealAccountSecret(row.secret_key, config.dataEncryptionKey));
    const result = await pool.query(
      `UPDATE onchain_accounts oa SET secret_key = v.sealed
         FROM UNNEST($1::bigint[], $2::text[], $3::text[]) AS v(id, plain, sealed)
        WHERE oa.id = v.id AND oa.secret_key = v.plain`,
      [rows.map((row) => row.id), rows.map((row) => row.secret_key), sealed]);
    encrypted += result.rowCount || 0;
    after = rows[rows.length - 1].id;
  }
  return { encrypted };
}

module.exports = { MIGRATION, WAIT_HOURS, isEncrypted, openAccountSecret, sealAccountSecret, writesEncrypted, encryptStored };
