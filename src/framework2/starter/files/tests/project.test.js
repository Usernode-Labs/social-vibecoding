import { test } from 'node:test';
import assert from 'node:assert/strict';
import { as, url } from 'homeroom/test';

test('a member can open the project', async () => {
  const page = await fetch(new URL('/', url));
  assert.equal(page.status, 200);
  assert.equal((await as('member').me()).role, 'member');
});
