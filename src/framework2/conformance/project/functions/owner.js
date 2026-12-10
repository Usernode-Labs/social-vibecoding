// A statement on its own carries the person too: its row's owner_id is the
// caller unless the function names another, and the statement sees the
// caller's role.
export default async function owner({ batch, other }, { db }) {
  const { rows } = await db.query(
    "INSERT INTO tallies (batch, owner_id) VALUES ($1, DEFAULT), ($1, $2) RETURNING owner_id, current_setting('homeroom.role', true) AS role",
    [batch, other]);
  return { owner: Number(rows[0].owner_id), named: Number(rows[1].owner_id), role: rows[0].role };
}
