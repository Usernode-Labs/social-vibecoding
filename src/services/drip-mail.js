'use strict';

// The drip's emails (services/mail/actions.js `drip`), as they get their
// sending. The first is the welcome: Evan's note an hour after a new account
// first signs in.
//
// ON AND OFF. An email of the drip goes only while its template is LIVE.
// Each is seeded as a draft (db/email-template-seeds.js), and an admin putting
// it live in Admin > Email templates is what switches it on; deleting the
// live version switches it off again. Nothing else turns it on, so a deploy
// alone sends nothing. The store lets a drip email go live only once its
// sending is built (actions.js `drip.sending`, isUnsent).
//
// THE WELCOME. To every account whose first sign-in (account_first_sign_ins,
// written by a trigger on `sessions`: every way in makes one) was at least
// WELCOME_AFTER (1 hour) ago and at most WELCOME_WITHIN (48 hours) ago. The
// upper bound is what keeps switching it on, or turning it back on after a
// pause, from welcoming people who joined long before: they get nothing.
// Accounts that existed when the table was made were written in as signed in
// before then (migrations/drip-welcome-send.sql).
//
// Never to: an account with no email, or one not confirmed; one that turned
// Homeroom's emails off (users.activity_email, the unsubscribe link every one
// of these carries: services/activity-mail.js, routes/activity-mail.js); a
// synthetic account (the bot, fixtures); an address on the bounce and
// complaint list (mail_suppressions). Never twice: drip_mail_sends holds one
// row a person an email.
//
// HOW. The drip-mail clock (src/workflow/clock/services.ts) lists who is owed
// one now (owedTargets), at most PER_RUN a run, each a target of its own; its
// item (sendItem) claims the email and sends it. The claim is an INSERT into
// drip_mail_sends guarded by every rule above in the same statement, so two
// processes can never both send one. A send the mailer refused before any
// provider had it (the hourly budget, no transport, no template) gives the
// claim back, so it is owed again; one that reached a provider keeps it,
// whatever the provider said.
//
// Replies go to Evan (config.mailEvanReplyTo): the email says he reads them.

const log = require('./logger');
const { PRODUCTION_ORIGIN } = require('./cli-auth-constants');
const activityMail = require('./activity-mail');

const WELCOME = 'drip_welcome';
const KINDS = Object.freeze([WELCOME]);

// The clock's pace: at most PER_RUN a run, a run every EVERY_MS. Six runs an
// hour stay under the drip's own hourly mail budget (mail/rate-limit.js
// DRIP_MAX_PER_HOUR), so the clock never spends what it would give back.
const MIN_MS = 60 * 1000;
const EVERY_MS = 10 * MIN_MS;
const PER_RUN = 15;

// When the welcome is due, and when it is too late to say. Written into the
// SQL below as intervals; tests pin that they agree.
const WELCOME_AFTER_HOURS = 1;
const WELCOME_WITHIN_HOURS = 48;

const DEFAULT_EVAN_REPLY_TO = 'evan@onhomeroom.com';

// What the mailer recorded when nothing reached a provider. A throttled send
// counts only when it was the hourly budget that refused it: the
// per-recipient rule refuses one only after a welcome already went to the
// address, and giving that claim back would send it twice.
const NOT_SENT = new Set(['suppressed_rate_limit', 'no_transport', 'no_template']);
function notSent(delivery) {
  if (!delivery || !NOT_SENT.has(delivery.status)) return false;
  return delivery.status !== 'suppressed_rate_limit' || /^global cap\b/.test(String(delivery.error || ''));
}

// ── The rules, in SQL ──────────────────────────────────────────────────

// Whether an email of the drip is switched on: its template is live.
const LIVE_SQL = `SELECT EXISTS (
    SELECT 1 FROM email_templates
     WHERE action = $1 AND status = 'live' AND deleted_at IS NULL) AS live`;

// An account the drip may write to at all.
const REACHABLE_SQL = `u.email IS NOT NULL
   AND u.email_confirmed IS TRUE
   AND u.activity_email IS NOT FALSE
   AND u.is_synthetic IS NOT TRUE
   AND NOT EXISTS (SELECT 1 FROM mail_suppressions ms WHERE ms.recipient = lower(u.email))`;

// The welcome is due: an hour after the first sign-in, and not past 48.
const WELCOME_DUE_SQL = `f.signed_in_at <= NOW() - INTERVAL '1 hour'
   AND f.signed_in_at > NOW() - INTERVAL '48 hours'`;

// Not had it yet.
const WELCOME_UNSENT_SQL = `NOT EXISTS (SELECT 1 FROM drip_mail_sends d
     WHERE d.user_id = f.user_id AND d.kind = 'drip_welcome')`;

// The accounts owed the welcome now, oldest first sign-in first.
const OWED_WELCOME_SQL = `SELECT f.user_id
    FROM account_first_sign_ins f
    JOIN users u ON u.id = f.user_id
   WHERE ${WELCOME_DUE_SQL}
     AND ${WELCOME_UNSENT_SQL}
     AND ${REACHABLE_SQL}
   ORDER BY f.signed_in_at, f.user_id
   LIMIT $1`;

// The claim: the welcome's row, written only if every rule still holds. What
// the send needs comes back with it. The claim's time travels as text, which
// keeps its microseconds (a Date would not), so giving it back removes only
// the row this claim wrote.
const CLAIM_WELCOME_SQL = `WITH claimed AS (
  INSERT INTO drip_mail_sends (user_id, kind)
  SELECT f.user_id, 'drip_welcome'
    FROM account_first_sign_ins f
    JOIN users u ON u.id = f.user_id
   WHERE f.user_id = $1
     AND ${WELCOME_DUE_SQL}
     AND ${REACHABLE_SQL}
  ON CONFLICT (user_id, kind) DO NOTHING
  RETURNING user_id, sent_at
)
SELECT c.user_id, c.sent_at::text AS claimed_at, u.email, u.locale, u.display_name
  FROM claimed c
  JOIN users u ON u.id = c.user_id`;

const UNCLAIM_SQL = `DELETE FROM drip_mail_sends
   WHERE user_id = $1 AND kind = $2 AND sent_at = $3::timestamptz`;

// ── Sending ────────────────────────────────────────────────────────────

const validId = (id) => Number.isSafeInteger(Number(id)) && Number(id) > 0;

function secretOf(config) {
  return (config && config.sessionSecret) || null;
}

function evanReplyTo(config) {
  return (config && typeof config.mailEvanReplyTo === 'string' && config.mailEvanReplyTo.trim()) || DEFAULT_EVAN_REPLY_TO;
}

async function isLive(pool, kind) {
  const { rows: [row] } = await pool.query(LIVE_SQL, [kind]);
  return !!(row && row.live);
}

/** Claim the welcome for `userId`: what the send needs, or null when it is not owed. */
async function claimWelcome(pool, userId) {
  if (!validId(userId)) return null;
  const { rows: [row] } = await pool.query(CLAIM_WELCOME_SQL, [Number(userId)]);
  return row || null;
}

/**
 * Send a claimed welcome, and what the mailer recorded for it. A send that
 * never reached a provider gives the claim back. Resolves `{ status, error,
 * owedAgain }`.
 */
async function deliverWelcome(config, pool, claimed) {
  const mail = require('./mail');
  const userId = Number(claimed.user_id);
  const { rows: [{ at }] } = await pool.query('SELECT clock_timestamp() AS at');
  await mail.send(config, {
    kind: WELCOME,
    to: claimed.email,
    ...(claimed.locale ? { locale: claimed.locale } : {}),
    // Their display name as they wrote it, never their username: none, and
    // the template says "Hey!".
    firstName: typeof claimed.display_name === 'string' ? claimed.display_name.trim() : '',
    url: `${PRODUCTION_ORIGIN}/`,
    unsubscribeUrl: activityMail.unsubscribeUrl(userId, secretOf(config)),
    replyTo: evanReplyTo(config),
  });
  // What the mailer recorded. Read after the send, so a failure here must not
  // throw: the item would run again and send a second one. Unknown keeps the
  // claim.
  let delivery = null;
  try {
    ({ rows: [delivery] } = await pool.query(
      `SELECT status, error FROM mail_deliveries
        WHERE recipient = $1 AND kind = $2 AND created_at >= $3
        ORDER BY id DESC
        LIMIT 1`,
      [claimed.email, WELCOME, at],
    ));
  } catch (err) {
    log.warn('drip-mail', 'Welcome sent, its delivery not read', { userId, message: err.message });
  }
  const status = delivery ? delivery.status : null;
  const owedAgain = notSent(delivery);
  if (owedAgain) {
    await pool.query(UNCLAIM_SQL, [userId, WELCOME, claimed.claimed_at]);
    log.warn('drip-mail', 'Welcome not sent; owed again', { userId, status });
  } else {
    log.info('drip-mail', 'Welcome sent', { userId, status });
  }
  return { status, error: delivery ? delivery.error || null : null, owedAgain };
}

// ── The clock ──────────────────────────────────────────────────────────

/**
 * The drip-mail clock's run: each account owed the welcome now, a target of
 * its own (`drip:<kind>:<user>`). Nothing while the welcome's template is not
 * live, or with no secret to sign the unsubscribe link with.
 */
async function owedTargets(config, pool, { limit = PER_RUN } = {}) {
  if (!secretOf(config)) return { off: 'no_secret', items: [] };
  if (!(await isLive(pool, WELCOME))) return { off: 'not_live', items: [] };
  const { rows } = await pool.query(OWED_WELCOME_SQL, [Math.max(1, Math.min(PER_RUN, Number(limit) || PER_RUN))]);
  return {
    owed: rows.length,
    items: rows.map((r) => ({
      target: `drip:${WELCOME}:${Number(r.user_id)}`,
      input: { kind: WELCOME, userId: Number(r.user_id) },
    })),
  };
}

/**
 * One target: claim the email, then send it. `steps` (the item's,
 * kernel/steps.ts) keeps both, so an item run again after a restart sends a
 * claimed email rather than finding it claimed and sending nothing.
 */
async function sendItem(config, pool, { kind, userId }, steps = null) {
  const once = steps && typeof steps.once === 'function' ? (key, fn) => steps.once(key, fn) : (_key, fn) => fn();
  if (kind !== WELCOME || !validId(userId)) return { said: 'settled' };
  if (!secretOf(config) || !(await isLive(pool, WELCOME))) return { said: 'off' };
  const claimed = await once('claim', () => claimWelcome(pool, userId));
  if (!claimed) return { said: 'settled' };
  const sent = await once('sent', () => deliverWelcome(config, pool, claimed));
  return { said: (sent && sent.status) || 'sent' };
}

module.exports = {
  WELCOME,
  KINDS,
  EVERY_MS,
  PER_RUN,
  WELCOME_AFTER_HOURS,
  WELCOME_WITHIN_HOURS,
  DEFAULT_EVAN_REPLY_TO,
  NOT_SENT,
  notSent,
  LIVE_SQL,
  REACHABLE_SQL,
  WELCOME_DUE_SQL,
  OWED_WELCOME_SQL,
  CLAIM_WELCOME_SQL,
  UNCLAIM_SQL,
  isLive,
  claimWelcome,
  deliverWelcome,
  owedTargets,
  sendItem,
};
