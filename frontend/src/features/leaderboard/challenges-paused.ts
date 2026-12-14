// Point challenges are paused.
//
// While this is true Home has no Challenges block, and the Challenges tab
// says "Point challenges are paused for now" where its cards were. Nothing is
// deleted: every point already earned is kept, the tab's History and the
// Standings still show them, and so does the profile, so flipping this back
// to false brings the cards back as they were. The server has a twin,
// src/workflow/rules/challenges-paused.ts (read through
// src/services/challenges-paused.js): nothing is credited by itself there,
// and /api/home-panels carries no challenges panel. Flip both together.
//
// It lives in its own module, as ./kudos-parked.ts does, so a surface that
// only needs to know (Home) does not pull the Challenges tab into its chunk.
export const CHALLENGES_PAUSED = true;
