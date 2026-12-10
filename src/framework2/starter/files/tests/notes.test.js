// The app's own tests, run by `social-vibecoding app test` against the local
// dev host: a fresh database, the tables and functions of this project, and
// the same SDK the page uses. `as(name, role)` is that SDK for one person
// (role: 'member' by default, or 'admin', 'signed_in'); `guest()` is someone
// not signed in; `reset()` empties every table.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { as, guest, reset } from 'homeroom/test';

beforeEach(reset);

test('a member writes a note and the others read it', async () => {
  const ana = as('ana');
  const made = await ana.table('notes').create({ body: 'Bring chairs' });
  assert.equal(made.body, 'Bring chairs');
  assert.equal(made.owner_id, (await ana.me()).id);

  const { rows } = await as('ben').table('notes').list({ order: '-created_at' });
  assert.deepEqual(rows.map((r) => r.body), ['Bring chairs']);
});

test('only its writer or an admin changes a note', async () => {
  const note = await as('ana').table('notes').create({ body: 'Mine' });
  await assert.rejects(as('ben').table('notes').update(note.id, { body: 'Yours' }), { status: 403 });
  await as('ana').table('notes').update(note.id, { body: 'Still mine' });
  await as('boss', 'admin').table('notes').remove(note.id);
  assert.equal(await as('ana').table('notes').get(note.id), null);
});

test('a guest reads notes but is asked to sign in to write one', async () => {
  await as('ana').table('notes').create({ body: 'Hello' });
  assert.equal((await guest().table('notes').list()).rows.length, 1);
  await assert.rejects(guest().table('notes').create({ body: 'Hi' }), { status: 401, code: 'account_required' });
  await assert.rejects(guest().call('stats', {}), { status: 401, code: 'account_required' });
});

test('someone signed in who has not joined reads, and is asked to join to write', async () => {
  const sam = as('sam', 'signed_in');
  await assert.rejects(sam.table('notes').create({ body: 'Hi' }), { status: 403, code: 'join_required' });
});

test('the list is live: a note one person writes reaches another\'s open list', async () => {
  const seen = [];
  let stop;
  const arrived = new Promise((resolve, reject) => {
    stop = as('ben').table('notes').live({ order: '-created_at' }, (rows) => {
      seen.push(rows.length);
      if (rows.some((r) => r.body === 'Live')) resolve();
    }, reject);
  });
  await as('ana').table('notes').create({ body: 'Live' });
  await arrived;
  stop();
  assert.ok(seen.length >= 1);
});

test('a note longer than 280 characters is refused, naming the column', async () => {
  await assert.rejects(as('ana').table('notes').create({ body: 'x'.repeat(281) }), { status: 400, field: 'body' });
});

test('stats counts the notes, the people and today in the caller\'s zone', async () => {
  await as('ana').table('notes').create([{ body: 'One' }, { body: 'Two' }]);
  await as('ben').table('notes').create({ body: 'Three' });
  const s = await as('ana').call('stats', { zone: 'Europe/Lisbon' });
  assert.deepEqual(s, { notes: 3, people: 2, today: 3 });
});
