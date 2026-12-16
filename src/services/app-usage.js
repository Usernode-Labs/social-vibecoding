'use strict';

// A project's usage (#5624): how much its app was used over the last 7 or
// 30 days, for the Usage sheet its members open from the project's Settings
// (frontend/src/features/popularity/usage-sheet.tsx).
//
// Every figure is read from what hearts and plays already keep
// (services/app-popularity.js); nothing new is recorded for it.
//
//   daily      one entry per day of the window, oldest first, the days
//              nobody came included: that day's plays. A PLAY is one person
//              using the app on one day (an app_activity row for an account,
//              app_visitor_plays for visitors with none).
//   plays      the window's plays, added up
//   people     the accounts that used it in the window, each once
//   returning  of them, the ones who used it on more than one day
//   hearts     the accounts that have given it a heart, all time, and
//   newHearts  the ones given inside the window
//   previousPlays  the plays of the window just before this one, as long
//              again, so the sheet can say whether use is going up or down
//   visitSeconds  how long an account used the app on a day it used it, on
//              average: its day's engaged seconds (app_activity). Null until
//              MIN_PEOPLE_FOR_TIME accounts are behind it: an average over
//              a few people says nearly what one of them did, and the sheet
//              names nobody. A visitor's time is never recorded.
//
// Counts only: no account is named, and a visitor is nobody at all. Days
// are the server's (UTC), as the tables keep them.

const WINDOWS = Object.freeze([7, 30]);
const DEFAULT_DAYS = 7;
const CACHE_MS = 60 * 1000;
const CACHE_MAX = 500;
const MIN_PEOPLE_FOR_TIME = 5;

const cache = new Map();
const toCount = (value) => Math.max(0, parseInt(value, 10) || 0);

/** The window a query string asks for, held to the two the sheet offers. */
function windowDays(raw) {
  const n = Number.parseInt(raw, 10);
  return WINDOWS.includes(n) ? n : DEFAULT_DAYS;
}

const USAGE_SQL = `
  WITH days AS (
    SELECT generate_series(CURRENT_DATE - ($2::int - 1), CURRENT_DATE, interval '1 day')::date AS day
  ),
  member AS (
    SELECT aa.date AS day, aa.user_id, aa.seconds_spent
      FROM app_activity aa
      JOIN users pu ON pu.id = aa.user_id
     WHERE aa.app_id = $1
       AND aa.date > CURRENT_DATE - $2::int
       AND aa.date <= CURRENT_DATE
       AND pu.is_synthetic IS NOT TRUE
  ),
  per_user AS (
    SELECT user_id, COUNT(*) AS days_used FROM member GROUP BY user_id
  )
  SELECT (SELECT COALESCE(json_agg(json_build_object(
                   'day', to_char(d.day, 'YYYY-MM-DD'),
                   'plays', (SELECT COUNT(*) FROM member m WHERE m.day = d.day)
                          + COALESCE((SELECT vp.plays FROM app_visitor_plays vp
                                       WHERE vp.app_id = $1 AND vp.day = d.day), 0)
                 ) ORDER BY d.day), '[]'::json)
            FROM days d) AS daily,
         (SELECT COUNT(*) FROM per_user) AS people,
         (SELECT COUNT(*) FROM per_user WHERE days_used > 1) AS returning,
         (SELECT COUNT(*) FROM app_hearts ah JOIN users hu ON hu.id = ah.user_id
           WHERE ah.app_id = $1 AND hu.is_synthetic IS NOT TRUE) AS hearts,
         (SELECT COUNT(*) FROM app_hearts ah JOIN users hu ON hu.id = ah.user_id
           WHERE ah.app_id = $1 AND hu.is_synthetic IS NOT TRUE
             AND ah.created_at >= CURRENT_DATE - ($2::int - 1)) AS new_hearts,
         (SELECT COUNT(*) FROM app_activity pa JOIN users pu ON pu.id = pa.user_id
           WHERE pa.app_id = $1
             AND pa.date > CURRENT_DATE - 2 * $2::int
             AND pa.date <= CURRENT_DATE - $2::int
             AND pu.is_synthetic IS NOT TRUE)
         + (SELECT COALESCE(SUM(vp.plays), 0) FROM app_visitor_plays vp
             WHERE vp.app_id = $1
               AND vp.day > CURRENT_DATE - 2 * $2::int
               AND vp.day <= CURRENT_DATE - $2::int) AS previous_plays,
         (SELECT COUNT(DISTINCT user_id) FROM member WHERE seconds_spent > 0) AS timed_people,
         (SELECT AVG(seconds_spent) FROM member WHERE seconds_spent > 0) AS visit_seconds`;

/** What an app with nothing recorded answers: every figure zero, no days. */
function empty(days) {
  return { days, daily: [], plays: 0, people: 0, returning: 0, hearts: 0, newHearts: 0, previousPlays: 0, visitSeconds: null };
}

/** The row the query answers, as the sheet reads it. */
function shape(row, days) {
  if (!row) return empty(days);
  const list = Array.isArray(row.daily) ? row.daily : [];
  const daily = list
    .filter((d) => d && typeof d.day === 'string')
    .map((d) => ({ day: d.day, plays: toCount(d.plays) }));
  return {
    days,
    daily,
    plays: daily.reduce((sum, d) => sum + d.plays, 0),
    people: toCount(row.people),
    returning: toCount(row.returning),
    hearts: toCount(row.hearts),
    newHearts: toCount(row.new_hearts),
    previousPlays: toCount(row.previous_plays),
    visitSeconds: toCount(row.timed_people) >= MIN_PEOPLE_FOR_TIME
      ? Math.round(Number(row.visit_seconds) || 0) || null : null,
  };
}

/**
 * One app's usage over the last `days` days. Kept for a minute per app and
 * window: the figures move once a day per person, and a sheet opened twice
 * should not read five tables twice.
 */
async function forApp(pool, appId, rawDays, { now = Date.now() } = {}) {
  const days = windowDays(rawDays);
  if (!appId) return empty(days);
  const key = `${appId}:${days}`;
  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.value;
  const { rows } = await pool.query(USAGE_SQL, [appId, days]);
  const value = shape(rows[0], days);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { value, until: now + CACHE_MS });
  return value;
}

module.exports = {
  WINDOWS,
  DEFAULT_DAYS,
  CACHE_MS,
  MIN_PEOPLE_FOR_TIME,
  USAGE_SQL,
  windowDays,
  empty,
  shape,
  forApp,
  _clearCache: () => cache.clear(),
};
