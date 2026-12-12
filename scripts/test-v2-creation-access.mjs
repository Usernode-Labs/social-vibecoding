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
