'use strict';

// Point challenges are paused, server side.
//
// The client's switch is frontend/src/features/leaderboard/challenges-paused.ts.
// This is its twin for the server, and the two move together. While both are
// true:
//
//   * nothing is credited by itself. The scheduled scorer does not run and
//     no challenge is scored on the spot when somebody joins, votes, sends
//     feedback or uses an app: config.js reads the scorer's interval as 0,
//     which is the scorer's own "off" (services/topochain/challenge-scorer.js
//     intervalMinutes). So the weekly challenges stop paying, and so does
//     every other one. An admin's "Run now" still works, as it does whenever
//     the schedule is off.
//   * Home has no Challenges block: /api/home-panels leaves the panel out
//     (routes/home-panels.js) and Home does not draw its section.
//   * the Challenges tab says point challenges are paused, in place of the
//     cards (frontend/src/features/leaderboard/challenges-pane.tsx).
//
// Nothing is deleted. The seasons, events, challenges, rules and every point
// already earned stay as they are, History and Standings still read them, and
// so does the profile, so setting both switches back to false brings the
// programme back as it was.
//
// One constant, read two ways:
//   * CHALLENGES_PAUSED, for code that only needs to know.
//   * challengesPaused(config), for a route factory: a test that exercises
//     the dormant feature passes `{ challengesPaused: false }`.
const { CHALLENGES_PAUSED } = require('../workflow/rules/challenges-paused.ts');

function challengesPaused(config) {
  if (config && typeof config.challengesPaused === 'boolean') return config.challengesPaused;
  return CHALLENGES_PAUSED;
}

module.exports = { CHALLENGES_PAUSED, challengesPaused };
