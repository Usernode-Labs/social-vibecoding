import { test } from 'node:test';
import assert from 'node:assert/strict';
import { as } from 'homeroom/test';

test(
  'a second member sees a committed entry in an open live list',
  { timeout: 15000 },
  async () => {
    const writer = as('ana', 'member');
    const reader = as('ben', 'member');
    const initial = Promise.withResolvers();
    const updated = Promise.withResolvers();
    const text = 'Shared example ' + crypto.randomUUID();
    const stop = reader.table('entries').live(
      {},
      (rows) => {
        initial.resolve();
        const row = rows.find((entry) => entry.text === text);
        if (row) updated.resolve(row);
      },
      (error) => {
        initial.reject(error);
        updated.reject(error);
      },
    );
    try {
      await initial.promise;
      const row = await writer.table('entries').create({ text });
      assert.equal((await updated.promise).id, row.id);
    } finally {
      stop();
    }
  },
);
