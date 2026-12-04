'use strict';

// Demo copies (README.md beside this file): what a door hands a presenter.
//
// Every sign-in through a door gets a copy of its own, made from the door's
// scenario ahead of time and taken down after: a presenter account (a test
// account, so its votes count on this copy's app and nowhere else), the
// made-up members (synthetic accounts, which cannot sign in), the app (a
// real project made from the scenario's starter), a week of its chat, the
// changes that already went live, its own data, and one real change waiting
// for the presenter's vote, with its preview, checks and shots.
//
// A copy is never reset and handed out again. Resetting in place would race
// whoever is still on it; a copy per sign-in means two presenters on the
// same door at once never see each other's votes, and a copy left in any
// state is simply taken down. The `demo-copies` clock (workflow/clock/
// services.ts) keeps each door's pool topped up and takes down what is done.

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const log = require('../logger');
const usernames = require('../usernames');
const waitlist = require('../waitlist');
const journeyLeftOut = require('../journey-left-out');
const appManifest = require('../app-manifest');
const governanceRules = require('../governance-rules');
const { withTransaction } = require('../cli-auth');
const scenarios = require('./scenarios');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// Shared with services/test-accounts.js: presenters are test accounts and
// count toward its limit of live ones.
const CAP_LOCK_KEY = 'test-accounts:cap';
const { MAX_LIVE } = require('../test-accounts');
// A copy not ready within this is taken down and another made.
const PROVISION_LIMIT_MS = 60 * MIN;
// A copy kept waiting longer than this is replaced, so the story's "this
// week" is still true when somebody signs in to it.
const SHELF_HOURS = 20;
// A lease whose presenter signed out ends this long after their last session.
const SIGNED_OUT_GRACE_MINUTES = 2;
// How long a copy waits for its change's before and after shots once the
// checks pass; after it, the copy is handed out without them.
const SHOTS_WAIT_MS = 25 * MIN;
// Failures in a row before a copy being made is given up on, or one being
// taken down is left for an admin.
const MAX_ATTEMPTS = 5;

class NotYet extends Error {}

// ── Making one ───────────────────────────────────────────────────────────

// `handle_<copy>`, or with a few more characters when somebody has that.
async function freeHandle(db, handle, copyId) {
  for (let i = 0; i < 4; i += 1) {
    const name = i === 0 ? `${handle}_${copyId}` : `${handle}_${copyId}${crypto.randomBytes(2).toString('hex')}`;
    const free = await usernames.checkAvailability(db, name, null);
    if (free.available) return name;
  }
  throw new Error(`No free handle for ${handle}`);
}

async function insertPresenter(db, { copy, scenario, door, unusable }) {
  const username = await freeHandle(db, scenario.presenter.handle, copy.id);
  // A test account (exclude_podium, no welcome DM, its votes counted only on
  // apps a test account made) that skips the first-run screens: it lands on
  // Home the way a member of a while does. It has no password of its own;
  // the door's opens it.
  const { rows: [user] } = await db.query(
    `INSERT INTO users (username, display_name, password, password_set, needs_username_choice,
                        needs_communities_choice, getting_started_gate, tour_done_at, exclude_podium,
                        test_account_created_by, test_account_created_at, test_account_welcome_dm, demo_copy_id)
     VALUES ($1, $2, $3, TRUE, FALSE, FALSE, FALSE, NOW(), TRUE, $4, NOW(), FALSE, $5)
     RETURNING id, username`,
    [username, scenario.presenter.displayName, unusable, door.created_by || null, copy.id]);
  await waitlist.grantPlatformAccess(db, user.id);
  // Being let in joins the Homeroom community (the join_platform_community
  // trigger). A presenter is a member of its copy's community only, so its
  // Needs you and Communities are the story's and nothing of Homeroom's.
  await db.query(
    `DELETE FROM community_members cm USING apps a
      WHERE a.self_hosted = TRUE AND cm.community_id = a.community_id AND cm.user_id = $1`, [user.id]);
  await journeyLeftOut.addTestInTransaction(db, {
    userId: user.id, note: `Demo copy #${copy.id} (${scenario.title})`,
  }, { actorId: door.created_by || null });
  return user;
}

async function insertCastMember(db, { copy, member, unusable }) {
  const username = await freeHandle(db, member.handle, copy.id);
  const { rows: [user] } = await db.query(
    `INSERT INTO users (username, display_name, password, is_admin, can_create_apps, is_synthetic, demo_copy_id)
     VALUES ($1, $2, $3, FALSE, FALSE, TRUE, $4)
     RETURNING id, username`,
    [username, member.displayName, unusable, copy.id]);
  return user;
}

// The project, made the way POST /api/apps makes one (its insert starts its
// making: src/workflow/app-creation/), by the presenter, as a private
// community, from the scenario's starter and under its approval rule. Its
// partner (demo mode's column) is the open change's author, whose proposal
// the demoCopy.propose operation files.
async function insertApp(db, { scenario, presenter, cast }) {
  const slug = appManifest.buildAppSlug(scenario.app.name, crypto.randomBytes(3).toString('hex'));
  const { rows: [app] } = await db.query(
    `WITH new_app AS (
       INSERT INTO apps (name, slug, repo_url, created_by, status, collab_visibility, view_visibility)
       VALUES ($1, $2, NULL, $3, 'creating', 'private', 'private')
       RETURNING *
     ), membership AS (
       INSERT INTO app_collaborators (app_id, user_id, status, accepted_at)
       SELECT id, $3, 'member', NOW() - INTERVAL '30 days' FROM new_app
       ON CONFLICT (app_id, user_id) DO NOTHING
     )
     SELECT * FROM new_app`,
    [scenario.app.name, slug, presenter.id]);
  const rule = governanceRules.parseRulesBlock({ preset: (scenario.app.governance || {}).preset || governanceRules.DEFAULT_PRESET });
  const partner = scenario.openChange ? cast[scenario.openChange.by] : null;
  const { rows: [made] } = await db.query(
    `UPDATE apps SET governance_rules = $2::jsonb, template = $3, icon_emoji = $4, icon_color = $5,
                     manifest_snapshot = $6, demo_partner_id = $7
      WHERE id = $1 RETURNING *`,
    [app.id, JSON.stringify(governanceRules.storedForm(rule)), scenario.app.template,
      (scenario.app.icon || {}).emoji || null, (scenario.app.icon || {}).color || null,
      JSON.stringify({ description: scenario.app.description || null, secrets: [] }), partner ? partner.id : null]);
  // The rest of the group: members since a while back, and voters by the
  // same standing anybody has (services/active-users.js: time in the app in
  // the last ten days), written for this app only.
  for (const member of Object.values(cast)) {
    await db.query(
      `INSERT INTO app_collaborators (app_id, user_id, status, invited_by, accepted_at)
       VALUES ($1, $2, 'member', $3, NOW() - INTERVAL '21 days')
       ON CONFLICT (app_id, user_id) DO UPDATE SET status = 'member'`,
      [made.id, member.id, presenter.id]);
    await db.query(
      `INSERT INTO app_activity (app_id, user_id, seconds_spent, date)
       SELECT $1, $2, 300, CURRENT_DATE - d FROM unnest(ARRAY[0, 2, 5]) AS d
       ON CONFLICT (app_id, user_id, date) DO UPDATE SET seconds_spent = GREATEST(app_activity.seconds_spent, 60)`,
      [made.id, member.id]);
  }
  return made;
}

/**
 * Starts one copy for `door`: its accounts and its project, in one
 * transaction. The rest happens as the clock advances it. Answers
 * `{ copyId, appId, slug }`, or `{ skipped }` when the live test accounts
 * are at their limit.
 */
async function provision(pool, door) {
  const scenario = scenarios.scenarioOf(door.scenario);
  if (!scenario) throw new Error(`Door ${door.id} names no scenario (${door.scenario})`);
  // Hashed before the transaction: bcrypt must not run while locks are held.
  const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  return withTransaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CAP_LOCK_KEY]);
    const { rows: [{ n }] } = await db.query(
      'SELECT COUNT(*)::int AS n FROM users WHERE test_account_created_at IS NOT NULL AND anonymised_at IS NULL');
    if (n >= MAX_LIVE) return { skipped: 'at_capacity', live: n };
    const { rows: [copy] } = await db.query(
      `INSERT INTO demo_copies (door_id, scenario, scenario_version, phase, change_request_id)
       VALUES ($1, $2, $3, 'accounts', $4) RETURNING *`,
      [door.id, scenario.id, scenario.version, crypto.randomUUID()]);
    const presenter = await insertPresenter(db, { copy, scenario, door, unusable });
    const cast = {};
    for (const member of scenario.cast) cast[member.key] = await insertCastMember(db, { copy, member, unusable });
    const app = await insertApp(db, { scenario, presenter, cast });
    const castIds = Object.fromEntries(Object.entries(cast).map(([k, u]) => [k, u.id]));
    await db.query(
      `UPDATE demo_copies SET presenter_id = $2, app_id = $3, cast_ids = $4::jsonb, phase = 'app', updated_at = NOW()
        WHERE id = $1`, [copy.id, presenter.id, app.id, JSON.stringify(castIds)]);
    return { copyId: copy.id, appId: app.id, slug: app.slug };
  });
}

// ── Advancing one being made ─────────────────────────────────────────────

async function loadCopy(pool, id) {
  const { rows: [copy] } = await pool.query('SELECT * FROM demo_copies WHERE id = $1', [id]);
  return copy || null;
}

async function people(pool, copy) {
  const ids = [copy.presenter_id, ...Object.values(copy.cast_ids || {})].filter(Boolean);
  const { rows } = await pool.query('SELECT id, username FROM users WHERE id = ANY($1::int[])', [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = { presenter: byId.get(copy.presenter_id) };
  for (const [key, id] of Object.entries(copy.cast_ids || {})) out[key] = byId.get(id);
  return out;
}

const minutesAgo = (now, minutes) => new Date(now.getTime() - minutes * MIN);

// What the community already said and did: the channel's week, the changes
// that went live, its plays. Written straight into the platform's tables,
// times set back, so nothing is announced and nobody is woken. One
// transaction with the copy's move to the next phase.
async function seedCommunity(db, { copy, scenario, app, who, now = new Date() }) {
  let lastRoot = null;
  const posts = [...(scenario.chat || [])].sort((a, b) => b.ago - a.ago);
  for (const post of posts) {
    const { rows: [root] } = await db.query(
      `INSERT INTO chat_messages (app_id, user_id, content, msg_type, created_at)
       VALUES ($1, $2, $3, 'message', $4) RETURNING id`,
      [app.id, who[post.by].id, post.text, minutesAgo(now, post.ago)]);
    lastRoot = root.id;
    for (const reply of [...(post.replies || [])].sort((a, b) => b.ago - a.ago)) {
      await db.query(
        `INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref, created_at)
         VALUES ($1, $2, $3, 'message', 'message', $4, $5)`,
        [app.id, who[reply.by].id, reply.text, root.id, minutesAgo(now, reply.ago)]);
    }
  }
  // The presenter has read the channel: it is their own community.
  if (lastRoot) await require('../app-chat').advanceReadCursor(db, app.id, who.presenter.id, lastRoot);

  // The changes that went live, numbered from 1 in order. The app's counter
  // then starts after them, so the open change gets the next number.
  const past = [...(scenario.pastChanges || [])].sort((a, b) => b.ago - a.ago);
  let number = 0;
  for (const change of past) {
    number += 1;
    const merged = minutesAgo(now, change.ago);
    const { rows: [session] } = await db.query(
      `INSERT INTO chat_sessions
         (app_id, user_id, branch_name, pr_number, pr_title, pr_summary_md, status,
          promoted_at, merged_at, live_at, check_state, created_at, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'merged', $7, $8, $8, 'passing', $9, $8)
       RETURNING id`,
      [app.id, who[change.by].id, `demo/change-${number}`, number, change.title, change.summary,
        minutesAgo(now, change.ago + 20 * 60), merged, minutesAgo(now, change.ago + 26 * 60)]);
    let k = 0;
    for (const [keys, vote] of [[change.yes || [], 'yes'], [change.no || [], 'no']]) {
      for (const key of keys) {
        k += 1;
        await db.query(
          'INSERT INTO pr_votes (session_id, user_id, vote, created_at) VALUES ($1, $2, $3, $4)',
          [session.id, who[key].id, vote, minutesAgo(now, change.ago + 18 * 60 - k * 45)]);
      }
    }
  }
  await db.query(
    `INSERT INTO app_numbers (app_id, next_number) VALUES ($1, $2)
     ON CONFLICT (app_id) DO UPDATE SET next_number = GREATEST(app_numbers.next_number, EXCLUDED.next_number)`,
    [app.id, number + 1]);

  // Plays over the last two weeks (a synthetic member's time never counts as
  // one: services/app-popularity.js), busier near Saturdays.
  const opens = Math.max(0, Number(scenario.popularity && scenario.popularity.opens) || 0);
  if (opens) {
    const weights = Array.from({ length: 14 }, (_, d) => 2 + ((d + 1) % 7 === 0 ? 3 : 0) + (d % 3));
    const total = weights.reduce((a, b) => a + b, 0);
    let left = opens;
    for (let d = 0; d < 14; d += 1) {
      const plays = d === 13 ? left : Math.round((opens * weights[d]) / total);
      left -= plays;
      if (plays > 0) {
        await db.query(
          `INSERT INTO app_visitor_plays (app_id, day, plays) VALUES ($1, CURRENT_DATE - $2::int, $3)
           ON CONFLICT (app_id, day) DO UPDATE SET plays = EXCLUDED.plays`, [app.id, d, plays]);
      }
    }
  }
  await db.query(`UPDATE demo_copies SET phase = 'change', attempts = 0, updated_at = NOW() WHERE id = $1`, [copy.id]);
}

// The app's own data, through the app's own database role, by the
// scenario's seeder. NotYet until the app has made its tables.
async function seedAppData(app, scenario, who, { connect } = {}) {
  if (typeof scenario.seedApp !== 'function') return 'none';
  const open = connect || (() => {
    const { Pool } = require('pg');
    const dbManager = require('../db-manager');
    return new Pool({ connectionString: dbManager.connectionUrl(dbManager.appDbName(app.slug), app.db_password), max: 1 });
  });
  const db = open(app);
  try {
    const out = await scenario.seedApp(db, { scenario, people: who });
    if (out === 'not_ready') throw new NotYet('The app has not made its tables yet');
    return out;
  } finally {
    await db.end().catch(() => {});
  }
}

async function requestChange(pool, copy, scenario) {
  const oc = scenario.openChange;
  const patch = scenarios.patchOf(scenario);
  const out = await require('../platform-operations').request({
    op: 'demoCopy.propose', appId: copy.app_id, userId: copy.presenter_id, requestId: copy.change_request_id,
    input: { copyId: copy.id, title: oc.title, hold: false },
    payload: {
      patchB64: Buffer.from(patch, 'utf8').toString('base64'),
      description: oc.description || oc.summary,
      summary: oc.summary,
      testingPaths: oc.testingPaths || [],
      visibleChanges: oc.visibleChanges || null,
    },
  }, { waitMs: 20 * 1000 });
  if (out.pending) throw new NotYet('The change is still being opened');
  if (!out.ok) throw Object.assign(new Error(out.error || 'The change could not be opened'), { permanent: true });
  if (!Number.isSafeInteger(Number(out.sessionId)) || Number(out.sessionId) <= 0) {
    throw Object.assign(new Error('The change was opened without a proposal'), { permanent: true });
  }
  return Number(out.sessionId);
}

async function changeRow(pool, sessionId) {
  const { rows: [session] } = await pool.query(
    `SELECT cs.*, a.slug AS app_slug, a.name AS app_name, a.repo_url, a.self_hosted AS app_self_hosted
       FROM chat_sessions cs JOIN apps a ON cs.app_id = a.id WHERE cs.id = $1`, [sessionId]);
  return session || null;
}

// The yes votes the story starts with, cast the way demo mode casts its
// partner's (routes/demo-mode.js castPartnerVote), with the line it posts.
async function castOpeningVotes(pool, copy, scenario, session, who) {
  const { recordVote } = require('../../routes/votes');
  const { reviewedHeadForSession } = require('../pr-vote-revision');
  for (const key of scenario.openChange.yes || []) {
    const person = who[key];
    if (!person) continue;
    const { rows: [already] } = await pool.query(
      'SELECT 1 FROM pr_votes WHERE session_id = $1 AND user_id = $2', [session.id, person.id]);
    if (already) continue;
    const recorded = await recordVote({
      pool, session, userId: person.id, vote: 'yes', headSha: reviewedHeadForSession(session), revisionEnforced: true,
    });
    if ((recorded.rowCount || 0) === 0) throw new NotYet('The vote was not counted yet');
    await require('../ws').sendSystemMessage(pool, session.app_id,
      `${person.username} voted yes on #${session.pr_number || session.id}: ${session.pr_title}`, 'vote',
      { vote: { sessionId: session.id, prNumber: session.pr_number || null } },
      { type: 'session', ref: session.id }).catch(() => {});
  }
}

async function setPhase(pool, copy, phase, { changeSessionId = null } = {}) {
  await pool.query(
    `UPDATE demo_copies SET phase = $2, attempts = 0, updated_at = NOW(),
            change_session_id = COALESCE($3::int, change_session_id)
      WHERE id = $1 AND state = 'provisioning'`, [copy.id, phase, changeSessionId]);
}

async function giveUp(pool, copy, why) {
  log.warn('demo-accounts', 'Copy given up', { copyId: copy.id, phase: copy.phase, why });
  await pool.query(
    `UPDATE demo_copies SET state = 'retiring', failure = $2, attempts = 0, updated_at = NOW()
      WHERE id = $1 AND state = 'provisioning'`, [copy.id, `While ${copy.phase}: ${why}`.slice(0, 1000)]);
  return { copyId: copy.id, gaveUp: why };
}

/** One step of a copy being made: how far it got. */
async function advance(pool, config, copyId, { connect, now = Date.now() } = {}) {
  const copy = await loadCopy(pool, copyId);
  if (!copy || copy.state !== 'provisioning') return { copyId, skipped: copy ? copy.state : 'gone' };
  const scenario = scenarios.scenarioOf(copy.scenario);
  if (!scenario) return giveUp(pool, copy, 'Its scenario no longer exists.');
  if (now - new Date(copy.created_at).getTime() > PROVISION_LIMIT_MS) {
    return giveUp(pool, copy, 'It was not ready within an hour.');
  }
  try {
    const { rows: [app] } = await pool.query('SELECT * FROM apps WHERE id = $1', [copy.app_id]);
    if (!app) return giveUp(pool, copy, 'Its app is gone.');
    let phase = copy.phase;
    if (phase === 'app') {
      if (app.status === 'error' || app.status === 'awaiting_secrets') {
        return giveUp(pool, copy, `The app could not be made (${app.status}${app.last_failure ? `: ${String(app.last_failure).slice(0, 200)}` : ''}).`);
      }
      if (app.status !== 'running') return { copyId, phase, waiting: app.status };
      phase = 'seed';
      await setPhase(pool, copy, phase);
    }
    if (phase === 'seed') {
      const who = await people(pool, copy);
      await seedAppData(app, scenario, who, { connect });
      await withTransaction(pool, (db) => seedCommunity(db, { copy, scenario, app, who }));
      phase = scenario.openChange ? 'change' : 'checks';
      if (!scenario.openChange) await setPhase(pool, copy, phase);
    }
    if (phase === 'change') {
      const sessionId = await requestChange(pool, copy, scenario);
      await setPhase(pool, copy, 'vote', { changeSessionId: sessionId });
      return { copyId, phase: 'vote', sessionId };
    }
    if (phase === 'vote') {
      const session = await changeRow(pool, copy.change_session_id);
      if (!session) return giveUp(pool, copy, 'Its change is gone.');
      if (session.status === 'active') return { copyId, phase, waiting: 'promote' };
      if (session.status !== 'promoted') return giveUp(pool, copy, `Its change is ${session.status}.`);
      await castOpeningVotes(pool, copy, scenario, session, await people(pool, copy));
      phase = 'checks';
      await setPhase(pool, copy, phase);
    }
    if (phase === 'checks') {
      if (copy.change_session_id) {
        const session = await changeRow(pool, copy.change_session_id);
        if (!session || session.status !== 'promoted') return giveUp(pool, copy, `Its change is ${session ? session.status : 'gone'}.`);
        if (['failing', 'error'].includes(session.check_state)) return giveUp(pool, copy, 'Its change\'s checks failed.');
        if (session.check_state !== 'passing') return { copyId, phase, waiting: session.check_state || 'checks' };
        const opened = new Date(session.promoted_at || session.created_at).getTime();
        if (session.shots_state !== 'verified' && now - opened < SHOTS_WAIT_MS) return { copyId, phase, waiting: 'shots' };
      }
      await pool.query(
        `UPDATE demo_copies SET state = 'ready', phase = NULL, ready_at = NOW(), attempts = 0, updated_at = NOW()
          WHERE id = $1 AND state = 'provisioning'`, [copy.id]);
      log.info('demo-accounts', 'Copy ready', { copyId, slug: app.slug });
      return { copyId, ready: true };
    }
    return { copyId, phase };
  } catch (err) {
    if (err instanceof NotYet) return { copyId, phase: copy.phase, waiting: err.message };
    if (err && err.permanent) return giveUp(pool, copy, err.message);
    const { rows: [after] } = await pool.query(
      'UPDATE demo_copies SET attempts = attempts + 1, updated_at = NOW() WHERE id = $1 RETURNING attempts', [copy.id]);
    log.warn('demo-accounts', 'Copy step failed', { copyId, phase: copy.phase, err: err.message });
    if (after && after.attempts >= MAX_ATTEMPTS) return giveUp(pool, copy, err.message);
    return { copyId, phase: copy.phase, failed: err.message };
  }
}

// ── Handing one out ──────────────────────────────────────────────────────

/**
 * A sign-in through `door`: the oldest copy waiting for it, now this
 * presenter's until the lease ends or they sign out, and a session for its
 * presenter account. `createSession(db, userId, req)` is routes/auth.js's.
 * Null when every copy is in use.
 */
async function lease(pool, door, { createSession, req = null }) {
  return withTransaction(pool, async (db) => {
    // SKIP LOCKED: two presenters signing in at the same moment never get the
    // same copy; the second takes the next one, or none.
    const { rows: [copy] } = await db.query(
      `SELECT * FROM demo_copies
        WHERE door_id = $1 AND scenario = $2 AND state = 'ready'
        ORDER BY ready_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [door.id, door.scenario]);
    if (!copy) return null;
    const { rows: [user] } = await db.query(
      `SELECT id, username, is_admin, admin_readonly, has_platform_access
         FROM users WHERE id = $1 AND anonymised_at IS NULL`, [copy.presenter_id]);
    if (!user) {
      await db.query(`UPDATE demo_copies SET state = 'retiring', failure = 'Its presenter is gone.', updated_at = NOW() WHERE id = $1`, [copy.id]);
      return null;
    }
    await db.query(
      `UPDATE demo_copies SET state = 'leased', leased_at = NOW(),
              lease_expires_at = NOW() + make_interval(mins => $2), updated_at = NOW()
        WHERE id = $1`, [copy.id, door.lease_minutes]);
    const session = await createSession(db, user.id, req);
    return { copyId: copy.id, user, session };
  });
}

// ── Taking one down ──────────────────────────────────────────────────────

/**
 * Takes a copy down: its presenter signed out, its app removed, its made-up
 * members deleted, its presenter's account deleted as any test account's is.
 * `actorId` is the full admin it is done for (the door's maker when the
 * clock does it). A step that fails is tried again on the next sweep; after
 * MAX_ATTEMPTS the copy is left `failed` for an admin.
 */
async function retire(pool, config, copyId, { actorId = null } = {}) {
  const { rows: [copy] } = await pool.query(
    `UPDATE demo_copies SET state = 'retiring', updated_at = NOW()
      WHERE id = $1 AND state IN ('provisioning', 'ready', 'leased', 'retiring', 'failed')
      RETURNING *`, [copyId]);
  if (!copy) return { copyId, skipped: true };
  try {
    if (copy.presenter_id) await pool.query('DELETE FROM sessions WHERE user_id = $1', [copy.presenter_id]);
    if (copy.app_id) {
      const { rows: [app] } = await pool.query('SELECT * FROM apps WHERE id = $1', [copy.app_id]);
      if (app) {
        if (app.self_hosted || app.created_by !== copy.presenter_id) throw new Error('Refusing to remove an app this copy did not make.');
        await require('../app-teardown').teardownApp(pool, config, app, { userId: copy.presenter_id });
      }
    }
    // Their rows on the app went with it; what is left is the accounts.
    await pool.query('DELETE FROM users WHERE demo_copy_id = $1 AND is_synthetic = TRUE', [copy.id])
      .catch((err) => log.warn('demo-accounts', 'Could not delete a copy\'s made-up members', { copyId, err: err.message }));
    if (copy.presenter_id) {
      const { rows: [presenter] } = await pool.query('SELECT anonymised_at FROM users WHERE id = $1', [copy.presenter_id]);
      if (presenter && !presenter.anonymised_at) {
        let actor = actorId;
        if (!actor && copy.door_id) {
          const { rows: [door] } = await pool.query('SELECT created_by FROM demo_doors WHERE id = $1', [copy.door_id]);
          actor = door ? door.created_by : null;
        }
        if (!actor) throw new Error('No full admin to delete the presenter account for. Take it down from Admin › Demo accounts.');
        await require('../account-deletion').deleteAccount(pool, {
          userId: copy.presenter_id, actorId: actor, mode: 'admin', confirmation: 'DELETE',
        });
      }
    }
    await pool.query(
      `UPDATE demo_copies SET state = 'retired', phase = NULL, retired_at = NOW(), updated_at = NOW() WHERE id = $1`, [copy.id]);
    log.info('demo-accounts', 'Copy taken down', { copyId });
    return { copyId, retired: true };
  } catch (err) {
    const { rows: [after] } = await pool.query(
      `UPDATE demo_copies SET attempts = attempts + 1, updated_at = NOW(),
              state = CASE WHEN attempts + 1 >= $2 THEN 'failed' ELSE 'retiring' END,
              failure = CASE WHEN attempts + 1 >= $2 THEN $3 ELSE failure END
        WHERE id = $1 RETURNING state`, [copy.id, MAX_ATTEMPTS, `Taking it down: ${err.message}`.slice(0, 1000)]);
    log.warn('demo-accounts', 'Taking a copy down failed', { copyId, err: err.message, state: after && after.state });
    return { copyId, failed: err.message };
  }
}

/** Ends a presenter's lease now (they signed out); the clock takes the copy down. */
async function endLease(pool, userId) {
  await pool.query(
    `UPDATE demo_copies SET lease_expires_at = NOW(), updated_at = NOW()
      WHERE presenter_id = $1 AND state = 'leased'`, [userId]);
}

// ── The clock ────────────────────────────────────────────────────────────

/**
 * One run of the `demo-copies` clock: a copy started for each door short of
 * its pool (one a run), and the copies owed a step, as the clock's items.
 */
async function sweep(pool) {
  const started = [];
  const { rows: doors } = await pool.query(
    `SELECT d.*, (SELECT COUNT(*)::int FROM demo_copies c
                   WHERE c.door_id = d.id AND c.state IN ('provisioning', 'ready')) AS waiting
       FROM demo_doors d WHERE d.enabled = TRUE ORDER BY d.id`);
  for (const door of doors) {
    if (door.waiting >= door.pool_size || !door.created_by) continue;
    try {
      started.push({ door: door.id, ...(await provision(pool, door)) });
    } catch (err) {
      log.error('demo-accounts', 'Could not start a copy', { door: door.id, err: err.message });
      started.push({ door: door.id, error: err.message });
    }
  }
  const current = scenarios.SCENARIOS.map((s) => `${s.id}:${s.version}`);
  const { rows } = await pool.query(
    `SELECT c.id, CASE WHEN c.state = 'provisioning' THEN 'advance' ELSE 'retire' END AS action
       FROM demo_copies c LEFT JOIN demo_doors d ON d.id = c.door_id
      WHERE c.state IN ('provisioning', 'retiring')
         OR (c.state = 'ready' AND (d.id IS NULL OR d.enabled = FALSE OR d.scenario <> c.scenario
              OR (c.scenario || ':' || c.scenario_version) <> ALL($1::text[])
              OR c.ready_at < NOW() - make_interval(hours => $2)))
         OR (c.state = 'leased' AND (c.lease_expires_at < NOW()
              OR (c.leased_at < NOW() - make_interval(mins => $3) AND NOT EXISTS (
                    SELECT 1 FROM sessions s WHERE s.user_id = c.presenter_id AND s.expires_at > NOW()))))
      ORDER BY c.id LIMIT 20`, [current, SHELF_HOURS, SIGNED_OUT_GRACE_MINUTES]);
  return {
    ...(started.length ? { started } : {}),
    items: rows.map((r) => ({ target: `copy:${r.id}`, input: { copyId: r.id, action: r.action } })),
  };
}

/** One clock item: a step for a copy being made, or its take-down. */
async function work(config, pool, input) {
  const copyId = Number(input && input.copyId);
  if (!Number.isSafeInteger(copyId) || copyId <= 0) return { skipped: 'no copy' };
  return input.action === 'advance' ? advance(pool, config, copyId) : retire(pool, config, copyId);
}

/** What an admin sees of the copies: the open ones and the latest done. */
async function listCopies(pool, { limit = 40 } = {}) {
  const { rows } = await pool.query(
    `SELECT c.id, c.door_id, c.scenario, c.scenario_version, c.state, c.phase, c.failure,
            c.created_at, c.ready_at, c.leased_at, c.lease_expires_at, c.retired_at,
            a.slug AS app_slug, u.username AS presenter
       FROM demo_copies c
       LEFT JOIN apps a ON a.id = c.app_id
       LEFT JOIN users u ON u.id = c.presenter_id
      ORDER BY (c.state IN ('retired')) ASC, c.id DESC LIMIT $1`, [limit]);
  return rows;
}

module.exports = {
  provision, advance, lease, retire, endLease, sweep, work, listCopies,
  seedCommunity, seedAppData,
  NotYet, MAX_LIVE, PROVISION_LIMIT_MS, SHELF_HOURS, SHOTS_WAIT_MS, MAX_ATTEMPTS,
};
