'use strict';

// #7160: when the standing shots declaration was made, and by which turn,
// person or Homeroom itself, for the change page (GET /api/sessions/:id,
// `shots_declared`).
//
// The shots instance keeps both (src/workflow/shots/machine.ts declaredAt,
// declaredActor), so this survives the event log's retention. A declaration
// made before it kept them is read from its event while the log still holds
// it: the newest accepted Declared (or RetryRequested carrying an intent),
// skipping a guarded answer that kept or found unchanged the standing one.

const KEPT_SQL = `
  SELECT data->>'declaredAt' AS at, data->>'declaredActor' AS actor
    FROM wf_instances WHERE machine = 'shots' AND key = $1 AND data ? 'declaredAt'`;

const EVENT_SQL = `
  SELECT created_at AS at, actor FROM wf_events
   WHERE machine = 'shots' AND key = $1 AND result = 'accepted'
     AND (type = 'Declared'
          OR (type = 'RetryRequested'
              AND payload->'intent' IS NOT NULL AND payload->'intent' <> 'null'::jsonb))
     AND COALESCE(reply->>'kept', '') <> 'true'
     AND COALESCE(reply->>'unchanged', '') <> 'true'
   ORDER BY id DESC LIMIT 1`;

/** `{ at, by }` for the session's standing declaration, or null. A person's actor is named by username. */
async function shotsDeclared(pool, sessionId) {
  const key = `session:${Number(sessionId)}`;
  const { rows: [kept] } = await pool.query(KEPT_SQL, [key]);
  const found = kept || (await pool.query(EVENT_SQL, [key])).rows[0];
  if (!found || !found.at) return null;
  let by = found.actor ? String(found.actor) : null;
  if (by && /^user:\d+$/.test(by)) {
    const { rows: [who] } = await pool.query('SELECT username FROM users WHERE id = $1', [Number(by.slice(5))]);
    if (who && who.username) by = `user:${who.username}`;
  }
  return { at: new Date(found.at).toISOString(), by };
}

module.exports = { shotsDeclared };
