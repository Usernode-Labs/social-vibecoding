// When one person's No starts a clock (governance-gate.ts applyAdminNo,
// applyApproverNo): the votes that count for it, and the newest of them.
//
// A change's votes are `pr_votes`, a group decision's `issue_votes`. Whose No
// counts is one question for both, so it is asked once here, of a vote row,
// and each kind says only where its votes are. The reads that decide
// (pr-gate.ts GATE_SQL, governance-proposal/facts.ts) and the reads that only
// show it (services/governance.js loneNoTimes) all take it from here, so a
// page never counts down to a time the machine does not act on.
//
// These are pasted into query text: `app` and `user` are the callers' own
// column references, never a value.

/**
 * Whether the voter is one of the project's admins (#5803). Not filtered by
 * the approver roster: an admin's No starts the clock on an invited project
 * even where the admin is not an approver.
 */
export const projectAdminSql = (app: string, user: string): string =>
  `EXISTS (SELECT 1 FROM app_admins ad WHERE ad.app_id = ${app} AND ad.user_id = ${user})`;

/**
 * Whether the voter is one of an invited project's approvers (#5947): a
 * member of the project's `app_approvers` roster (the roster of the app its
 * `approvers_from_app_id` names, when set) or, while that roster is empty, a
 * full admin: the same set electorate.ts getApproverSet counts. False on a
 * project whose votes all count (`approver_policy` 'anyone'); computeGate
 * also ignores it on a rules project.
 */
export const invitedApproverSql = (app: string, user: string): string => `EXISTS (
            SELECT 1 FROM apps ap
             WHERE ap.id = ${app} AND ap.approver_policy = 'invited'
               AND (EXISTS (SELECT 1 FROM app_approvers ar
                             WHERE ar.app_id = COALESCE(ap.approvers_from_app_id, ap.id) AND ar.user_id = ${user} AND ar.status = 'member')
                    OR (NOT EXISTS (SELECT 1 FROM app_approvers ar
                                     WHERE ar.app_id = COALESCE(ap.approvers_from_app_id, ap.id) AND ar.status = 'member')
                        AND EXISTS (SELECT 1 FROM users u
                                     WHERE u.id = ${user} AND u.is_admin = TRUE AND u.admin_readonly = FALSE))))`;

// The counted No votes on a change's current approval epoch, and on a group
// decision, whose votes have no epoch. `cs` and `i` are the chat_sessions and
// issues aliases in scope.
const changeNo = (cs: string, who: typeof projectAdminSql): string => `(SELECT MAX(pv.created_at) FROM pr_votes pv
          WHERE pv.session_id = ${cs}.id AND pv.vote = 'no'
            AND pv.approval_epoch = ${cs}.approval_epoch
            AND counts_toward_session_outcome(pv.user_id, pv.session_id)
            AND ${who(`${cs}.app_id`, 'pv.user_id')})`;
const decisionNo = (i: string, who: typeof projectAdminSql): string => `(SELECT MAX(iv.created_at) FROM issue_votes iv
          WHERE iv.issue_id = ${i}.id AND iv.vote = 'down'
            AND counts_toward_issue_outcome(iv.user_id, iv.issue_id)
            AND ${who(`${i}.app_id`, 'iv.user_id')})`;

/** When an admin of the project last cast a counted No on it, or NULL. */
export const adminNoAtSql = (cs: string): string => changeNo(cs, projectAdminSql);
export const decisionAdminNoAtSql = (i: string): string => decisionNo(i, projectAdminSql);

/** When an approver of an invited project last cast a counted No on it, or NULL. */
export const approverNoAtSql = (cs: string): string => changeNo(cs, invitedApproverSql);
export const decisionApproverNoAtSql = (i: string): string => decisionNo(i, invitedApproverSql);
