'use strict';

const appAccess = require('./app-access');
const { PRODUCTION_ORIGIN } = require('./cli-auth-constants');
const log = require('./logger');
const REMOVED = 'Removed by moderation';
// #5102: child_safety is first everywhere a reason is listed, its cases sort
// to the top of the queue, and a report with it marks the case
// preserve_evidence so the retention purge below keeps its evidence.
const CHILD_SAFETY = 'child_safety';
const REASONS = new Set([CHILD_SAFETY, 'spam', 'scam', 'harassment', 'hate', 'threats', 'sexual_content', 'impersonation', 'unsafe_avatar', 'unsafe_content', 'other']);
const TYPES = new Set(['app', 'user', 'app_message', 'conversation_message', 'request', 'change', 'app_post']);
// What a signed-out notice can name (#6049 item 3): what anybody can open.
const GUEST_TYPES = new Set(['app', 'user', 'request', 'change']);
const STATUSES = new Set(['new', 'in_review', 'resolved', 'dismissed']);
const ACTIONS = {
  app: ['suspend_app', 'restore_app'],
  user: ['suspend_user', 'hide_profile', 'restore_profile', 'restrict_user', 'restore_user'],
  app_message: ['hide_message', 'restore_message'],
  conversation_message: ['hide_message', 'restore_message'],
  // #6049: a request or a change has no restriction of its own here. A
  // moderator closes the request or withdraws the change with the project's
  // own tools, then resolves the case, or dismisses it.
  request: [],
  change: [],
  // #7788: Homeroom does not hold a post made inside an app, so it cannot
  // hide one. The moderator writes to the project, or suspends the app on the
  // app's own case.
  app_post: [],
};
class ModerationError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new ModerationError(status, message); };
function id(value) {
  const text = String(value ?? '');
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) <= 2147483647 ? Number(text) : null;
}
function details(value, required = false) {
  if (value != null && typeof value !== 'string') fail(400, 'Details must be text');
  const text = (value || '').trim();
  if (text.length > 1000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) fail(400, 'Details must contain at most 1,000 characters');
  if (required && !text) fail(400, 'Please explain the reason');
  return text;
}
async function transaction(pool, fn) {
  const db = await pool.connect();
  let result, notifications = [];
  try {
    await db.query('BEGIN'); result = await fn(db); await db.query('COMMIT');
    notifications = db.moderationNotifications || [];
  } catch (err) { await db.query('ROLLBACK').catch(() => {}); throw err; }
  finally { delete db.moderationNotifications; db.release(); }
  await Promise.all(notifications.map(id => require('./notifications').hydrateAndPush(pool, { id }).catch(() => {})));
  return result;
}

// Only visible content enters evidence; account secrets and whole private
// conversations are never selected. Row locks serialize snapshots with edits.
// `guest` (#6049 item 3): a signed-out notice. It reaches only what anybody
// may read without an account: a project's page, a published profile, a
// request or a change; never a message, and never anything a member sees.
async function resolveTarget(db, user, type, key, lock = false, { guest = false } = {}) {
  if (!TYPES.has(type)) fail(400, 'Invalid report target');
  if (guest) {
    if (!GUEST_TYPES.has(type)) fail(400, 'Invalid report target');
    user = null;
  } else if (!user?.id) fail(401, 'Sign in to report');
  if (type === 'app') {
    const { rows } = await db.query(
      `SELECT id, slug, name, created_by, self_hosted, main_sha, collab_visibility, view_visibility, moderation_suspended_at
         FROM apps WHERE slug = $1 ${lock ? 'FOR SHARE' : ''}`, [String(key)]);
    const app = rows[0];
    if (!app || !(await appAccess.checkAppAccess(db, app, user, 'view'))) fail(404, 'Target unavailable');
    if (user && Number(app.created_by) === Number(user.id)) fail(400, 'You cannot report your own app.');
    return { id: app.id, userId: app.created_by, label: app.name, blockAppSlug: app.self_hosted ? null : app.slug,
      evidence: { name: app.name, slug: app.slug, deployedVersion: app.main_sha }, files: [] };
  }
  if (type === 'user') {
    const { rows } = await db.query(
      `SELECT id, username, display_name, bio, profile_published, profile_disabled_at
         FROM users WHERE username = $1 ${lock ? 'FOR SHARE' : ''}`, [String(key)]);
    const row = rows[0];
    if (!row || (user && row.id === user.id)) fail(404, 'Target unavailable');
    if (!user && (!row.profile_published || row.profile_disabled_at)) fail(404, 'Target unavailable');
    // A non-public profile can still be reported by someone who has actually
    // encountered this person. The lookup does not become a user directory.
    if (!row.profile_published || row.profile_disabled_at) {
      const visible = await db.query(
        `SELECT 1 WHERE EXISTS (
           SELECT 1 FROM conversation_members mine JOIN conversation_members theirs
             ON mine.conversation_id = theirs.conversation_id
            WHERE mine.user_id = $1 AND theirs.user_id = $2
              AND mine.status IN ('member','invited') AND theirs.status = 'member'
         ) OR EXISTS (
           SELECT 1 FROM chat_messages m JOIN apps a ON a.id = m.app_id
            WHERE m.user_id = $2 AND (a.view_visibility = 'public' OR EXISTS (
              SELECT 1 FROM app_collaborators ac WHERE ac.app_id = a.id
                AND ac.user_id = $1 AND ac.status = 'member'))
         )`, [user.id, row.id]);
      if (!visible.rows.length) fail(404, 'Target unavailable');
    }
    const published = row.profile_published && !row.profile_disabled_at;
    const avatars = await db.query(
      `SELECT id, 'Profile avatar'::text AS filename, content_type, data FROM user_avatars WHERE user_id = $1`, [row.id]);
    return { id: row.id, userId: row.id, label: `@${row.username}`,
      evidence: { username: row.username, ...(published ? { displayName: row.display_name, bio: row.bio } : {}) }, files: avatars.rows };
  }
  if (type === 'request' || type === 'change') return resolveWork(db, user, type, key, lock);
  if (type === 'app_post') return resolveAppPost(db, user, key, lock);
  const messageId = id(key);
  if (!messageId) fail(404, 'Target unavailable');
  const conversation = type === 'conversation_message';
  const table = conversation ? 'conversation_messages' : 'chat_messages';
  const { rows } = await db.query(`SELECT * FROM ${table} WHERE id = $1 ${lock ? 'FOR SHARE' : ''}`, [messageId]);
  const row = rows[0];
  if (!row || (conversation ? row.sender_id : row.user_id) === user.id) fail(404, 'Target unavailable');
  // #2387: a deleted Workshop post has nothing left to report, and only an
  // ordinary post has an author to report; system lines and cards do not.
  if (!conversation && (row.deleted_at || row.msg_type !== 'message' || !row.user_id)) fail(404, 'Target unavailable');
  let location;
  if (conversation) {
    const membership = await require('./conversations').loadMembership(db, row.conversation_id, user.id);
    if (!membership || !(await require('./conversations').canDirectInteract(db, membership, user.id))) fail(404, 'Target unavailable');
    location = membership.title || (membership.kind === 'direct' ? 'Direct conversation' : 'Group conversation');
  } else {
    const apps = await db.query(`SELECT ${appAccess.ACCESS_COLUMNS} FROM apps WHERE id = $1`, [row.app_id]);
    if (!apps.rows[0] || !(await appAccess.checkAppAccess(db, apps.rows[0], user, 'view'))) fail(404, 'Target unavailable');
    location = apps.rows[0].name || apps.rows[0].slug || `App #${row.app_id}`;
    // Private coding-session discussions have an additional owner/share gate.
    if (row.thread_type === 'session') {
      const s = await db.query('SELECT user_id, shared_at FROM chat_sessions WHERE id = $1 AND app_id = $2', [row.thread_ref, row.app_id]);
      if (!s.rows[0] || (s.rows[0].user_id !== user.id && !s.rows[0].shared_at && !user.isAdmin)) fail(404, 'Target unavailable');
    }
  }
  const authorId = conversation ? row.sender_id : row.user_id;
  const blocked = await db.query('SELECT 1 FROM user_blocks WHERE blocker_id = $1 AND blocked_user_id = $2', [user.id, authorId]);
  if (blocked.rows.length) fail(404, 'Target unavailable');
  const author = await db.query('SELECT username FROM users WHERE id = $1', [authorId]);
  const objects = conversation && !row.moderation_hidden_at
    ? (await require('./shared-objects').hydrateForMessages(db, user, [row.id])).get(row.id) || [] : [];
  const files = await db.query(
    `SELECT id, filename, content_type, data FROM ${conversation ? 'conversation_message_attachments' : 'chat_message_attachments'} WHERE message_id = $1`, [row.id]);
  return { id: row.id, userId: conversation ? row.sender_id : row.user_id,
    label: `${conversation ? 'Private' : 'App'} message #${row.id}`,
    evidence: { author: author.rows[0]?.username || null, location, content: row.content, createdAt: row.created_at, editedAt: row.edited_at,
      conversationId: row.conversation_id || null, appId: row.app_id || null,
      threadType: row.thread_type || null, threadRef: row.thread_ref || null, objects },
    files: row.moderation_hidden_at ? [] : files.rows };
}
// #6049: a request, keyed "<slug>/<number>", or a change (a proposal), keyed
// by its id. Reportable by whoever may read it: the project's view gate, and
// for a change the rule its own page reads by (routes/sessions.js
// canViewSession). The snapshot is its title and description as reported.
async function resolveWork(db, user, type, key, lock) {
  let row = null;
  if (type === 'request') {
    const [slug, number, extra] = String(key ?? '').split('/');
    if (slug && id(number) && extra === undefined) {
      row = (await db.query(
        `SELECT r.id, r.app_id, r.number, r.title, r.body, r.created_by
           FROM requests r JOIN apps a ON a.id = r.app_id
          WHERE a.slug = $1 AND r.number = $2 ${lock ? 'FOR SHARE OF r' : ''}`, [slug, id(number)])).rows[0];
    }
  } else if (id(key)) {
    row = (await db.query(
      `SELECT id, app_id, pr_number AS number, COALESCE(pr_title, session_title) AS title, pr_body AS body,
              user_id AS created_by, status, shared_at
         FROM chat_sessions WHERE id = $1 ${lock ? 'FOR SHARE' : ''}`, [id(key)])).rows[0];
  }
  if (!row) fail(404, 'Target unavailable');
  const apps = await db.query(`SELECT ${appAccess.ACCESS_COLUMNS}, name FROM apps WHERE id = $1`, [row.app_id]);
  const app = apps.rows[0];
  if (!app || !(await appAccess.checkAppAccess(db, app, user, 'view'))) fail(404, 'Target unavailable');
  const own = user != null && row.created_by != null && Number(row.created_by) === Number(user.id);
  if (type === 'change' && !own && !user?.isAdmin
    && !(row.shared_at && ['active', 'paused'].includes(row.status))
    && !['promoted', 'merging', 'merged'].includes(row.status)) fail(404, 'Target unavailable');
  if (own) fail(400, type === 'request' ? 'You cannot report your own request.' : 'You cannot report your own change.');
  const author = row.created_by ? await db.query('SELECT username FROM users WHERE id = $1', [row.created_by]) : { rows: [] };
  const project = app.name || app.slug;
  const named = `${type === 'request' ? 'Request' : 'Change'}${row.number ? ` #${row.number}` : ''}`;
  return { id: row.id, userId: row.created_by || null, label: `${named} in ${project}`,
    evidence: { author: author.rows[0]?.username || null, location: project, slug: app.slug,
      [type === 'request' ? 'requestNumber' : 'changeId']: type === 'request' ? row.number : row.id,
      title: row.title || '', content: String(row.body || '').slice(0, 20000) },
    files: [] };
}
// #7788: a post made inside an app, as the app described it through
// usernode.reportContent: { app: '<slug>', postId, text, author }. Homeroom
// cannot read the post, so the words and the author's name are the app's own
// claim: they are evidence, shown as such, and the case names no account (a
// name an app sends must not put a person's account on a case). Anybody who
// can open the app may report a post in it.
const POST_TEXT_MAX = 4000;
const POST_REF_MAX = 200;
const POST_AUTHOR_MAX = 100;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
async function resolveAppPost(db, user, key, lock) {
  const slug = typeof key?.app === 'string' ? key.app : '';
  const postRef = typeof key?.postId === 'string' ? key.postId.trim() : '';
  if (!slug || !postRef || postRef.length > POST_REF_MAX || !postRef.isWellFormed() || /[\x00-\x1f]/.test(postRef)) fail(404, 'Target unavailable');
  // Well-formed after the cut: half an emoji is JSON PostgreSQL refuses, so a
  // post written to be cut there could otherwise never be reported.
  const words = (value, max) => (typeof value === 'string' ? value.replace(CONTROL, '').trim().slice(0, max).toWellFormed() : '');
  const { rows } = await db.query(
    `SELECT ${appAccess.ACCESS_COLUMNS}, name FROM apps WHERE slug = $1 ${lock ? 'FOR SHARE' : ''}`, [slug]);
  const app = rows[0];
  if (!app || !(await appAccess.checkAppAccess(db, app, user, 'view'))) fail(404, 'Target unavailable');
  await db.query('INSERT INTO moderation_app_posts (app_id, post_ref) VALUES ($1,$2) ON CONFLICT DO NOTHING', [app.id, postRef]);
  const post = (await db.query('SELECT id FROM moderation_app_posts WHERE app_id = $1 AND post_ref = $2', [app.id, postRef])).rows[0];
  const project = app.name || app.slug;
  return { id: post.id, userId: null, label: `Post in ${project}`,
    evidence: { fromApp: true, location: project, slug: app.slug, postId: postRef,
      postAuthor: words(key.author, POST_AUTHOR_MAX) || null, content: words(key.text, POST_TEXT_MAX) },
    files: [] };
}
function blockActions(type, target, userId) {
  if (type === 'app_post') return { blockUserId: null, blockAppSlug: null };
  if (type === 'app') return { blockUserId: null, blockAppSlug: target.blockAppSlug || null };
  return { blockAppSlug: null, blockUserId: target.userId !== userId ? target.userId : null,
    blockUsername: type === 'user' ? target.evidence.username : target.evidence.author };
}
// What a moderation notice says (#6049 item 1). Every decision here is a
// person's: moderate() refuses an actor without administrator write access
// and nothing automated calls it, so the notice can say so. A notice that
// restricts somebody, and the one that tells a reporter how their report
// ended, names the way to contest it: the support address, within 30 days
// (Terms 10.4). The address is the deployment's (config.mailReplyTo), read
// through the one helper that holds its default.
const APPEAL_DAYS = 30;
const DECIDED_BY = 'A person on the Homeroom team made this decision, not an automated system.';
const ACTION_LABELS = { hide_message: 'Your message was hidden', restore_message: 'Your message was restored', suspend_app: 'Your app was suspended', restore_app: 'Your app was restored', suspend_user: 'Your account was suspended from participation and your public profile was hidden', hide_profile: 'Your public profile was hidden', restore_profile: 'Your public profile was restored', restrict_user: 'Your participation was restricted', restore_user: 'Your participation was restored' };
const RESTRICTING = new Set(['hide_message', 'suspend_app', 'suspend_user', 'hide_profile', 'restrict_user']);
// The grounds a report can name, in the words of the report dialog.
const GROUNDS = { [CHILD_SAFETY]: 'child safety', spam: 'spam', scam: 'a scam', harassment: 'harassment', hate: 'hate', threats: 'threats', sexual_content: 'sexual content', impersonation: 'impersonation', unsafe_avatar: 'an unsafe picture', unsafe_content: 'unsafe content' };
function supportAddress(config) { return require('./waitlist-reminders').replyToOf(config); }
function groundsText(grounds) {
  const named = [...new Set((grounds || []).map(g => GROUNDS[g]).filter(Boolean))].slice(0, 3);
  if (!named.length) return '';
  return named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
}
// The admin's reason is cut, never the sentences after it: the row holds
// 1,200 characters and the way to appeal is the part that must arrive.
function withReason(head, reason, tail) {
  const room = Math.max(0, 1200 - head.length - tail.length - ' Reason: '.length - 2);
  let text = String(reason || '').trim().replace(/[.\s]+$/, '');
  if (text.length > room) text = `${text.slice(0, Math.max(0, room - 1)).trimEnd()}…`;
  return `${head}${text ? ` Reason: ${text}.` : ''}${tail}`;
}
function actionNotice(action, reason, { grounds = [], config = null } = {}) {
  const reported = groundsText(grounds);
  let tail = '';
  if (RESTRICTING.has(action)) {
    if (reported) tail += ` It was reported for ${reported}.`;
    tail += ` ${DECIDED_BY} To appeal, write to ${supportAddress(config)} within ${APPEAL_DAYS} days.`;
  } else tail += ` ${DECIDED_BY}`;
  return withReason(`${ACTION_LABELS[action]}.`, reason, tail);
}
function reportNotice(action, reason, { config = null } = {}) {
  const head = `Your report has been reviewed. ${action === 'resolve' ? 'We took action on what you reported.' : 'We took no action on what you reported.'}`;
  return withReason(head, reason, ` ${DECIDED_BY} To ask for a second look, write to ${supportAddress(config)} within ${APPEAL_DAYS} days.`);
}
async function notify(db, userId, kind, detail) {
  if (!userId) return;
  const { rows } = await db.query('INSERT INTO notifications (user_id, kind, detail) VALUES ($1, $2, $3) RETURNING id', [userId, kind, detail.slice(0, 1200)]);
  (db.moderationNotifications ||= []).push(rows[0].id);
}
// Compliance mail (#5072). Sent AFTER the transaction commits, for every
// newly inserted report row; a mail failure is logged and never reaches the
// reporter's request. The recipient is the deployment's compliance inbox
// (config.complianceEmail, defaulting to compliance@usernodelabs.org).
function sendComplianceMail(config, sendMail, payload) {
  const to = (config && config.complianceEmail) || 'compliance@usernodelabs.org';
  const url = `${PRODUCTION_ORIGIN}/#admin/reports/${payload.caseId}`;
  Promise.resolve()
    .then(() => (sendMail || require('./mail').send)(config, { kind: 'content_report', to, ...payload, url }))
    .catch((err) => log.warn('moderation', 'Compliance mail failed', { message: err.message }));
}

async function submitReport(pool, user, input, { config = null, sendMail = null } = {}) {
  if (!user?.id) fail(401, 'Sign in to report');
  if (!input || !REASONS.has(input.reason)) fail(400, 'Choose a report reason');
  const detail = details(input.detail, input.reason === 'other');
  // Set only when a report row was actually inserted; the duplicate path and
  // every refusal leave it null, so nothing is mailed. Never added to the
  // returned receipt, which goes to the client.
  let mailPayload = null;
  const result = await transaction(pool, async (db) => {
    // Per-user transactional rate guard includes all target types and devices.
    await db.query('SELECT pg_advisory_xact_lock(2721, $1)', [user.id]);
    let target = await resolveTarget(db, user, input.targetType, input.target);
    await db.query(
      `INSERT INTO moderation_cases (target_type, target_id, target_label, target_user_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT (target_type,target_id) DO NOTHING`,
      [input.targetType, target.id, target.label, target.userId]);
    const { rows: cases } = await db.query(
      'SELECT * FROM moderation_cases WHERE target_type = $1 AND target_id = $2 FOR UPDATE', [input.targetType, target.id]);
    const c = cases[0];
    // Case before target row: same lock order as moderator actions. Recheck
    // access and snapshot only after both have been locked.
    target = await resolveTarget(db, user, input.targetType, input.target, true);
    if (['new', 'in_review'].includes(c.status)) {
      const existing = await db.query(`SELECT id FROM moderation_reports WHERE case_id = $1 AND (cycle = $2 OR (cycle = 0 AND evidence->>'legacyStatus' = 'pending')) AND reporter_user_id = $3`, [c.id, c.cycle, user.id]);
      if (existing.rows.length) return { id: existing.rows[0].id, received: true, duplicate: true, ...blockActions(input.targetType, target, user.id) };
    }
    const rate = await db.query(
      `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour') AS hourly, COUNT(*) AS daily
         FROM moderation_reports WHERE reporter_user_id = $1 AND created_at > NOW() - INTERVAL '1 day'`, [user.id]);
    if (Number(rate.rows[0].hourly) >= 10 || Number(rate.rows[0].daily) >= 30) fail(429, 'Reporting limit reached. Please try again later.');
    const reportId = await fileReport(db, c, input.targetType, target, user.id, input.reason, detail, target.evidence);
    await notify(db, user.id, 'moderation_report', `Report #${reportId} received. We’ll review it.`);
    mailPayload = {
      caseId: c.id,
      reportId,
      reason: input.reason,
      detail,
      targetType: input.targetType,
      targetLabel: target.label,
      reporter: user.username,
    };
    return { id: reportId, received: true, duplicate: false, ...blockActions(input.targetType, target, user.id) };
  });
  if (config && mailPayload) sendComplianceMail(config, sendMail, mailPayload);
  return result;
}

// Opens (or reopens) the case's round and files one report in it, with its
// evidence and files. The caller holds the case row's lock.
async function fileReport(db, c, type, target, reporterId, reason, detail, evidence) {
  if (['resolved', 'dismissed'].includes(c.status)) {
    c.cycle++;
    await db.query("UPDATE moderation_cases SET cycle = $2, status = 'new', closed_at = NULL, revision = revision + 1, updated_at = NOW() WHERE id = $1", [c.id, c.cycle]);
  }
  const { rows } = await db.query(
    `INSERT INTO moderation_reports (case_id, cycle, reporter_user_id, reason, detail, evidence)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [c.id, c.cycle, reporterId, reason, detail, JSON.stringify(evidence)]);
  for (const file of target.files) {
    const saved = await db.query(
      `INSERT INTO moderation_evidence_files (source_type, source_id, filename, content_type, data)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (source_type,source_id) DO UPDATE SET source_id = EXCLUDED.source_id RETURNING id`,
      [type, file.id, file.filename, file.content_type, file.data]);
    await db.query('INSERT INTO moderation_report_files (report_id,file_id) VALUES ($1,$2)', [rows[0].id, saved.rows[0].id]);
  }
  await db.query(
    `UPDATE moderation_cases SET revision = revision + 1, updated_at = NOW(),
       preserve_evidence = preserve_evidence OR $2::boolean WHERE id = $1`,
    [c.id, reason === CHILD_SAFETY]);
  return rows[0].id;
}

// #6049 item 3: a notice from somebody who is not signed in (notice and
// action, DSA Art. 16), sent from the form at /report
// (src/routes/public-report.js). It names what it reports by its link, which
// is read here into a target the signed-in dialog could also name; the
// reporter's optional email is kept in the report's evidence, so the
// retention purge clears it with the rest. Nobody is notified in the app: a
// moderator who wants to answer writes to that address.
const NOTICE_LINK_MAX = 2000;
const NOTICE_EMAIL = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]{1,190}\.[^\s@<>()",;:.]{2,63}$/;
// How signed-out notices are limited. No count of other people's notices
// about a target ever refuses a sender, so nobody can silence a target by
// reporting it first:
//   1. The route: ten an hour per network address, every reason included
//      (publicReportLimiter in middleware/rate-limits.js).
//   2. Refusal is per sender only: three an hour about one target from one
//      network address (kept as a keyed hash, never the address itself),
//      and, when an email is given, three from that email too. An email is
//      not verified, so it is only ever an extra limit, never the identity.
//   3. One target mails the compliance inbox at most once an hour for each
//      severity: the first serious notice is mailed whatever ordinary mail
//      went before. Later notices about it are filed; the queue shows them.
//   4. A filing backstop for everything together: a thousand an hour, and
//      up to two thousand for a serious ground, so a flood cannot fill the
//      table without bound.
//   5. Mail: thirty an hour for serious grounds, a hundred for the rest;
//      past that they are filed without mail, and once an hour a serious
//      one past its budget sends a single digest saying how many more
//      serious notices are waiting in the queue.
const NOTICES_PER_SENDER_TARGET_HOUR = 3;
const NOTICES_FILED_PER_HOUR = 1000;
const SERIOUS_NOTICES_FILED_PER_HOUR = 2000;
const NOTICES_MAILED_PER_HOUR = 100;
const SERIOUS_NOTICES_MAILED_PER_HOUR = 30;
const SERIOUS = new Set([CHILD_SAFETY, 'threats']);
const NOTICE_LIMITS = Object.freeze({ NOTICES_PER_SENDER_TARGET_HOUR, NOTICES_FILED_PER_HOUR, SERIOUS_NOTICES_FILED_PER_HOUR, NOTICES_MAILED_PER_HOUR, SERIOUS_NOTICES_MAILED_PER_HOUR, SERIOUS: [...SERIOUS] });
// Who sent a notice, for limit 2: always a keyed hash of the network
// address. Kept in the evidence, so the purge clears it.
function noticeSender(ip, config) {
  const key = (config && config.sessionSecret) || 'homeroom-notice-sender';
  return `ip:${require('crypto').createHmac('sha256', String(key)).update(`notice:${String(ip || '')}`).digest('base64url').slice(0, 22)}`;
}
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/i;
const USERNAME = /^[A-Za-z0-9_.-]{1,64}$/;
function decodePart(part) {
  try { return decodeURIComponent(part); } catch { return part; }
}
// Reads a Homeroom link into what it shows: `#app/<slug>` or `/app/<slug>`
// (a project), `…/dev/issues/<n>` (a request), `…/dev/proposals/<id>` or
// `…/dev/shared/<id>` (a change, by its id), `…/dev/changes/<N>` (a change,
// by its pull request number) and `#profile/<username>`. The host is not
// read: the link only names a row, which is looked up and access-checked as
// it would be for anybody signed out.
function parseReportLink(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) fail(400, 'Paste the link to what you are reporting.');
  if (text.length > NOTICE_LINK_MAX) fail(400, 'That link is too long.');
  let url;
  try { url = new URL(text, 'https://homeroom.invalid'); } catch { url = null; }
  if (!url || !/^https?:$/.test(url.protocol)) fail(400, 'That does not look like a Homeroom link.');
  const split = (where) => where.split('?')[0].split('/').filter(Boolean).map(decodePart);
  for (const parts of [split(url.hash.replace(/^#/, '')), split(url.pathname)]) {
    const at = parts.findIndex((part) => part === 'app' || part === 'apps' || part === 'profile');
    if (at < 0) continue;
    const [kind, name, ...rest] = parts.slice(at);
    if (kind === 'profile') {
      if (name && USERNAME.test(name)) return { targetType: 'user', target: name };
      continue;
    }
    if (!name || !SLUG.test(name)) continue;
    if (rest[0] === 'dev' && /^[1-9]\d{0,9}$/.test(rest[2] || '')) {
      const n = Number(rest[2]);
      if (rest[1] === 'issues') return { targetType: 'request', target: `${name}/${n}` };
      if (rest[1] === 'proposals' || rest[1] === 'shared') return { targetType: 'change', target: n };
      if (rest[1] === 'changes') return { targetType: 'change', slug: name, prNumber: n };
    }
    return { targetType: 'app', target: name };
  }
  fail(400, 'That link does not point to a project, a profile, a request or a change on Homeroom.');
}
function noticeEmail(value) {
  if (value != null && typeof value !== 'string') fail(400, 'Check the email address.');
  const text = (value || '').trim();
  if (!text) return null;
  if (text.length > 254 || !NOTICE_EMAIL.test(text)) fail(400, 'Check the email address.');
  return text;
}
async function submitNotice(pool, input, { config = null, sendMail = null } = {}) {
  if (!input || !REASONS.has(input.reason)) fail(400, 'Choose a report reason');
  const detail = details(input.detail, true);
  const email = noticeEmail(input.email);
  const link = typeof input.link === 'string' ? input.link.trim() : '';
  const named = parseReportLink(link);
  const serious = SERIOUS.has(input.reason);
  const sender = noticeSender(input.ip, config);
  let mailPayload = null;
  let mail = false;
  let digest = 0;
  const result = await transaction(pool, async (db) => {
    // One lock for every signed-out notice: each limit is counted and
    // written in the same breath.
    await db.query('SELECT pg_advisory_xact_lock(2722, 0)');
    const hour = (await db.query(
      `SELECT COUNT(*) AS filed,
              COUNT(*) FILTER (WHERE (evidence->'notice'->>'mailed')::boolean AND reason = ANY($1)) AS serious_mailed,
              COUNT(*) FILTER (WHERE (evidence->'notice'->>'mailed')::boolean AND NOT reason = ANY($1)) AS other_mailed
         FROM moderation_reports
        WHERE reporter_user_id IS NULL AND evidence ? 'notice' AND created_at > NOW() - INTERVAL '1 hour'`, [[...SERIOUS]])).rows[0];
    if (Number(hour.filed) >= (serious ? SERIOUS_NOTICES_FILED_PER_HOUR : NOTICES_FILED_PER_HOUR)) {
      fail(429, 'We are receiving an unusual number of reports. Please try again later.');
    }
    let key = named.target;
    if (named.prNumber) {
      const found = await db.query(
        `SELECT s.id FROM chat_sessions s JOIN apps a ON a.id = s.app_id
          WHERE a.slug = $1 AND s.pr_number = $2 ORDER BY s.id DESC LIMIT 1`, [named.slug, named.prNumber]);
      if (!found.rows.length) fail(404, 'Target unavailable');
      key = found.rows[0].id;
    }
    const type = named.targetType;
    let target = await resolveTarget(db, null, type, key, false, { guest: true });
    await db.query(
      `INSERT INTO moderation_cases (target_type, target_id, target_label, target_user_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT (target_type,target_id) DO NOTHING`,
      [type, target.id, target.label, target.userId]);
    const { rows: cases } = await db.query(
      'SELECT * FROM moderation_cases WHERE target_type = $1 AND target_id = $2 FOR UPDATE', [type, target.id]);
    const c = cases[0];
    target = await resolveTarget(db, null, type, key, true, { guest: true });
    const onTarget = (await db.query(
      `SELECT COUNT(*) FILTER (WHERE evidence->'notice'->>'sender' = $2) AS mine,
              COUNT(*) FILTER (WHERE $3::text IS NOT NULL AND lower(evidence->'notice'->>'email') = lower($3::text)) AS mine_by_email,
              COUNT(*) FILTER (WHERE (evidence->'notice'->>'mailed')::boolean) AS mailed,
              COUNT(*) FILTER (WHERE (evidence->'notice'->>'mailed')::boolean AND reason = ANY($4)) AS serious_mailed
         FROM moderation_reports
        WHERE case_id = $1 AND reporter_user_id IS NULL AND evidence ? 'notice' AND created_at > NOW() - INTERVAL '1 hour'`,
      [c.id, sender, email, [...SERIOUS]])).rows[0];
    if (Number(onTarget.mine) >= NOTICES_PER_SENDER_TARGET_HOUR || Number(onTarget.mine_by_email) >= NOTICES_PER_SENDER_TARGET_HOUR) {
      fail(429, 'You have already reported this several times in the last hour. Please try again later.');
    }
    const priorMailed = Number(serious ? onTarget.serious_mailed : onTarget.mailed);
    const underBudget = Number(serious ? hour.serious_mailed : hour.other_mailed)
      < (serious ? SERIOUS_NOTICES_MAILED_PER_HOUR : NOTICES_MAILED_PER_HOUR);
    mail = priorMailed === 0 && underBudget;
    // Past the serious budget: one digest an hour, never silence.
    if (serious && priorMailed === 0 && !underBudget) {
      const waiting = (await db.query(
        `SELECT COUNT(*) FILTER (WHERE NOT COALESCE((evidence->'notice'->>'mailed')::boolean, false)) AS unmailed,
                COUNT(*) FILTER (WHERE (evidence->'notice'->>'digest')::boolean) AS digests
           FROM moderation_reports
          WHERE reporter_user_id IS NULL AND evidence ? 'notice' AND reason = ANY($1) AND created_at > NOW() - INTERVAL '1 hour'`,
        [[...SERIOUS]])).rows[0];
      if (Number(waiting.digests) === 0) digest = Number(waiting.unmailed) + 1;
    }
    const evidence = { ...target.evidence, notice: { signedOut: true, email, link: link.slice(0, NOTICE_LINK_MAX), sender, mailed: mail, ...(digest ? { digest: true } : {}) } };
    const reportId = await fileReport(db, c, type, target, null, input.reason, detail, evidence);
    mailPayload = {
      caseId: c.id, reportId, reason: input.reason, detail, targetType: type, targetLabel: target.label,
      reporter: email ? `a signed-out visitor (${email})` : 'a signed-out visitor',
    };
    return { id: reportId, received: true };
  });
  if (config && mailPayload && mail) sendComplianceMail(config, sendMail, mailPayload);
  else if (config && mailPayload && digest) {
    sendComplianceMail(config, sendMail, { ...mailPayload,
      detail: `${digest} more serious ${digest === 1 ? 'notice was' : 'notices were'} filed in the last hour without a mail each; see the queue.` });
  } else if (mailPayload && !mail) log.info('moderation', 'Signed-out notice filed without compliance mail (limit)', { caseId: mailPayload.caseId });
  return result;
}

async function moderate(pool, actor, caseId, input, { config = null } = {}) {
  if (!actor?.canAdminWrite) fail(403, 'Administrator write access required');
  const action = input?.action;
  const reason = details(input?.reason, true);
  if (!Number.isSafeInteger(input?.revision)) fail(400, 'Case revision required');
  return transaction(pool, async (db) => {
    if (['restrict_user', 'suspend_user'].includes(action)) await db.query('SELECT pg_advisory_xact_lock($1)', [require('./advisory-locks').ADMIN_MUTATION_LOCK]);
    const { rows } = await db.query('SELECT * FROM moderation_cases WHERE id = $1 FOR UPDATE', [caseId]);
    const c = rows[0];
    if (!c) fail(404, 'Case not found');
    if (c.revision !== input.revision) fail(409, 'This case changed. Refresh before acting.');
    const caseAction = ['review', 'resolve', 'dismiss', 'reopen', 'note', 'release_evidence'].includes(action);
    if (!caseAction && !ACTIONS[c.target_type].includes(action)) fail(400, 'Action does not apply to this target');
    if (['resolved', 'dismissed'].includes(c.status) && action === 'review') fail(409, 'Reopen this case first');
    if (['resolve', 'dismiss'].includes(action) && ['resolved', 'dismissed'].includes(c.status)) fail(409, 'Case already closed');
    if (action === 'reopen' && !['resolved', 'dismissed'].includes(c.status)) fail(409, 'Case is already open');
    if (action === 'release_evidence' && !c.preserve_evidence) fail(409, 'Evidence is not preserved for this case');
    if (['resolve', 'dismiss'].includes(action)) {
      const { actionTaken } = await reviewState(db, c);
      // A request or a change is acted on with the project's own tools
      // (ACTIONS above), so its case may be resolved with no action here.
      if (action === 'resolve' && !actionTaken && ACTIONS[c.target_type].length) fail(409, 'No moderation action has been taken. Dismiss this case instead.');
      if (action === 'dismiss' && actionTaken) fail(409, 'A moderation action has been taken. Resolve this case instead.');
    }
    let effect = null;
    // #5102: lifting the hold is a full administrator's audited decision (the
    // moderation_actions row below carries who, when and why); the ordinary
    // retention clock applies again from the case's closing time.
    if (action === 'release_evidence') await db.query('UPDATE moderation_cases SET preserve_evidence = FALSE WHERE id = $1', [c.id]);
    if (action === 'hide_message' || action === 'restore_message') {
      const table = c.target_type === 'app_message' ? 'chat_messages' : 'conversation_messages';
      const message = await db.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [c.target_id]);
      const m = message.rows[0];
      if (!m) fail(404, 'Message no longer exists');
      if (action === 'hide_message') {
        if (m.moderation_hidden_at) fail(409, 'Message is already hidden');
        await db.query(
          `INSERT INTO moderation_message_originals (target_type,target_id,content,metadata)
           VALUES ($1,$2,$3,$4) ON CONFLICT (target_type,target_id) DO NOTHING`,
          [c.target_type, m.id, m.content, m.metadata ? JSON.stringify(m.metadata) : null]);
        await db.query(`UPDATE ${table} SET content = $2, moderation_hidden_at = NOW()${c.target_type === 'app_message' ? ", metadata = '{}'::jsonb" : ''} WHERE id = $1`, [m.id, REMOVED]);
        await db.query(`DELETE FROM notifications WHERE ${c.target_type === 'app_message' ? 'chat_message_id' : 'conversation_message_id'} = $1`, [m.id]);
      } else {
        if (!m.moderation_hidden_at) fail(409, 'Message is not hidden');
        const original = await db.query('SELECT content, metadata FROM moderation_message_originals WHERE target_type = $1 AND target_id = $2', [c.target_type, m.id]);
        if (!original.rows[0]) fail(409, 'Original content is unavailable');
        const o = original.rows[0];
        await db.query(`UPDATE ${table} SET content = $2, moderation_hidden_at = NULL${c.target_type === 'app_message' ? ', metadata = $3' : ''} WHERE id = $1`, c.target_type === 'app_message' ? [m.id, o.content, o.metadata] : [m.id, o.content]);
        await db.query('DELETE FROM moderation_message_originals WHERE target_type = $1 AND target_id = $2', [c.target_type, m.id]);
      }
      effect = { type: c.target_type, id: m.id, appId: m.app_id, conversationId: m.conversation_id };
    } else if (action === 'suspend_app' || action === 'restore_app') {
      const result = await db.query(`UPDATE apps SET moderation_suspended_at = ${action === 'suspend_app' ? 'NOW()' : 'NULL'} WHERE id = $1 AND self_hosted IS NOT TRUE AND moderation_suspended_at IS ${action === 'suspend_app' ? 'NULL' : 'NOT NULL'} RETURNING id`, [c.target_id]);
      if (!result.rows.length) fail(409, 'App unavailable, already in this state, or the platform app cannot be suspended here');
      effect = { type: 'app', appId: c.target_id, suspended: action === 'suspend_app' };
    } else if (['suspend_user', 'restrict_user', 'restore_user'].includes(action)) {
      if (action !== 'restore_user') {
        if (Number(c.target_id) === Number(actor.id)) fail(409, 'You cannot restrict your own account');
        const target = await db.query('SELECT is_admin, admin_readonly FROM users WHERE id = $1 FOR UPDATE', [c.target_id]);
        if (!target.rows[0]) fail(404, 'User no longer exists');
        if (target.rows[0].is_admin && !target.rows[0].admin_readonly) {
          const others = await db.query('SELECT id FROM users WHERE is_admin = TRUE AND admin_readonly = FALSE AND participation_restricted_at IS NULL AND id <> $1', [c.target_id]);
          if (!others.rows.length) fail(409, 'Cannot restrict the last full administrator');
        }
      }
      const changed = action === 'suspend_user'
        ? await db.query(`UPDATE users SET participation_restricted_at = COALESCE(participation_restricted_at, NOW()),
            profile_disabled_at = COALESCE(profile_disabled_at, NOW()),
            profile_disabled_by = CASE WHEN profile_disabled_at IS NULL THEN $2::integer ELSE profile_disabled_by END,
            profile_disabled_reason = CASE WHEN profile_disabled_at IS NULL THEN $3::text ELSE profile_disabled_reason END,
            profile_updated_at = NOW()
          WHERE id = $1 AND (participation_restricted_at IS NULL OR profile_disabled_at IS NULL) RETURNING id`, [c.target_id, actor.id, reason.slice(0,240)])
        : await db.query(`UPDATE users SET participation_restricted_at = ${action === 'restrict_user' ? 'NOW()' : 'NULL'} WHERE id = $1 AND participation_restricted_at IS ${action === 'restrict_user' ? 'NULL' : 'NOT NULL'} RETURNING id`, [c.target_id]);
      if (!changed.rows.length) fail(409, 'User unavailable or participation state already changed');
    } else if (action === 'hide_profile' || action === 'restore_profile') {
      const changed = await db.query(`UPDATE users SET profile_disabled_at = CASE WHEN $2::boolean THEN NOW() ELSE NULL END, profile_disabled_by = CASE WHEN $2::boolean THEN $3::integer ELSE NULL END, profile_disabled_reason = CASE WHEN $2::boolean THEN $4::text ELSE NULL END, profile_updated_at = NOW() WHERE id = $1 AND (profile_disabled_at IS NOT NULL) <> $2::boolean RETURNING id`, [c.target_id, action === 'hide_profile', actor.id, reason.slice(0,240)]);
      if (!changed.rows.length) fail(409, 'User unavailable or profile state already changed');
    }
    const status = { review: 'in_review', resolve: 'resolved', dismiss: 'dismissed', reopen: 'new' }[action] || (!caseAction && c.status === 'new' ? 'in_review' : c.status);
    await db.query(
      `UPDATE moderation_cases SET status = $2::varchar(16), revision = revision + 1, updated_at = NOW(),
         closed_at = CASE WHEN $2::varchar(16) IN ('resolved','dismissed') THEN COALESCE(closed_at,NOW()) ELSE NULL END WHERE id = $1`, [c.id, status]);
    await db.query('INSERT INTO moderation_actions (case_id,actor_id,action,reason) VALUES ($1,$2,$3,$4)', [c.id, actor.id, action, reason]);
    if (action === 'resolve' || action === 'dismiss') {
      const reporters = await db.query('SELECT DISTINCT reporter_user_id FROM moderation_reports WHERE case_id = $1 AND (cycle = $2 OR (cycle = 0 AND evidence->>\'legacyStatus\' = \'pending\'))', [c.id, c.cycle]);
      await db.query(`UPDATE profile_reports old SET status = $2, resolved_at = NOW(), resolved_by = $3 FROM moderation_reports r WHERE r.case_id = $1 AND r.legacy_type = 'profile' AND r.legacy_id = old.id AND old.status = 'pending'`, [c.id,status,actor.id]);
      await db.query(`UPDATE conversation_message_reports old SET status = $2, resolved_at = NOW(), resolved_by = $3 FROM moderation_reports r WHERE r.case_id = $1 AND r.legacy_type = 'conversation' AND r.legacy_id = old.id AND old.status = 'pending'`, [c.id,status,actor.id]);
      await db.query(`UPDATE chat_message_reports old SET status = $2, resolved_at = NOW(), resolved_by = $3 FROM moderation_reports r WHERE r.case_id = $1 AND r.legacy_type = 'app_message' AND r.legacy_id = old.id AND old.status = 'pending'`, [c.id,status,actor.id]);
      await db.query(`UPDATE app_reports old SET status = $2, resolved_at = NOW(), resolved_by = $3 FROM moderation_reports r WHERE r.case_id = $1 AND r.legacy_type = 'app' AND r.legacy_id = old.id AND old.status = 'pending'`, [c.id,status,actor.id]);
      for (const r of reporters.rows) await notify(db, r.reporter_user_id, 'moderation_report', reportNotice(action, reason, { config }));
    } else if (!caseAction) {
      // The ground is what this round's reports named; who reported is never said.
      const grounds = await db.query('SELECT DISTINCT reason FROM moderation_reports WHERE case_id = $1 AND cycle = $2 ORDER BY reason', [c.id, c.cycle]);
      await notify(db, c.target_user_id, 'moderation_action', actionNotice(action, reason, { grounds: grounds.rows.map(r => r.reason), config }));
    }
    return { id: c.id, revision: c.revision + 1, status, effect };
  });
}

async function reviewState(db, c) {
  let result;
  if (c.target_type === 'app') result = await db.query('SELECT id, name, slug, self_hosted, moderation_suspended_at FROM apps WHERE id = $1', [c.target_id]);
  else if (c.target_type === 'user') result = await db.query('SELECT id, username, profile_disabled_at, participation_restricted_at FROM users WHERE id = $1', [c.target_id]);
  else if (c.target_type === 'request') result = await db.query('SELECT r.id, r.number, r.state, a.slug FROM requests r JOIN apps a ON a.id = r.app_id WHERE r.id = $1', [c.target_id]);
  else if (c.target_type === 'change') result = await db.query('SELECT s.id, s.pr_number AS number, s.status AS state, a.slug FROM chat_sessions s JOIN apps a ON a.id = s.app_id WHERE s.id = $1', [c.target_id]);
  else if (c.target_type === 'app_post') result = await db.query('SELECT p.id, p.post_ref, a.slug, a.name FROM moderation_app_posts p JOIN apps a ON a.id = p.app_id WHERE p.id = $1', [c.target_id]);
  else result = await db.query(`SELECT id, moderation_hidden_at FROM ${c.target_type === 'app_message' ? 'chat_messages' : 'conversation_messages'} WHERE id = $1`, [c.target_id]);
  const target = result.rows[0] || null;
  // Read the full audit, not the paginated history shown in the console. Notes,
  // review/closure markers and restoration alone do not count as enforcement.
  const { rows } = await db.query(`SELECT EXISTS (SELECT 1 FROM moderation_actions
    WHERE case_id = $1 AND action IN ('suspend_app','suspend_user','restrict_user','hide_profile','hide_message')) AS taken`, [c.id]);
  return { target, actionTaken: !!(rows[0].taken || target?.moderation_suspended_at || target?.moderation_hidden_at || target?.profile_disabled_at || target?.participation_restricted_at) };
}

async function isRestricted(db, userId) {
  if (!userId) return false;
  const { rows } = await db.query('SELECT participation_restricted_at FROM users WHERE id = $1', [userId]);
  return !!rows[0]?.participation_restricted_at;
}
async function purgeExpired(db) {
  // Migrated records have one retention clock. Remove old copies before
  // dropping unified metadata, so boot-time import cannot resurrect them.
  // #5102: a case with preserve_evidence (every child-safety case, until a
  // full administrator releases it) is outside that clock: nothing below
  // removes its reports, evidence, files, audit or hidden originals.
  await db.query(`DELETE FROM profile_reports old USING moderation_reports r, moderation_cases c WHERE r.case_id = c.id AND r.legacy_type = 'profile' AND r.legacy_id = old.id AND c.closed_at < NOW() - INTERVAL '180 days' AND NOT c.preserve_evidence`);
  await db.query(`DELETE FROM conversation_message_reports old USING moderation_reports r, moderation_cases c WHERE r.case_id = c.id AND r.legacy_type = 'conversation' AND r.legacy_id = old.id AND c.closed_at < NOW() - INTERVAL '180 days' AND NOT c.preserve_evidence`);
  await db.query(`DELETE FROM chat_message_reports old USING moderation_reports r, moderation_cases c WHERE r.case_id = c.id AND r.legacy_type = 'app_message' AND r.legacy_id = old.id AND c.closed_at < NOW() - INTERVAL '180 days' AND NOT c.preserve_evidence`);
  await db.query(`DELETE FROM app_reports old USING moderation_reports r, moderation_cases c WHERE r.case_id = c.id AND r.legacy_type = 'app' AND r.legacy_id = old.id AND c.closed_at < NOW() - INTERVAL '180 days' AND NOT c.preserve_evidence`);
  await db.query(`DELETE FROM moderation_report_files f USING moderation_reports r, moderation_cases c
    WHERE f.report_id = r.id AND r.case_id = c.id AND c.closed_at < NOW() - INTERVAL '180 days' AND NOT c.preserve_evidence`);
  await db.query(`UPDATE moderation_reports r SET evidence = NULL, detail = NULL FROM moderation_cases c
    WHERE c.id = r.case_id AND c.closed_at < NOW() - INTERVAL '180 days' AND NOT c.preserve_evidence`);
  await db.query('DELETE FROM moderation_evidence_files f WHERE NOT EXISTS (SELECT 1 FROM moderation_report_files r WHERE r.file_id = f.id)');
  await db.query(`DELETE FROM moderation_actions a WHERE a.created_at < NOW() - INTERVAL '1 year'
    AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.id = a.case_id AND c.preserve_evidence)`);
  await db.query(`DELETE FROM moderation_reports r USING moderation_cases c WHERE r.case_id = c.id AND c.closed_at < NOW() - INTERVAL '1 year' AND NOT c.preserve_evidence`);
  // Hidden originals are retained live content needed for restoration, not
  // report evidence. Once their message is deleted they have no purpose,
  // unless their case is preserved: then the original is the evidence.
  await db.query(`DELETE FROM moderation_message_originals o WHERE o.target_type = 'app_message' AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.id = o.target_id)
    AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.target_type = o.target_type AND c.target_id = o.target_id AND c.preserve_evidence)`);
  await db.query(`DELETE FROM moderation_message_originals o WHERE o.target_type = 'conversation_message' AND NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = o.target_id)
    AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.target_type = o.target_type AND c.target_id = o.target_id AND c.preserve_evidence)`);
}
module.exports = { REMOVED, CHILD_SAFETY, REASONS, TYPES, STATUSES, ACTIONS, ModerationError, id, details, transaction, resolveTarget, submitReport, submitNotice, parseReportLink, GUEST_TYPES, NOTICE_LIMITS, moderate, actionNotice, reportNotice, reviewState, isRestricted, purgeExpired };
