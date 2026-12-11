'use strict';

/**
 * Admin invite links to Homeroom itself: an activation code, sent as a link.
 *
 * An admin makes one per person in Admin › Activation codes
 * (routes/admin.js) and sends `/welcome/<code>`. The person who opens it
 * signs up the usual way (an email code, a phone, Apple or Google), and the
 * account that comes out of it is let in at once: no waitlist, and no
 * project attached. It is the admin's tool for somebody who should try
 * Homeroom now, a creator deciding whether to take part in a campaign, say,
 * where a project's invite link (services/community-invites.js) would bring
 * them into one project and leave them waiting for the platform.
 *
 * A link lets in as many accounts as the admin gave it uses: one, as every
 * link before, or more for a group that all opens the same link (testers in
 * a recorded user test, say), and it can end at a set time or be turned off
 * by an admin. Each account it lets in counts once and is recorded
 * (`activation_code_uses`); `used_by` and `used_at` keep the first. A use is
 * claimed with one guarded UPDATE (`claim`, which the register form uses
 * too, routes/auth.js /api/auth/register), so two sign-ups racing on the
 * last use cannot both get in. An account that already has access spends
 * nothing: the use stays free for somebody who needs it.
 *
 * The page leaves the code in an HttpOnly cookie (`hr_access`), the way an
 * invite page leaves its token (community-invites.js INVITE_COOKIE), so the
 * sign-in that follows lets the account in server-side whatever the browser
 * did in between: the sheet's email code, a provider's round trip, a phone.
 * Opening the page spends nothing. A link checker or an unfurler that GETs
 * it has no account to let in, and the code is spent only by a sign-in.
 *
 * The older `#register/<code>` form still takes a code by hand.
 */

const log = require('./logger');
const { protectedCookieName, requestCookieSecure } = require('./browser-session-cookies');

// The codes Admin › Activation codes makes are 12 hex characters
// (routes/admin.js); the column holds up to 32. Anything else is no code,
// told so without a query.
const CODE_RE = /^[A-Za-z0-9_-]{6,32}$/;

const ACCESS_COOKIE = 'hr_access';
const ACCESS_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// What the admin types beside a link: who it is for. Never shown to the
// person who opens it.
const NOTE_MAX = 200;

// The most accounts one link may let in. Enough for a test group or a
// workshop; a link for a crowd is a different tool.
const MAX_USES_LIMIT = 100;

// Whether a code row still lets somebody in, as SQL on `activation_codes`.
// The preflight, the preview and the claim all read it from here.
const LIVE_SQL = 'uses < max_uses AND turned_off_at IS NULL AND (ends_at IS NULL OR ends_at > NOW())';

function isCode(value) {
  return typeof value === 'string' && CODE_RE.test(value);
}

/** The path an admin sends. */
function linkPath(code) {
  return `/welcome/${encodeURIComponent(code)}`;
}

function cleanNote(value) {
  if (typeof value !== 'string') return null;
  const note = value.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
  return note || null;
}

/** A use limit an admin asked for: a whole number from 1 to MAX_USES_LIMIT, or null. */
function cleanMaxUses(value) {
  if (value === undefined || value === null || value === '') return 1;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isInteger(n) && n >= 1 && n <= MAX_USES_LIMIT ? n : null;
}

/**
 * An end time an admin asked for: a Date in the future, `undefined` for
 * none, or null for one that is no time or has passed.
 */
function cleanEndsAt(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return undefined;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) && at.getTime() > now ? at : null;
}

/**
 * Why a code row lets nobody in, or null when it still does. `ended` covers
 * an end time that passed and a link an admin turned off: the person who
 * opens it needs to know only that it no longer works.
 */
function deadReason(row) {
  if (!row) return 'unknown';
  if (row.turned_off || row.ended) return 'ended';
  if (row.used_up) return 'used';
  return null;
}

const STATE_SQL = `SELECT uses >= max_uses AS used_up,
         turned_off_at IS NOT NULL AS turned_off,
         ends_at IS NOT NULL AND ends_at <= NOW() AS ended
    FROM activation_codes WHERE code = $1`;

/**
 * What the page may say about a link before anybody signs in: whether it
 * still lets somebody in, and if not, whether it was used up or has ended.
 * Nothing else: not who it is for, not who made it, not who used it, not
 * how many uses are left.
 */
async function preview(pool, code) {
  if (!isCode(code)) return { live: false, reason: 'unknown' };
  const { rows } = await pool.query(STATE_SQL, [code]);
  const reason = deadReason(rows[0]);
  return reason ? { live: false, reason } : { live: true, reason: null };
}

/**
 * Spend one use of `code` on account `userId`, inside the caller's
 * transaction. The UPDATE re-checks that the link is live as it takes the
 * row lock, so of two claims on the last use exactly one gets a row back.
 * Resolves the code's id, or null when it let nobody in.
 */
async function claim(client, code, userId) {
  const { rows } = await client.query(
    `UPDATE activation_codes
        SET uses = uses + 1, used_by = COALESCE(used_by, $1), used_at = COALESCE(used_at, NOW())
      WHERE code = $2 AND ${LIVE_SQL}
      RETURNING id`,
    [userId, code]
  );
  if (!rows[0]) return null;
  await client.query(
    'INSERT INTO activation_code_uses (code_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [rows[0].id, userId]
  );
  return rows[0].id;
}

/**
 * Let account `userId` in with `code`. Answers what happened:
 *
 *   'let_in'      the code was free and is this account's now; it has access
 *   'already_in'  the account had access already (or is an admin); the code
 *                 is left as it was
 *   'used'        other accounts spent every use first
 *   'ended'       its end time passed, or an admin turned it off
 *   'unknown'     no such code, or no such account
 *
 * The claim and the grant are one transaction: the grant's UPDATE is the
 * one a release by hand runs (waitlist.grantPlatformAccess), so what that
 * sets off (Homeroom's community, queued invites, the welcome message)
 * happens here too, and it is not a release by hand: no generation-0
 * invite skips.
 */
async function admit(pool, { code, userId }) {
  if (!isCode(code) || !userId) return { status: 'unknown' };
  const { withTransaction } = require('./cli-auth');
  const waitlist = require('./waitlist');
  return withTransaction(pool, async (client) => {
    const { rows: users } = await client.query(
      'SELECT has_platform_access, is_admin FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    );
    if (!users[0]) return { status: 'unknown' };
    if (users[0].has_platform_access || users[0].is_admin) return { status: 'already_in' };
    const codeId = await claim(client, code, userId);
    if (!codeId) {
      const { rows } = await client.query(STATE_SQL, [code]);
      return { status: deadReason(rows[0]) || 'used' };
    }
    await waitlist.grantPlatformAccess(client, userId);
    return { status: 'let_in', codeId };
  });
}

// ── Carrying a link through sign-in ────────────────────────────────────
//
// Secure (always in production, else over HTTPS) the cookie is
// `__Host-hr_access`, Path=/ with no Domain, so an app on a sibling host
// cannot plant a code for a sign-in to spend, exactly as the invite cookie.

function accessCookieOptions(req) {
  return { httpOnly: true, sameSite: 'lax', secure: requestCookieSecure(req), path: '/' };
}

function accessCookieName(req) {
  return protectedCookieName(ACCESS_COOKIE, requestCookieSecure(req));
}

function setAccessCookie(req, res, code) {
  res.cookie(accessCookieName(req), code, { ...accessCookieOptions(req), maxAge: ACCESS_COOKIE_MAX_AGE_MS });
}

function clearAccessCookie(req, res) {
  res.clearCookie(accessCookieName(req), accessCookieOptions(req));
}

/** The code this request's browser carries through sign-in, if any. */
function carriedCode(req) {
  const code = req.cookies?.[accessCookieName(req)];
  return isCode(code) ? code : null;
}

/**
 * Let the account a sign-in found or made in with the link its browser
 * carried, if any, and clear the cookie: a sign-in uses it once, whatever
 * the answer. Never throws: signing in must not fail because a link did.
 * Resolves the `admit` answer, or null when nothing was carried.
 */
async function admitCarried(pool, req, res, userId) {
  const raw = req.cookies?.[accessCookieName(req)];
  if (raw === undefined) return null;
  clearAccessCookie(req, res);
  if (!isCode(raw) || !userId) return null;
  return admitWith(pool, raw, userId);
}

/**
 * `admit`, logged and recorded, never throwing. For a caller that has the
 * code in hand: the carried cookie (admitCarried), or the page itself when
 * an account that is signed in and still waiting opens a link
 * (POST /api/auth/access-link).
 */
async function admitWith(pool, code, userId) {
  try {
    const result = await admit(pool, { code, userId });
    if (result.status === 'let_in') {
      log.info('access-links', 'Admin invite link let an account in', { userId, codeId: result.codeId });
      const events = require('./events');
      // Awaited, and it never throws: Admin › Journey reads it with the grant.
      await events.record(pool, { type: events.EVENT_TYPES.ACCESS_LINK_LET_IN, userId, metadata: { codeId: result.codeId } });
    } else if (result.status === 'used' || result.status === 'ended') {
      log.info('access-links', 'Admin invite link no longer lets anybody in', { userId, reason: result.status });
    }
    return result;
  } catch (err) {
    log.warn('access-links', 'Letting an account in with an admin invite link failed', { userId, err: err.message });
    return { status: 'failed' };
  }
}

module.exports = {
  ACCESS_COOKIE,
  NOTE_MAX,
  MAX_USES_LIMIT,
  LIVE_SQL,
  isCode,
  linkPath,
  cleanNote,
  cleanMaxUses,
  cleanEndsAt,
  preview,
  claim,
  admit,
  admitWith,
  admitCarried,
  carriedCode,
  accessCookieName,
  setAccessCookie,
  clearAccessCookie,
};
