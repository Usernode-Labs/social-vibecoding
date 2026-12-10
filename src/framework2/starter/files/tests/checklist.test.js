import { test } from 'node:test';
import assert from 'node:assert/strict';
import { as, guest, reset } from 'homeroom/test';

test('members can share a checklist and visitors cannot read or write it', async () => {
  await reset();
  const alice = as('alice').table('items');
  const ben = as('ben').table('items');
  const item = await alice.create({ title: 'Bring the keys' });
  await ben.update(item.id, { checked: true });
  assert.equal((await alice.get(item.id)).checked, true);
  for (const visitor of [guest(), as('outsider', 'signed_in')]) {
    assert.deepEqual((await visitor.table('items').list()).rows, []);
    assert.equal(await visitor.table('items').get(item.id), null);
    await assert.rejects(visitor.table('items').create({ title: 'Unexpected item' }));
  }
});
