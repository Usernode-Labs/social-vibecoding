'use strict';

// The once-a-day "changes flagged to admins" email (#7526).
//
// release-holds.js used to mail each full admin the moment a change the rules
// only TELL about went up for a vote: too large to read in full, keeps people's
// data, asks for a device capability. One busy day meant one email per change.
// A notice now queues a row per admin instead (release_notice_mail_items), and
// this digest gathers each admin's pending rows into one mail a day:
//
//   - one email per admin per UTC day, from DIGEST_HOUR_UTC on (15:00 UTC is
//     8am in California), like platform-incident-alerts.js;
//   - nothing is sent on a day with nothing to list;
//   - a change is listed once, and again only when it has a new version (the
//     table's unique key);
//   - a change that is held, merged or whose notice ended before the digest
//     runs is left out;
//   - the admin's Settings switch (users.admin_alert_email) or a change in who
//     is a full admin drops their pending rows rather than saving them up;
//   - at most ten changes are listed, and the mail says how many more there are.
//
// Held changes still mail at once from release-holds.js ("Approval needed"),
// and the bell row, its push and the "needs a full read" marking are untouched.
//
// STAGING: a preview's users table is a clone of production's, so nothing is
// sent there, the same stance as platform-incident-alerts.js.

const log = require('./logger');
const { withTransaction } = require('./cli-auth');
const holds = require('./release-holds');

// The digest goes out from this UTC hour.
const DIGEST_HOUR_UTC = 15;
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const MAX_ITEMS = 10;

function startOfUtcDay(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** True from DIGEST_HOUR_UTC on, each UTC day. Pure. */
function digestDue(now = new Date()) {
  return new Date(now).getUTCHours() >= DIGEST_HOUR_UTC;
}

function isStaging() {
  return process.env.USERNODE_ENV === 'staging';
}

// Why the admins were told, in the mail's short words. A notice always carries
// one of these rules; the fallback keeps a stored row readable after a rule
// retires.
const WHY_WORDS = Object.freeze({
  unread: 'not read in full',
  people: "keeps people's data",
  capability: 'asks for a device capability',
  secret: 'uses a private key',
});

/** The short "why" line for a notice's stored rules. Pure. */
function whyWords(rules) {
  const keys = holds.cleanRules(rules).filter((k) => WHY_WORDS[k]);
  return keys.length ? keys.map((k) => WHY_WORDS[k]).join(', ') : 'was flagged for admins';
}

/** One queued row as the mail's item: its project, title, reason and link. */
function itemOf(row) {
  return {
    app: row.app_name || '',
    title: row.title || 'A change',
    why: whyWords(row.rules),
    url: holds.changeUrl(row.app_slug, row.session_id),
  };
}

// The pending rows the digest may list: the newest version per change, still a
// notice at that exact version, and still up for a vote. Anything older in the
// same change is claimed and skipped.
const PENDING_SQL = `
  SELECT DISTINCT ON (i.session_id)
         i.id, i.session_id, i.head_sha, i.rules, i.created_at,
         a.slug AS app_slug, a.name AS app_name,
         COALESCE(NULLIF(cs.pr_title, ''), NULLIF(cs.session_title, ''), 'A change') AS title
    FROM release_notice_mail_items i
    JOIN chat_sessions cs ON cs.id = i.session_id
    JOIN apps a ON a.id = i.app_id
    JOIN release_holds rh ON rh.session_id = i.session_id
                         AND rh.status = 'notice' AND rh.head_sha = i.head_sha
   WHERE i.user_id = $1 AND i.mailed_at IS NULL
   ORDER BY i.session_id, i.id DESC`;

// One admin's pass: drop what cannot be sent, else claim their pending rows
// and return the mail to send (or null). `db` is a transaction client.
async function sweepUser(db, userId, { now }) {
  const { rows: [user] } = await db.query(
    `SELECT id, email, locale, (is_admin = TRUE AND admin_readonly = FALSE) AS full_admin,
            admin_alert_email
       FROM users WHERE id = $1`, [userId]);
  const dropAll = !user || !user.full_admin || user.admin_alert_email === false
    || !user.email || !String(user.email).trim();
  if (dropAll) {
    // Stored times follow the sweep's clock, the same clock the daily guard reads.
    await db.query(
      `UPDATE release_notice_mail_items SET mailed_at = $2, skipped = TRUE
        WHERE user_id = $1 AND mailed_at IS NULL`, [userId, now]);
    return null;
  }

  // At most one mail per admin per UTC day, safe on a restart or a second
  // sweep: a row already mailed today means today's email went out.
  const { rows: [sent] } = await db.query(
    `SELECT 1 FROM release_notice_mail_items
      WHERE user_id = $1 AND mailed_at IS NOT NULL AND skipped = FALSE AND mailed_at >= $2
      LIMIT 1`, [userId, startOfUtcDay(now)]);
  if (sent) return null;

  const { rows } = await db.query(PENDING_SQL, [userId]);
  const valid = rows.slice().sort((a, b) => Number(a.id) - Number(b.id));
  const listed = valid.slice(0, MAX_ITEMS);
  const listedIds = listed.map((r) => Number(r.id));
  // Claim every pending row, listed or not: one the digest did not list (an
  // older version, or one dropped as stale or held) is not owed again.
  await db.query(
    `UPDATE release_notice_mail_items
        SET mailed_at = $3, skipped = (NOT (id = ANY($2::bigint[])))
      WHERE user_id = $1 AND mailed_at IS NULL`, [userId, listedIds, now]);
  if (!listed.length) return null;

  return {
    kind: 'release_notice_digest',
    to: user.email,
    locale: user.locale || undefined,
    count: valid.length,
    one: valid.length === 1,
    more: Math.max(0, valid.length - listed.length),
    hasMore: valid.length > listed.length,
    oneMore: valid.length - listed.length === 1,
    items: listed.map(itemOf),
  };
}

/**
 * One pass. Sends each admin owed a digest one mail, after the claim commits.
 * `deps.now`, `deps.staging`, `deps.transaction` and `deps.sendMail` are
 * injectable for tests.
 */
async function sweep(pool, { config = null, deps = {} } = {}) {
  const cfg = config || require('../config');
  const now = deps.now ? new Date(deps.now) : new Date();
  const staging = deps.staging ?? isStaging();
  const due = deps.due ?? digestDue(now);
  if (staging || !due) return { users: 0, sent: 0 };

  const transaction = deps.transaction || withTransaction;
  const send = deps.sendMail || ((c, message) => require('./mail').send(c, message));

  const outbox = await transaction(pool, async (db) => {
    // One digest sweep at a time, so two passes cannot mail the same rows.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['release-notice-digest']);
    const { rows: users } = await db.query(
      `SELECT DISTINCT user_id FROM release_notice_mail_items WHERE mailed_at IS NULL ORDER BY user_id`);
    const messages = [];
    for (const { user_id: userId } of users) {
      const message = await sweepUser(db, Number(userId), { now });
      if (message) messages.push(message);
    }
    return messages;
  });

  for (const message of outbox) {
    await Promise.resolve()
      .then(() => send(cfg, message))
      .catch((err) => log.warn('release-notice-digest', 'Admin alert digest mail failed', { message: err.message }));
  }
  if (outbox.length) log.info('release-notice-digest', 'Admin alert digest sent', { recipients: outbox.length });
  return { users: outbox.length, sent: outbox.length };
}

module.exports = {
  DIGEST_HOUR_UTC,
  SWEEP_INTERVAL_MS,
  MAX_ITEMS,
  digestDue,
  whyWords,
  sweep,
};
