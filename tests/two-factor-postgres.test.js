'use strict';

// Two-factor sign-in by emailed code (request #7283), against a real
// PostgreSQL. The service stores a bcrypt hash of the code and a ticket hash,
// mails the code, and spends the challenge once.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Pool } = require('pg');
const bcrypt = require('bcrypt');
const crypto = require('crypto');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@localhost:5432/postgres';

const DDL = `
  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(255) UNIQUE NOT NULL,
    password VARCHAR(255) NOT NULL DEFAULT '',
    email VARCHAR(255),
    email_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    admin_readonly BOOLEAN NOT NULL DEFAULT FALSE,
    two_factor_enabled_at TIMESTAMPTZ
  );
  CREATE TABLE two_factor_login_challenges (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ticket_hash CHAR(64) NOT NULL UNIQUE,
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
  );
`;

async function withDatabase(t, run) {
  const admin = new Client({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch (error) {
    await admin.end().catch(() => {});
    return t.skip(`no postgres reachable at ${DSN}: ${error.message || error.code || error}`);
  }
  const schema = `two_factor_test_${process.pid}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    connectionString: DSN,
    connectionTimeoutMillis: 3000,
    options: `-c search_path=${schema}`,
  });
  try {
    await pool.query(DDL);
    await run(pool);
  } finally {
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
}

function ticketHash(ticket) {
  return crypto.createHash('sha256').update(ticket).digest('hex');
}

test('two-factor by email: setup, gate, one-use code and attempt cap', async (t) => {
  await withDatabase(t, async (pool) => {
    const mail = require('../src/services/mail');
    const originalSend = mail.sendOtpMail;
    let sentCode = null;
    let sentTo = null;
    mail.sendOtpMail = async (_config, email, code) => { sentTo = email; sentCode = code; };
    const twoFactor = require('../src/services/two-factor');

    try {
      const { rows } = await pool.query(
        `INSERT INTO users (username, email, email_confirmed)
         VALUES ('ada', 'ada@example.com', TRUE), ('bo', 'bo@example.com', FALSE)
         RETURNING id, username`,
      );
      const ada = rows[0];
      const bo = rows[1];

      assert.deepEqual(await twoFactor.status(pool, ada.id), {
        enabled: false, email: 'ada@example.com', emailVerified: true,
      });

      await assert.rejects(
        () => twoFactor.enable(pool, bo.id),
        (error) => error.code === 'email_required' && error.status === 422,
      );
      await assert.rejects(
        () => twoFactor.enable(pool, 999999),
        (error) => error.code === 'not_found',
      );

      assert.equal((await twoFactor.enable(pool, ada.id)).enabled, true);

      // Off: no challenge, so sign-in carries on as it always has.
      assert.equal(await twoFactor.startChallenge(pool, {}, bo.id), null);

      // On: a ticket, a mailed code, and one live challenge row.
      const challenge = await twoFactor.startChallenge(pool, {}, ada.id, { locale: 'en' });
      assert.match(challenge.ticket, /^[0-9a-f]{64}$/);
      assert.equal(challenge.email, 'ada@example.com');
      assert.equal(sentTo, 'ada@example.com');
      assert.match(sentCode, /^[0-9]{6}$/);
      const { rows: stored } = await pool.query(
        'SELECT attempts, used_at, expires_at FROM two_factor_login_challenges WHERE ticket_hash = $1',
        [ticketHash(challenge.ticket)],
      );
      assert.equal(stored.length, 1);
      assert.equal(stored[0].attempts, 0);
      assert.equal(stored[0].used_at, null);
      assert.ok(stored[0].expires_at > new Date());

      // The right code spends the ticket and names the account.
      const user = await twoFactor.verifyChallenge(pool, challenge.ticket, sentCode);
      assert.equal(user.id, ada.id);
      assert.equal(user.username, 'ada');

      // A code is one use only: the same ticket cannot be spent again.
      await assert.rejects(
        () => twoFactor.verifyChallenge(pool, challenge.ticket, sentCode),
        (error) => error.code === 'code_expired',
      );

      // A wrong code is refused, and five wrong ones end the challenge.
      const second = await twoFactor.startChallenge(pool, {}, ada.id);
      await assert.rejects(
        () => twoFactor.verifyChallenge(pool, second.ticket, '000000'),
        (error) => error.code === 'invalid_code',
      );
      for (let i = 0; i < 4; i += 1) {
        await assert.rejects(() => twoFactor.verifyChallenge(pool, second.ticket, '999999'));
      }
      await assert.rejects(
        () => twoFactor.verifyChallenge(pool, second.ticket, sentCode),
        (error) => error.code === 'too_many_attempts',
      );

      // An expired challenge is gone whatever the code.
      const expiredTicket = crypto.randomBytes(32).toString('hex');
      await pool.query(
        `INSERT INTO two_factor_login_challenges (user_id, ticket_hash, code_hash, expires_at)
         VALUES ($1, $2, $3, NOW() - INTERVAL '1 minute')`,
        [ada.id, ticketHash(expiredTicket), await bcrypt.hash('123456', 10)],
      );
      await assert.rejects(
        () => twoFactor.verifyChallenge(pool, expiredTicket, '123456'),
        (error) => error.code === 'code_expired',
      );

      // Turning it off clears the switch and any live challenge.
      const off = await twoFactor.disable(pool, ada.id);
      assert.equal(off.enabled, false);
      const { rows: live } = await pool.query(
        'SELECT COUNT(*)::int AS count FROM two_factor_login_challenges WHERE user_id = $1 AND used_at IS NULL',
        [ada.id],
      );
      assert.equal(live[0].count, 0);
    } finally {
      mail.sendOtpMail = originalSend;
    }
  });
});
