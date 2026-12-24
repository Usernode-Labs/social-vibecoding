'use strict';

// The drip's emails (services/mail/actions.js `drip`), as they get their
// sending. The first is the welcome: Evan's note an hour after a new account
// first signs in.
//
// ON AND OFF. An email of the drip goes only while its template is LIVE.
// Each is seeded as a draft (db/email-template-seeds.js), and an admin putting
// it live in Admin > Email templates is what switches it on; deleting the
// live version switches it off again. Nothing else turns it on, so a deploy
// alone sends nothing. The store lets a drip email go live only once its
// sending is built (actions.js `drip.sending`, isUnsent).
//
// THE WELCOME. To every account whose first sign-in (account_first_sign_ins,
// written by a trigger on `sessions`: every way in makes one) was at least
// WELCOME_AFTER (1 hour) ago and at most WELCOME_WITHIN (48 hours) ago. The
// upper bound is what keeps switching it on, or turning it back on after a
// pause, from welcoming people who joined long before: they get nothing.
// Accounts that existed when the table was made were written in as signed in
// before then (migrations/drip-welcome-send.sql).
//
// Never to: an account with no email, or one not confirmed; one that turned
// Homeroom's emails off (users.activity_email, the unsubscribe link every one
// of these carries: services/activity-mail.js, routes/activity-mail.js); a
// synthetic account (the bot, fixtures); an address on the bounce and
// complaint list (mail_suppressions). Never twice: drip_mail_sends holds one
// row a person an email.
//
// HOW. The drip-mail clock (src/workflow/clock/services.ts) lists who is owed
// one now (owedTargets), at most PER_RUN a run, each a target of its own; its
// item (sendItem) claims the email and sends it. The claim is an INSERT into
// drip_mail_sends guarded by every rule above in the same statement, so two
// processes can never both send one. A send the mailer refused before any
// provider had it (the hourly budget, no transport, no template) gives the
// claim back, so it is owed again; one that reached a provider keeps it,
// whatever the provider said.
//
// Evan's emails come from his address (config.mailEvanFrom), and replies go
// to him (config.mailEvanReplyTo): the email says he reads them.
//
// THE CHANGE EMAILS. Three about a person's change (a chat_sessions row with a
// pull request, credited to them by change-person.js: the bot's builds are
// their requester's), each once a person, each about one change, which
// drip_mail_sends keeps (session_id):
//   - drip_change_vote: their FIRST change is waiting on votes, a day after
//     they suggested it and not past a week, at 11 AM their time.
//   - drip_change_failed: the vote on their FIRST change closed without it
//     passing under the group's rules (close_reason 'auto-rejected'; a lone
//     No, 'admin-no' or 'approver-no', does not count), within the last 3
//     days, sent the morning after at 11 AM their time, and not if they have
//     suggested another change since.
//   - drip_change_live: a change of theirs went live (live_at) within the
//     last 3 days and more than 3 days after they signed up, unless one of
//     theirs went live in their first 3 days. A project's first version
//     (homeroom_bot_requesters.first_version) has its own email and is not
//     this.
// The windows that end ("not past a week", "within 3 days") are what keep
// switching one on from mailing people about changes long gone.
//
// THE PROJECT EMAILS. Four about a person's first projects, at 11 AM their
// time:
//   - drip_no_project: 1 to 3 days after the first sign-in, they have made
//     no project and joined none as a member (a pin, or the platform's own
//     community everyone is in, does not count).
//   - drip_suggest_change: 1 to 3 days after joining somebody else's
//     project, they have never suggested a change, voted or filed a request.
//     About the one of those they joined that deployed last.
//   - drip_alone: 3 to 5 days after making a project, nobody else has
//     joined it. About the newest such project.
//   - drip_invite_waiting: 4 to 6 days after their latest invite to a
//     project (a link, counted from when it was shared, else made: the
//     first-session screen shares without saying so; or an email invite),
//     nobody has joined through any invite of theirs to it. Once a project
//     (drip_mail_sends.scope is its id), about the one they invited to last.
// Homeroom's own project (self_hosted) and a project that is not running are
// never one of these.
//
// THE QUIET EMAILS. Two after a person stops visiting (their last visit is
// the newest use of any of their sessions), once each quiet spell
// (drip_mail_sends.scope is the day it began), at 11 AM their time:
//   - drip_missed: 7 to 9 days since. About their own project somebody else
//     joined (the newest), else the one they spent most time in over the 30
//     days before; with how many changes went live there in the last 7 days
//     and how many wait on votes. Not when both are 0.
//   - drip_honest_question: 21 to 23 days since, from Evan.
//
// THE MONTHLY NOTE. drip_monthly, Evan's, written by hand: each live version
// goes once to everyone who has signed in, for 14 days after it went live,
// never twice to one person in 25 days, and never while the template still
// has a part to write in {curly braces} (UNWRITTEN_RE), as its seed does. Not
// a nudge and not held to 11 AM.
//
// They are NUDGES: at most one a day and three a week a person, counted over
// all of them (the welcome and the monthly note are not nudges). Their time is the person's own
// (users.timezone, an IANA name; none or one PostgreSQL does not know is UTC).

const log = require('./logger');
const { PRODUCTION_ORIGIN } = require('./cli-auth-constants');
const activityMail = require('./activity-mail');
const { CHANGE_PERSON_SQL } = require('./change-person');
const { changeLink, appWebPath } = require('./change-destination');

const WELCOME = 'drip_welcome';
const CHANGE_VOTE = 'drip_change_vote';
const CHANGE_FAILED = 'drip_change_failed';
const CHANGE_LIVE = 'drip_change_live';
const NO_PROJECT = 'drip_no_project';
const SUGGEST_CHANGE = 'drip_suggest_change';
const ALONE = 'drip_alone';
const INVITE_WAITING = 'drip_invite_waiting';
const MISSED = 'drip_missed';
const HONEST_QUESTION = 'drip_honest_question';
const MONTHLY = 'drip_monthly';
const KINDS = Object.freeze([WELCOME, NO_PROJECT, SUGGEST_CHANGE, ALONE, INVITE_WAITING, CHANGE_VOTE, CHANGE_FAILED, CHANGE_LIVE,
  MISSED, HONEST_QUESTION, MONTHLY]);
// The ones about a project (`appId` in their targets).
const PROJECT_KINDS = Object.freeze([SUGGEST_CHANGE, ALONE, INVITE_WAITING, MISSED]);
// The ones about no project and no change, claimed like the project emails
// with no project (`appId` null).
const NO_APP_KINDS = Object.freeze([NO_PROJECT, HONEST_QUESTION, MONTHLY]);
// The ones counted by the nudge limits (actions.js `drip.nudge`).
const NUDGES = Object.freeze([NO_PROJECT, SUGGEST_CHANGE, ALONE, INVITE_WAITING, CHANGE_VOTE, CHANGE_FAILED, CHANGE_LIVE,
  MISSED, HONEST_QUESTION]);
const NUDGES_A_DAY = 1;
const NUDGES_A_WEEK = 3;
// The hour, in the person's own time, a timed nudge goes out.
const SEND_HOUR = 11;

// The clock's pace: at most PER_RUN a run, a run every EVERY_MS. Six runs an
// hour stay under the drip's own hourly mail budget (mail/rate-limit.js
// DRIP_MAX_PER_HOUR), so the clock never spends what it would give back.
const MIN_MS = 60 * 1000;
const EVERY_MS = 10 * MIN_MS;
const PER_RUN = 15;

// When the welcome is due, and when it is too late to say. Written into the
// SQL below as intervals; tests pin that they agree.
const WELCOME_AFTER_HOURS = 1;
const WELCOME_WITHIN_HOURS = 48;

const DEFAULT_EVAN_REPLY_TO = 'evan@onhomeroom.com';
const DEFAULT_EVAN_FROM = 'Evan from Homeroom <evan@onhomeroom.com>';

// What the mailer recorded when nothing reached a provider. A throttled send
// counts only when it was the hourly budget that refused it: the
// per-recipient rule refuses one only after a welcome already went to the
// address, and giving that claim back would send it twice.
const NOT_SENT = new Set(['suppressed_rate_limit', 'no_transport', 'no_template']);
function notSent(delivery) {
  if (!delivery || !NOT_SENT.has(delivery.status)) return false;
  return delivery.status !== 'suppressed_rate_limit' || /^global cap\b/.test(String(delivery.error || ''));
}

// ── The rules, in SQL ──────────────────────────────────────────────────

// Whether an email of the drip is switched on: its template is live.
const LIVE_SQL = `SELECT EXISTS (
    SELECT 1 FROM email_templates
     WHERE action = $1 AND status = 'live' AND deleted_at IS NULL) AS live`;

// An account the drip may write to at all.
const REACHABLE_SQL = `u.email IS NOT NULL
   AND u.email_confirmed IS TRUE
   AND u.activity_email IS NOT FALSE
   AND u.is_synthetic IS NOT TRUE
   AND u.test_account_created_at IS NULL
   AND u.anonymised_at IS NULL
   AND u.participation_restricted_at IS NULL
   AND u.invalid_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM mail_suppressions ms WHERE ms.recipient = lower(u.email))`;

// The welcome is due: an hour after the first sign-in, and not past 48.
const WELCOME_DUE_SQL = `f.signed_in_at <= NOW() - INTERVAL '1 hour'
   AND f.signed_in_at > NOW() - INTERVAL '48 hours'`;

// Not had it yet.
const WELCOME_UNSENT_SQL = `NOT EXISTS (SELECT 1 FROM drip_mail_sends d
     WHERE d.user_id = f.user_id AND d.kind = 'drip_welcome')`;

// The accounts owed the welcome now, oldest first sign-in first.
const OWED_WELCOME_SQL = `SELECT f.user_id
    FROM account_first_sign_ins f
    JOIN users u ON u.id = f.user_id
   WHERE ${WELCOME_DUE_SQL}
     AND ${WELCOME_UNSENT_SQL}
     AND ${REACHABLE_SQL}
   ORDER BY f.signed_in_at, f.user_id
   LIMIT $1`;

// The claim: the welcome's row, written only if every rule still holds. What
// the send needs comes back with it. The claim's time travels as text, which
// keeps its microseconds (a Date would not), so giving it back removes only
// the row this claim wrote.
const CLAIM_WELCOME_SQL = `WITH claimed AS (
  INSERT INTO drip_mail_sends (user_id, kind)
  SELECT f.user_id, 'drip_welcome'
    FROM account_first_sign_ins f
    JOIN users u ON u.id = f.user_id
   WHERE f.user_id = $1
     AND ${WELCOME_DUE_SQL}
     AND ${REACHABLE_SQL}
  ON CONFLICT (user_id, kind, scope) DO NOTHING
  RETURNING user_id, sent_at
)
SELECT c.user_id, c.sent_at::text AS claimed_at, u.email, u.locale, u.display_name
  FROM claimed c
  JOIN users u ON u.id = c.user_id`;

// ── The change emails, in SQL ──────────────────────────────────────────

// A change of somebody's own, as Journey counts one (services/journey.js
// OWN_CHANGE): a pull request, not upkeep, not a copy, not a rename.
const ownChange = (a) => `${a}.pr_number IS NOT NULL
     AND ${a}.source IS DISTINCT FROM 'maintenance'
     AND ${a}.cloned_from_session_id IS NULL
     AND COALESCE(${a}.branch_name, '') NOT LIKE 'rename/%'`;

// The changes in a window, each with the person it is credited to (`c`).
const candidates = (window) => `(SELECT cs.id, cs.app_id, cs.status, cs.created_at, cs.archived_at,
            cs.live_at, cs.created_from_issue_number, ${CHANGE_PERSON_SQL} AS person
       FROM chat_sessions cs
      WHERE ${ownChange('cs')}
        AND ${window}) c`;

// Another change of the same person's, `which` saying which ones.
const otherOfTheirs = (which) => `EXISTS (SELECT 1 FROM chat_sessions cs
      WHERE ${ownChange('cs')}
        AND cs.id <> c.id
        AND ${which}
        AND (cs.user_id = c.person OR EXISTS (SELECT 1 FROM users sy WHERE sy.id = cs.user_id AND sy.is_synthetic))
        AND ${CHANGE_PERSON_SQL} = c.person)`;

const FIRST_OF_THEIRS_SQL = `NOT ${otherOfTheirs('(cs.created_at, cs.id) < (c.created_at, c.id)')}`;

// The person's own time zone, or UTC (`tzn` is pg_timezone_names, joined).
const ZONE_SQL = `COALESCE(tzn.name, 'UTC')`;
const AT_SEND_HOUR_SQL = `EXTRACT(HOUR FROM NOW() AT TIME ZONE ${ZONE_SQL}) = 11`;

// Room for a nudge: none in the last day, fewer than three in the last week.
const NUDGE_KINDS_SQL = `(${NUDGES.map((kind) => `'${kind}'`).join(', ')})`;
const NUDGE_ROOM_SQL = `NOT EXISTS (SELECT 1 FROM drip_mail_sends n
      WHERE n.user_id = u.id
        AND n.kind IN ${NUDGE_KINDS_SQL}
        AND n.sent_at > NOW() - INTERVAL '1 day')
   AND (SELECT COUNT(*) FROM drip_mail_sends n
      WHERE n.user_id = u.id
        AND n.kind IN ${NUDGE_KINDS_SQL}
        AND n.sent_at > NOW() - INTERVAL '7 days') < 3`;

const eligible = (kind, window, rules) => `SELECT c.person AS user_id, c.id AS session_id
    FROM ${candidates(window)}
    JOIN users u ON u.id = c.person
    LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
   WHERE ${REACHABLE_SQL}
     AND NOT EXISTS (SELECT 1 FROM drip_mail_sends d WHERE d.user_id = u.id AND d.kind = '${kind}')
     AND ${NUDGE_ROOM_SQL}
     AND ${rules}`;

// Their first change, waiting on votes, a day after they suggested it.
const ELIGIBLE_CHANGE_VOTE_SQL = eligible(CHANGE_VOTE,
  `cs.status IN ('promoted', 'merging')
        AND cs.promoted_at IS NOT NULL
        AND cs.created_at <= NOW() - INTERVAL '1 day'
        AND cs.created_at > NOW() - INTERVAL '7 days'`,
  `${FIRST_OF_THEIRS_SQL}
     AND ${AT_SEND_HOUR_SQL}`);

// Their first change, voted down, the morning after, with nothing since.
const ELIGIBLE_CHANGE_FAILED_SQL = eligible(CHANGE_FAILED,
  `cs.status = 'archived'
        AND cs.close_reason = 'auto-rejected'
        AND cs.archived_at > NOW() - INTERVAL '3 days'`,
  `${FIRST_OF_THEIRS_SQL}
     AND NOT ${otherOfTheirs('(cs.created_at, cs.id) > (c.created_at, c.id)')}
     AND (c.archived_at AT TIME ZONE ${ZONE_SQL})::date < (NOW() AT TIME ZONE ${ZONE_SQL})::date
     AND ${AT_SEND_HOUR_SQL}`);

// A change of theirs live, past their first three days, none live in them.
const ELIGIBLE_CHANGE_LIVE_SQL = eligible(CHANGE_LIVE,
  `cs.status = 'merged'
        AND cs.live_at > NOW() - INTERVAL '3 days'`,
  `c.live_at > u.created_at + INTERVAL '3 days'
     AND NOT EXISTS (SELECT 1 FROM homeroom_bot_requesters r
                      WHERE r.app_id = c.app_id AND r.issue_number = c.created_from_issue_number AND r.first_version)
     AND NOT ${otherOfTheirs(`cs.status = 'merged' AND cs.live_at <= u.created_at + INTERVAL '3 days'`)}`);

// Who is owed one now: one change a person (the oldest), at most $1 people.
const owed = (eligibleSql) => `SELECT DISTINCT ON (e.user_id) e.user_id, e.session_id
    FROM (${eligibleSql}) e
   ORDER BY e.user_id, e.session_id
   LIMIT $1`;
const OWED_CHANGE_VOTE_SQL = owed(ELIGIBLE_CHANGE_VOTE_SQL);
const OWED_CHANGE_FAILED_SQL = owed(ELIGIBLE_CHANGE_FAILED_SQL);
const OWED_CHANGE_LIVE_SQL = owed(ELIGIBLE_CHANGE_LIVE_SQL);

// The claim: the email's row for this person and change, written only if
// every rule still holds, and what the send needs.
const claim = (kind, eligibleSql) => `WITH claimed AS (
  INSERT INTO drip_mail_sends (user_id, kind, session_id)
  SELECT e.user_id, '${kind}', e.session_id
    FROM (${eligibleSql}) e
   WHERE e.user_id = $1 AND e.session_id = $2
  ON CONFLICT (user_id, kind, scope) DO NOTHING
  RETURNING user_id, session_id, sent_at
)
SELECT k.user_id, k.session_id, k.sent_at::text AS claimed_at, u.email, u.locale, u.display_name,
       a.name AS app_name, a.slug AS app_slug, s.pr_number
  FROM claimed k
  JOIN users u ON u.id = k.user_id
  JOIN chat_sessions s ON s.id = k.session_id
  JOIN apps a ON a.id = s.app_id`;
const CLAIM_CHANGE_VOTE_SQL = claim(CHANGE_VOTE, ELIGIBLE_CHANGE_VOTE_SQL);
const CLAIM_CHANGE_FAILED_SQL = claim(CHANGE_FAILED, ELIGIBLE_CHANGE_FAILED_SQL);
const CLAIM_CHANGE_LIVE_SQL = claim(CHANGE_LIVE, ELIGIBLE_CHANGE_LIVE_SQL);

// ── The project emails, in SQL ─────────────────────────────────────────

// A project these may be about: running, and not Homeroom's own.
const LIVE_APP_SQL = `a.status = 'running' AND a.self_hosted IS NOT TRUE`;

// Being in a project, as a person means it: made it, works on it, or joined
// it. A pin ('favorite'), the platform's own community ('auto') and the
// one-time backfills ('active', 'voter') are not.
const MEMBER_SOURCES_SQL = `('creator', 'collaborator', 'joined')`;

const unsentTo = (kind) => `NOT EXISTS (SELECT 1 FROM drip_mail_sends d WHERE d.user_id = u.id AND d.kind = '${kind}')`;

// Each lists `user_id`, `app_id` (NULL for none) and `rank` (the first one
// a person's owed row takes, ascending).
const ELIGIBLE_NO_PROJECT_SQL = `SELECT u.id AS user_id, NULL::int AS app_id, f.signed_in_at AS rank
    FROM account_first_sign_ins f
    JOIN users u ON u.id = f.user_id
    LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
   WHERE f.signed_in_at <= NOW() - INTERVAL '1 day'
     AND f.signed_in_at > NOW() - INTERVAL '3 days'
     AND NOT EXISTS (SELECT 1 FROM community_members m JOIN apps a ON a.community_id = m.community_id
                      WHERE m.user_id = u.id AND m.source IN ${MEMBER_SOURCES_SQL} AND a.self_hosted IS NOT TRUE)
     AND ${REACHABLE_SQL}
     AND ${unsentTo(NO_PROJECT)}
     AND ${NUDGE_ROOM_SQL}
     AND ${AT_SEND_HOUR_SQL}`;

// The newest deploy first, so its rank is the deploy time turned around.
const ELIGIBLE_SUGGEST_CHANGE_SQL = `SELECT u.id AS user_id, a.id AS app_id,
         -EXTRACT(EPOCH FROM COALESCE(a.last_deploy_at, m.joined_at)) AS rank
    FROM community_members m
    JOIN apps a ON a.community_id = m.community_id
    JOIN users u ON u.id = m.user_id
    LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
   WHERE m.source IN ('collaborator', 'joined')
     AND a.created_by IS DISTINCT FROM u.id
     AND ${LIVE_APP_SQL}
     AND m.joined_at <= NOW() - INTERVAL '1 day'
     AND m.joined_at > NOW() - INTERVAL '3 days'
     AND NOT EXISTS (SELECT 1 FROM pr_votes pv WHERE pv.user_id = u.id)
     AND NOT EXISTS (SELECT 1 FROM issue_votes iv WHERE iv.user_id = u.id)
     AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.created_by = u.id)
     AND NOT EXISTS (SELECT 1 FROM chat_sessions cs WHERE cs.user_id = u.id AND ${ownChange('cs')})
     AND ${REACHABLE_SQL}
     AND ${unsentTo(SUGGEST_CHANGE)}
     AND ${NUDGE_ROOM_SQL}
     AND ${AT_SEND_HOUR_SQL}`;

const ELIGIBLE_ALONE_SQL = `SELECT u.id AS user_id, a.id AS app_id, -EXTRACT(EPOCH FROM a.created_at) AS rank
    FROM apps a
    JOIN users u ON u.id = a.created_by
    LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
   WHERE ${LIVE_APP_SQL}
     AND a.created_at <= NOW() - INTERVAL '3 days'
     AND a.created_at > NOW() - INTERVAL '5 days'
     AND NOT EXISTS (SELECT 1 FROM community_members m
                      WHERE m.community_id = a.community_id AND m.user_id <> u.id AND m.source IN ${MEMBER_SOURCES_SQL})
     AND ${REACHABLE_SQL}
     AND ${unsentTo(ALONE)}
     AND ${NUDGE_ROOM_SQL}
     AND ${AT_SEND_HOUR_SQL}`;

// Their latest invite to each project: a link (when it was shared, else when
// it was made) or an email invite.
const ELIGIBLE_INVITE_WAITING_SQL = `SELECT u.id AS user_id, a.id AS app_id, -EXTRACT(EPOCH FROM s.at) AS rank
    FROM (SELECT x.user_id, x.app_id, MAX(x.at) AS at
            FROM (SELECT i.created_by AS user_id, i.app_id, COALESCE(i.shared_at, i.created_at) AS at
                    FROM community_invites i
                   WHERE i.created_by IS NOT NULL AND i.revoked_at IS NULL
                  UNION ALL
                  SELECT e.invited_by, e.app_id, e.created_at
                    FROM app_email_invites e
                   WHERE e.invited_by IS NOT NULL) x
           GROUP BY x.user_id, x.app_id) s
    JOIN users u ON u.id = s.user_id
    JOIN apps a ON a.id = s.app_id
    LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
   WHERE ${LIVE_APP_SQL}
     AND s.at <= NOW() - INTERVAL '4 days'
     AND s.at > NOW() - INTERVAL '6 days'
     AND NOT EXISTS (SELECT 1 FROM community_invite_redemptions r
                       JOIN community_invites ri ON ri.id = r.invite_id
                      WHERE ri.created_by = u.id AND ri.app_id = a.id AND r.status = 'joined')
     AND NOT EXISTS (SELECT 1 FROM app_email_invites ce
                      WHERE ce.invited_by = u.id AND ce.app_id = a.id AND ce.claimed_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM drip_mail_sends d
                      WHERE d.user_id = u.id AND d.kind = 'drip_invite_waiting' AND d.scope = a.id::text)
     AND ${REACHABLE_SQL}
     AND ${NUDGE_ROOM_SQL}
     AND ${AT_SEND_HOUR_SQL}`;

// Who is owed one now: one project a person (the lowest rank), at most $1.
const owedProject = (eligibleSql) => `SELECT DISTINCT ON (e.user_id) e.user_id, e.app_id
    FROM (${eligibleSql}) e
   ORDER BY e.user_id, e.rank, e.app_id
   LIMIT $1`;
const OWED_NO_PROJECT_SQL = owedProject(ELIGIBLE_NO_PROJECT_SQL);
const OWED_SUGGEST_CHANGE_SQL = owedProject(ELIGIBLE_SUGGEST_CHANGE_SQL);
const OWED_ALONE_SQL = owedProject(ELIGIBLE_ALONE_SQL);
const OWED_INVITE_WAITING_SQL = owedProject(ELIGIBLE_INVITE_WAITING_SQL);

// The claim for this person and project ($2, NULL for none), and what the
// send needs. `scope` is the project for an email that goes once a project.
const claimProject = (kind, eligibleSql, scope) => `WITH claimed AS (
  INSERT INTO drip_mail_sends (user_id, kind, scope, app_id)
  SELECT e.user_id, '${kind}', ${scope}, e.app_id
    FROM (${eligibleSql}) e
   WHERE e.user_id = $1 AND e.app_id IS NOT DISTINCT FROM $2::int
   LIMIT 1
  ON CONFLICT (user_id, kind, scope) DO NOTHING
  RETURNING user_id, app_id, sent_at
)
SELECT k.user_id, NULL::int AS session_id, k.sent_at::text AS claimed_at, u.email, u.locale, u.display_name,
       a.name AS app_name, a.slug AS app_slug, NULL::int AS pr_number
  FROM claimed k
  JOIN users u ON u.id = k.user_id
  LEFT JOIN apps a ON a.id = k.app_id`;
const CLAIM_NO_PROJECT_SQL = claimProject(NO_PROJECT, ELIGIBLE_NO_PROJECT_SQL, `''`);
const CLAIM_SUGGEST_CHANGE_SQL = claimProject(SUGGEST_CHANGE, ELIGIBLE_SUGGEST_CHANGE_SQL, `''`);
const CLAIM_ALONE_SQL = claimProject(ALONE, ELIGIBLE_ALONE_SQL, `''`);
const CLAIM_INVITE_WAITING_SQL = claimProject(INVITE_WAITING, ELIGIBLE_INVITE_WAITING_SQL, `e.app_id::text`);

// ── The quiet emails and the monthly note, in SQL ─────────────────────

// A person's last visit: the newest use of any of their sessions (written by
// middleware/auth.js at most every 15 minutes; a session not used since that
// column came is dated from its sign-in). Listed only for people whose last
// visit is `from` to `to` days ago. A person with no session left has no last
// visit and gets neither email.
const lastVisitBetween = (from, to) => `(SELECT s.user_id, MAX(COALESCE(s.last_seen_at, s.created_at)) AS seen
       FROM sessions s
      WHERE s.user_id IS NOT NULL
      GROUP BY s.user_id
     HAVING MAX(COALESCE(s.last_seen_at, s.created_at)) <= NOW() - INTERVAL '${from} days'
        AND MAX(COALESCE(s.last_seen_at, s.created_at)) > NOW() - INTERVAL '${to} days') q`;

// A quiet spell is named by the day it began (their last visit, UTC): each
// quiet email goes once a spell (drip_mail_sends.scope), so it can go again
// after they come back and go quiet once more.
const SPELL_SQL = `to_char(q.seen AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;

// What changed in a project over the last 7 days: changes that went live, and
// changes waiting on votes now.
const shippedIn = (app) => `(SELECT COUNT(*)::int FROM chat_sessions cs
      WHERE cs.app_id = ${app} AND ${ownChange('cs')}
        AND cs.status = 'merged' AND cs.live_at > NOW() - INTERVAL '7 days')`;
const waitingIn = (app) => `(SELECT COUNT(*)::int FROM chat_sessions cs
      WHERE cs.app_id = ${app} AND ${ownChange('cs')}
        AND cs.status IN ('promoted', 'merging') AND cs.promoted_at IS NOT NULL)`;

// Here's what you missed: 7 to 9 days since their last visit, about one
// project they are in: their own one somebody else joined (the newest), else
// the one they spent most time in over the 30 days before they went quiet.
// Not when nothing shipped there and nothing is waiting.
const ELIGIBLE_MISSED_SQL = `SELECT p.user_id, p.app_id, p.rank, p.spell
    FROM (SELECT DISTINCT ON (u.id) u.id AS user_id, a.id AS app_id, ${SPELL_SQL} AS spell,
                 CASE WHEN a.created_by = u.id AND a.home_app_id IS NULL
                        AND EXISTS (SELECT 1 FROM community_members o
                                     WHERE o.community_id = a.community_id AND o.user_id <> u.id AND o.source IN ${MEMBER_SOURCES_SQL})
                      THEN -1e12 - EXTRACT(EPOCH FROM a.created_at)
                      ELSE -COALESCE((SELECT SUM(aa.seconds_spent) FROM app_activity aa
                                       WHERE aa.app_id = a.id AND aa.user_id = u.id
                                         AND aa.date > (q.seen - INTERVAL '30 days')::date), 0)
                 END AS rank
            FROM ${lastVisitBetween(7, 9)}
            JOIN users u ON u.id = q.user_id
            JOIN community_members m ON m.user_id = u.id AND m.source IN ${MEMBER_SOURCES_SQL}
            JOIN apps a ON a.community_id = m.community_id
            LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
           WHERE ${LIVE_APP_SQL}
             AND ${REACHABLE_SQL}
             AND NOT EXISTS (SELECT 1 FROM drip_mail_sends d
                              WHERE d.user_id = u.id AND d.kind = 'drip_missed' AND d.scope = ${SPELL_SQL})
             AND ${NUDGE_ROOM_SQL}
             AND ${AT_SEND_HOUR_SQL}
           ORDER BY u.id, 4, a.id) p
   WHERE ${shippedIn('p.app_id')} + ${waitingIn('p.app_id')} > 0`;

// Honest question: 21 to 23 days since their last visit.
const ELIGIBLE_HONEST_QUESTION_SQL = `SELECT u.id AS user_id, NULL::int AS app_id, q.seen AS rank, ${SPELL_SQL} AS spell
    FROM ${lastVisitBetween(21, 23)}
    JOIN users u ON u.id = q.user_id
    LEFT JOIN pg_timezone_names tzn ON tzn.name = u.timezone
   WHERE ${REACHABLE_SQL}
     AND NOT EXISTS (SELECT 1 FROM drip_mail_sends d
                      WHERE d.user_id = u.id AND d.kind = 'drip_honest_question' AND d.scope = ${SPELL_SQL})
     AND ${NUDGE_ROOM_SQL}
     AND ${AT_SEND_HOUR_SQL}`;

// A part of a template still to be written: one {curly brace} that is not a
// {{placeholder}}. The monthly note is seeded full of them ("{thing}: {one
// plain sentence}"), and never goes while any is left.
const UNWRITTEN_RE = '(^|[^{])\\{[^{}]*\\}';

// The monthly note: each live version once to everyone who has signed in,
// for 14 days after it went live (email_templates.live_at), and nobody twice
// in 25 days. Not a nudge, and not held to 11 AM, so a month's note reaches
// everyone in days.
const ELIGIBLE_MONTHLY_SQL = `SELECT u.id AS user_id, NULL::int AS app_id, u.id AS rank, t.id::text AS spell
    FROM email_templates t
    JOIN account_first_sign_ins f ON true
    JOIN users u ON u.id = f.user_id
   WHERE t.action = 'drip_monthly' AND t.status = 'live' AND t.deleted_at IS NULL
     AND t.live_at > NOW() - INTERVAL '14 days'
     AND t.subject !~ '${UNWRITTEN_RE}' AND t.html !~ '${UNWRITTEN_RE}' AND t.text !~ '${UNWRITTEN_RE}'
     AND ${REACHABLE_SQL}
     AND NOT EXISTS (SELECT 1 FROM drip_mail_sends d
                      WHERE d.user_id = u.id AND d.kind = 'drip_monthly'
                        AND (d.scope = t.id::text OR d.sent_at > NOW() - INTERVAL '25 days'))`;

const OWED_MISSED_SQL = owedProject(ELIGIBLE_MISSED_SQL);
const OWED_HONEST_QUESTION_SQL = owedProject(ELIGIBLE_HONEST_QUESTION_SQL);
const OWED_MONTHLY_SQL = owedProject(ELIGIBLE_MONTHLY_SQL);
const CLAIM_HONEST_QUESTION_SQL = claimProject(HONEST_QUESTION, ELIGIBLE_HONEST_QUESTION_SQL, 'e.spell');
const CLAIM_MONTHLY_SQL = claimProject(MONTHLY, ELIGIBLE_MONTHLY_SQL, 'e.spell');
// The missed email's claim also brings its two counts.
const CLAIM_MISSED_SQL = `WITH claimed AS (
  INSERT INTO drip_mail_sends (user_id, kind, scope, app_id)
  SELECT e.user_id, 'drip_missed', e.spell, e.app_id
    FROM (${ELIGIBLE_MISSED_SQL}) e
   WHERE e.user_id = $1 AND e.app_id IS NOT DISTINCT FROM $2::int
   LIMIT 1
  ON CONFLICT (user_id, kind, scope) DO NOTHING
  RETURNING user_id, app_id, sent_at
)
SELECT k.user_id, NULL::int AS session_id, k.sent_at::text AS claimed_at, u.email, u.locale, u.display_name,
       a.name AS app_name, a.slug AS app_slug, NULL::int AS pr_number,
       ${shippedIn('k.app_id')} AS changes_shipped, ${waitingIn('k.app_id')} AS changes_waiting
  FROM claimed k
  JOIN users u ON u.id = k.user_id
  LEFT JOIN apps a ON a.id = k.app_id`;

const UNCLAIM_SQL = `DELETE FROM drip_mail_sends
   WHERE user_id = $1 AND kind = $2 AND sent_at = $3::timestamptz`;

// ── Sending ────────────────────────────────────────────────────────────

const validId = (id) => Number.isSafeInteger(Number(id)) && Number(id) > 0;

function secretOf(config) {
  return (config && config.sessionSecret) || null;
}

function evanReplyTo(config) {
  return (config && typeof config.mailEvanReplyTo === 'string' && config.mailEvanReplyTo.trim()) || DEFAULT_EVAN_REPLY_TO;
}

function evanFrom(config) {
  return (config && typeof config.mailEvanFrom === 'string' && config.mailEvanFrom.trim()) || DEFAULT_EVAN_FROM;
}

// What every email Evan signs is sent with: his address, and his inbox for replies.
const fromEvan = (config) => ({ from: evanFrom(config), replyTo: evanReplyTo(config) });

async function isLive(pool, kind) {
  const { rows: [row] } = await pool.query(LIVE_SQL, [kind]);
  return !!(row && row.live);
}

/** Claim the welcome for `userId`: what the send needs, or null when it is not owed. */
async function claimWelcome(pool, userId) {
  if (!validId(userId)) return null;
  const { rows: [row] } = await pool.query(CLAIM_WELCOME_SQL, [Number(userId)]);
  return row || null;
}

/**
 * Claim change email `kind` for `userId` about change `sessionId`: what the
 * send needs, or null when it is not owed (any rule no longer holds).
 */
async function claimChange(pool, kind, userId, sessionId) {
  if (!validId(userId) || !validId(sessionId)) return null;
  const params = [Number(userId), Number(sessionId)];
  // Written out, not chosen, so the SQL inventory can read each statement.
  let rows = [];
  if (kind === CHANGE_VOTE) ({ rows } = await pool.query(CLAIM_CHANGE_VOTE_SQL, params));
  else if (kind === CHANGE_FAILED) ({ rows } = await pool.query(CLAIM_CHANGE_FAILED_SQL, params));
  else if (kind === CHANGE_LIVE) ({ rows } = await pool.query(CLAIM_CHANGE_LIVE_SQL, params));
  return rows[0] || null;
}

/**
 * Claim project email `kind` for `userId` about project `appId` (null for
 * none): what the send needs, or null when it is not owed.
 */
async function claimProjectEmail(pool, kind, userId, appId) {
  if (!validId(userId)) return null;
  const noApp = NO_APP_KINDS.includes(kind);
  if (!noApp && !validId(appId)) return null;
  const params = [Number(userId), noApp ? null : Number(appId)];
  // Written out, not chosen, so the SQL inventory can read each statement.
  let rows = [];
  if (kind === NO_PROJECT) ({ rows } = await pool.query(CLAIM_NO_PROJECT_SQL, params));
  else if (kind === SUGGEST_CHANGE) ({ rows } = await pool.query(CLAIM_SUGGEST_CHANGE_SQL, params));
  else if (kind === ALONE) ({ rows } = await pool.query(CLAIM_ALONE_SQL, params));
  else if (kind === INVITE_WAITING) ({ rows } = await pool.query(CLAIM_INVITE_WAITING_SQL, params));
  else if (kind === MISSED) ({ rows } = await pool.query(CLAIM_MISSED_SQL, params));
  else if (kind === HONEST_QUESTION) ({ rows } = await pool.query(CLAIM_HONEST_QUESTION_SQL, params));
  else if (kind === MONTHLY) ({ rows } = await pool.query(CLAIM_MONTHLY_SQL, params));
  return rows[0] || null;
}

// What each email is sent with, from its claim.
function payloadOf(config, kind, claimed) {
  const userId = Number(claimed.user_id);
  const base = {
    // Their display name as they wrote it, never their username: none, and
    // the template says "Hey!".
    firstName: typeof claimed.display_name === 'string' ? claimed.display_name.trim() : '',
    unsubscribeUrl: activityMail.unsubscribeUrl(userId, secretOf(config)),
  };
  if (kind === WELCOME || kind === HONEST_QUESTION || kind === MONTHLY) return { ...base, url: `${PRODUCTION_ORIGIN}/`, ...fromEvan(config) };
  // "Find something to build": the Communities page, with its communities to join.
  if (kind === NO_PROJECT) return { ...base, url: `${PRODUCTION_ORIGIN}/#communities` };
  const project = { appName: claimed.app_name || '', appSlug: claimed.app_slug || '' };
  // "Suggest a change in {app}": its Workshop.
  if (kind === SUGGEST_CHANGE) return { ...base, ...project, url: appWebPath(PRODUCTION_ORIGIN, claimed.app_slug, 'workshop') };
  // "Invite people to {app}", "Share your invite again": its page, whose Invite is on the Hub.
  if (kind === ALONE || kind === INVITE_WAITING) return { ...base, ...project, url: appWebPath(PRODUCTION_ORIGIN, claimed.app_slug) };
  // "Catch up on {app}": its page, with the week's two counts.
  if (kind === MISSED) {
    return {
      ...base, ...project, url: appWebPath(PRODUCTION_ORIGIN, claimed.app_slug),
      changesShipped: Number(claimed.changes_shipped) || 0, changesWaiting: Number(claimed.changes_waiting) || 0,
    };
  }
  const change = changeLink(PRODUCTION_ORIGIN, claimed.app_slug, claimed.session_id, claimed.pr_number);
  if (kind === CHANGE_VOTE) return { ...base, ...project, url: change };
  // "Try again in {app}": the project's Workshop, where a change is started.
  if (kind === CHANGE_FAILED) return { ...base, ...project, url: appWebPath(PRODUCTION_ORIGIN, claimed.app_slug, 'workshop') };
  return { ...base, ...project, url: change, ...fromEvan(config) };
}

/**
 * Send claimed email `kind`, and what the mailer recorded for it. A send that
 * never reached a provider gives the claim back. Resolves `{ status, error,
 * owedAgain }`.
 */
async function deliver(config, pool, kind, claimed) {
  const mail = require('./mail');
  const userId = Number(claimed.user_id);
  const { rows: [{ at }] } = await pool.query('SELECT clock_timestamp() AS at');
  await mail.send(config, {
    kind,
    to: claimed.email,
    ...(claimed.locale ? { locale: claimed.locale } : {}),
    ...payloadOf(config, kind, claimed),
  });
  // What the mailer recorded. Read after the send, so a failure here must not
  // throw: the item would run again and send a second one. Unknown keeps the
  // claim.
  let delivery = null;
  try {
    ({ rows: [delivery] } = await pool.query(
      `SELECT status, error FROM mail_deliveries
        WHERE recipient = $1 AND kind = $2 AND created_at >= $3
        ORDER BY id DESC
        LIMIT 1`,
      [claimed.email, kind, at],
    ));
  } catch (err) {
    log.warn('drip-mail', 'Drip email sent, its delivery not read', { kind, userId, message: err.message });
  }
  const status = delivery ? delivery.status : null;
  const owedAgain = notSent(delivery);
  if (owedAgain) {
    await pool.query(UNCLAIM_SQL, [userId, kind, claimed.claimed_at]);
    log.warn('drip-mail', 'Drip email not sent; owed again', { kind, userId, status });
  } else {
    log.info('drip-mail', 'Drip email sent', { kind, userId, status });
  }
  return { status, error: delivery ? delivery.error || null : null, owedAgain };
}

/** The welcome's send (deliver for the welcome). */
function deliverWelcome(config, pool, claimed) {
  return deliver(config, pool, WELCOME, claimed);
}

// ── The clock ──────────────────────────────────────────────────────────

// Who is owed `kind` now, at most `limit`: `{ userId, sessionId }`.
async function owedOf(pool, kind, limit) {
  let rows = [];
  // Written out, not chosen, so the SQL inventory can read each statement.
  if (kind === WELCOME) ({ rows } = await pool.query(OWED_WELCOME_SQL, [limit]));
  else if (kind === NO_PROJECT) ({ rows } = await pool.query(OWED_NO_PROJECT_SQL, [limit]));
  else if (kind === SUGGEST_CHANGE) ({ rows } = await pool.query(OWED_SUGGEST_CHANGE_SQL, [limit]));
  else if (kind === ALONE) ({ rows } = await pool.query(OWED_ALONE_SQL, [limit]));
  else if (kind === INVITE_WAITING) ({ rows } = await pool.query(OWED_INVITE_WAITING_SQL, [limit]));
  else if (kind === CHANGE_VOTE) ({ rows } = await pool.query(OWED_CHANGE_VOTE_SQL, [limit]));
  else if (kind === CHANGE_FAILED) ({ rows } = await pool.query(OWED_CHANGE_FAILED_SQL, [limit]));
  else if (kind === CHANGE_LIVE) ({ rows } = await pool.query(OWED_CHANGE_LIVE_SQL, [limit]));
  else if (kind === MISSED) ({ rows } = await pool.query(OWED_MISSED_SQL, [limit]));
  else if (kind === HONEST_QUESTION) ({ rows } = await pool.query(OWED_HONEST_QUESTION_SQL, [limit]));
  else if (kind === MONTHLY) ({ rows } = await pool.query(OWED_MONTHLY_SQL, [limit]));
  return rows.map((r) => ({
    userId: Number(r.user_id),
    sessionId: r.session_id == null ? null : Number(r.session_id),
    appId: r.app_id == null ? null : Number(r.app_id),
  }));
}

/**
 * The drip-mail clock's run: each email owed now, a target of its own
 * (`drip:<kind>:<user>`), at most PER_RUN in all, the emails in KINDS order.
 * An email whose template is not live is not listed. Nothing with no secret
 * to sign the unsubscribe link with.
 */
async function owedTargets(config, pool, { limit = PER_RUN } = {}) {
  if (!secretOf(config)) return { off: 'no_secret', items: [] };
  let room = Math.max(1, Math.min(PER_RUN, Number(limit) || PER_RUN));
  const items = [];
  const on = [];
  for (const kind of KINDS) {
    if (room <= 0) break;
    if (!(await isLive(pool, kind))) continue;
    on.push(kind);
    for (const { userId, sessionId, appId } of await owedOf(pool, kind, room)) {
      items.push({
        target: appId == null ? `drip:${kind}:${userId}` : `drip:${kind}:${userId}:${appId}`,
        input: { kind, userId, ...(sessionId == null ? {} : { sessionId }), ...(appId == null ? {} : { appId }) },
      });
      room -= 1;
    }
  }
  if (!on.length) return { off: 'not_live', items: [] };
  return { owed: items.length, items };
}

/**
 * One target: claim the email, then send it. `steps` (the item's,
 * kernel/steps.ts) keeps both, so an item run again after a restart sends a
 * claimed email rather than finding it claimed and sending nothing.
 */
async function sendItem(config, pool, { kind, userId, sessionId = null, appId = null }, steps = null) {
  const once = steps && typeof steps.once === 'function' ? (key, fn) => steps.once(key, fn) : (_key, fn) => fn();
  if (!KINDS.includes(kind) || !validId(userId)) return { said: 'settled' };
  const aboutChange = [CHANGE_VOTE, CHANGE_FAILED, CHANGE_LIVE].includes(kind);
  if (aboutChange && !validId(sessionId)) return { said: 'settled' };
  if (PROJECT_KINDS.includes(kind) && !validId(appId)) return { said: 'settled' };
  if (!secretOf(config) || !(await isLive(pool, kind))) return { said: 'off' };
  const claimed = await once('claim', () => {
    if (kind === WELCOME) return claimWelcome(pool, userId);
    if (aboutChange) return claimChange(pool, kind, userId, sessionId);
    return claimProjectEmail(pool, kind, userId, appId);
  });
  if (!claimed) return { said: 'settled' };
  const sent = await once('sent', () => deliver(config, pool, kind, claimed));
  return { said: (sent && sent.status) || 'sent' };
}

module.exports = {
  WELCOME,
  CHANGE_VOTE,
  CHANGE_FAILED,
  CHANGE_LIVE,
  NO_PROJECT,
  SUGGEST_CHANGE,
  ALONE,
  INVITE_WAITING,
  MISSED,
  HONEST_QUESTION,
  MONTHLY,
  KINDS,
  PROJECT_KINDS,
  NO_APP_KINDS,
  NUDGES,
  NUDGES_A_DAY,
  NUDGES_A_WEEK,
  SEND_HOUR,
  EVERY_MS,
  PER_RUN,
  WELCOME_AFTER_HOURS,
  WELCOME_WITHIN_HOURS,
  DEFAULT_EVAN_REPLY_TO,
  NOT_SENT,
  notSent,
  LIVE_SQL,
  REACHABLE_SQL,
  WELCOME_DUE_SQL,
  OWED_WELCOME_SQL,
  CLAIM_WELCOME_SQL,
  NUDGE_ROOM_SQL,
  AT_SEND_HOUR_SQL,
  ELIGIBLE_CHANGE_VOTE_SQL,
  ELIGIBLE_CHANGE_FAILED_SQL,
  ELIGIBLE_CHANGE_LIVE_SQL,
  OWED_CHANGE_VOTE_SQL,
  OWED_CHANGE_FAILED_SQL,
  OWED_CHANGE_LIVE_SQL,
  CLAIM_CHANGE_VOTE_SQL,
  CLAIM_CHANGE_FAILED_SQL,
  CLAIM_CHANGE_LIVE_SQL,
  LIVE_APP_SQL,
  ELIGIBLE_NO_PROJECT_SQL,
  ELIGIBLE_SUGGEST_CHANGE_SQL,
  ELIGIBLE_ALONE_SQL,
  ELIGIBLE_INVITE_WAITING_SQL,
  OWED_NO_PROJECT_SQL,
  OWED_SUGGEST_CHANGE_SQL,
  OWED_ALONE_SQL,
  OWED_INVITE_WAITING_SQL,
  CLAIM_NO_PROJECT_SQL,
  CLAIM_SUGGEST_CHANGE_SQL,
  CLAIM_ALONE_SQL,
  CLAIM_INVITE_WAITING_SQL,
  ELIGIBLE_MISSED_SQL,
  ELIGIBLE_HONEST_QUESTION_SQL,
  ELIGIBLE_MONTHLY_SQL,
  OWED_MISSED_SQL,
  OWED_HONEST_QUESTION_SQL,
  OWED_MONTHLY_SQL,
  CLAIM_MISSED_SQL,
  CLAIM_HONEST_QUESTION_SQL,
  CLAIM_MONTHLY_SQL,
  UNWRITTEN_RE,
  UNCLAIM_SQL,
  isLive,
  claimWelcome,
  claimChange,
  claimProjectEmail,
  payloadOf,
  deliver,
  deliverWelcome,
  owedTargets,
  sendItem,
};
