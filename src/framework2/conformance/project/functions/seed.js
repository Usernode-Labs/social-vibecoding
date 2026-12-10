// One row owned by `owner` in every preset table, as only a function can
// write a table whose write rule is none. Answers { <table>: id }.
const TABLES = [
  'p_anyone_members', 'p_anyone_owner', 'p_anyone_admin', 'p_anyone_none',
  'p_members_members', 'p_members_owner', 'p_members_admin', 'p_members_none',
  'p_owner_owner', 'p_owner_none', 'p_admin_admin', 'p_admin_none', 'p_none_none',
];

export default async function seed({ owner, label }, { db }) {
  const ids = {};
  await db.tx(async (tx) => {
    for (const t of TABLES) {
      const { rows } = await tx.query(`INSERT INTO ${t} (owner_id, label) VALUES ($1, $2) RETURNING id`, [owner, label]);
      ids[t] = Number(rows[0].id);
    }
  });
  return ids;
}
