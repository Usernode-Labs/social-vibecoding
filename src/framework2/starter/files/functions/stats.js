// stats: how many notes there are, how many people wrote them, and how many
// were written today in the caller's own time zone.
//
// A function is for what one table request cannot do: here, a count across
// every row and a day boundary. The day is decided in SQL, in the zone the
// frontend sent, never with JavaScript dates. `zone` is checked against its
// declaration (dapp.json, "functions") before this code runs; a name
// Postgres does not know falls back to UTC.
export default async function stats({ zone }, { db }) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS notes,
            count(DISTINCT owner_id)::int AS people,
            (count(*) FILTER (WHERE (created_at AT TIME ZONE z.name)::date = (now() AT TIME ZONE z.name)::date))::int AS today
       FROM notes,
            (SELECT coalesce((SELECT canonical FROM _homeroom_zones WHERE name = $1), 'UTC') AS name) AS z`,
    [zone ?? 'UTC'],
  );
  return rows[0];
}
