// Adds one row to a table only functions reach and answers how many the
// batch has: a repeat of the same call must not add a second. The row is
// the caller's: a function's transactions carry the person, and owner_id's
// default reads it.
export default async function tally({ batch }, { db, user }) {
  return db.tx(async (tx) => {
    const { rows: [row] } = await tx.query('INSERT INTO tallies (batch) VALUES ($1) RETURNING owner_id', [batch]);
    const { rows } = await tx.query('SELECT count(*)::int AS n FROM tallies WHERE batch = $1', [batch]);
    return { n: rows[0].n, callersRow: String(row.owner_id) === String(user.id) };
  });
}
