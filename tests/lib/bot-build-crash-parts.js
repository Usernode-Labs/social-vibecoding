'use strict';

// The crash suite in parts (tests/bot-build-crash-postgres.test.js and its
// -partN siblings). Whole, it was the unit suite's longest file: 120 s of
// kill points by its budget, ~150 s with setup, on 5.5 cores, so on the
// platform it held one shard to itself and that shard set the suite's wall
// clock (scripts/test-shard-plan.js). And it still ran out of budget before
// it reached every kill point (212 of 381 alone on a 12-core laptop, 80 of
// 381 beside the rest of the suite). In PARTS files, each with the same
// setup and uninterrupted runs, and the kill points dealt out by a hash of
// their name, the files are planned onto different shards like any others,
// and each part has a quarter of the points to get through in its budget.
//
// Which part a process runs: BOT_BUILD_CRASH_PART=k/n, or `all` for every
// point in one process (the suite as it was); otherwise the file it was
// started as, `bot-build-crash-postgres.test.js` being part 1 and
// `bot-build-crash-postgres-partK.test.js` part K.

const crypto = require('node:crypto');
const path = require('node:path');

const PARTS = 4;
const BASE = 'bot-build-crash-postgres';

/** `{ k, n }` for this process, or null for every point. */
function currentPart(env = process.env, mainFile = require.main && require.main.filename) {
  const raw = env.BOT_BUILD_CRASH_PART;
  if (raw === 'all') return null;
  if (raw) {
    const m = /^(\d+)\/(\d+)$/.exec(String(raw).trim());
    if (!m || +m[1] < 1 || +m[1] > +m[2]) throw new Error(`BOT_BUILD_CRASH_PART must be k/n or all, not ${JSON.stringify(raw)}`);
    return { k: +m[1], n: +m[2] };
  }
  const name = mainFile ? path.basename(mainFile) : '';
  const m = new RegExp(`^${BASE}-part(\\d+)\\.test\\.js$`).exec(name);
  if (m) return { k: +m[1], n: PARTS };
  return { k: 1, n: PARTS };
}

/** The part (1..n) a kill point belongs to, by its name. */
function partOf(name, n) {
  return (crypto.createHash('sha1').update(String(name)).digest().readUInt32BE(0) % n) + 1;
}

/** The part files, as `tests/<name>`: what must exist for every point to run. */
function partFiles(n = PARTS) {
  return Array.from({ length: n }, (_, i) => `tests/${i === 0 ? BASE : `${BASE}-part${i + 1}`}.test.js`);
}

module.exports = { PARTS, currentPart, partOf, partFiles };
