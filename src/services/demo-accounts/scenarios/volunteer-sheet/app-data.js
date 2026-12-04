'use strict';

// The sign-up sheet's own data, written into a copy's app database once the
// app is running (services/demo-accounts/copies.js calls a scenario's
// `seedApp`). The tables are the starter's (app-templates/signup-sheet/
// api.js), made by the app itself when it starts: until they exist this says
// so, and the copy tries again on the next sweep.

const DAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// "YYYY-MM-DD HH:00" in `timeZone`, `day` (0 Sunday … 6 Saturday) being the
// next such weekday after `now` there (one to seven days ahead).
function nextLocal(now, timeZone, day, hour) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const today = DAY_INDEX[parts.weekday];
  const ahead = ((day - today + 6) % 7) + 1;
  const date = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + ahead));
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(hour)}:00`;
}

/**
 * `db` is a client of the app's own database; `people` maps the scenario's
 * keys (and `presenter`) to `{ id, username }`. Answers 'seeded', 'already'
 * or 'not_ready'.
 */
async function seedApp(db, { scenario, people, now = new Date() }) {
  const { rows: [table] } = await db.query("SELECT to_regclass('signup_entries') AS t");
  if (!table || !table.t) return 'not_ready';
  const { rows: [{ n }] } = await db.query('SELECT COUNT(*)::int AS n FROM signup_events');
  if (n > 0) return 'already';
  const tz = scenario.timeZone || 'UTC';
  await db.query('BEGIN');
  try {
    for (const event of scenario.appData.events) {
      const by = people[event.by || 'priya'] || Object.values(people)[0];
      const { rows: [made] } = await db.query(
        `INSERT INTO signup_events (kind, name, starts_at, place, created_by, created_by_name, created_at)
         VALUES ('slots', $1, ($2::timestamp AT TIME ZONE $3), $4, $5, $6, NOW() - INTERVAL '6 days')
         RETURNING id`,
        [event.name, nextLocal(now, tz, event.day, event.hour), tz, event.place || null, by.id, by.username]);
      for (const slot of event.slots) {
        const { rows: [s] } = await db.query(
          `INSERT INTO signup_slots (event_id, name, size, created_by, created_by_name, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW() - INTERVAL '6 days') RETURNING id`,
          [made.id, slot.name, slot.size, by.id, by.username]);
        let i = 0;
        for (const key of slot.on || []) {
          const person = people[key];
          if (!person) continue;
          i += 1;
          await db.query(
            `INSERT INTO signup_entries (event_id, slot_id, user_id, username, at)
             VALUES ($1, $2, $3, $4, NOW() - make_interval(hours => $5))`,
            [made.id, s.id, person.id, person.username, 120 - i * 7]);
        }
      }
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  }
  return 'seeded';
}

module.exports = { seedApp, nextLocal };
