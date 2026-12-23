// Local integration test. Uses the dev host's disposable database and actual
// bridge, Rust services and generated PostgreSQL policies. No model or app account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDevHost } from '../src/framework2/dev-host/index.ts';
import { homeroomFor, closeLive } from '../src/framework2/dev-host/node-sdk.ts';

test('existing loans become readable and writable when a second member joins', { timeout: 120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'public'));
  await writeFile(join(dir, 'public/index.html'), '<!doctype html><html><head></head><body></body></html>');
  await writeFile(join(dir, 'dapp.json'), JSON.stringify({ tables: {
    loans: { preset: 'members', columns: { title: { type: 'text', required: true } } },
  } }));
  const host = await startDevHost({ dir, db: 'app_dev_lending_' + randomUUID().replaceAll('-', ''),
    databaseUrl: process.env.TEST_DATABASE_URL, strict: true, allowReset: true });
  t.after(async () => { closeLive(); await host.close({ drop: true }); });
  const loans = (name, role) => homeroomFor(host.url, { headers: {
    'x-homeroom-dev-as': name, 'x-homeroom-dev-role': role,
  } }).table('loans');
  const creator = loans('ana', 'admin');
  const { id } = await creator.create({ title: 'Book' });
  assert.equal((await creator.get(id)).title, 'Book');
  for (const role of ['guest', 'signed_in']) {
    const outsider = loans('ben', role);
    const denied = err => [401, 403].includes(err.status);
    assert.equal((await outsider.list({})).rows.length, 0);
    assert.equal((await outsider.count({})).count, 0);
    assert.equal(await outsider.get(id), null);
    await assert.rejects(outsider.create({ title: 'Other' }), denied);
    await assert.rejects(outsider.update(id, { title: 'Other' }), denied);
    await assert.rejects(outsider.remove(id), denied);
    const initial = Promise.withResolvers();
    const refresh = Promise.withResolvers();
    const snapshots = [];
    const stop = outsider.live({}, rows => {
      snapshots.push(rows.length);
      (snapshots.length === 1 ? initial : refresh).resolve();
    }, initial.reject);
    try {
      await initial.promise;
      await creator.update(id, { title: 'Book' });
      await refresh.promise;
      assert.deepEqual([...new Set(snapshots)], [0]);
    } finally { stop(); }
  }
  const member = loans('ben', 'member');
  assert.equal((await member.list({ mine: true })).rows.length, 0);
  assert.equal((await member.list({})).rows[0].id, id);
  assert.equal((await member.get(id)).title, 'Book');
  const initial = Promise.withResolvers();
  const changed = Promise.withResolvers();
  const stop = creator.live({}, rows => {
    if (rows[0]?.title === 'Book') initial.resolve();
    if (rows[0]?.title === 'Returned') changed.resolve();
  }, err => { initial.reject(err); changed.reject(err); });
  try {
    await initial.promise;
    await member.update(id, { title: 'Returned' });
    await changed.promise;
    assert.equal((await creator.get(id)).title, 'Returned');
    await member.remove(id);
    assert.equal((await creator.list({})).rows.length, 0);
    await member.create({ title: 'New' });
    assert.equal((await creator.list({})).rows[0].title, 'New');
  } finally { stop(); }
});

test('two people: owner rows are read by all and changed by one, private rows stay with their author', { timeout: 120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'presets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'public'));
  await writeFile(join(dir, 'public/index.html'), '<!doctype html><html><head></head><body></body></html>');
  const columns = { title: { type: 'text', required: true } };
  await writeFile(join(dir, 'dapp.json'), JSON.stringify({ tables: {
    posts: { preset: 'owner', columns }, notes: { preset: 'private', columns },
  } }));
  const host = await startDevHost({ dir, db: 'app_dev_presets_' + randomUUID().replaceAll('-', ''),
    databaseUrl: process.env.TEST_DATABASE_URL, strict: true, allowReset: true });
  t.after(async () => { closeLive(); await host.close({ drop: true }); });
  const as = (name, role = 'member') => homeroomFor(host.url, { headers: {
    'x-homeroom-dev-as': name, 'x-homeroom-dev-role': role,
  } });
  const refused = status => err => err.status === status;

  const post = await as('ana').table('posts').create({ title: 'Post' });
  assert.equal((await as('ben').table('posts').get(post.id)).title, 'Post');
  await assert.rejects(as('ben').table('posts').update(post.id, { title: 'Changed' }), refused(403));
  await assert.rejects(as('ben').table('posts').remove(post.id), refused(403));
  await assert.rejects(as('cara', 'admin').table('posts').update(post.id, { title: 'Changed' }), refused(403));
  await as('ana').table('posts').update(post.id, { title: 'Edited' });
  await as('cara', 'admin').table('posts').remove(post.id);

  // A live list open before the row is written never carries it either.
  const first = Promise.withResolvers();
  const lengths = [];
  const stop = as('ben').table('notes').live({}, rows => { lengths.push(rows.length); first.resolve(); }, first.reject);
  t.after(stop);
  await first.promise;
  const note = await as('ana').table('notes').create({ title: 'Mine' });
  assert.equal((await as('ana').table('notes').get(note.id)).title, 'Mine');
  // Someone who has left the project is signed in and no longer a member.
  for (const [who, reader] of [['another member', as('ben')], ['an admin', as('cara', 'admin')], ['its author after leaving', as('ana', 'signed_in')]]) {
    const notes = reader.table('notes');
    assert.equal((await notes.list({})).rows.length, 0, who);
    assert.equal((await notes.count({})).count, 0, who);
    assert.equal(await notes.get(note.id), null, who);
    await assert.rejects(notes.update(note.id, { title: 'Changed' }), err => [403, 404].includes(err.status), who);
    await assert.rejects(notes.remove(note.id), err => [403, 404].includes(err.status), who);
  }
  assert.equal((await as('ana').table('notes').list({})).rows[0].title, 'Mine', 'there again on rejoining');
  assert.deepEqual([...new Set(lengths)], [0]);
});
