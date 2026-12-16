// Point challenges are paused: the server's switch, the twin of the client's
// frontend/src/features/leaderboard/challenges-paused.ts. It lives here,
// beside the rules the workflow machines read, as the kudos switch does
// (./kudos-parked.ts); src/services/challenges-paused.js re-exports it with
// the helper the routes use.
export const CHALLENGES_PAUSED = true;
