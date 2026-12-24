'use strict';

// Putting a question about a community or its apps to the community
// (docs/plans/community-apps.md): add an app, turn on a public link, let
// one app read another, give the community a name of its own. Each is a
// governance row like any other: the governance machine counts its votes by
// the app's own rule and applies it (src/workflow/governance-proposal/).
//
// Somebody who is the only member has nobody else to ask, so their asking is
// their Yes: it is cast for them, and what they asked for happens at once.

const log = require('./logger');

const KINDS = Object.freeze(['community_app', 'app_link', 'app_connection', 'community_name']);

/** The page a question is voted on, as every other governance link is built. */
function pagePath(slug, issueId) {
  return `#app/${encodeURIComponent(slug)}/dev/governance/${issueId}`;
}

/** The questions of one kind still open on an app, oldest first. */
async function openOf(db, appId, kind) {
  const { rows } = await db.query(
    `SELECT i.id, i.title, i.payload, i.created_at, i.created_by, u.username AS asked_by
       FROM issues i LEFT JOIN users u ON u.id = i.created_by
      WHERE i.app_id = $1 AND i.kind = $2 AND i.status = 'open'
      ORDER BY i.id`, [appId, kind]);
  return rows;
}

/** Whether this person is the only one in the app's community. */
async function aloneIn(db, appId, userId) {
  const { rows: [r] } = await db.query(
    `SELECT COUNT(*)::int AS n, COALESCE(BOOL_OR(m.user_id = $2), false) AS mine
       FROM apps a JOIN community_members m ON m.community_id = a.community_id
      WHERE a.id = $1`, [appId, userId]);
  return r.n === 1 && r.mine;
}

/**
 * Ask. `refuse(db, open)` runs under a lock that lets one question be asked on
 * an app at a time, with the open ones of this kind, and answers a refusal
 * ({ status, error, code }) or null. Resolves { ok: true, issueId, href, decided }
 * or { ok: false, status, error, code, href? }.
 */
async function ask(pool, { app, user, kind, title, description, payload, refuse = async () => null, deps = {} }) {
  if (!KINDS.includes(kind)) throw new Error(`Not a community question: ${kind}`);
  const db = await pool.connect();
  let issueId;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1), $2)', ['community-decisions', Number(app.id)]);
    const refused = await refuse(db, await openOf(db, app.id, kind));
    if (refused) {
      await db.query('ROLLBACK');
      return { ok: false, ...refused };
    }
    const { rows: [row] } = await db.query(
      `INSERT INTO issues (app_id, title, description, kind, payload, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [app.id, title.slice(0, 512), description || null, kind, JSON.stringify(payload), user.id]);
    issueId = Number(row.id);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }

  const ws = deps.ws || require('./ws');
  const workflow = deps.workflow || require('../workflow/platform.ts');
  await ws.sendSystemMessage(pool, app.id, `${user.username} asked: ${title}`, 'system', null,
    { type: 'governance', ref: issueId }).catch(() => {});
  // The next vote, or the boot backfill, files one that fails here.
  await workflow.fileProposal(issueId, app.id).catch((err) =>
    log.warn('community-decisions', 'Filing the vote failed', { issueId, err: err.message }));

  let decided = false;
  if (await aloneIn(pool, app.id, user.id)) {
    const reply = await workflow.voteOnProposal({ id: issueId, app_id: app.id, kind, status: 'open' }, user,
      { vote: 'up', reason: null, requestKey: `alone:${issueId}` })
      .catch((err) => { log.warn('community-decisions', 'The only member\'s Yes was not cast', { issueId, err: err.message }); return null; });
    decided = Object.values(reply?.body || {}).some((v) => v?.applied === true);
  }
  ws.pushIssueUpdate({ action: 'created', appSlug: app.slug, appId: app.id, issueId, kind });
  if (!decided) {
    (deps.notifications || require('./notifications')).notifyIssueFiled?.(pool, {
      appId: app.id, issueNumber: issueId, authorId: user.id, text: '',
    });
  }
  log.info('community-decisions', 'Asked', { kind, slug: app.slug, issueId, decided });
  return { ok: true, issueId, href: pagePath(app.slug, issueId), decided };
}

module.exports = { KINDS, ask, openOf, aloneIn, pagePath };
