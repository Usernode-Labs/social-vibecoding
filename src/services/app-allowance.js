const notifications = require('./notifications');
const { withTransaction } = require('./cli-auth');
const log = require('./logger');

// The server-wide cap (MAX_APPS) as this viewer meets it, or null when it
// does not apply: no cap configured, or a full admin, who bypasses it on the
// write routes too. Counted exactly as POST /api/apps and /fork count it
// (every non-errored app on the server), so the panel can never say there
// is room where the write route would answer 429.
//
// QA 2026-09-24 Q33b: the create dialog showed "0 of 2 app slots used" on
// every step and only learned at Create that the SERVER was full. Carried
// beside `quota`, not folded into it or into `canCreateApps`: those are the
// viewer's own allowance, and the 403 refusal copy is written about them.
async function serverCapacity(pool, user, maxApps) {
  const limit = Number(maxApps);
  if (!Number.isInteger(limit) || limit <= 0 || user?.canAdminWrite) return null;
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM apps WHERE status <> 'error'`);
  const used = Number(rows[0]?.n);
  if (!Number.isInteger(used) || used < 0) return null;
  return { used, limit, remaining: Math.max(0, limit - used), full: used >= limit };
}

// Read independently of optional profile/credential data. A failed profile
// lookup must not make a user with available slots appear unable to create.
// `opts.maxApps` (the server's MAX_APPS) adds `server`; without it the shape
// is the one every caller had before.
async function read(pool, user, opts = {}) {
  const { rows } = await pool.query(
    `SELECT u.app_quota, u.app_quota_requested_at, u.can_create_tables_projects,
            (NOT u.has_platform_access AND NOT u.is_admin
              AND u.private_member_since IS NOT NULL) AS private_member,
            (SELECT COUNT(*)::int FROM apps owned_app
              WHERE owned_app.created_by = u.id
                -- An app added to a community takes one of the community's
                -- places (community-apps.js), not one of its creator's.
                AND owned_app.home_app_id IS NULL
                AND owned_app.status <> 'error') AS app_quota_used
       FROM users u WHERE u.id = $1`,
    [user.id],
  );
  if (!rows.length) throw new Error('App allowance user not found');
  const used = Number(rows[0].app_quota_used);
  // A private member (middleware/auth.js isPrivateMember) makes no apps of
  // their own until they are let in off the waitlist: their allowance is
  // nothing, whatever app_quota says, and POST /api/apps and /fork refuse
  // them as they refuse anybody whose allowance is spent. Read from the row,
  // not `user`: the CLI's and Homeroom bot's callers carry no such flag.
  const limit = user.canAdminWrite ? null : (rows[0].private_member ? 0 : Number(rows[0].app_quota));
  if (!Number.isInteger(used) || used < 0
      || (limit !== null && (!Number.isInteger(limit) || limit < 0))) {
    throw new Error('Invalid app allowance');
  }
  const result = {
    quota: { used, limit, remaining: limit === null ? null : Math.max(0, limit - used) },
    ...(rows[0].can_create_tables_projects ? { canCreateTablesProjects: true } : {}),
    canCreateApps: limit === null || used < limit,
    requestedAt: rows[0].app_quota_requested_at || null,
  };
  if (opts.maxApps !== undefined) {
    // Informational: a failed count must not take the allowance down with it.
    try { result.server = await serverCapacity(pool, user, opts.maxApps); }
    catch (err) {
      log.warn('app-allowance', 'Server capacity lookup failed', { message: err.message });
      result.server = null;
    }
  }
  // Which limit this account meets first (#6842), said by the panel and the
  // refusal alike. Only the words and where they show change: canCreateApps
  // stays the account's own verdict.
  result.blockedBy = blockedBy(result.quota, result.server);
  return result;
}

// WHICH LIMIT STOPS IT (#6842). An account that has never made an app was
// told "You have used 0 of 0 app slots", because a private member (and an
// admin's app_quota of 0) reads as limit 0 and the old refusal only ever
// spoke of spent slots. The reason is the account's own first, then the
// server's: an account with no slots is told so even when the server is also
// full, because that is the limit that still applies once it has room.
// Returns 'no_slots', 'server', 'slots' or null. Pure.
function blockedBy(quota, server) {
  if (!quota || quota.limit === null) return null;
  if (quota.limit === 0) return 'no_slots';
  if (server && server.full) return 'server';
  if (quota.used != null && quota.used >= quota.limit) return 'slots';
  return null;
}

const NO_SLOTS =
  "Your account can't make projects of its own yet: it has no app slots. An admin can give it some.";

function refusal(allowance) {
  const reason = allowance.blockedBy || blockedBy(allowance.quota, allowance.server);
  let error;
  if (reason === 'no_slots') {
    error = NO_SLOTS;
  } else if (reason === 'server' && allowance.server) {
    // The 429's own words, so the 403 and the full-server refusal agree.
    error = `This server is at its app limit (${allowance.server.limit}). Ask an admin to remove an app or raise the limit.`;
  } else {
    error = `You have used ${allowance.quota.used} of ${allowance.quota.limit} app slots. Request more slots from the app allowance panel.`;
  }
  return {
    code: 'app_allowance_exhausted',
    reason,
    error,
    ...allowance,
  };
}

async function publish(pool, rows, userIds) {
  await Promise.all(rows.map((row) => notifications.hydrateAndPush(pool, row)));
  // Also refresh open dialogs/home screens if the bell is not mounted.
  try {
    const { pushNotificationToUser } = require('./ws');
    for (const id of userIds) pushNotificationToUser(id, { type: 'app_allowance_changed' });
  } catch (err) {
    log.warn('app-allowance', 'Live refresh failed', { message: err.message });
  }
}

async function requestMore(pool, user, opts = {}) {
  const rows = await withTransaction(pool, async (db) => {
    // A user row is the single pending request. Concurrent clicks and retries
    // cannot create another notification while that request is outstanding.
    const result = await db.query(
      `UPDATE users SET app_quota_requested_at = NOW()
        WHERE id = $1 AND app_quota_requested_at IS NULL
          AND NOT (is_admin = TRUE AND admin_readonly = FALSE)
        RETURNING id`,
      [user.id],
    );
    if (!result.rows.length) return [];
    return (await db.query(
      `INSERT INTO notifications (user_id, source_user_id, kind)
       SELECT id, $1, 'app_quota_requested' FROM users
        WHERE is_admin = TRUE
       RETURNING id, user_id`,
      [user.id],
    )).rows;
  });
  await publish(pool, rows, [user.id]);
  return read(pool, user, opts);
}

// The person takes their own pending request back (#5737): someone who pressed
// "Request more" before filling the form in had no way to ask again with the
// right details. It only clears THEIR row, inserts no notification (the
// admins' notice stays and simply no longer has a request behind it), and
// leaves a grant or decline racing it to the `IS NOT NULL` guard, so exactly
// one of them wins. Nothing pending is not an error: it answers the current
// allowance, which is what a second tab should see anyway.
async function cancelOwn(pool, user, opts = {}) {
  const result = await pool.query(
    `UPDATE users SET app_quota_requested_at = NULL
      WHERE id = $1 AND app_quota_requested_at IS NOT NULL RETURNING id`,
    [user.id],
  );
  if (result.rows.length) await publish(pool, [], [user.id]);
  return read(pool, user, opts);
}

async function setQuota(pool, { userId = null, quota, actorId }) {
  const result = await withTransaction(pool, async (db) => {
    const { rows: users } = await db.query(
      `SELECT id, username, app_quota FROM users
        WHERE ($1::int IS NULL OR id = $1) ORDER BY id FOR UPDATE`,
      [userId],
    );
    const changed = users.filter((user) => user.app_quota !== quota);
    if (!changed.length) return { users, changed, notifications: [] };
    await db.query(
      `UPDATE users SET
         app_quota_requested_at = CASE WHEN $1 > app_quota THEN NULL ELSE app_quota_requested_at END,
         app_quota = $1
       WHERE id = ANY($2::int[])`,
      [quota, changed.map((user) => user.id)],
    );
    // #7043: a rise for one person also owes them an email, so its notice is
    // inserted with mailed_at NULL for the notice-mail clock to send. Every
    // other change (a drop, the same value, an all users change) owes none.
    const { rows } = await db.query(
      `INSERT INTO notifications (user_id, source_user_id, kind, detail, mailed_at)
       SELECT id, $1, 'app_quota_changed', old_quota::text || ':' || $2::int::text,
              CASE WHEN $5::int IS NOT NULL AND $2::int > old_quota THEN NULL ELSE NOW() END
         FROM unnest($3::int[], $4::int[]) AS changed(id, old_quota)
       RETURNING id, user_id`,
      [actorId, quota, changed.map((user) => user.id), changed.map((user) => user.app_quota), userId],
    );
    return { users, changed, notifications: rows };
  });
  await publish(pool, result.notifications, result.changed.map((user) => user.id));
  return result.users;
}

async function declineRequest(pool, { userId, actorId }) {
  const rows = await withTransaction(pool, async (db) => {
    const result = await db.query(
      `UPDATE users SET app_quota_requested_at = NULL
        WHERE id = $1 AND app_quota_requested_at IS NOT NULL RETURNING id`,
      [userId],
    );
    if (!result.rows.length) return [];
    return (await db.query(
      `INSERT INTO notifications (user_id, source_user_id, kind)
       VALUES ($1, $2, 'app_quota_request_declined') RETURNING id, user_id`,
      [userId, actorId],
    )).rows;
  });
  await publish(pool, rows, [userId]);
}

async function grantRequest(pool, { userId, actorId }) {
  // Increment the live value and consume the pending request atomically.
  // Two admins reviewing the same request can only grant it once.
  const { rows } = await pool.query(
    `WITH changed AS (
       UPDATE users SET app_quota = app_quota + 2, app_quota_requested_at = NULL
        WHERE id = $1 AND app_quota_requested_at IS NOT NULL AND app_quota <= 2147483645
        RETURNING id, app_quota
     ), notified AS (
       INSERT INTO notifications (user_id, source_user_id, kind, detail, mailed_at)
       SELECT id, $2, 'app_quota_changed', (app_quota - 2)::text || ':' || app_quota::text, NULL
         FROM changed RETURNING id, user_id
     )
     SELECT notified.id, notified.user_id, changed.app_quota
       FROM notified JOIN changed ON changed.id = notified.user_id`,
    [userId, actorId],
  );
  await publish(pool, rows, rows.map((row) => row.user_id));
  return rows[0] || null;
}

module.exports = { read, serverCapacity, blockedBy, refusal, requestMore, cancelOwn, setQuota, declineRequest, grantRequest };
