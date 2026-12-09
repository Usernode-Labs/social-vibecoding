'use strict';

// One bounded batch of the `media-step5-backfill` workflow clock: the review
// loop's screenshots (bot_capture_artifacts), a bench trial's
// (bench_trial_artifacts) and a request's pictures (issue_screenshots) move
// from their `data` column to the platform media store, one row per
// transaction. The row's own state is the checkpoint: a committed key is
// never uploaded again, and a failed or abandoned transaction leaves the
// bytes where they were. The row lock fences a round's replacement, the
// review screenshots' prune, the orphan sweep and a second batch.
//
// The same shape as the step 2 and 3 backfills (#6051), removed once they
// were done (#6111); this one goes the same way once `remaining` is zero
// everywhere.

const media = require('./media-store');

// Each table's own statements, written out whole (the SQL checker
// prepares every static query). `sha256`: whether the row keeps the hash
// of its bytes, checked before they move; issue_screenshots keeps none.
const TABLES = [
  {
    name: 'bot_capture_artifacts', sha256: true,
    read: (tx) => tx.query(`SELECT id, content_type, data, sha256 FROM bot_capture_artifacts
      WHERE data IS NOT NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`),
    write: (tx, id, key) => tx.query('UPDATE bot_capture_artifacts SET object_key = $2, data = NULL WHERE id = $1', [id, key]),
    remaining: (db) => db.query('SELECT COUNT(*)::int AS n FROM bot_capture_artifacts WHERE data IS NOT NULL'),
  },
  {
    name: 'bench_trial_artifacts', sha256: true,
    read: (tx) => tx.query(`SELECT id, content_type, data, sha256 FROM bench_trial_artifacts
      WHERE data IS NOT NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`),
    write: (tx, id, key) => tx.query('UPDATE bench_trial_artifacts SET object_key = $2, data = NULL WHERE id = $1', [id, key]),
    remaining: (db) => db.query('SELECT COUNT(*)::int AS n FROM bench_trial_artifacts WHERE data IS NOT NULL'),
  },
  {
    name: 'issue_screenshots', sha256: false,
    read: (tx) => tx.query(`SELECT id, content_type, data FROM issue_screenshots
      WHERE data IS NOT NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`),
    write: (tx, id, key) => tx.query('UPDATE issue_screenshots SET object_key = $2, data = NULL WHERE id = $1', [id, key]),
    remaining: (db) => db.query('SELECT COUNT(*)::int AS n FROM issue_screenshots WHERE data IS NOT NULL'),
  },
];

async function one(pool, store, table) {
  return media.inTransaction(pool, async (tx) => {
    const { rows: [row] } = await table.read(tx);
    if (!row) return null;
    const data = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
    if (table.sha256 && media.objectKey(data) !== media.PREFIX + row.sha256) {
      throw new Error(`Media backfill checksum mismatch in ${table.name} (${row.id})`);
    }
    const key = await media.put(tx, store, data, row.content_type || 'application/octet-stream');
    await table.write(tx, row.id, key);
    return data.length;
  });
}

async function run(pool, store, { limit = 20, maxBytes = 32 * 1024 * 1024, shouldStop = () => false } = {}) {
  if (!store) return { skipped: 'unconfigured', done: false };
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  let migrated = 0;
  let uploadedBytes = 0;
  // Take turns across the tables, so the busiest cannot starve the others.
  // Counts include locked rows: SKIP LOCKED never mistakes a row another
  // transaction holds for a finished backfill.
  let found = true;
  while (found && migrated < max && uploadedBytes < maxBytes && !shouldStop()) {
    found = false;
    for (const table of TABLES) {
      if (migrated >= max || uploadedBytes >= maxBytes || shouldStop()) break;
      // eslint-disable-next-line no-await-in-loop
      const bytes = await one(pool, store, table);
      if (bytes == null) continue;
      found = true;
      migrated += 1;
      uploadedBytes += bytes;
    }
  }
  const remaining = {};
  for (const table of TABLES) {
    // eslint-disable-next-line no-await-in-loop
    remaining[table.name] = (await table.remaining(pool)).rows[0].n;
  }
  return { migrated, uploadedBytes, remaining, done: Object.values(remaining).every((n) => n === 0) };
}

module.exports = { run, TABLES };
