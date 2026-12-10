// clearChecked: removes every checked item of one list, all at once.
//
// A table's rule allows one row at a time; this is "every finished item of
// this list", decided and done in one transaction, so two people pressing
// it together clear the list once and each hears how many went.
export default async function clearChecked({ list }, { db, fail }) {
  return db.tx(async (tx) => {
    const { rows } = await tx.query('SELECT id FROM lists WHERE id = $1 FOR UPDATE', [list]);
    if (!rows.length) fail(404, 'no_list', 'This list is gone.', 'list');
    const { rowCount } = await tx.query('DELETE FROM items WHERE list = $1 AND done', [list]);
    return { cleared: rowCount };
  });
}
