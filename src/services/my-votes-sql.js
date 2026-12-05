'use strict';

// ── The four vote-cast arms, in one place ───────────────────────────────
//
// GET /api/me/history?type=votes (src/routes/kudos.js) lists every vote the
// viewer has CAST. The profile's "Your impact" read (src/routes/profile.js)
// counts the same votes per week and, unbounded, for its lifetime total.
// Those are two different statements about one rule, so the rule lives here
// and both splice these arms in.
//
// A cast is read from the append-only `events` log: pr_vote_cast carries
// session_id and metadata.vote, issue_vote_cast carries metadata.issueId and
// vote (see the block in routes/kudos.js). The vote tables are a current-
// state ledger — a flip overwrites, a retraction deletes — so they fill in
// only a standing vote that has no cast event of its own: recorded before
// the log began, or whose event write failed. A same-side event within a
// minute of the standing row is that cast, already listed above. Backfilled
// pr_vote_cast rows carry no metadata.vote and are not read; pr_vote_retracted
// is not read either, so taking a vote back still counts as a cast.
//
// `cut(col)` returns the optional keyset clause for that arm's own timestamp
// column (for example `AND e.created_at < $2`), or '' to read every cast.
// The viewer id is always $1 in both callers.
function voteCastArms(cut = () => '') {
  // The target's standing NOW, whichever cast the row is.
  // Merged but not live yet (chat_sessions.live_at): going live.
  const changeStatus = `
                 CASE
                   WHEN cs.merged_at IS NOT NULL
                     THEN CASE WHEN cs.live_at IS NULL THEN 'going_live' ELSE 'merged' END
                   WHEN cs.status = 'merged' AND cs.live_at IS NULL THEN 'going_live'
                   ELSE cs.status
                 END AS status,
                 cs.merged_at,
                 cs.id AS session_id, cs.pr_number, cs.pr_title,
                 au.username AS author_username,
                 a.slug AS app_slug, a.name AS app_name,
                 NULL::int AS issue_number, NULL AS issue_title, NULL AS issue_kind, NULL::int AS issue_id,
                 NULL AS awarded_username, NULL::timestamptz AS awarded_at,`;
  const decisionStatus = `
                 i.status AS status,
                 NULL::timestamptz AS merged_at,
                 NULL::int AS session_id, NULL::int AS pr_number, NULL AS pr_title,
                 NULL AS author_username,
                 a.slug AS app_slug, a.name AS app_name,
                 i.github_issue_number AS issue_number, i.title AS issue_title, i.kind AS issue_kind, i.id AS issue_id,
                 NULL AS awarded_username, NULL::timestamptz AS awarded_at,`;
  return [
    // Every vote cast on a change: one event per cast (routes/votes.js,
    // demo-mode.js), the side in metadata.vote. The backfill's rows have no
    // vote and are left to the standing arm below.
    `
          SELECT 'pr_vote' AS type, e.created_at, e.metadata->>'vote' AS vote,${changeStatus}
                 'e:' || e.id AS row_key
            FROM events e
            JOIN chat_sessions cs ON cs.id = e.session_id
            JOIN apps a ON a.id = cs.app_id
            LEFT JOIN users au ON au.id = cs.user_id
           WHERE e.user_id = $1
             AND e.event_type = 'pr_vote_cast'
             AND e.metadata->>'vote' IN ('yes', 'no') ${cut('e.created_at')}`,
    // Every vote cast on a request or a group decision (routes/issues.js,
    // the governance machine): up/down is the request vocabulary. The CASE
    // keeps the cast behind the shape test, whatever order the planner
    // evaluates them in.
    `
          SELECT 'proposal_vote' AS type, e.created_at, e.metadata->>'vote' AS vote,${decisionStatus}
                 'e:' || e.id AS row_key
            FROM events e
            JOIN issues i ON i.id = CASE WHEN e.metadata->>'issueId' ~ '^[0-9]{1,9}$'
                                         THEN (e.metadata->>'issueId')::int END
            JOIN apps a ON a.id = i.app_id
           WHERE e.user_id = $1
             AND e.event_type = 'issue_vote_cast'
             AND e.metadata->>'vote' IN ('up', 'down') ${cut('e.created_at')}`,
    // A standing vote with no cast event of its own: one recorded before the
    // log began, or whose event write failed. A same-side event within a
    // minute of it is that cast, already listed above.
    `
          SELECT 'pr_vote' AS type, pv.created_at, pv.vote,${changeStatus}
                 'pv:' || pv.id AS row_key
            FROM pr_votes pv
            JOIN chat_sessions cs ON cs.id = pv.session_id
            JOIN apps a ON a.id = cs.app_id
            LEFT JOIN users au ON au.id = cs.user_id
           WHERE pv.user_id = $1 ${cut('pv.created_at')}
             AND NOT EXISTS (
               SELECT 1 FROM events e
                WHERE e.user_id = $1
                  AND e.session_id = pv.session_id
                  AND e.event_type = 'pr_vote_cast'
                  AND e.metadata->>'vote' = pv.vote
                  AND e.created_at BETWEEN pv.created_at - INTERVAL '1 minute'
                                       AND pv.created_at + INTERVAL '1 minute')`,
    `
          SELECT 'proposal_vote' AS type, iv.created_at, iv.vote,${decisionStatus}
                 'iv:' || iv.id AS row_key
            FROM issue_votes iv
            JOIN issues i ON i.id = iv.issue_id
            JOIN apps a ON a.id = i.app_id
           WHERE iv.user_id = $1 ${cut('iv.created_at')}
             AND NOT EXISTS (
               SELECT 1 FROM events e
                WHERE e.user_id = $1
                  AND e.event_type = 'issue_vote_cast'
                  AND e.metadata->>'issueId' = iv.issue_id::text
                  AND e.metadata->>'vote' = iv.vote
                  AND e.created_at BETWEEN iv.created_at - INTERVAL '1 minute'
                                       AND iv.created_at + INTERVAL '1 minute')`,
  ];
}

module.exports = { voteCastArms };
