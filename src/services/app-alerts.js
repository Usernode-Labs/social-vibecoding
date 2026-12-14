'use strict';

// #7758: an app's own server tells members of its project about something
// happening in it now (a game invite, say), so they hear about it even with
// the app closed. POST /api/app-platform/v1/notify (routes/app-platform-api.js)
// is the door; this is the decision and the write.
//
// It is an ordinary notification, kind 'app_alert', so from the insert on it
// takes the path every other kind takes: the bell row, the live frame
// (hydrateAndPush), and the enqueue_mobile_push_deliveries trigger with its
// gates (the phone category "App alerts", a block of the app, a live
// registration). What the app wrote rides beside it in `app_alerts`
// (notifications.detail is VARCHAR(32)).
//
// Who gets one, in order:
//   1. members of the app's project (community_members through
//      apps.community_id), not a hidden or synthetic account, and not a
//      person who blocked the app: an id that is not one is `not_member`;
//   2. whose per-app switch "Alerts from the app" is on
//      (notification-preferences, category app_alerts_from_app): `muted`;
//   3. who got fewer than PER_RECIPIENT_HOURLY of this app's alerts in the
//      last hour: `rate_limited`.
// And the whole call is refused, with nothing written, when it would take
// the app past PER_APP_DAILY alerts in 24 hours.
//
// The lifetime: an alert's phone deliveries expire with it (the trigger
// gives them 24 hours; they are clamped to the alert's own expiry in the
// same transaction, before the worker can see them), so an invite is never
// pushed after it ran out. The bell row stays as a record.

const notificationPreferences = require('./notification-preferences');
const { HIDDEN_USERNAMES } = require('./user-directory');

const PER_RECIPIENT_HOURLY = 5;
const PER_APP_DAILY = 500;
const TTL_MIN_SECONDS = 10;
const TTL_MAX_SECONDS = 24 * 60 * 60;
const TTL_DEFAULT_SECONDS = 600;
const TITLE_MAX = 80;
const BODY_MAX = 140;
const PATH_MAX = 512;
const MAX_RECIPIENTS = 200;
const CATEGORY_KEY = 'app_alerts_from_app';
const KIND = 'app_alert';

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

// The inner path a tap opens, by the shell's own rule (App._validateInnerPath
// in public/js/app.js): it starts with one `/`, is at most 512 characters,
// and has no whitespace, backslash, quote, backtick, angle bracket or
// control character. Null when it is not one.
function validatePath(p) {
  if (typeof p !== 'string') return null;
  const path = p.trim();
  if (!path || path.length > PATH_MAX) return null;
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  if (/[\s\\`'"<>]/.test(path)) return null;
  if (CONTROL_RE.test(path)) return null;
  return path;
}

function bad(message) {
  return { error: message };
}

function cleanLine(value, max, name, { required = false } = {}) {
  if (value == null || value === '') {
    return required ? bad(`${name} is required (1-${max} characters).`) : { value: null };
  }
  if (typeof value !== 'string') return bad(`${name} must be a string.`);
  const text = value.trim();
  if (!text) return required ? bad(`${name} is required (1-${max} characters).`) : { value: null };
  if ([...text].length > max) return bad(`${name} is at most ${max} characters.`);
  if (CONTROL_RE.test(text)) return bad(`${name} cannot contain control characters.`);
  return { value: text };
}

/**
 * Validate a request body. Answers `{ alert }` or `{ error }` (a sentence for
 * the app's developer, in English like every other app-platform API error).
 */
function validateAlert(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('The body must be a JSON object.');

  let to;
  if (body.to === 'members') {
    to = 'members';
  } else if (Array.isArray(body.to)) {
    if (!body.to.length || body.to.length > MAX_RECIPIENTS) {
      return bad(`to is "members" or an array of 1-${MAX_RECIPIENTS} user ids.`);
    }
    if (!body.to.every((id) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)) {
      return bad('to must hold user ids (positive integers).');
    }
    to = [...new Set(body.to)];
  } else {
    return bad(`to is "members" or an array of 1-${MAX_RECIPIENTS} user ids.`);
  }

  let from = null;
  if (body.from != null) {
    if (!Number.isSafeInteger(body.from) || body.from <= 0 || body.from > 2147483647) {
      return bad('from must be a user id (a positive integer).');
    }
    from = body.from;
  }

  const title = cleanLine(body.title, TITLE_MAX, 'title', { required: true });
  if (title.error) return title;
  const text = cleanLine(body.body, BODY_MAX, 'body');
  if (text.error) return text;

  let path = null;
  if (body.path != null && body.path !== '') {
    path = validatePath(body.path);
    if (!path) {
      return bad(`path must start with "/", be at most ${PATH_MAX} characters, and hold no spaces, quotes, backslashes or angle brackets.`);
    }
  }

  let ttl = TTL_DEFAULT_SECONDS;
  if (body.ttl != null) {
    if (!Number.isInteger(body.ttl) || body.ttl < TTL_MIN_SECONDS || body.ttl > TTL_MAX_SECONDS) {
      return bad(`ttl is a whole number of seconds from ${TTL_MIN_SECONDS} to ${TTL_MAX_SECONDS}.`);
    }
    ttl = body.ttl;
  }

  return { alert: { to, from, title: title.value, body: text.value, path, ttl } };
}

// The project's members among `ids` (or all of them, for null), by the same
// rule the members API lists them (services/user-directory.js listAppMembers).
async function membersOf(q, appId, ids) {
  const { rows } = await q.query(
    `SELECT u.id
       FROM apps a
       JOIN community_members m ON m.community_id = a.community_id
       JOIN users u ON u.id = m.user_id
      WHERE a.id = $1
        AND ($2::int[] IS NULL OR u.id = ANY($2::int[]))
        AND u.is_synthetic IS NOT TRUE AND LOWER(u.username) <> ALL($3::text[])
        AND NOT EXISTS (SELECT 1 FROM user_app_blocks b
                         WHERE b.user_id = u.id AND b.app_id = a.id)
      ORDER BY u.id`,
    [appId, ids, HIDDEN_USERNAMES]
  );
  return rows.map((r) => Number(r.id));
}

class AppAlertError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Decide who an alert reaches, without writing anything. Used on its own by
 * a preview, which sends nothing but answers as production would.
 */
async function recipientsFor(pool, { appId, alert }) {
  if (alert.from != null) {
    const [fromMember] = await membersOf(pool, appId, [alert.from]);
    if (fromMember !== alert.from) {
      throw new AppAlertError(400, 'bad_request', 'from must be a member of this project.');
    }
  }
  const requested = alert.to === 'members' ? null : alert.to;
  let members = await membersOf(pool, appId, requested);
  // "Everyone" leaves out the person who caused it; naming them is a choice.
  if (alert.to === 'members' && alert.from != null) members = members.filter((id) => id !== alert.from);
  const notMember = requested ? requested.length - members.length : 0;
  const allowed = await notificationPreferences.filterUsersByCategory(pool, {
    userIds: members, appId, categoryKey: CATEGORY_KEY,
  });
  return { allowed, skipped: { not_member: notMember, muted: members.length - allowed.length, rate_limited: 0 } };
}

/**
 * Send one alert. Answers `{ sent, skipped, rows }`, where `rows` are the new
 * notifications for the caller to hand to hydrateAndPush once committed.
 * Throws AppAlertError for a refusal the app should hear about.
 */
async function sendAppAlert(pool, { appId, alert }) {
  const { allowed, skipped } = await recipientsFor(pool, { appId, alert });
  if (!allowed.length) return { sent: 0, skipped, rows: [] };

  const client = typeof pool.connect === 'function' ? await pool.connect() : pool;
  const release = client !== pool && typeof client.release === 'function' ? () => client.release() : () => {};
  try {
    await client.query('BEGIN');
    // One app's sends one at a time, so two calls cannot both pass a limit
    // that only one of them fits under.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('app_alerts'), $1::int)", [appId]);

    const { rows: [{ n: today }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM app_alerts
        WHERE app_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [appId]
    );

    const { rows: busy } = await client.query(
      `SELECT user_id, COUNT(*)::int AS n FROM notifications
        WHERE kind = $1 AND app_id = $2 AND user_id = ANY($3::int[])
          AND created_at > NOW() - INTERVAL '1 hour'
        GROUP BY user_id`,
      [KIND, appId, allowed]
    );
    const full = new Set(busy.filter((r) => Number(r.n) >= PER_RECIPIENT_HOURLY).map((r) => Number(r.user_id)));
    const ids = allowed.filter((id) => !full.has(id));
    skipped.rate_limited = allowed.length - ids.length;

    if (Number(today) + ids.length > PER_APP_DAILY) {
      throw new AppAlertError(429, 'app_daily_limit',
        `An app can send at most ${PER_APP_DAILY} alerts in 24 hours.`);
    }
    if (!ids.length) {
      await client.query('COMMIT');
      return { sent: 0, skipped, rows: [] };
    }

    const { rows } = await client.query(
      `INSERT INTO notifications (user_id, app_id, source_user_id, kind)
       SELECT recipient, $2, $3, $4 FROM UNNEST($1::int[]) AS recipient
       RETURNING id, user_id`,
      [ids, appId, alert.from, KIND]
    );
    const newIds = rows.map((r) => r.id);
    await client.query(
      `INSERT INTO app_alerts (notification_id, app_id, title, body, path, expires_at)
       SELECT nid, $2, $3, $4, $5, NOW() + make_interval(secs => $6)
         FROM UNNEST($1::int[]) AS nid`,
      [newIds, appId, alert.title, alert.body, alert.path, alert.ttl]
    );
    // The trigger queued each phone's delivery with 24 hours to live; an
    // alert lives as long as the app said. Not visible to the worker until
    // this commits.
    await client.query(
      `UPDATE mobile_push_deliveries d
          SET expires_at = LEAST(d.expires_at, aa.expires_at)
         FROM app_alerts aa
        WHERE aa.notification_id = d.notification_id
          AND d.notification_id = ANY($1::int[])`,
      [newIds]
    );
    await client.query('COMMIT');
    return { sent: rows.length, skipped, rows };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already failed */ }
    throw err;
  } finally {
    release();
  }
}

module.exports = {
  validateAlert,
  validatePath,
  recipientsFor,
  sendAppAlert,
  AppAlertError,
  PER_RECIPIENT_HOURLY,
  PER_APP_DAILY,
  TTL_MIN_SECONDS,
  TTL_MAX_SECONDS,
  TTL_DEFAULT_SECONDS,
  TITLE_MAX,
  BODY_MAX,
  MAX_RECIPIENTS,
  CATEGORY_KEY,
  KIND,
};
