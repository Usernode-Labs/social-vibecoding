// Topochain v4 admin API — platform waitlist + block-producer queue
// (onboarding flow alignment). Reads are covered by the router-wide
// `adminReadGate` applied in ../admin.js; every mutating route is gated
// by `adminWriteGate`, matching users.js.
//
// Two queues, two release actions:
//   - Platform waitlist (`waitlist_signups`, keyed by EMAIL): "release"
//     marks the row released and grants `has_platform_access` to the
//     linked account if one exists — otherwise the grant happens
//     automatically when the email registers (services/waitlist.js).
//   - Block-producer queue (`users.bp_requested_at`): "release" sets
//     `bp_released_at`, which is what lets the mobile node enable its
//     block producer (surfaced via GET /api/v4/mobile/me).
// Plus a direct per-user access grant for accounts that never joined
// the waitlist, the switch for invite links skipping the waitlist
// (services/community-invites.js, the invite tree), the reminders to
// admitted people who have not signed in (services/waitlist-reminders.js):
// their switch, and "Send a reminder now" on one row, and the switch for
// the waitlist itself (#6633, services/waitlist-open.js).
'use strict';

const { Router } = require('express');
const { getPool } = require('../../../db/pool');
const log = require('../../../services/logger');
const waitlist = require('../../../services/waitlist');
const firstSession = require('../../../services/first-session');
const releaseMailSetting = require('../../../services/release-mail-setting');
const { signalsFor } = require('../../../services/waitlist-signals');
const releaseMail = require('../../../services/waitlist-release-mail');
const waitlistOpen = require('../../../services/waitlist-open');
const waitlistReminders = require('../../../services/waitlist-reminders');
const { adminWriteGate } = require('./auth');
const { toIntId } = require('./util');
const { ok, fail, iso, paginate, meta, csvField } = require('../helpers');

function reminderFacts(sentAt, status) {
  return sentAt ? { sent_at: iso(sentAt), status: status ?? null } : null;
}

function formatSignup(row) {
  return {
    id: Number(row.id),
    email: row.email ?? null,
    // A phone row (#4223): joined from Home's card with a verified phone and
    // no email. It is shown by its account, with at most the number's last
    // four digits, and it cannot be admitted until Homeroom can send texts
    // (`needs_sms`, services/waitlist.js).
    phone_only: row.email == null,
    phone_last4: row.email == null && row.phone_last4 ? String(row.phone_last4) : null,
    needs_sms: row.email == null && !row.released_at && !waitlist.phoneReleaseReady(),
    submitted_at: iso(row.submitted_at),
    released_at: iso(row.released_at),
    // NULL after a join means the address never followed the confirm link
    // in its mail — it was never proved able to receive mail at all, which
    // is worth seeing before releasing the row.
    confirmed_at: iso(row.confirmed_at),
    linked_user_id: row.linked_user_id != null ? Number(row.linked_user_id) : null,
    linked_username: row.linked_username ?? null,
    has_platform_access: row.has_platform_access ?? null,
    // The duplicate mark (migration waitlist-duplicate-mark.sql): when an
    // admin set it, their words, and who they were. All null on a row that
    // is not marked.
    duplicate_at: iso(row.duplicate_at),
    duplicate_note: row.duplicate_note ?? null,
    duplicate_by_username: row.duplicate_by_username ?? null,
    // The other half of the invite graph. `invited_count` (below, via
    // signals) says how many this row brought in; these two say who
    // brought THIS row in, which is the question an admin looking at a
    // referral chain actually has. The address is carried because the id
    // alone is unreadable on a screen that is keyed by email.
    invited_by: row.invited_by != null ? Number(row.invited_by) : null,
    invited_by_email: row.invited_by_email ?? null,
    // What happened to the "you're in" mail for an admitted row. Admitting
    // sends exactly one, and whether it actually left is otherwise
    // invisible here — an admin seeing "Admitted" with no mail behind it
    // was reading a half-finished action as a finished one. Null when
    // nothing was ever recorded, which is also every row in a staging
    // clone (mail_deliveries is staging:private).
    invite_email: row.invite_mail_status
      ? {
        status: row.invite_mail_status,
        created_at: iso(row.invite_mail_at),
        error: row.invite_mail_error ?? null,
      }
      : null,
    // The two reminders a person let in who has not signed in is sent
    // (services/waitlist-reminders.js): when each was sent (its stamp on the
    // row) and what the newest delivery of it says, and whether they stopped
    // them from the link in one.
    reminders: {
      first: reminderFacts(row.reminder_1_sent_at, row.reminder_1_mail_status),
      last: reminderFacts(row.reminder_2_sent_at, row.reminder_2_mail_status),
      stopped_at: iso(row.reminders_stopped_at),
    },
    // Two-stage survey payload (versioned JSON — stage 1 at join, stage 2
    // merged in via the "Want in sooner?" form). Null for plain-email rows.
    answers: row.answers && typeof row.answers === 'object' ? row.answers : null,
    // What this signup actually DID, derived in one place
    // (services/waitlist-signals.js) so this screen and any future ranking
    // read the same facts. Facts only: there is deliberately no score.
    signals: signalsFor(row),
  };
}

// Escape LIKE metacharacters so a literal %, _ or \ typed into the search box
// matches itself rather than widening the match. Paired with an explicit
// ESCAPE '\' in the clause below (services/user-directory.js does the same).
function escapeLike(s) {
  return s.replace(/([\\%_])/g, '\\$1');
}

// Longest search the list accepts. Longer than any address (255), so it
// never truncates a real query; it only bounds what a pasted wall of text
// can make Postgres pattern-match against every row.
const SEARCH_MAX = 320;

// The `?status=` / `?only=` / `?q=` narrowing, shared by the list and the CSV
// export so a download always holds exactly the rows the screen's filters
// select. The status and only clauses are fixed literals chosen by an exact
// match; the search text is the one piece of request text, and it only ever
// reaches the SQL as a bound parameter. `firstParam` is the placeholder
// number that parameter takes, because the list query binds LIMIT and OFFSET
// ahead of it.
//
// The search matches the signup's address or its linked account's username,
// anywhere in either, case-insensitively. The username half is an EXISTS
// rather than a join so the count query, which has no join to users, can
// share the clause unchanged.
//
// An admin's test release (services/test-accounts.js sendRelease) is a row
// nobody is waiting in, so no listing, count or export includes it.
const NOT_TEST_RELEASE = 'NOT EXISTS (SELECT 1 FROM test_waitlist_releases t WHERE t.signup_id = w.id)';

function waitlistWhere(query, firstParam = 1) {
  const status = typeof query.status === 'string' ? query.status : '';
  const only = typeof query.only === 'string' ? query.only : '';
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, SEARCH_MAX) : '';
  const clauses = [NOT_TEST_RELEASE];
  const params = [];
  if (status === 'pending') clauses.push('w.released_at IS NULL');
  else if (status === 'released') clauses.push('w.released_at IS NOT NULL');
  else if (status === 'duplicate') clauses.push('w.duplicate_at IS NOT NULL');
  if (only === 'confirmed') clauses.push('w.confirmed_at IS NOT NULL');
  else if (only === 'invited') {
    clauses.push('EXISTS (SELECT 1 FROM waitlist_signups c WHERE c.invited_by = w.id)');
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const p = `$${firstParam}`;
    clauses.push(`(w.email ILIKE ${p} ESCAPE '\\'
                   OR EXISTS (SELECT 1 FROM users su
                               WHERE su.id = w.linked_user_id
                                 AND su.username ILIKE ${p} ESCAPE '\\'))`);
  }
  // A marked duplicate is not waiting: it leaves the Waiting list and its
  // count until the mark is taken off. Kept last so the clauses an admin's
  // search composes read in the order the screen applies them.
  if (status === 'pending') clauses.push('w.duplicate_at IS NULL');
  return { sql: `WHERE ${clauses.join(' AND ')}`, params };
}

function plainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

// A handle as the file carries it: trimmed, and without a leading `@`
// (people type one into the self-reported fields; X's API never returns
// one), so a column can be matched against a list of handles directly.
function bareHandle(v) {
  return typeof v === 'string' ? v.trim().replace(/^@+/, '') : '';
}

// One export row, in file order (the header is EXPORT_HEADER). A verified
// handle is the one this SIGNUP proved through the waitlist's connect flow
// (answers.verified) first, and otherwise the identity connected on its
// linked ACCOUNT — `x_handle_source` says which, since only the first is
// the waitlist row's own claim.
//
// Every stage-1/stage-2 survey field the signup could have answered gets its
// own column (see services/waitlist-questions.js for the full shape): the
// "group" section covers what they're building and with whom
// (group_name/size/role/tools/need), and "loss" covers the platform-loss
// story (had_loss/loss_product/loss_kind/loss_story). Enum answers (group
// size/role/tools, loss had/kind) are exported as the raw stored code, same
// as `found_us` above, so the file matches what the row actually holds
// rather than a label that can be reworded later.
const EXPORT_HEADER = [
  'signup_id', 'email', 'status', 'signed_up_at', 'confirmed_at', 'admitted_at',
  'x_handle', 'x_handle_source', 'github_handle', 'linkedin_handle',
  'farcaster', 'discord', 'telegram', 'other_handle', 'referred_by_handle',
  'account_username', 'has_platform_access', 'came_from_email', 'brought_in',
  'country', 'city', 'found_us', 'found_us_detail', 'made_url', 'made_note',
  'group_name', 'group_size', 'group_role', 'group_tools', 'group_need',
  'had_loss', 'loss_product', 'loss_kind', 'loss_story', 'followed_claim',
  'marked_duplicate_at', 'duplicate_note',
];

function exportRow(r) {
  const a = plainObject(r.answers);
  const verified = plainObject(a.verified);
  const handles = plainObject(a.handles);
  const discovery = plainObject(a.discovery);
  const group = plainObject(a.group);
  const loss = plainObject(a.loss);
  const signupX = bareHandle(verified.x);
  const accountX = bareHandle(r.account_x_handle);
  return [
    Number(r.id),
    r.email,
    r.released_at ? 'admitted' : 'waiting',
    iso(r.submitted_at),
    iso(r.confirmed_at),
    iso(r.released_at),
    signupX || accountX,
    signupX ? 'waitlist' : (accountX ? 'account' : ''),
    bareHandle(verified.github) || bareHandle(r.account_github_handle),
    bareHandle(verified.linkedin),
    bareHandle(handles.farcaster),
    bareHandle(handles.discord),
    bareHandle(handles.telegram),
    bareHandle(handles.other),
    bareHandle(a.referrer_handle),
    r.linked_username || '',
    r.linked_username ? String(!!r.has_platform_access) : '',
    r.invited_by_email || '',
    Number(r.invited_count) || 0,
    a.country || '',
    a.city || '',
    discovery.source || '',
    discovery.detail || '',
    a.made_url || '',
    a.made_note || '',
    group.name || '',
    group.size || '',
    group.role || '',
    Array.isArray(group.tools) ? group.tools.join('; ') : '',
    group.need || '',
    loss.had || '',
    loss.product || '',
    Array.isArray(loss.kind) ? loss.kind.join('; ') : '',
    loss.story || '',
    a.followed_claim ? 'true' : '',
    iso(r.duplicate_at) || '',
    r.duplicate_note || '',
  ];
}

// The batch-admit tool's two bounds.
//
// RESOLVE_MAX bounds a lookup, which is read-only: two indexed ANY() queries
// over at most this many addresses.
//
// BULK_ADMIT_MAX is lower on purpose, because admitting mails. Every newly
// admitted row gets its "you're in" mail, and the platform's outbound
// ceiling (services/mail/rate-limit.js, DEFAULT_MAX_PER_HOUR = 300) is ONE
// budget shared by every kind of mail, login codes included. A batch that
// spent the whole hour's budget would silently stop everyone's sign-in
// codes until it rolled over. A hundred leaves most of it standing.
const RESOLVE_MAX = 500;
const BULK_ADMIT_MAX = 100;
// How many "you're in" mails a batch has in flight at once: enough that a
// hundred of them finish well inside a request timeout, few enough that the
// provider sees a trickle rather than a burst.
const BULK_MAIL_CONCURRENCY = 5;

// Run `fn` over `items` with at most `limit` calls in flight.
async function eachLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// One resolved row of a pasted list, in paste order. `match` is what the
// address turned out to be: `waiting` / `admitted` (a waitlist row, whose
// fields ride along as `signup`), `not_found` (no row — `account` then says
// whether a Homeroom account has the address anyway), or `invalid` (the
// join form's own rule rejects it).
function formatResolved(entry, signup, account) {
  if (!entry.email) return { input: entry.input, email: null, match: 'invalid' };
  if (signup) {
    return {
      input: entry.input,
      email: entry.email,
      // The mark wins over whether the row was admitted: a marked signup is
      // not one this tool may admit.
      match: signup.duplicate_at ? 'duplicate' : (signup.released_at ? 'admitted' : 'waiting'),
      signup: {
        id: Number(signup.id),
        email: signup.email,
        submitted_at: iso(signup.submitted_at),
        released_at: iso(signup.released_at),
        confirmed_at: iso(signup.confirmed_at),
        duplicate_at: iso(signup.duplicate_at),
        linked_username: signup.linked_username ?? null,
        has_platform_access: signup.has_platform_access ?? null,
      },
    };
  }
  return {
    input: entry.input,
    email: entry.email,
    match: 'not_found',
    account: account
      ? { username: account.username ?? null, has_platform_access: !!account.has_platform_access }
      : null,
  };
}

function formatBpUser(row) {
  return {
    id: Number(row.id),
    username: row.username,
    email: row.email,
    display_name: row.display_name,
    bp_requested_at: iso(row.bp_requested_at),
    bp_released_at: iso(row.bp_released_at),
    has_platform_access: row.has_platform_access,
  };
}

function waitlistAdminRoutes(config) {
  const router = Router();
  const pool = getPool(config);

  // "You're in" notification for a row admitting just released: first
  // release only (re-releases are idempotent no-ops and must not re-email).
  // The notice itself is services/waitlist-release-mail.js, shared with
  // "Let them all in" (services/waitlist-open.js).
  const sendReleaseMail = (released, mobile) => releaseMail.sendReleaseMail(config, pool, released, mobile);
  const loadReleaseMailMobile = () => releaseMail.loadReleaseMailMobile(pool);

  // ── GET /api/v4/admin/waitlist ────────────────────────────────────────
  // `?status=pending|released` filters; default lists everything,
  // pending first, oldest submission first within each group (FIFO —
  // the natural release order for a queue, and the only order this ships).
  //
  // `?only=confirmed|invited` narrows further, and `?sort=answered` is an
  // admin's manual lens over the same rows — how much someone filled in,
  // which is a coarse proxy and deliberately NOT a score. Nothing here
  // ranks the queue automatically.
  //
  // `?q=` searches the address and the linked username (see waitlistWhere).
  router.get('/api/v4/admin/waitlist', async (req, res) => {
    try {
      const { page, perPage } = paginate(req, { defaultPerPage: 200 });
      // The count binds only the search; the page query binds LIMIT and
      // OFFSET first, so its search parameter is $3.
      const countWhere = waitlistWhere(req.query);
      const where = waitlistWhere(req.query, 3);

      // The key count is computed in SQL rather than from signalsFor
      // because the list is PAGINATED: sorting the 200 rows a page happens
      // to contain would order each page against itself. jsonb_object_keys
      // rejects a non-object and these rows come from a public endpoint
      // across several schema versions, so the typeof guard is
      // load-bearing. `_version` is counted along with the real sections;
      // for a coarse ordering that is fine.
      const answeredCount = `
        CASE WHEN jsonb_typeof(w.answers) = 'object'
             THEN (SELECT COUNT(*) FROM jsonb_object_keys(w.answers))
             ELSE 0 END`;
      const order = req.query.sort === 'answered'
        ? `ORDER BY (w.released_at IS NOT NULL),
                    (w.confirmed_at IS NOT NULL) DESC,
                    ${answeredCount} DESC,
                    w.submitted_at ASC, w.id ASC`
        : 'ORDER BY (w.released_at IS NOT NULL), w.submitted_at ASC, w.id ASC';

      const { rows: countRows } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM waitlist_signups w ${countWhere.sql}`,
        countWhere.params
      );
      const total = countRows[0].c;

      const { rows } = await pool.query(
        `SELECT w.id, w.email, w.submitted_at, w.released_at, w.confirmed_at,
                w.linked_user_id, w.answers, w.invited_by,
                w.duplicate_at, w.duplicate_note,
                (SELECT b.username FROM users b WHERE b.id = w.duplicate_by)
                  AS duplicate_by_username,
                (SELECT COUNT(*)::int FROM waitlist_signups c WHERE c.invited_by = w.id)
                  AS invited_count,
                p.email AS invited_by_email,
                u.username AS linked_username, u.has_platform_access,
                CASE WHEN w.email IS NULL THEN RIGHT(ph.phone_e164, 4) END AS phone_last4,
                w.reminder_1_sent_at, w.reminder_2_sent_at, w.reminders_stopped_at,
                (SELECT d1.status FROM mail_deliveries d1
                  WHERE w.reminder_1_sent_at IS NOT NULL AND d1.recipient = w.email
                    AND d1.kind = 'waitlist_reminder'
                  ORDER BY d1.created_at DESC, d1.id DESC LIMIT 1) AS reminder_1_mail_status,
                (SELECT d2.status FROM mail_deliveries d2
                  WHERE w.reminder_2_sent_at IS NOT NULL AND d2.recipient = w.email
                    AND d2.kind = 'waitlist_reminder_last'
                  ORDER BY d2.created_at DESC, d2.id DESC LIMIT 1) AS reminder_2_mail_status,
                m.status AS invite_mail_status, m.created_at AS invite_mail_at,
                m.error AS invite_mail_error
           FROM waitlist_signups w
           LEFT JOIN users u ON u.id = w.linked_user_id
           LEFT JOIN waitlist_signups p ON p.id = w.invited_by
           LEFT JOIN user_phone_identities ph ON ph.user_id = w.linked_user_id
           LEFT JOIN LATERAL (
             SELECT d.status, d.created_at, d.error
               FROM mail_deliveries d
              WHERE d.recipient = w.email AND d.kind = 'waitlist_released'
              ORDER BY d.created_at DESC, d.id DESC
              LIMIT 1
           ) m ON TRUE
          ${where.sql}
          ${order}
          LIMIT $1 OFFSET $2`,
        [perPage, (page - 1) * perPage, ...where.params]
      );

      return ok(res, { data: rows.map(formatSignup) }, { meta: meta(page, perPage, total) });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/waitlist failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET /api/v4/admin/waitlist/analytics ──────────────────────────────
  // Aggregate counts + a 30-day signup trend for the Analytics dashboard.
  // Read-only and cheap (a handful of aggregates plus one grouped count),
  // so it sits under the router-wide `adminReadGate` like the list route
  // above rather than `adminWriteGate` — nothing here exposes a row an
  // admin couldn't already see paging through the queue.
  //
  // Every figure is derived from columns the table actually has (no
  // invented "status" enum): `released_at` is waiting vs. admitted,
  // `confirmed_at` is whether the signup ever proved it could receive
  // mail, `linked_user_id` is whether a platform account is attached.
  router.get('/api/v4/admin/waitlist/analytics', async (req, res) => {
    try {
      const { rows: totalsRows } = await pool.query(
        `SELECT COUNT(*)::int AS "totalSignups",
                COUNT(*) FILTER (WHERE released_at IS NULL AND duplicate_at IS NULL)::int AS waiting,
                COUNT(*) FILTER (WHERE released_at IS NOT NULL)::int AS admitted,
                COUNT(*) FILTER (WHERE duplicate_at IS NOT NULL)::int AS duplicates,
                COUNT(*) FILTER (WHERE confirmed_at IS NOT NULL)::int AS confirmed,
                COUNT(*) FILTER (WHERE linked_user_id IS NOT NULL)::int AS linked
           FROM waitlist_signups w
          WHERE ${NOT_TEST_RELEASE}`
      );
      const totals = totalsRows[0];

      // 30-day daily trend, zero-filled so a quiet day is a real zero
      // rather than a missing point the chart would have to skip.
      const days = 30;
      const { rows: dailyRows } = await pool.query(
        `SELECT to_char(date_trunc('day', submitted_at), 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS count
           FROM waitlist_signups w
          WHERE submitted_at >= NOW() - $1::interval AND ${NOT_TEST_RELEASE}
          GROUP BY 1`,
        [`${days} days`]
      );
      const byDay = new Map(dailyRows.map((r) => [r.day, r.count]));
      const series = [];
      for (let i = days - 1; i >= 0; i -= 1) {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() - i);
        const day = d.toISOString().slice(0, 10);
        series.push({ day, count: byDay.get(day) || 0 });
      }

      return ok(res, {
        data: {
          totalSignups: totals.totalSignups,
          waiting: totals.waiting,
          admitted: totals.admitted,
          duplicates: totals.duplicates,
          confirmed: totals.confirmed,
          linked: totals.linked,
          series,
        },
      });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/waitlist/analytics failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET /api/v4/admin/waitlist/export-csv ─────────────────────────────
  // Every signup the `?status=` / `?only=` / `?q=` filters select, unpaginated, as
  // a CSV — newest signup first, which is the order someone cross-checking
  // recent requests for access wants. Carries the X handle a signup
  // connected (see exportRow for where it is read from).
  //
  // `adminWriteGate` on a GET, for the reason users.js's export-csv gives:
  // a view-only admin can read these rows page by page, but walking away
  // with the whole list as a file is a different exposure class.
  router.get('/api/v4/admin/waitlist/export-csv', adminWriteGate, async (req, res) => {
    try {
      const where = waitlistWhere(req.query);
      const { rows } = await pool.query(
        `SELECT w.id, w.email, w.submitted_at, w.released_at, w.confirmed_at,
                w.answers, w.duplicate_at, w.duplicate_note,
                (SELECT COUNT(*)::int FROM waitlist_signups c WHERE c.invited_by = w.id)
                  AS invited_count,
                p.email AS invited_by_email,
                u.username AS linked_username, u.has_platform_access,
                sx.handle AS account_x_handle,
                sg.handle AS account_github_handle
           FROM waitlist_signups w
           LEFT JOIN users u ON u.id = w.linked_user_id
           LEFT JOIN waitlist_signups p ON p.id = w.invited_by
           LEFT JOIN user_social_identities sx
             ON sx.user_id = w.linked_user_id AND sx.provider = 'x'
           LEFT JOIN user_social_identities sg
             ON sg.user_id = w.linked_user_id AND sg.provider = 'github'
          ${where.sql}
          ORDER BY w.submitted_at DESC, w.id DESC`,
        where.params
      );

      const status = ['pending', 'released', 'duplicate'].includes(req.query.status)
        ? req.query.status : 'all';
      const day = new Date().toISOString().slice(0, 10);
      res.status(200);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="waitlist-${status}-${day}.csv"`);
      res.write(`${EXPORT_HEADER.join(',')}\n`);
      for (const r of rows) {
        res.write(`${exportRow(r).map(csvField).join(',')}\n`);
      }
      return res.end();
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/waitlist/export-csv failed', { message: err.message });
      if (!res.headersSent) return fail(res, 500, 'Internal server error.');
      return res.end();
    }
  });

  // ── POST /api/v4/admin/waitlist/:id/release ──────────────────────────
  // Idempotent: re-releasing keeps the original released_at. Works with
  // or without a linked account (see services/waitlist.js).
  router.post('/api/v4/admin/waitlist/:id/release', adminWriteGate, async (req, res) => {
    try {
      const id = toIntId(req.params.id);
      if (!id) return fail(res, 404, 'Waitlist entry not found.');
      let released;
      try {
        released = await waitlist.releaseWaitlistSignup(pool, id);
      } catch (err) {
        if (err instanceof waitlist.WaitlistReleaseError) return fail(res, err.status, err.message);
        throw err;
      }
      if (!released) return fail(res, 404, 'Waitlist entry not found.');
      log.info('topochain-admin', 'Waitlist entry released', {
        signupId: id, linkedUserId: released.linked_user_id, adminId: req.user?.id,
      });
      if (released.newly_released) {
        await sendReleaseMail(released, await loadReleaseMailMobile());
      }
      return ok(res, {
        data: {
          id: Number(released.id),
          email: released.email,
          released_at: iso(released.released_at),
          linked_user_id: released.linked_user_id != null ? Number(released.linked_user_id) : null,
        },
      });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/waitlist/:id/release failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/waitlist/:id/remind ───────────────────────────
  // "Send a reminder now" on an admitted row: its next reminder (the first,
  // or the last), sent now whatever the spacing or the Reminders switch
  // (services/waitlist-reminders.js remindNow). Refused, with the sentence
  // the screen shows, for a row that signed in since it was admitted,
  // stopped reminders, or had both. `status` is what the mailer recorded:
  // `sent`, or why it did not go (a refused send is owed again).
  router.post('/api/v4/admin/waitlist/:id/remind', adminWriteGate, async (req, res) => {
    try {
      const id = toIntId(req.params.id);
      if (!id) return fail(res, 404, 'Waitlist entry not found.');
      let sent;
      try {
        sent = await waitlistReminders.remindNow(config, pool, id);
      } catch (err) {
        if (err instanceof waitlistReminders.ReminderRefused) {
          return fail(res, err.status, err.message, { code: err.code });
        }
        throw err;
      }
      log.info('topochain-admin', 'Waitlist reminder sent by hand', {
        signupId: id, reminder: sent.reminder, status: sent.status, adminId: req.user?.id,
      });
      return ok(res, { data: { id, ...sent } });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/waitlist/:id/remind failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/waitlist/resolve ───────────────────────────────
  // The batch-admit tool's lookup. Takes `{ text }`, a pasted list of
  // addresses (see waitlist.parseEmailList for what it accepts), and says
  // what each one is: a waiting row, an admitted row, no row at all (and
  // whether an account has the address anyway), or not an address. Changes
  // nothing — admitting is the separate bulk-release call, on the ids this
  // returns.
  //
  // `adminWriteGate` although it only reads, for the export's reason: the
  // tool exists to admit, which only a write admin can do, and answering
  // "which of these 500 addresses are on the waitlist" in one call is a
  // bulk-membership lookup a view-only admin has no use for.
  router.post('/api/v4/admin/waitlist/resolve', adminWriteGate, async (req, res) => {
    try {
      const { entries, skipped, duplicates } = waitlist.parseEmailList(req.body?.text);
      if (!entries.length) return fail(res, 422, 'No email addresses found in what was pasted.');
      if (entries.length > RESOLVE_MAX) {
        return fail(res, 422, `Paste at most ${RESOLVE_MAX} addresses at a time (this has ${entries.length}).`);
      }
      const emails = entries.map((e) => e.email).filter(Boolean);
      const { rows: signups } = emails.length
        ? await pool.query(
          `SELECT w.id, w.email, w.submitted_at, w.released_at, w.confirmed_at,
                  w.duplicate_at,
                  u.username AS linked_username, u.has_platform_access
             FROM waitlist_signups w
             LEFT JOIN users u ON u.id = w.linked_user_id
            WHERE w.email = ANY($1::text[])`,
          [emails]
        )
        : { rows: [] };
      const bySignup = new Map(signups.map((s) => [s.email, s]));
      // Addresses with no row may still belong to an account — somebody who
      // signed up another way. Worth saying: admitting cannot reach them,
      // and one that already has access needs nothing at all.
      const missing = emails.filter((e) => !bySignup.has(e));
      const { rows: accounts } = missing.length
        ? await pool.query(
          `SELECT lower(email) AS email, username, has_platform_access
             FROM users
            WHERE lower(email) = ANY($1::text[])`,
          [missing]
        )
        : { rows: [] };
      const byAccount = new Map(accounts.map((a) => [a.email, a]));
      const data = entries.map((e) => formatResolved(
        e,
        e.email ? bySignup.get(e.email) : null,
        e.email ? byAccount.get(e.email) : null,
      ));
      // `admit_max` travels with the answer so the screen can size its Admit
      // button to the bound bulk-release enforces without a copy of it.
      return ok(res, { data: { entries: data, skipped, duplicates, admit_max: BULK_ADMIT_MAX } });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/waitlist/resolve failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/waitlist/bulk-release ──────────────────────────
  // Admits several signups at once — the batch-admit tool's "Admit all".
  // Each id goes through the same releaseWaitlistSignup as the single route,
  // so everything admitting one row does (the access grant, the account
  // backfill, the invite tree's skips) happens per row here too, and each
  // newly admitted row gets its one "you're in" mail. Already-admitted ids
  // are idempotent no-ops and are not mailed again; ids that don't parse or
  // don't exist are skipped. The response counts each outcome.
  //
  // One row failing does not abandon the rest: the rows before it are
  // already admitted, and stopping there would leave them admitted but
  // unmailed. A phone row (no email) is held until Homeroom can send texts
  // (#4096): it is skipped and counted in `needs_sms`, not failed.
  router.post('/api/v4/admin/waitlist/bulk-release', adminWriteGate, async (req, res) => {
    try {
      const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = [...new Set(raw.map(toIntId).filter((n) => n != null))];
      if (!ids.length) return fail(res, 422, 'No valid waitlist entry ids given.');
      if (ids.length > BULK_ADMIT_MAX) {
        return fail(res, 422, `Admit at most ${BULK_ADMIT_MAX} signups at a time (this has ${ids.length}).`);
      }

      const fresh = [];
      const already = [];
      const missing = [];
      const failed = [];
      const needsSms = [];
      const duplicate = [];
      for (const id of ids) {
        try {
          const released = await waitlist.releaseWaitlistSignup(pool, id);
          if (!released) missing.push(id);
          else if (released.newly_released) fresh.push(released);
          else already.push(id);
        } catch (err) {
          if (err instanceof waitlist.WaitlistReleaseError && err.code === 'needs_sms') {
            needsSms.push(id);
            continue;
          }
          if (err instanceof waitlist.WaitlistReleaseError && err.code === 'duplicate') {
            duplicate.push(id);
            continue;
          }
          log.error('topochain-admin', 'bulk release: one entry failed', { signupId: id, message: err.message });
          failed.push(id);
        }
      }

      if (fresh.length) {
        const mobile = await loadReleaseMailMobile();
        await eachLimit(fresh, BULK_MAIL_CONCURRENCY, (released) => sendReleaseMail(released, mobile));
      }

      log.info('topochain-admin', 'Waitlist entries bulk-released', {
        signupIds: fresh.map((r) => Number(r.id)),
        alreadyAdmitted: already.length,
        missing: missing.length,
        needsSms: needsSms.length,
        duplicate: duplicate.length,
        failed: failed.length,
        adminId: req.user?.id,
      });
      return ok(res, {
        data: {
          admitted: fresh.map((r) => Number(r.id)),
          already_admitted: already,
          not_found: missing,
          needs_sms: needsSms,
          duplicate,
          failed,
        },
      });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/waitlist/bulk-release failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── DELETE /api/v4/admin/waitlist/:id ─────────────────────────────────
  // Removes one signup outright. `invited_by` is self-referential with
  // ON DELETE SET NULL, so deleting a row that referred others clears
  // their invited_by rather than failing or cascading further.
  router.delete('/api/v4/admin/waitlist/:id', adminWriteGate, async (req, res) => {
    try {
      const id = toIntId(req.params.id);
      if (!id) return fail(res, 404, 'Waitlist entry not found.');
      const { rows } = await pool.query(
        'DELETE FROM waitlist_signups WHERE id = $1 RETURNING id, email',
        [id]
      );
      if (!rows.length) return fail(res, 404, 'Waitlist entry not found.');
      log.info('topochain-admin', 'Waitlist entry deleted', {
        signupId: id, email: rows[0].email, adminId: req.user?.id,
      });
      return ok(res, { data: { id: Number(rows[0].id) } });
    } catch (err) {
      log.error('topochain-admin', 'DELETE /admin/waitlist/:id failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/waitlist/bulk-delete ───────────────────────────
  // Deletes several signups at once, for the queue's multi-select. Ids
  // that don't parse or don't exist are silently skipped; the response
  // says how many rows were actually removed.
  router.post('/api/v4/admin/waitlist/bulk-delete', adminWriteGate, async (req, res) => {
    try {
      const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = [...new Set(raw.map(toIntId).filter((n) => n != null))];
      if (!ids.length) return fail(res, 422, 'No valid waitlist entry ids given.');
      const { rows } = await pool.query(
        'DELETE FROM waitlist_signups WHERE id = ANY($1::bigint[]) RETURNING id',
        [ids]
      );
      log.info('topochain-admin', 'Waitlist entries bulk-deleted', {
        signupIds: rows.map((r) => Number(r.id)), adminId: req.user?.id,
      });
      return ok(res, { data: { deleted: rows.length } });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/waitlist/bulk-delete failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/waitlist/mark-duplicate ────────────────────────
  // Marks one or several signups as duplicates, with an optional note
  // (migration waitlist-duplicate-mark.sql). A marked signup leaves the
  // Waiting list and cannot be admitted until the mark is removed. Nothing
  // is deleted and nothing is sent. Ids that don't parse or don't exist are
  // left out of `marked`, like bulk-delete. Re-marking rewrites the note,
  // the admin and the time.
  router.post('/api/v4/admin/waitlist/mark-duplicate', adminWriteGate, async (req, res) => {
    try {
      const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = [...new Set(raw.map(toIntId).filter((n) => n != null))];
      if (!ids.length) return fail(res, 422, 'No valid waitlist entry ids given.');
      if (ids.length > RESOLVE_MAX) {
        return fail(res, 422, `Mark at most ${RESOLVE_MAX} signups at a time (this has ${ids.length}).`);
      }
      const note = req.body?.note;
      if (note != null && typeof note !== 'string') return fail(res, 400, 'The note must be text.');
      if (typeof note === 'string'
        && note.trim().length > waitlist.DUPLICATE_NOTE_MAX) {
        return fail(res, 400, `Keep the note to ${waitlist.DUPLICATE_NOTE_MAX} characters.`);
      }
      const marked = await waitlist.markDuplicates(pool, {
        ids, note, actorId: req.user?.id ?? null,
      });
      log.info('topochain-admin', 'Waitlist entries marked as duplicates', {
        signupIds: marked, adminId: req.user?.id,
      });
      return ok(res, { data: { marked } });
    } catch (err) {
      if (err instanceof waitlist.WaitlistDuplicateError) return fail(res, err.status, err.message);
      log.error('topochain-admin', 'POST /admin/waitlist/mark-duplicate failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/waitlist/unmark-duplicate ──────────────────────
  // Takes the mark off one or several signups. A waiting row goes back to
  // the Waiting list; an admitted one stays admitted. Same id rules as the
  // mark above, and the same "only the rows that exist" answer.
  router.post('/api/v4/admin/waitlist/unmark-duplicate', adminWriteGate, async (req, res) => {
    try {
      const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = [...new Set(raw.map(toIntId).filter((n) => n != null))];
      if (!ids.length) return fail(res, 422, 'No valid waitlist entry ids given.');
      if (ids.length > RESOLVE_MAX) {
        return fail(res, 422, `Unmark at most ${RESOLVE_MAX} signups at a time (this has ${ids.length}).`);
      }
      const unmarked = await waitlist.unmarkDuplicates(pool, { ids });
      log.info('topochain-admin', 'Waitlist duplicate marks removed', {
        signupIds: unmarked, adminId: req.user?.id,
      });
      return ok(res, { data: { unmarked } });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/waitlist/unmark-duplicate failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/users/:id/grant-access ────────────────────────
  // Direct platform-access grant for an account that never joined the
  // waitlist. Idempotent. A release by hand like Admit, so the account it
  // lets in gets the invite tree's generation-0 skips, its waitlist rows are
  // marked released, and it gets Admit's "you're in" mail (#4083): once,
  // only from the grant that let it in, and not when a row's own release
  // already sent it.
  router.post('/api/v4/admin/users/:id/grant-access', adminWriteGate, async (req, res) => {
    try {
      const id = toIntId(req.params.id);
      if (!id) return fail(res, 404, 'User not found.');
      const { rows } = await pool.query('SELECT id FROM users WHERE id = $1', [id]);
      if (!rows.length) return fail(res, 404, 'User not found.');
      const letIn = await waitlist.grantPlatformAccess(pool, id, { manualRelease: true });
      log.info('topochain-admin', 'Platform access granted directly', { userId: id, adminId: req.user?.id, letIn });
      if (letIn) {
        try {
          const release = await waitlist.releaseRowsForGrant(pool, id);
          if (release) await sendReleaseMail(release, await loadReleaseMailMobile());
        } catch (err) {
          // The grant stands; only the notice failed.
          log.error('topochain-admin', 'grant-access release mail failed', { userId: id, message: err.message });
        }
      }
      return ok(res, { data: { id, has_platform_access: true } });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/users/:id/grant-access failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET / PUT /api/v4/admin/waitlist-enabled ─────────────────────────
  // Whether a new account waits to be admitted (#6633,
  // services/release-mail-setting.js `waitlist_enabled`). On unless switched
  // off here; off, an account a sign-up makes is let in at once
  // (services/waitlist.js admitIfOpen).
  //
  // Turning it off says what happens to the people already waiting, each
  // time: `waiting: 'keep'` leaves them in the list, `waiting: 'admit'`
  // starts the "Let them all in" run (services/waitlist-open.js), which the
  // waitlist-admit-all clock works through in the background under the
  // release-email switch. The same PUT while it is already off starts the
  // run again, for the people a run passed over. Turning it on ends a run
  // where it stands.
  //
  // `waiting` is how many are waiting now; `admitting` is the run in
  // progress and how many it has left, or null.
  const readWaitlistSwitch = async () => {
    const s = await releaseMailSetting.readWaitlistSetting(pool, { fresh: true });
    const run = await waitlistOpen.readAdmitAll(pool);
    return {
      enabled: s.enabled,
      updated_at: iso(s.updatedAt),
      updated_by: s.updatedBy,
      waiting: await waitlistOpen.countWaiting(pool),
      admitting: run ? { remaining: await waitlistOpen.remainingFor(pool, run) } : null,
      release_email: await releaseMailSetting.releaseMailEnabled(pool),
    };
  };

  router.get('/api/v4/admin/waitlist-enabled', async (req, res) => {
    try {
      return ok(res, { data: await readWaitlistSwitch() });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/waitlist-enabled failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  router.put('/api/v4/admin/waitlist-enabled', adminWriteGate, async (req, res) => {
    const enabled = req.body?.enabled;
    const waiting = req.body?.waiting;
    if (typeof enabled !== 'boolean') return fail(res, 422, 'Provide enabled: true or false.');
    if (!enabled && waiting !== 'keep' && waiting !== 'admit') {
      return fail(res, 422, 'Turning the waitlist off needs waiting: keep or admit, for the people already waiting.');
    }
    try {
      const actorId = req.user?.id ?? null;
      await releaseMailSetting.setWaitlistEnabled(pool, { enabled, actorId });
      let started = null;
      if (enabled) await waitlistOpen.cancelAdmitAll(pool, { actorId });
      else if (waiting === 'admit') started = await waitlistOpen.startAdmitAll(pool, { actorId });
      log.info('topochain-admin', 'Waitlist switched', {
        enabled, waiting: enabled ? null : waiting, started, adminId: req.user?.id,
      });
      return ok(res, { data: await readWaitlistSwitch() });
    } catch (err) {
      log.error('topochain-admin', 'PUT /admin/waitlist-enabled failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET / PUT /api/v4/admin/story-landing ────────────────────────────
  // Whether the signed-out landing tells the first-session story and asks
  // people to get started, instead of pointing at the waitlist
  // (services/first-session.js). On unless switched off here.
  const formatStory = (s) => ({ enabled: s.enabled, updated_at: iso(s.updatedAt), updated_by: s.updatedBy });
  router.get('/api/v4/admin/story-landing', async (req, res) => {
    try {
      return ok(res, { data: formatStory(await firstSession.readStorySetting(pool)) });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/story-landing failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  router.put('/api/v4/admin/story-landing', adminWriteGate, async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return fail(res, 422, 'Provide enabled: true or false.');
    try {
      await firstSession.setStoryLanding(pool, { enabled, actorId: req.user?.id ?? null });
      log.info('topochain-admin', 'Story landing switched', { enabled, adminId: req.user?.id });
      return ok(res, { data: formatStory(await firstSession.readStorySetting(pool)) });
    } catch (err) {
      log.error('topochain-admin', 'PUT /admin/story-landing failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET / PUT /api/v4/admin/release-email ────────────────────────────
  // Whether admitting somebody sends them the "You're in" email
  // (services/release-mail-setting.js, #5971). On unless switched off here.
  const formatReleaseMail = (s) => ({ enabled: s.enabled, updated_at: iso(s.updatedAt), updated_by: s.updatedBy });
  router.get('/api/v4/admin/release-email', async (req, res) => {
    try {
      return ok(res, { data: formatReleaseMail(await releaseMailSetting.readReleaseMailSetting(pool)) });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/release-email failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  router.put('/api/v4/admin/release-email', adminWriteGate, async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return fail(res, 422, 'Provide enabled: true or false.');
    try {
      await releaseMailSetting.setReleaseMail(pool, { enabled, actorId: req.user?.id ?? null });
      log.info('topochain-admin', 'Release email switched', { enabled, adminId: req.user?.id });
      return ok(res, { data: formatReleaseMail(await releaseMailSetting.readReleaseMailSetting(pool)) });
    } catch (err) {
      log.error('topochain-admin', 'PUT /admin/release-email failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET / PUT /api/v4/admin/reminder-email ───────────────────────────
  // The reminders to people admitted who have not signed in
  // (services/waitlist-reminders.js, set in services/release-mail-setting.js):
  // `mode` On, Dry run (the default: nothing sent) or Off, and `due`, who is
  // owed one now by the clock's own rules (how many of each, and the oldest
  // admits among them), which Dry run shows before anything goes. Independent
  // of the release email.
  const formatReminders = (s, due) => ({
    mode: s.mode,
    enabled: s.enabled,
    updated_at: iso(s.updatedAt),
    updated_by: s.updatedBy,
    due: due ? {
      first: due.first,
      last: due.last,
      rows: due.rows.map((r) => ({ id: r.id, email: r.email, released_at: iso(r.released_at), reminder: r.reminder })),
    } : null,
  });
  const readReminders = async () => formatReminders(
    await releaseMailSetting.readReminderMailSetting(pool),
    await waitlistReminders.dueNow(pool),
  );

  router.get('/api/v4/admin/reminder-email', async (req, res) => {
    try {
      return ok(res, { data: await readReminders() });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/reminder-email failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  router.put('/api/v4/admin/reminder-email', adminWriteGate, async (req, res) => {
    const mode = req.body?.mode;
    if (!releaseMailSetting.REMINDER_MODES.includes(mode)) return fail(res, 422, 'Provide mode: on, dry_run or off.');
    try {
      await releaseMailSetting.setReminderMail(pool, { mode, actorId: req.user?.id ?? null });
      log.info('topochain-admin', 'Reminder email mode set', { mode, adminId: req.user?.id });
      return ok(res, { data: await readReminders() });
    } catch (err) {
      log.error('topochain-admin', 'PUT /admin/reminder-email failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── GET /api/v4/admin/bp-queue ────────────────────────────────────────
  // Users who asked to produce blocks. `?status=pending|released`;
  // default everything, pending first, oldest request first.
  router.get('/api/v4/admin/bp-queue', async (req, res) => {
    try {
      const { page, perPage } = paginate(req, { defaultPerPage: 200 });
      const status = typeof req.query.status === 'string' ? req.query.status : '';
      let where = 'WHERE bp_requested_at IS NOT NULL';
      if (status === 'pending') where += ' AND bp_released_at IS NULL';
      else if (status === 'released') where += ' AND bp_released_at IS NOT NULL';

      const { rows: countRows } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM users ${where}`
      );
      const total = countRows[0].c;

      const { rows } = await pool.query(
        `SELECT id, username, email, display_name, bp_requested_at, bp_released_at,
                has_platform_access
           FROM users ${where}
          ORDER BY (bp_released_at IS NOT NULL), bp_requested_at ASC, id ASC
          LIMIT $1 OFFSET $2`,
        [perPage, (page - 1) * perPage]
      );

      return ok(res, { data: rows.map(formatBpUser) }, { meta: meta(page, perPage, total) });
    } catch (err) {
      log.error('topochain-admin', 'GET /admin/bp-queue failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  // ── POST /api/v4/admin/users/:id/release-bp ──────────────────────────
  // Manual block-producer key release. Idempotent. Allowed even if the
  // user never formally requested (bp_requested_at is backfilled) so an
  // admin can hand-pick producers.
  router.post('/api/v4/admin/users/:id/release-bp', adminWriteGate, async (req, res) => {
    try {
      const id = toIntId(req.params.id);
      if (!id) return fail(res, 404, 'User not found.');
      const { rows } = await pool.query(
        `UPDATE users
            SET bp_requested_at = COALESCE(bp_requested_at, NOW()),
                bp_released_at = COALESCE(bp_released_at, NOW())
          WHERE id = $1
          RETURNING id, username, email, display_name, bp_requested_at, bp_released_at,
                    has_platform_access`,
        [id]
      );
      if (!rows.length) return fail(res, 404, 'User not found.');
      log.info('topochain-admin', 'Block production released', { userId: id, adminId: req.user?.id });
      return ok(res, { data: formatBpUser(rows[0]) });
    } catch (err) {
      log.error('topochain-admin', 'POST /admin/users/:id/release-bp failed', { message: err.message });
      return fail(res, 500, 'Internal server error.');
    }
  });

  return router;
}

module.exports = { waitlistAdminRoutes, RESOLVE_MAX, BULK_ADMIT_MAX };
