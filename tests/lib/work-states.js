'use strict';

// 11 Nov 2026 (docs/plans/bot-one-model.md, step 3): whether a change is
// open for votes, and where a request stands, is its stored work state
// (src/services/work-state.js), derived again from what the triggers mark
// (work_state_dirty). The work-state-drain clock does that within seconds;
// a test that writes a request's or a change's facts and then reads a list
// that reads the rows (Needs you, the vote digest, a request's standing)
// drains the marks first, as that clock would have.
async function settleWorkStates(pool) {
  const ws = require('../../src/services/work-state');
  const deadline = Date.now() + 15000;
  for (;;) {
    const { taken } = await ws.drainDirty(pool);
    if (!taken) return;
    // An item another writer's transaction holds is skipped and marked
    // again (B3): give that transaction time to commit before the next pass,
    // rather than draining every pass while it still holds the lock.
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

module.exports = { settleWorkStates };
