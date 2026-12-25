'use strict';

// Email an app sends to the people who asked for it
// (docs/plans/community-apps.md, "Email"; docs/app-mail.md).
//
// The app never sees an address and never talks to a mail provider. It calls
// Homeroom (routes/app-mail.js) to learn how many subscribe and to send an
// issue; Homeroom keeps the list, asks every address to confirm, adds the
// unsubscribe link, sends one copy each, and stops a community whose readers
// call it spam. All of it is apart from Homeroom's own mail (services/mail/):
// another provider (./ses.js), address and suppression list, so nothing an
// app sends can keep a sign-in code from arriving. The words come from the
// same stored templates (`app_mail_confirm`, `app_mail_issue`).
//
// A person sends: an issue names the member who pressed Send, and is asked
// for with their token. Sending twice is what this guards hardest against:
// an issue has the app's own key, a copy is claimed before it is sent, and a
// claimed copy whose send ended unknown is left as failed.

const crypto = require('crypto');
const log = require('../logger');
const communities = require('../communities');
const { PRODUCTION_ORIGIN } = require('../cli-auth-constants');
const { toHtml, toText, picturesIn } = require('./body');
const { checkLook, checkPictures, layoutOf, inkOf } = require('./look');
const ses = require('./ses');

const LIMITS = Object.freeze({
  subject: 150,
  body: 30_000,
  // Issues an app may send in a day.
  issuesPerDay: 2,
  // Emails to one address asking it to confirm.
  confirmAsks: 3,
  confirmGapMinutes: 10,
  confirmsPerAppDay: 300,
  testsPerHour: 10,
});
const DAILY_MAX_DEFAULT = 2000;
// Copies of one issue a minute's run sends.
const BATCH = 200;
const AT_ONCE = 5;
// An unanswered confirmation is forgotten after this many days, and an issue
// that could not go out in this many is given up.
const CONFIRM_DAYS = 7;
const GIVE_UP_DAYS = 3;
// A community is held when, over its last 30 days, this share of what it sent
// was called spam or came back, and at least this many did.
const HOLD = Object.freeze({ complained: { least: 3, share: 0.003 }, bounced: { least: 10, share: 0.05 } });

const EMAIL_RE = /^[^\s@<>"',;:\\()[\]]{1,64}@[^\s@<>"',;:\\()[\]]{1,185}\.[^\s@<>"',;:\\()[\].]{2,}$/;
const KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const newToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const cleanEmail = (value) => {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
};
function dailyMax(env = process.env) {
  const n = Number(env.APP_MAIL_DAILY_MAX);
  return Number.isInteger(n) && n > 0 ? n : DAILY_MAX_DEFAULT;
}
const refuse = (status, code, message) => ({ ok: false, status, code, message });

const subscribeUrl = (code) => `${PRODUCTION_ORIGIN}/mail/list/${code}`;
const confirmUrl = (token) => `${PRODUCTION_ORIGIN}/mail/list/confirm/${token}`;
const leaveUrl = (token) => `${PRODUCTION_ORIGIN}/mail/list/leave/${token}`;

/** The app and its community's first app, which is who sends. */
async function senderOf(db, appId) {
  const { rows: [row] } = await db.query(
    `SELECT a.id, a.slug, a.name, home.id AS home_id, community_name(a.id) AS home_name, home.self_hosted,
            s.paused_at, s.paused_reason, s.tenant_name
       FROM apps a JOIN apps home ON home.id = COALESCE(a.home_app_id, a.id)
       LEFT JOIN app_mail_senders s ON s.app_id = home.id
      WHERE a.id = $1`, [appId]);
  return row || null;
}

/** The app's list, made the first time it is asked for. */
async function listOf(db, appId) {
  await db.query('INSERT INTO app_mail_lists (app_id, code) VALUES ($1, $2) ON CONFLICT (app_id) DO NOTHING', [appId, newToken(12)]);
  return (await db.query('SELECT app_id, code FROM app_mail_lists WHERE app_id = $1', [appId])).rows[0];
}

/** What a community sent in the last day: its copies, and this app's issues. */
async function usedToday(db, homeId, appId) {
  const { rows: [row] } = await db.query(
    `SELECT COALESCE(SUM(i.recipients), 0)::int AS copies,
            COUNT(*) FILTER (WHERE i.app_id = $2)::int AS issues
       FROM app_mail_issues i JOIN apps a ON a.id = i.app_id
      WHERE (a.id = $1 OR a.home_app_id = $1) AND i.created_at > NOW() - INTERVAL '1 day'`, [homeId, appId]);
  return row;
}

// ── What the app reads and asks ────────────────────────────────────────

/** Everything an app may know: whether it can send, how many get it, and what it sent. */
async function view(pool, { appId, userId = null, env = process.env }) {
  const sender = await senderOf(pool, appId);
  const list = await listOf(pool, appId);
  const [{ rows: [n] }, used, { rows: issues }, { rows: [me] }] = await Promise.all([
    pool.query(`SELECT COUNT(*) FILTER (WHERE confirmed_at IS NOT NULL)::int AS subscribers FROM app_mail_subscribers WHERE app_id = $1`, [appId]),
    usedToday(pool, sender.home_id, appId),
    pool.query(
      `SELECT i.key, i.subject, i.recipients, i.created_at, i.finished_at, u.username AS sent_by,
              (SELECT COUNT(*)::int FROM app_mail_deliveries d WHERE d.issue_id = i.id AND d.status IN ('sent', 'bounced', 'complained')) AS sent
         FROM app_mail_issues i LEFT JOIN users u ON u.id = i.sent_by
        WHERE i.app_id = $1 ORDER BY i.id DESC LIMIT 50`, [appId]),
    userId ? pool.query('SELECT confirmed_at IS NOT NULL AS on FROM app_mail_subscribers WHERE app_id = $1 AND user_id = $2', [appId, userId]) : { rows: [] },
  ]);
  const max = dailyMax(env);
  return {
    ok: true,
    on: !!ses.settings(env),
    paused: sender.paused_at ? sender.paused_reason : null,
    subscribers: n.subscribers,
    ...(userId ? { subscribed: !!me?.on } : {}),
    subscribeUrl: subscribeUrl(list.code),
    // This Homeroom draws an issue's `look` and pictures (./look.js).
    looks: true,
    limits: {
      issuesPerDay: LIMITS.issuesPerDay, issuesLeft: Math.max(0, LIMITS.issuesPerDay - used.issues),
      emailsPerDay: max, emailsLeft: Math.max(0, max - used.copies), subject: LIMITS.subject, text: LIMITS.body,
    },
    issues: issues.map((i) => ({
      key: i.key, subject: i.subject, to: i.recipients, sent: i.sent, sentBy: i.sent_by || null,
      at: i.created_at, done: !!i.finished_at,
    })),
  };
}

/** Somebody signed in puts their own account's address on the list, or takes it off. */
async function setSubscribed(pool, { appId, userId, on }) {
  if (!on) {
    await pool.query('DELETE FROM app_mail_subscribers WHERE app_id = $1 AND user_id = $2', [appId, userId]);
    return { ok: true, subscribed: false };
  }
  const { rows: [user] } = await pool.query(
    'SELECT LOWER(email) AS email FROM users WHERE id = $1 AND email IS NOT NULL AND email_confirmed', [userId]);
  const email = cleanEmail(user?.email);
  if (!email) return refuse(409, 'no_confirmed_email', 'Your Homeroom account has no confirmed email address.');
  await listOf(pool, appId);
  await pool.query(
    `INSERT INTO app_mail_subscribers (app_id, email, user_id, token, confirmed_at) VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (app_id, email) DO UPDATE SET user_id = $3, confirmed_at = COALESCE(app_mail_subscribers.confirmed_at, NOW())`,
    [appId, email, userId, newToken()]);
  return { ok: true, subscribed: true };
}

function checkIssue(input) {
  const subject = typeof input?.subject === 'string' ? input.subject.replace(/\s+/g, ' ').trim() : '';
  const body = typeof input?.text === 'string' ? input.text.trim() : '';
  if (!subject || subject.length > LIMITS.subject) return refuse(400, 'bad_request', `subject is required, at most ${LIMITS.subject} characters.`);
  if (!body || body.length > LIMITS.body) return refuse(400, 'bad_request', `text is required, at most ${LIMITS.body} characters.`);
  if (input.test !== true && !KEY_RE.test(input.key)) {
    return refuse(400, 'bad_request', 'key is required: your own name for this issue, at most 64 letters, digits, dots, dashes, colons or underscores.');
  }
  const dressed = checkLook(input.look);
  if (!dressed.ok) return dressed;
  return { ok: true, issue: { subject, body, look: dressed.look, key: input.key, test: input.test === true } };
}

/**
 * Send an issue to everybody on the app's list, or with `test` to the person
 * asking alone. The copies go out within minutes (the `app-mail` clock).
 */
async function sendIssue(pool, { appId, userId, input, env = process.env, deps = {} }) {
  const checked = checkIssue(input);
  if (!checked.ok) return checked;
  const { issue } = checked;
  if (!(await communities.isMember(pool, appId, userId))) return refuse(403, 'not_a_member', 'Only a member of the community can send to its readers.');
  const s = ses.settings(env);
  if (!s) return refuse(503, 'email_off', 'Email is not set up on Homeroom yet.');
  const sender = await senderOf(pool, appId);
  if (sender.paused_at) return refuse(403, 'email_paused', 'Email from this community is held by Homeroom.');
  const pictures = await checkPictures(pool, appId, [...(issue.look?.picture ? [issue.look.picture] : []), ...picturesIn(issue.body)]);
  if (!pictures.ok) return pictures;
  if (issue.test) return sendTest(pool, s, { sender, userId, issue, deps });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // One community's sends are counted one at a time.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('app-mail'), $1)`, [sender.home_id]);
    const { rows: [before] } = await db.query('SELECT id, recipients FROM app_mail_issues WHERE app_id = $1 AND key = $2', [appId, issue.key]);
    if (before) {
      await db.query('ROLLBACK');
      return { ok: true, already: true, to: before.recipients };
    }
    const used = await usedToday(db, sender.home_id, appId);
    if (used.issues >= LIMITS.issuesPerDay) {
      await db.query('ROLLBACK');
      return refuse(429, 'mail_limit', `An app can send ${LIMITS.issuesPerDay} issues a day.`);
    }
    const { rows: readers } = await db.query(
      `SELECT s.id FROM app_mail_subscribers s
        WHERE s.app_id = $1 AND s.confirmed_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM app_mail_suppressions x WHERE x.email = s.email)`, [appId]);
    if (!readers.length) {
      await db.query('ROLLBACK');
      return refuse(409, 'no_subscribers', 'Nobody subscribes yet.');
    }
    if (used.copies + readers.length > dailyMax(env)) {
      await db.query('ROLLBACK');
      return refuse(429, 'mail_limit', `A community can send ${dailyMax(env)} emails a day.`);
    }
    const { rows: [made] } = await db.query(
      'INSERT INTO app_mail_issues (app_id, key, subject, body, look, sent_by, recipients) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [appId, issue.key, issue.subject, issue.body, issue.look && JSON.stringify(issue.look), userId, readers.length]);
    await db.query('INSERT INTO app_mail_deliveries (issue_id, subscriber_id) SELECT $1, UNNEST($2::bigint[])', [made.id, readers.map((r) => r.id)]);
    await db.query('COMMIT');
    log.info('app-mail', 'Issue owed', { appId, issueId: made.id, recipients: readers.length, by: userId });
    return { ok: true, to: readers.length };
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

const tests = new Map();
function testAllowed(appId, now = Date.now()) {
  const recent = (tests.get(appId) || []).filter((at) => now - at < 3_600_000);
  if (recent.length >= LIMITS.testsPerHour) return false;
  tests.set(appId, [...recent, now]);
  return true;
}

async function sendTest(pool, s, { sender, userId, issue, deps }) {
  const { rows: [user] } = await pool.query(
    'SELECT LOWER(email) AS email FROM users WHERE id = $1 AND email IS NOT NULL AND email_confirmed', [userId]);
  const to = cleanEmail(user?.email);
  if (!to) return refuse(409, 'no_confirmed_email', 'Your Homeroom account has no confirmed email address.');
  if (!testAllowed(sender.id)) return refuse(429, 'mail_limit', `An app can send ${LIMITS.testsPerHour} tests an hour.`);
  try {
    const { code } = await listOf(pool, sender.id);
    await deliver(pool, s, { sender, to, kind: 'app_mail_issue', look: issue.look, deps, payload: {
      subject: issue.subject, bodyText: toText(issue.body), bodyHtml: toHtml(issue.body, inkOf(issue.look)), unsubscribeUrl: subscribeUrl(code) } });
    return { ok: true, test: true, to: 1 };
  } catch (err) {
    log.warn('app-mail', 'Test not sent', { appId: sender.id, message: err.message });
    return refuse(502, 'not_sent', 'The test could not be sent. Try again in a moment.');
  }
}

// ── Sending ────────────────────────────────────────────────────────────

/** Render one message from its stored template and hand it to the provider. */
async function deliver(pool, s, { sender, to, kind, payload, look = null, deps = {} }) {
  const mail = require('../mail');
  const provider = deps.provider || ses;
  const tenant = await tenantOf(pool, s, sender, provider);
  const resolved = await mail.resolvedFor({ databaseUrl: true }, pool, kind, null);
  const message = mail.buildMessage(kind, { appName: sender.name, ...payload, hasLook: !!look, resolved: look ? dressedIn(resolved, look) : resolved });
  return provider.send(s, { tenant, to, fromName: `${sender.home_name} via Homeroom`, ...message });
}

// The stored words in the community's own frame. Every language of them wears
// it, so `english`, which stands in for a translation, does too.
function dressedIn(resolved, look) {
  const layout = layoutOf(look);
  return { ...resolved, layout, ...(resolved.english ? { english: { ...resolved.english, layout } } : {}) };
}

/** The community's tenant, made with the provider the first time it sends. */
async function tenantOf(pool, s, sender, provider) {
  if (sender.tenant_name) return sender.tenant_name;
  const name = `community-${sender.home_id}`;
  await provider.makeTenant(s, name);
  await pool.query(
    `INSERT INTO app_mail_senders (app_id, tenant_name) VALUES ($1, $2)
     ON CONFLICT (app_id) DO UPDATE SET tenant_name = EXCLUDED.tenant_name`, [sender.home_id, name]);
  sender.tenant_name = name;
  return name;
}

/** The clock's run: every issue with copies still owed, a target each. */
async function owedTargets(pool, { env = process.env } = {}) {
  await pool.query(`DELETE FROM app_mail_subscribers WHERE confirmed_at IS NULL AND created_at < NOW() - make_interval(days => $1)`, [CONFIRM_DAYS]);
  await finishIssues(pool);
  if (!ses.settings(env)) return { off: 'no_keys', items: [] };
  const { rows } = await pool.query(
    `SELECT i.id FROM app_mail_issues i
       JOIN apps a ON a.id = i.app_id
       LEFT JOIN app_mail_senders s ON s.app_id = COALESCE(a.home_app_id, a.id)
      WHERE i.finished_at IS NULL AND s.paused_at IS NULL AND a.moderation_suspended_at IS NULL
      ORDER BY i.id LIMIT 50`);
  return { items: rows.map((r) => ({ target: `app-mail:${r.id}`, input: { issueId: r.id } })) };
}

// A copy claimed long ago with no answer kept is one nobody can say was sent:
// it is not sent again. An issue with nothing owed is finished, and one that
// could not go out for days is given up.
async function finishIssues(pool) {
  await pool.query(`UPDATE app_mail_deliveries SET status = 'failed' WHERE status = 'claimed' AND claimed_at < NOW() - INTERVAL '15 minutes'`);
  await pool.query(
    `UPDATE app_mail_deliveries d SET status = 'failed' FROM app_mail_issues i
      WHERE i.id = d.issue_id AND d.status = 'owed' AND i.created_at < NOW() - make_interval(days => $1)`, [GIVE_UP_DAYS]);
  await pool.query(
    `UPDATE app_mail_issues i SET finished_at = NOW()
      WHERE i.finished_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app_mail_deliveries d WHERE d.issue_id = i.id AND d.status IN ('owed', 'claimed'))`);
}

const settle = (pool, id, status, receipt = null) => pool.query(
  'UPDATE app_mail_deliveries SET status = $2, provider_message_id = $3 WHERE id = $1', [id, status, receipt]);

/** Send one issue's next copies. */
async function sendOwed(pool, { issueId, env = process.env, deps = {} }) {
  const s = ses.settings(env);
  const { rows: [issue] } = await pool.query('SELECT id, app_id, subject, body, look FROM app_mail_issues WHERE id = $1 AND finished_at IS NULL', [issueId]);
  if (!s || !issue) return { said: 'nothing' };
  const sender = await senderOf(pool, issue.app_id);
  if (sender.paused_at) return { said: 'paused' };
  const { rows: claimed } = await pool.query(
    `WITH next AS (
       SELECT id FROM app_mail_deliveries WHERE issue_id = $1 AND status = 'owed' ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
     UPDATE app_mail_deliveries d SET status = 'claimed', claimed_at = NOW()
       FROM next LEFT JOIN LATERAL (
         SELECT sub.email, sub.token FROM app_mail_deliveries own JOIN app_mail_subscribers sub ON sub.id = own.subscriber_id
          WHERE own.id = next.id AND NOT EXISTS (SELECT 1 FROM app_mail_suppressions x WHERE x.email = sub.email)) reader ON TRUE
      WHERE d.id = next.id
      RETURNING d.id, reader.email, reader.token`, [issue.id, BATCH]);
  const bodyHtml = toHtml(issue.body, inkOf(issue.look));
  const bodyText = toText(issue.body);
  let sent = 0;
  let held = null;
  const one = async (row) => {
    // Left the list since, or may not be written to.
    if (!row.email) return settle(pool, row.id, 'failed');
    if (held) return pool.query(`UPDATE app_mail_deliveries SET status = 'owed', claimed_at = NULL WHERE id = $1`, [row.id]);
    try {
      const receipt = await deliver(pool, s, { sender, to: row.email, kind: 'app_mail_issue', look: issue.look, deps, payload: {
        subject: issue.subject, bodyHtml, bodyText, unsubscribeUrl: leaveUrl(row.token) } });
      sent += 1;
      return settle(pool, row.id, 'sent', receipt);
    } catch (err) {
      if (err.later) {
        held = err.message;
        return pool.query(`UPDATE app_mail_deliveries SET status = 'owed', claimed_at = NULL WHERE id = $1`, [row.id]);
      }
      log.warn('app-mail', 'Copy not sent', { issueId: issue.id, message: err.message });
      return settle(pool, row.id, 'failed');
    }
  };
  // The first alone: it makes the community's tenant when there is none.
  if (claimed.length) await one(claimed[0]);
  for (let i = 1; i < claimed.length; i += AT_ONCE) await Promise.all(claimed.slice(i, i + AT_ONCE).map(one));
  if (held) log.error('app-mail', 'Sending held by the provider; owed again', { issueId: issue.id, message: held });
  await finishIssues(pool);
  return { said: held ? 'held' : 'sent', sent };
}

// ── The reader's side: the subscribe page, confirming and leaving ──────

/** The app a subscribe page is for, or null. */
async function byCode(pool, code) {
  if (typeof code !== 'string' || !/^[\w-]{8,32}$/.test(code)) return null;
  const { rows: [app] } = await pool.query(
    `SELECT a.id, a.name, a.manifest_snapshot ->> 'description' AS description, a.icon_image_id, a.icon_emoji, a.icon_color
       FROM app_mail_lists l JOIN apps a ON a.id = l.app_id
      WHERE l.code = $1 AND a.moderation_suspended_at IS NULL`, [code]);
  return app || null;
}

/**
 * Ask an address to confirm. An address that is on the list already, or may
 * not be written to, answers as one that was asked, so the page tells nobody
 * who is on a list. `sent: false` is nothing to do with the address: email is
 * off or held, or the send failed, and the person may ask again.
 */
async function askToSubscribe(pool, { app, email: raw, env = process.env, deps = {} }) {
  const email = cleanEmail(raw);
  if (!email) return refuse(400, 'bad_email', 'That does not look like an email address.');
  const s = ses.settings(env);
  const sender = await senderOf(pool, app.id);
  if (!s || sender.paused_at) return { ok: true, sent: false };
  const { rows: [today] } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM app_mail_subscribers WHERE app_id = $1 AND asked_at > NOW() - INTERVAL '1 day'`, [app.id]);
  if (today.n >= LIMITS.confirmsPerAppDay) return { ok: true, sent: false };
  const { rows: [row] } = await pool.query(
    `INSERT INTO app_mail_subscribers (app_id, email, token, asked_at, asks)
     SELECT $1, $2::varchar, $3, NOW(), 1 WHERE NOT EXISTS (SELECT 1 FROM app_mail_suppressions WHERE email = $2::varchar)
     ON CONFLICT (app_id, email) DO UPDATE SET asked_at = NOW(), asks = app_mail_subscribers.asks + 1
       WHERE app_mail_subscribers.confirmed_at IS NULL AND app_mail_subscribers.asks < $4
         AND app_mail_subscribers.asked_at < NOW() - make_interval(mins => $5)
     RETURNING id, token`, [app.id, email, newToken(), LIMITS.confirmAsks, LIMITS.confirmGapMinutes]);
  if (!row) return { ok: true, sent: true };
  try {
    await deliver(pool, s, { sender, to: email, kind: 'app_mail_confirm', deps, payload: { url: confirmUrl(row.token) } });
    return { ok: true, sent: true };
  } catch (err) {
    log.warn('app-mail', 'Confirmation not sent', { appId: app.id, message: err.message });
    // An ask that went nowhere is not one of the three, and need not wait.
    await pool.query(
      'UPDATE app_mail_subscribers SET asks = asks - 1, asked_at = asked_at - make_interval(mins => $2) WHERE id = $1',
      [row.id, LIMITS.confirmGapMinutes]);
    return { ok: true, sent: false };
  }
}

/** The subscription a confirm or unsubscribe link names: { appName, confirmed } or null. */
async function byToken(pool, token) {
  if (typeof token !== 'string' || !/^[\w-]{20,64}$/.test(token)) return null;
  const { rows: [row] } = await pool.query(
    `SELECT a.name AS "appName", s.confirmed_at IS NOT NULL AS confirmed
       FROM app_mail_subscribers s JOIN apps a ON a.id = s.app_id WHERE s.token = $1`, [token]);
  return row || null;
}

async function confirm(pool, token) {
  await pool.query('UPDATE app_mail_subscribers SET confirmed_at = NOW() WHERE token = $1 AND confirmed_at IS NULL', [String(token)]);
  return byToken(pool, token);
}

async function leave(pool, token) {
  const found = await byToken(pool, token);
  if (found) await pool.query('DELETE FROM app_mail_subscribers WHERE token = $1', [String(token)]);
  return found;
}

// ── What the provider reports ──────────────────────────────────────────

/** One bounce or complaint, from the provider's event. */
async function recordReport(pool, event) {
  const kind = event?.eventType === 'Complaint' ? 'complained'
    : event?.eventType === 'Bounce' && event.bounce?.bounceType === 'Permanent' ? 'bounced' : null;
  if (!kind) return false;
  const receipt = String(event.mail?.messageId || '');
  const { rows: [copy] } = await pool.query(
    `UPDATE app_mail_deliveries d SET status = $2 FROM app_mail_issues i
      WHERE d.provider_message_id = $1 AND i.id = d.issue_id
      RETURNING i.app_id, (SELECT email FROM app_mail_subscribers WHERE id = d.subscriber_id) AS email`, [receipt, kind]);
  // Our own copy says who; a provider may name everybody at a domain.
  const named = kind === 'bounced' ? event.bounce.bouncedRecipients : event.complaint?.complainedRecipients;
  const emails = copy?.email ? [copy.email] : (named?.length === 1 ? [cleanEmail(named[0].emailAddress)] : []).filter(Boolean);
  for (const email of emails) {
    await pool.query('INSERT INTO app_mail_suppressions (email, reason) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING', [email, kind]);
    await pool.query('DELETE FROM app_mail_subscribers WHERE email = $1', [email]);
  }
  if (copy) await holdIfBad(pool, copy.app_id);
  return true;
}

async function holdIfBad(pool, appId) {
  const sender = await senderOf(pool, appId);
  if (!sender || sender.paused_at) return;
  const { rows: [n] } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE d.status IN ('sent', 'bounced', 'complained'))::int AS sent,
            COUNT(*) FILTER (WHERE d.status = 'bounced')::int AS bounced,
            COUNT(*) FILTER (WHERE d.status = 'complained')::int AS complained
       FROM app_mail_deliveries d JOIN app_mail_issues i ON i.id = d.issue_id JOIN apps a ON a.id = i.app_id
      WHERE (a.id = $1 OR a.home_app_id = $1) AND d.claimed_at > NOW() - INTERVAL '30 days'`, [sender.home_id]);
  const over = (kind) => n[kind] >= HOLD[kind].least && n[kind] >= HOLD[kind].share * n.sent;
  const reason = over('complained') ? 'complaints' : over('bounced') ? 'bounces' : null;
  if (!reason) return;
  await setPaused(pool, { homeId: sender.home_id, reason });
  log.error('app-mail', 'A community\'s email is held', { homeId: sender.home_id, reason, ...n });
}

// ── The admin console ──────────────────────────────────────────────────

/** Hold a community's email (`reason`), or let it send again (null). */
async function setPaused(pool, { homeId, reason, by = null }) {
  await pool.query(
    `INSERT INTO app_mail_senders (app_id, paused_at, paused_reason, paused_by)
     VALUES ($1, CASE WHEN $2::text IS NULL THEN NULL ELSE NOW() END, $2, $3)
     ON CONFLICT (app_id) DO UPDATE SET paused_at = EXCLUDED.paused_at, paused_reason = EXCLUDED.paused_reason, paused_by = EXCLUDED.paused_by`,
    [homeId, reason, by]);
}

/** Who sends, for the console: every community with a list, busiest first. */
async function overview(pool, { env = process.env } = {}) {
  const { rows } = await pool.query(
    `SELECT home.id, home.slug, home.name, s.paused_at, s.paused_reason,
            (SELECT COUNT(*)::int FROM app_mail_subscribers r JOIN apps a ON a.id = r.app_id
              WHERE COALESCE(a.home_app_id, a.id) = home.id AND r.confirmed_at IS NOT NULL) AS subscribers,
            m.sent, m.bounced, m.complained
       FROM apps home
       LEFT JOIN app_mail_senders s ON s.app_id = home.id
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE d.status IN ('sent', 'bounced', 'complained'))::int AS sent,
                COUNT(*) FILTER (WHERE d.status = 'bounced')::int AS bounced,
                COUNT(*) FILTER (WHERE d.status = 'complained')::int AS complained
           FROM app_mail_deliveries d JOIN app_mail_issues i ON i.id = d.issue_id JOIN apps a ON a.id = i.app_id
          WHERE COALESCE(a.home_app_id, a.id) = home.id AND d.claimed_at > NOW() - INTERVAL '30 days') m ON TRUE
      WHERE home.home_app_id IS NULL
        AND EXISTS (SELECT 1 FROM app_mail_lists l JOIN apps a ON a.id = l.app_id WHERE COALESCE(a.home_app_id, a.id) = home.id)
      ORDER BY (s.paused_at IS NULL), m.sent DESC, home.id LIMIT 200`);
  return { on: !!ses.settings(env), missing: ses.missing(env), dailyMax: dailyMax(env), communities: rows };
}

module.exports = {
  LIMITS, dailyMax, view, setSubscribed, sendIssue, owedTargets, sendOwed,
  byCode, askToSubscribe, byToken, confirm, leave, recordReport, setPaused, overview,
};
