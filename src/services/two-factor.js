'use strict';

// Two-factor sign-in by emailed code (request #7283).
//
// The second step is a six-digit code sent to the account's confirmed email
// address after the password. The mailbox is the second factor, so turning it
// on only needs a verified address: no shared secret and no recovery codes.
//
// A sign-in makes a CHALLENGE: a random ticket the browser keeps, and a bcrypt
// hash of the code that was mailed. The ticket is what binds the code to the
// password just checked, so a code cannot be spent on another account or
// reused. Five wrong guesses end a challenge, and it dies after ten minutes.

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const log = require('./logger');
const mail = require('./mail');

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const TICKET_RE = /^[0-9a-f]{64}$/;

class TwoFactorError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'TwoFactorError';
    this.status = status;
    this.code = code;
  }
}

function normaliseCode(value) {
  return typeof value === 'string' ? value.replace(/\D/g, '').slice(0, 6) : '';
}

async function readAccount(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, email, email_confirmed, two_factor_enabled_at
       FROM users WHERE id = $1`,
    [userId]
  );
  return rows[0] || null;
}

/** What Settings reads: whether the second step is on, and where a code goes. */
async function status(pool, userId) {
  const account = await readAccount(pool, userId);
  if (!account) throw new TwoFactorError(404, 'not_found', 'Account not found.');
  return {
    enabled: !!account.two_factor_enabled_at,
    email: account.email || null,
    emailVerified: !!account.email_confirmed,
  };
}

/**
 * Turn the second step on. Refused until the address is confirmed, because
 * there has to be somewhere for the code to go.
 */
async function enable(pool, userId) {
  const account = await readAccount(pool, userId);
  if (!account) throw new TwoFactorError(404, 'not_found', 'Account not found.');
  if (!account.email || !account.email_confirmed) {
    throw new TwoFactorError(
      422,
      'email_required',
      'Confirm your email address first. The code is sent there.'
    );
  }
  await pool.query(
    'UPDATE users SET two_factor_enabled_at = COALESCE(two_factor_enabled_at, NOW()) WHERE id = $1',
    [userId]
  );
  log.info('two-factor', 'Two-factor sign-in enabled', { userId });
  return status(pool, userId);
}

/** Turn it off. Signed-in sessions are not touched; this only changes sign-in. */
async function disable(pool, userId) {
  await pool.query('UPDATE users SET two_factor_enabled_at = NULL WHERE id = $1', [userId]);
  await pool.query(
    'DELETE FROM two_factor_login_challenges WHERE user_id = $1 AND used_at IS NULL',
    [userId]
  );
  log.info('two-factor', 'Two-factor sign-in disabled', { userId });
  return status(pool, userId);
}

/**
 * After a password has been checked, make the second step when it is on:
 * mint a code, store its hash and a ticket, and mail the code to the account.
 * Returns null when the account has no second step, so sign-in carries on as
 * it always has.
 */
async function startChallenge(pool, config, userId, { locale = null } = {}) {
  const account = await readAccount(pool, userId);
  if (!account || !account.two_factor_enabled_at || !account.email) return null;

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const codeHash = await bcrypt.hash(code, 10);
  const ticket = crypto.randomBytes(32).toString('hex');
  const ticketHash = crypto.createHash('sha256').update(ticket).digest('hex');
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);

  // One live challenge per account: a second sign-in replaces the first.
  await pool.query(
    `DELETE FROM two_factor_login_challenges
      WHERE user_id = $1 AND (used_at IS NOT NULL OR expires_at < NOW())`,
    [userId]
  );
  await pool.query(
    `INSERT INTO two_factor_login_challenges
       (user_id, ticket_hash, code_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [userId, ticketHash, codeHash, expiresAt]
  );

  try {
    await mail.sendOtpMail(config, account.email, code, locale ? { locale } : {});
  } catch (error) {
    // The mail layer already records a failure; the challenge is still live
    // and a retry of sign-in makes a fresh one. Never fail the password step
    // because a mail provider is down.
    log.warn('two-factor', 'Two-factor code mail failed', { userId, message: error.message });
  }

  return { ticket, email: account.email, expiresAt };
}

/**
 * Spend a challenge's code. Returns the user row the session should be made
 * for, or throws a TwoFactorError. A ticket is single-use, a code is refused
 * after five guesses, and an expired challenge is gone.
 */
async function verifyChallenge(pool, ticket, rawCode) {
  const code = normaliseCode(rawCode);
  if (typeof ticket !== 'string' || !TICKET_RE.test(ticket) || code.length !== 6) {
    throw new TwoFactorError(422, 'invalid_code', 'Enter the six-digit code from the email.');
  }
  const ticketHash = crypto.createHash('sha256').update(ticket).digest('hex');
  const { rows } = await pool.query(
    `SELECT c.id, c.user_id, c.code_hash, c.attempts, c.expires_at, c.used_at,
            u.username, u.is_admin, u.admin_readonly
       FROM two_factor_login_challenges c
       JOIN users u ON u.id = c.user_id
      WHERE c.ticket_hash = $1`,
    [ticketHash]
  );
  const challenge = rows[0];
  if (!challenge || challenge.used_at || new Date(challenge.expires_at) <= new Date()) {
    throw new TwoFactorError(422, 'code_expired', 'That code has expired. Sign in again.');
  }
  if (challenge.attempts >= MAX_ATTEMPTS) {
    throw new TwoFactorError(422, 'too_many_attempts', 'Too many tries. Sign in again.');
  }

  const { rowCount } = await pool.query(
    'UPDATE two_factor_login_challenges SET attempts = attempts + 1 WHERE id = $1',
    [challenge.id]
  );
  if (!rowCount) throw new TwoFactorError(422, 'code_expired', 'That code has expired. Sign in again.');

  const matches = await bcrypt.compare(code, challenge.code_hash);
  if (!matches) {
    throw new TwoFactorError(422, 'invalid_code', 'That code is not right. Try again.');
  }

  // The UPDATE is the second use check: two requests with the same right
  // code race here, and exactly one sees the row it can still spend.
  const spent = await pool.query(
    `UPDATE two_factor_login_challenges SET used_at = NOW()
      WHERE id = $1 AND used_at IS NULL`,
    [challenge.id]
  );
  if (!spent.rowCount) {
    throw new TwoFactorError(422, 'code_expired', 'That code has already been used. Sign in again.');
  }
  await pool.query(
    'DELETE FROM two_factor_login_challenges WHERE user_id = $1 AND id <> $2 AND used_at IS NULL',
    [challenge.user_id, challenge.id]
  );

  return {
    id: challenge.user_id,
    username: challenge.username,
    is_admin: challenge.is_admin,
    admin_readonly: challenge.admin_readonly,
  };
}

module.exports = {
  TwoFactorError,
  status,
  enable,
  disable,
  startChallenge,
  verifyChallenge,
};
