'use strict';

/**
 * Get started: Home's two groups of first steps, and how far the viewer has
 * got through each.
 *
 *   Explore & contribute   Try an app, Join a community, Vote on a change,
 *                          Suggest an improvement
 *   Build & collaborate    Start an app, Make your first improvement,
 *                          Invite someone to collaborate
 *
 * The groups are of equal standing: finishing either one is a whole start,
 * and nothing here says the other is owed. Home draws a card for each
 * (frontend/src/features/home/panels/get-started.tsx), a card opens its
 * group's checklist, and a finished start is said in one line that can be
 * closed.
 *
 * ── A step is done when the account has done it ────────────────────────
 *
 * Not when it was paid for. The season's First challenges tick from the
 * points ledger (services/topochain/challenge-onboarding.js), so a step
 * there waits for a scorer pass and needs a season to be running. These
 * read the platform's own records of the act, the ones the scorer's
 * measures read (services/topochain/challenge-scorer.js), with no window:
 * a step done a year ago is done.
 *
 *   try      spent TRY_APPS_MIN_SECONDS in an app somebody else made
 *   join     is in a community somebody else started, by choice (not the
 *            platform's own, where every account is put)
 *   vote     voted on a change or a request that is not their own
 *   suggest  sent feedback, filed a request or put a change to a vote, on
 *            a project somebody else started or on Homeroom itself
 *   start    made a project, whoever it is for
 *   improve  a change went live on a project they made, after its first
 *            version (which goes live for every maker, so it is not theirs
 *            to count)
 *   invite   made an invite to one of their projects: a link, a person by
 *            name, or an address
 *
 * Each is read as WHEN it was first done, because two rules below need the
 * time and a yes or no would not give it.
 *
 * ── When the section shows ─────────────────────────────────────────────
 *
 *   * Closed (the ✕, kept as `get_started_closed` in
 *     users.getting_started_seen beside the first run's other marks, so an
 *     admin's "Reset first run" clears it) it stays closed, until the
 *     viewer does a step they had not done when they closed it. Somebody
 *     who goes on to the second group sees it tick.
 *   * A finished start (either group done with the other untouched, or
 *     both done) is the one line, and the line leaves by itself a week
 *     after the last step was done. So a member who finished long before
 *     this section existed is never shown it.
 *
 * A private member (middleware/auth.js isPrivateMember) gets no section:
 * routes/home-panels.js leaves every panel but Discover out of their Home,
 * and they can neither make a project nor vote in a public one.
 */

const { TRY_APPS_MIN_SECONDS } = require('./topochain/challenge-rules');

// The steps, in the order each group lists them. The names, descriptions
// and buttons are the client's (frontend/locales/en/home.json).
const GROUPS = Object.freeze({
  explore: Object.freeze(['try', 'join', 'vote', 'suggest']),
  build: Object.freeze(['start', 'improve', 'invite']),
});
const STEP_IDS = Object.freeze([...GROUPS.explore, ...GROUPS.build]);

// How long a finished start's line stays before it leaves by itself.
const DONE_LINE_MS = 7 * 24 * 60 * 60 * 1000;

// The key in users.getting_started_seen that holds when the ✕ was pressed.
const CLOSED_KEY = 'get_started_closed';

// A project that exists: not one still being made, one that failed, or one
// that was deleted. The scorer's own filter (COMMUNITY_JOINED_SQL).
//
// When each step was first done, one column a step (`<step>_at`), NULL where
// it has not been. $1 is the viewer, $2 the seconds an app has to be used for.
//
// `try` is dated by the day: app_activity keeps a day's seconds, not a
// time. `vote` leaves out what the scorer's VOTE_CAST leaves out: the
// build of a request they made themselves, which the Homeroom bot authors,
// and anything in a project only they are in.
const STEPS_SQL = `
  SELECT
    (SELECT MIN(used.first_day)::timestamptz
       FROM (SELECT MIN(aa.date) AS first_day
               FROM app_activity aa
               JOIN apps a ON a.id = aa.app_id
              WHERE aa.user_id = $1
                AND a.self_hosted = FALSE
                AND a.created_by IS DISTINCT FROM aa.user_id
              GROUP BY aa.app_id
             HAVING SUM(aa.seconds_spent) >= $2) used) AS try_at,
    (SELECT MIN(m.joined_at)
       FROM community_members m
       JOIN apps a ON a.community_id = m.community_id
      WHERE m.user_id = $1
        AND m.source <> 'auto'
        AND a.self_hosted = FALSE
        AND a.created_by IS DISTINCT FROM m.user_id
        AND a.status NOT IN ('creating', 'failed', 'deleted')) AS join_at,
    (SELECT MIN(v.created_at)
       FROM (
         SELECT pv.created_at, cs.app_id
           FROM pr_votes pv
           JOIN chat_sessions cs ON cs.id = pv.session_id
          WHERE pv.user_id = $1
            AND cs.user_id IS DISTINCT FROM pv.user_id
            AND NOT EXISTS (SELECT 1 FROM homeroom_bot_requesters r
                             WHERE r.app_id = cs.app_id
                               AND r.issue_number = cs.created_from_issue_number
                               AND r.user_id = pv.user_id)
         UNION ALL
         SELECT iv.created_at, i.app_id
           FROM issue_votes iv
           JOIN issues i ON i.id = iv.issue_id
          WHERE iv.user_id = $1
            AND i.created_by IS DISTINCT FROM iv.user_id
       ) v
       JOIN apps a ON a.id = v.app_id
      WHERE a.view_visibility = 'public'
         OR (SELECT COUNT(*) FROM community_members o WHERE o.community_id = a.community_id) > 1
         OR EXISTS (SELECT 1 FROM app_collaborators ic
                     WHERE ic.app_id = a.id AND ic.status = 'invited')) AS vote_at,
    (SELECT MIN(s.at)
       FROM (
         SELECT fr.created_at AS at
           FROM feedback_reports fr
           LEFT JOIN apps a ON a.id = fr.app_id
          WHERE fr.user_id = $1
            AND (fr.app_id IS NULL OR a.created_by IS DISTINCT FROM fr.user_id)
         UNION ALL
         SELECT rq.created_at
           FROM requests rq
           JOIN apps a ON a.id = rq.app_id
          WHERE rq.created_by = $1
            AND a.created_by IS DISTINCT FROM rq.created_by
         UNION ALL
         SELECT cs.promoted_at
           FROM chat_sessions cs
           JOIN apps a ON a.id = cs.app_id
          WHERE cs.user_id = $1
            AND cs.promoted_at IS NOT NULL
            AND a.created_by IS DISTINCT FROM cs.user_id
       ) s) AS suggest_at,
    (SELECT MIN(a.created_at)
       FROM apps a
      WHERE a.created_by = $1
        AND a.self_hosted = FALSE
        AND a.status NOT IN ('creating', 'failed', 'deleted')) AS start_at,
    (SELECT MIN(cs.merged_at)
       FROM chat_sessions cs
       JOIN apps a ON a.id = cs.app_id
      WHERE a.created_by = $1
        AND a.self_hosted = FALSE
        AND cs.merged_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM homeroom_bot_first_versions f
                         WHERE f.app_id = a.id
                           AND f.issue_number IS NOT NULL
                           AND f.issue_number = cs.created_from_issue_number)) AS improve_at,
    (SELECT MIN(i.at)
       FROM (
         SELECT ci.created_at AS at
           FROM community_invites ci
           JOIN apps a ON a.id = ci.app_id
          WHERE ci.created_by = $1 AND a.created_by = ci.created_by
         UNION ALL
         SELECT c.created_at
           FROM app_collaborators c
           JOIN apps a ON a.id = c.app_id
          WHERE c.invited_by = $1 AND a.created_by = c.invited_by AND c.user_id <> c.invited_by
         UNION ALL
         SELECT e.created_at
           FROM app_email_invites e
           JOIN apps a ON a.id = e.app_id
          WHERE e.invited_by = $1 AND a.created_by = e.invited_by
       ) i) AS invite_at,
    (SELECT CASE WHEN (u.getting_started_seen->>'${CLOSED_KEY}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]'
                 THEN (u.getting_started_seen->>'${CLOSED_KEY}')::timestamptz END
       FROM users u WHERE u.id = $1) AS closed_at
`;

// The project the Build steps point at: the one they made most recently.
// The Workshop it opens and the hub its Invite is on are that project's.
const OWN_PROJECT_SQL = `
  SELECT a.slug, a.name
    FROM apps a
   WHERE a.created_by = $1
     AND a.self_hosted = FALSE
     AND a.status NOT IN ('creating', 'failed', 'deleted')
   ORDER BY a.created_at DESC, a.id DESC
   LIMIT 1
`;

function msOf(value) {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether the section shows, from when each step was first done and when it
 * was closed. Pure.
 *
 * `steps` maps a step id to when it was first done (a Date, an ISO string,
 * or null); `closedAt` is when the ✕ was pressed, or null.
 */
function decide({ steps, closedAt, now = Date.now() }) {
  const at = {};
  for (const id of STEP_IDS) at[id] = msOf(steps && steps[id]);
  const done = STEP_IDS.filter((id) => at[id] != null);
  const last = done.reduce((latest, id) => Math.max(latest, at[id]), 0);
  const whole = (group) => GROUPS[group].every((id) => at[id] != null);
  const none = (group) => GROUPS[group].every((id) => at[id] == null);
  // A finished start: both groups, or one with the other never touched.
  const finished = (whole('explore') && whole('build'))
    || (whole('explore') && none('build'))
    || (whole('build') && none('explore'));
  const closed = msOf(closedAt);
  let hidden = false;
  // Closed, and nothing done since.
  if (closed != null && last <= closed) hidden = true;
  // The line has had its week.
  if (finished && now - last > DONE_LINE_MS) hidden = true;
  return { done, hidden, finished };
}

/**
 * The panel Home's Get started section is drawn from (routes/home-panels.js
 * PANEL_REGISTRY): `{ done: [step id], hidden, app }`. `app` is the viewer's
 * own project for the Build steps' buttons, or null when they have none.
 */
async function buildPanel(pool, user, opts = {}) {
  const userId = user && user.id;
  const { rows } = await pool.query(STEPS_SQL, [userId, TRY_APPS_MIN_SECONDS]);
  const row = rows[0] || {};
  const steps = {};
  for (const id of STEP_IDS) steps[id] = row[`${id}_at`];
  const { done, hidden } = decide({ steps, closedAt: row.closed_at, now: opts.now });
  let app = null;
  if (!hidden && done.includes('start')) {
    const own = await pool.query(OWN_PROJECT_SQL, [userId]);
    if (own.rows[0]) app = { slug: own.rows[0].slug, name: own.rows[0].name };
  }
  return { done, hidden, app };
}

/**
 * The ✕. Kept once: a second press, or one from a second device, leaves the
 * first time where it is unless a step was done since and the section came
 * back, in which case it is the new close. Answers `{ ok: true }`.
 */
async function close(pool, userId) {
  await pool.query(
    `UPDATE users
        SET getting_started_seen = COALESCE(getting_started_seen, '{}'::jsonb)
                                   || jsonb_build_object('${CLOSED_KEY}', NOW())
      WHERE id = $1`,
    [userId]
  );
  return { ok: true };
}

// The staging demo (?demo=1&started=…): every state the section has, for
// the declared checks and the before & after shots, whoever is signed in.
// Read-only and written nowhere, as the Challenges demo beside it is
// (routes/home-panels.js demoChallengesPanel). Absent or unknown: part-way
// through both groups, which is the state that draws the most.
const DEMO_APP = Object.freeze({ slug: 'demo-trail-log', name: 'Trail log (demo)' });
const DEMO_STATES = Object.freeze({
  new: [],
  explore: [...GROUPS.explore],
  build: [...GROUPS.build],
  // One group finished, the other under way: the cards, with the ✕.
  onward: [...GROUPS.explore, 'start', 'improve'],
  both: [...STEP_IDS],
});

function demoPanel(opts) {
  const variant = opts && opts.started;
  if (variant === 'closed') return { done: [...STEP_IDS], hidden: true, app: null, demo: true };
  const done = Object.hasOwn(DEMO_STATES, variant) ? [...DEMO_STATES[variant]] : ['try', 'join', 'start'];
  return { done, hidden: false, app: done.includes('start') ? { ...DEMO_APP } : null, demo: true };
}

module.exports = {
  GROUPS,
  STEP_IDS,
  DONE_LINE_MS,
  CLOSED_KEY,
  STEPS_SQL,
  OWN_PROJECT_SQL,
  decide,
  buildPanel,
  close,
  demoPanel,
};
