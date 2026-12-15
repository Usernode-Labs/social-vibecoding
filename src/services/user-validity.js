'use strict';

// An account marked invalid (10 Dec 2026). An admin marks it from Admin ›
// Users, with a reason and an optional note; a hard bounce marks it on its
// own (./mail/events.js). While it is marked, Homeroom sends it no mail but
// the codes it asks for (./mail/index.js) and no phone alerts
// (./mobile-push-worker.js). It still signs in and takes part: this only
// stops messages going out. Confirming a new address clears an "Invalid
// email" mark (./account-email.js verifyCode).

const events = require('./events');
const log = require('./logger');

const REASONS = Object.freeze(['invalid_email', 'duplicate_account', 'other']);
const NOTE_MAX = 240;

class ValidityError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// What the console shows: the four columns and who set it, by name.
const SHOWN_SQL = `SELECT u.id, u.invalid_at, u.invalid_reason, u.invalid_note,
  (SELECT b.username FROM users b WHERE b.id = u.invalid_by) AS invalid_by_username
  FROM users u WHERE u.id = $1`;

function cleanNote(note) {
  if (note == null) return null;
  if (typeof note !== 'string') throw new ValidityError(400, 'The note must be text.');
  const trimmed = note.trim();
  if (trimmed.length > NOTE_MAX) throw new ValidityError(400, `Keep the note to ${NOTE_MAX} characters.`);
  return trimmed || null;
}

function record(pool, type, userId, metadata) {
  // events.record never throws and never rejects.
  return events.record(pool, { type, userId, metadata });
}

/**
 * Mark an account invalid ({ invalid: true, reason, note }) or valid again
 * ({ invalid: false }), as the admin `actor` ({ id, username }). Marking an
 * account already marked rewrites its reason and note and who set them.
 * Marking an account valid also lifts its address off the bounce list, so
 * mail really does start again; a spam complaint stays. Nobody marks their
 * own account invalid, but anyone may mark their own valid again.
 * Returns the row as the console shows it; throws ValidityError.
 */
async function setValidity(pool, { userId, invalid, reason = null, note = null, actor }) {
  if (typeof invalid !== 'boolean') throw new ValidityError(400, 'Say whether the account is invalid.');
  if (invalid && !REASONS.includes(reason)) throw new ValidityError(400, 'Choose a reason: Invalid email, Duplicate account or Other.');
  const cleaned = invalid ? cleanNote(note) : null;
  // Never yourself invalid; yourself valid again is fine (a hard bounce marks
  // an admin's own account too, and the only admin must be able to undo it).
  if (invalid && actor && Number(actor.id) === Number(userId)) throw new ValidityError(400, 'You cannot mark your own account invalid.');

  const client = await pool.connect();
  let before;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT email, invalid_reason FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!rows[0]) throw new ValidityError(404, 'User not found');
    before = rows[0];
    if (invalid) {
      await client.query(
        `UPDATE users SET invalid_at = NOW(), invalid_by = $2, invalid_reason = $3, invalid_note = $4 WHERE id = $1`,
        [userId, actor?.id ?? null, reason, cleaned]
      );
    } else {
      await client.query(
        'UPDATE users SET invalid_at = NULL, invalid_by = NULL, invalid_reason = NULL, invalid_note = NULL WHERE id = $1',
        [userId]
      );
      // Valid means mail goes: lift a bounce block on the address whatever
      // the reason was (a hard bounce re-marked Other is still a bounce). A
      // spam complaint stays: that person asked for no more mail.
      if (before.invalid_reason && before.email) {
        await client.query("DELETE FROM mail_suppressions WHERE recipient = lower($1) AND reason = 'bounce'", [before.email]);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const by = actor?.username || null;
  if (invalid) {
    await record(pool, events.EVENT_TYPES.USER_MARKED_INVALID, userId, { reason, by });
    log.info('admin', 'User marked invalid', { id: userId, reason, by });
  } else if (before.invalid_reason) {
    await record(pool, events.EVENT_TYPES.USER_MARKED_VALID, userId, { was: before.invalid_reason, by });
    log.info('admin', 'User marked valid', { id: userId, was: before.invalid_reason, by });
  }
  const { rows: [shown] } = await pool.query(SHOWN_SQL, [userId]);
  return shown;
}

/**
 * A hard bounce for `recipient` (./mail/events.js): every account on that
 * address not already marked becomes invalid with "Invalid email", set by
 * nobody. An account an admin already marked keeps its own reason and note.
 * Best-effort: never throws, so the provider's callback is still answered.
 */
async function markBounced(pool, recipient, provider) {
  try {
    const { rows } = await pool.query(
      `UPDATE users SET invalid_at = NOW(), invalid_by = NULL, invalid_reason = 'invalid_email',
              invalid_note = $2
        WHERE lower(email) = lower($1) AND invalid_at IS NULL
        RETURNING id`,
      [recipient, `Hard bounce reported by ${provider}`.slice(0, NOTE_MAX)]
    );
    for (const { id } of rows) {
      await record(pool, events.EVENT_TYPES.USER_MARKED_INVALID, id, { reason: 'invalid_email', by: 'hard_bounce', provider });
    }
    if (rows.length) log.info('platform-mail', 'Hard bounce marked accounts invalid', { accounts: rows.length, provider });
    return rows.length;
  } catch (err) {
    log.warn('platform-mail', 'Could not mark a bounced account invalid', { message: err.message });
    return 0;
  }
}

/**
 * A newly confirmed address (./account-email.js verifyCode): an account
 * marked "Invalid email" is marked valid again. Another reason stays.
 * Best-effort: never throws, the address is confirmed either way.
 */
async function clearForNewEmail(pool, userId) {
  try {
    const { rows } = await pool.query(
      `UPDATE users SET invalid_at = NULL, invalid_by = NULL, invalid_reason = NULL, invalid_note = NULL
        WHERE id = $1 AND invalid_reason = 'invalid_email' RETURNING id`,
      [userId]
    );
    if (!rows.length) return false;
    await record(pool, events.EVENT_TYPES.USER_MARKED_VALID, userId, { was: 'invalid_email', by: 'new_email' });
    return true;
  } catch (err) {
    log.warn('admin', 'Could not clear an invalid mark on a new address', { message: err.message });
    return false;
  }
}

module.exports = { REASONS, NOTE_MAX, ValidityError, setValidity, markBounced, clearForNewEmail };
