// The grocery lists' rules, run by `social-vibecoding app test` against the
// local dev host: a fresh database, this project's tables and functions, and
// the SDK the page uses. `as(name, role)` is one person (member by default;
// 'admin', 'signed_in'); `guest()` is someone not signed in.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { as, guest, reset } from 'homeroom/test';

beforeEach(reset);

test('members share a list: one starts it, another adds to it and checks an item off', async () => {
  const ana = as('ana');
  const ben = as('ben');
  const list = await ana.table('lists').create({ name: 'Saturday market' });
  const milk = await ben.table('items').create({ list: list.id, title: 'Milk', quantity: '2 l' });
  assert.equal(milk.done, false);
  await ana.table('items').update(milk.id, { done: true });
  const { rows } = await ben.table('items').list({ where: { list: list.id } });
  assert.deepEqual(rows.map((r) => [r.title, r.done]), [['Milk', true]]);
  await ben.table('lists').update(list.id, { name: 'Sunday market' });
  assert.equal((await ana.table('lists').get(list.id)).name, 'Sunday market');
});

test('lists sort with numbers inside their names as numbers', async () => {
  const ana = as('ana');
  for (const name of ['Week 10', 'Week 2', 'Week 1']) await ana.table('lists').create({ name });
  const { rows } = await ana.table('lists').list({ order: 'name' });
  assert.deepEqual(rows.map((r) => r.name), ['Week 1', 'Week 2', 'Week 10']);
});

test('removing a list removes its items', async () => {
  const ana = as('ana');
  const list = await ana.table('lists').create({ name: 'Party' });
  await ana.table('items').create([{ list: list.id, title: 'Cups' }, { list: list.id, title: 'Ice' }]);
  await as('ben').table('lists').remove(list.id);
  assert.equal((await ana.table('items').count({ where: { list: list.id } })).count, 0);
});

test('clearChecked removes only the checked items of that list', async () => {
  const ana = as('ana');
  const a = await ana.table('lists').create({ name: 'A' });
  const b = await ana.table('lists').create({ name: 'B' });
  const [eggs] = await ana.table('items').create([
    { list: a.id, title: 'Eggs' }, { list: a.id, title: 'Bread' }, { list: b.id, title: 'Rice' },
  ]);
  const rice = (await ana.table('items').list({ where: { list: b.id } })).rows[0];
  await ana.table('items').update(eggs.id, { done: true });
  await ana.table('items').update(rice.id, { done: true });
  assert.deepEqual(await as('ben').call('clearChecked', { list: a.id }), { cleared: 1 });
  assert.deepEqual((await ana.table('items').list({ where: { list: a.id } })).rows.map((r) => r.title), ['Bread']);
  assert.equal((await ana.table('items').count({ where: { list: b.id } })).count, 1);
  await assert.rejects(ana.call('clearChecked', { list: 999999 }), { status: 404, code: 'no_list', field: 'list' });
});

test('suggest offers what the other lists have most often, without the AI here', async () => {
  const ana = as('ana');
  const old1 = await ana.table('lists').create({ name: 'Last week' });
  const old2 = await ana.table('lists').create({ name: 'Week before' });
  const now = await ana.table('lists').create({ name: 'This week' });
  await ana.table('items').create([
    { list: old1.id, title: 'Milk' }, { list: old2.id, title: 'milk' }, { list: old1.id, title: 'Bread' },
    { list: old2.id, title: 'Apples' }, { list: now.id, title: 'Apples' },
  ]);
  const s = await as('ben').call('suggest', { list: now.id });
  assert.equal(s.source, 'history');
  // Milk twice (spelled as last added), then Bread; Apples is on the list.
  assert.deepEqual(s.titles, ['milk', 'Bread']);
});

test('aisles are read by members and kept by admins', async () => {
  const boss = as('boss', 'admin');
  const dairy = await boss.table('aisles').create({ name: 'Dairy' });
  assert.equal((await as('ben').table('aisles').list()).rows.length, 1);
  await assert.rejects(as('ben').table('aisles').create({ name: 'Bakery' }), { status: 403 });
  await assert.rejects(as('ben').table('aisles').update(dairy.id, { name: 'Milk' }), { status: 403 });
  await assert.rejects(boss.table('aisles').create({ name: 'Dairy' }), { status: 409, code: 'conflict' });
  const list = await as('ana').table('lists').create({ name: 'L' });
  const item = await as('ana').table('items').create({ list: list.id, title: 'Cheese', aisle: dairy.id });
  await boss.table('aisles').remove(dairy.id);
  assert.equal((await as('ana').table('items').get(item.id)).aisle, null);
});

test('usual items are each person\'s own', async () => {
  const ana = as('ana');
  const coffee = await ana.table('staples').create({ title: 'Coffee' });
  await as('ben').table('staples').create({ title: 'Coffee' });
  assert.deepEqual((await ana.table('staples').list()).rows.map((r) => r.id), [coffee.id]);
  assert.equal(await as('ben').table('staples').get(coffee.id), null);
  await assert.rejects(ana.table('staples').create({ title: 'Coffee' }), { status: 409 });
});

test('suggestions are reached only through the function', async () => {
  await assert.rejects(as('ana').table('suggestions').list(), { status: 403 });
});

test('someone who has not joined is asked to join; a guest to sign in', async () => {
  const list = await as('ana').table('lists').create({ name: 'Private' });
  const sam = as('sam', 'signed_in');
  await assert.rejects(sam.table('items').create({ list: list.id, title: 'X' }), { status: 403, code: 'join_required' });
  await assert.rejects(sam.call('clearChecked', { list: list.id }), { status: 403, code: 'join_required' });
  await assert.rejects(guest().table('items').create({ list: list.id, title: 'X' }), { status: 401, code: 'account_required' });
  await assert.rejects(guest().call('suggest', { list: list.id }), { status: 401, code: 'account_required' });
});

test('an item with no title, or a title over 200 characters, is refused naming the column', async () => {
  const list = await as('ana').table('lists').create({ name: 'L' });
  await assert.rejects(as('ana').table('items').create({ list: list.id }), { status: 400, field: 'title' });
  await assert.rejects(as('ana').table('items').create({ list: list.id, title: 'x'.repeat(201) }), { status: 400, field: 'title' });
});
