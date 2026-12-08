'use strict';

// The crash suite in parts (tests/bot-build-crash-postgres.test.js and its
// -partN siblings). Whole, it was the unit suite's longest file: 120 s of
// kill points by its budget, ~150 s with setup, on 5.5 cores, so on the
// platform it held one shard to itself and that shard set the suite's wall
// clock (scripts/test-shard-plan.js). And it ran out of budget before it
// reached every kill point (212 of 381 alone on a 12-core laptop, 80 of 381
// beside the rest of the suite).
//
// A part is a set of scenarios: its file runs those scenarios'
// uninterrupted builds and every kill point derived from them, and nothing
// else. The split is by scenario, not by kill point, on purpose: the kill
// points are derived from the uninterrupted build's recorded saves, and on
// a loaded machine two processes recorded different saves for the same
// scenario (296 to 352 points where 381 is usual), so dealing points out
// by name across processes could drop or repeat some. By scenario, each
// point is derived and run in one process, as in the whole suite.
//
// Which part a process runs: the file it was started as,
// `bot-build-crash-postgres-partK.test.js` being part K whatever the
// environment says, so a BOT_BUILD_CRASH_PART left in the environment cannot
// make every part file run the same scenarios. The suite's own file is
// part 1, unless BOT_BUILD_CRASH_PART names another part (1..PARTS), or
// `all` for every scenario in one process (the suite as it was), for a run
// of that file alone.

const path = require('node:path');

// About 150, 140 and 95 kill points (8 Dec 2026).
const PART_SCENARIOS = [['trial'], ['review'], ['later', 'kept']];
const PARTS = PART_SCENARIOS.length;
const BASE = 'bot-build-crash-postgres';

/** `{ k, n, scenarios }` for this process, or null for every scenario. */
function currentPart(env = process.env, mainFile = require.main && require.main.filename) {
  const part = (k) => ({ k, n: PARTS, scenarios: PART_SCENARIOS[k - 1] });
  const name = mainFile ? path.basename(mainFile) : '';
  const own = new RegExp(`^${BASE}-part(\\d+)\\.test\\.js$`).exec(name);
  if (own) {
    const k = Number(own[1]);
    if (k < 2 || k > PARTS) throw new Error(`${name} names no part of the crash suite (1..${PARTS})`);
    return part(k);
  }
  const raw = env.BOT_BUILD_CRASH_PART;
  if (raw === 'all') return null;
  if (raw) {
    const k = Number(raw);
    if (!Number.isInteger(k) || k < 1 || k > PARTS) throw new Error(`BOT_BUILD_CRASH_PART must be 1..${PARTS} or all, not ${JSON.stringify(raw)}`);
    return part(k);
  }
  return part(1);
}

/** The part files, as `tests/<name>`: what must exist for every scenario to run. */
function partFiles(n = PARTS) {
  return Array.from({ length: n }, (_, i) => `tests/${i === 0 ? BASE : `${BASE}-part${i + 1}`}.test.js`);
}

module.exports = { PARTS, PART_SCENARIOS, currentPart, partFiles };
