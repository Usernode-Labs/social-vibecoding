'use strict';

// The drip's welcome (src/services/drip-mail.js) against the real schema in a
// throwaway database: the trigger that records a first sign-in, who is owed
// the welcome and when, the switch that is its template going live, the claim
// that keeps it to once across two processes, the claim given back when the
// mailer refused it, and the email itself (its name, link, unsubscribe link and
// Reply-To). Required when TEST_DATABASE_URL is set, skipped when no server is
// reachable.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const HOUR = 60 * 60 * 1000;

test('the welcome: first sign-ins, who is owed it, the switch, the claim and the email, on the real schema',
  { timeout: 180000 }, async (t) => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
    try { await admin.query('SELECT 1'); } catch (err) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw err;
      t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
    }
    const name = 'drip_mail_' + crypto.randomBytes(6).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN); url.pathname = '/' + name;
    const pool = new Pool({ connectionString: String(url), max: 6 });
    const second = new Pool({ connectionString: String(url), max: 2 });
    // The mailer reads templates through its own pool's cached copy (30 s):
    // a test that puts a template live hands it a fresh pool.
    const fresh = new Pool({ connectionString: String(url), max: 2 });
    let mailPool = pool;
    const poolPath = require.resolve('../src/db/pool');
    const originalPool = require.cache[poolPath];
    t.after(async () => {
      if (originalPool) require.cache[poolPath] = originalPool;
      else delete require.cache[poolPath];
      await pool.end();
      await second.end();
      await fresh.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
    });
    await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));
    // The mailer's bookkeeping finds this database through db/pool.
    require.cache[poolPath] = {
      exports: { getPool: () => mailPool },
      loaded: true, id: poolPath, filename: poolPath, paths: originalPool ? originalPool.paths : [],
    };
    const drip = require('../src/services/drip-mail');
    const store = require('../src/services/mail/template-store');
    await require('../src/db/email-template-seeds').seedEmailTemplates(pool);

    const sent = [];
    const config = {
      databaseUrl: String(url),
      sessionSecret: 'test-only-secret',
      mailEvanReplyTo: 'evan@onhomeroom.com',
      mailTransport: { provider: 'test', send: async (m) => { sent.push(m); } },
      mailStagingLogOnly: false,
    };

    let n = 0;
    const user = async ({ email = `w${++n}@example.test`, confirmed = true, displayName = null, activity = true, synthetic = false } = {}) => (await pool.query(
      `INSERT INTO users (username, password, email, email_confirmed, display_name, activity_email, is_synthetic)
       VALUES ($1, 'x', $2, $3, $4, $5, $6) RETURNING id`,
      [`drip_${n}_${crypto.randomBytes(3).toString('hex')}`, email, confirmed, displayName, activity, synthetic],
    )).rows[0].id;
    const signIn = (userId, at = new Date()) => pool.query(
      `INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES ($1, $2, NOW() + INTERVAL '30 days', $3)`,
      [crypto.randomBytes(32).toString('hex'), userId, at],
    );
    const ago = (hours) => new Date(Date.now() - hours * HOUR);
    const firstAt = async (userId) => (await pool.query(
      'SELECT signed_in_at FROM account_first_sign_ins WHERE user_id = $1', [userId])).rows[0]?.signed_in_at || null;
    const owed = async () => (await pool.query(drip.OWED_WELCOME_SQL, [100])).rows.map((r) => Number(r.user_id));
    const putLive = async () => {
      const { rows: [draft] } = await pool.query(
        "SELECT id FROM email_templates WHERE action = 'drip_welcome' AND status = 'draft' AND deleted_at IS NULL");
      await store.restoreTemplate(pool, draft.id, { draft: true }, null);
    };

    await t.test('every session records its account\'s first sign-in, once, whatever the way in', async () => {
      const id = await user();
      assert.equal(await firstAt(id), null);
      await signIn(id, ago(5));
      const first = await firstAt(id);
      assert.ok(first);
      await signIn(id, ago(1));
      assert.equal((await firstAt(id)).getTime(), first.getTime(), 'a later sign-in does not move it');
    });

    await t.test('owed an hour after the first sign-in, and not past 48 hours', async () => {
      const fresh = await user(); await signIn(fresh, ago(0.25));
      const due = await user(); await signIn(due, ago(2));
      const late = await user(); await signIn(late, ago(49));
      const list = await owed();
      assert.ok(list.includes(due));
      assert.ok(!list.includes(fresh), 'not before an hour has passed');
      assert.ok(!list.includes(late), 'not past 48 hours');
    });

    await t.test('never to an unconfirmed address, one that turned these emails off, a synthetic account, or a bounced address', async () => {
      const unconfirmed = await user({ confirmed: false }); await signIn(unconfirmed, ago(2));
      const off = await user({ activity: false }); await signIn(off, ago(2));
      const bot = await user({ synthetic: true }); await signIn(bot, ago(2));
      const bouncedEmail = `bounced${++n}@example.test`;
      const bounced = await user({ email: bouncedEmail }); await signIn(bounced, ago(2));
      await pool.query("INSERT INTO mail_suppressions (recipient, reason) VALUES ($1, 'bounce') ON CONFLICT DO NOTHING", [bouncedEmail]);
      const list = await owed();
      for (const id of [unconfirmed, off, bot, bounced]) assert.ok(!list.includes(id), String(id));
    });

    await t.test('off while its template is a draft: nothing is listed, nothing sent', async () => {
      const r = await drip.owedTargets(config, pool);
      assert.equal(r.off, 'not_live');
      assert.deepEqual(r.items, []);
      const id = await user(); await signIn(id, ago(2));
      assert.deepEqual(await drip.sendItem(config, pool, { kind: 'drip_welcome', userId: id }), { said: 'off' });
      assert.equal(sent.length, 0);
    });

    await t.test('once live, each owed account is a target, sent once, with its name, link, unsubscribe link and Reply-To', async () => {
      await pool.query('DELETE FROM drip_mail_sends');
      await pool.query("UPDATE account_first_sign_ins SET signed_in_at = NOW() - INTERVAL '100 hours'");
      const id = await user({ displayName: 'Maya' }); await signIn(id, ago(2));
      await putLive();
      const r = await drip.owedTargets(config, pool);
      assert.deepEqual(r.items, [{ target: `drip:drip_welcome:${id}`, input: { kind: 'drip_welcome', userId: id } }]);
      const said = await drip.sendItem(config, pool, r.items[0].input);
      assert.equal(said.said, 'sent');
      assert.equal(sent.length, 1);
      const m = sent[0];
      assert.equal(m.kind, 'drip_welcome');
      assert.equal(m.firstName, 'Maya');
      assert.equal(m.replyTo, 'evan@onhomeroom.com');
      assert.equal(m.from, 'Evan from Homeroom <evan@onhomeroom.com>');
      assert.match(m.unsubscribeUrl, new RegExp(`/mail/unsubscribe\\?u=${id}&t=`));
      assert.equal(m.url, 'https://app.onhomeroom.com/');
      // Sent once: a second item for the same account finds it claimed.
      assert.deepEqual(await drip.sendItem(config, pool, r.items[0].input), { said: 'settled' });
      assert.deepEqual((await drip.owedTargets(config, pool)).items, []);
      assert.equal(sent.length, 1);
    });

    await t.test('two processes claiming the same welcome: exactly one gets it', async () => {
      const id = await user(); await signIn(id, ago(3));
      const [a, b] = await Promise.all([drip.claimWelcome(pool, id), drip.claimWelcome(second, id)]);
      assert.equal([a, b].filter(Boolean).length, 1);
    });

    // ── The change emails ────────────────────────────────────────────
    const HOUR11 = async (userId) => {
      // A zone where it is 11 AM now, so the timed emails are due.
      const { rows: [{ zone }] } = await pool.query(
        `SELECT name AS zone FROM pg_timezone_names
          WHERE EXTRACT(HOUR FROM NOW() AT TIME ZONE name) = 11 ORDER BY name LIMIT 1`);
      await pool.query('UPDATE users SET timezone = $2 WHERE id = $1', [userId, zone]);
      return zone;
    };
    const notHour11 = async (userId) => {
      const { rows: [{ zone }] } = await pool.query(
        `SELECT name AS zone FROM pg_timezone_names
          WHERE EXTRACT(HOUR FROM NOW() AT TIME ZONE name) <> 11 ORDER BY name LIMIT 1`);
      await pool.query('UPDATE users SET timezone = $2 WHERE id = $1', [userId, zone]);
    };
    let appN = 0;
    const project = async (ownerId) => (await pool.query(
      `INSERT INTO apps (name, slug, created_by) VALUES ($1, $1, $2) RETURNING id, slug`,
      [`drip-app-${++appN}-${crypto.randomBytes(3).toString('hex')}`, ownerId])).rows[0];
    let prN = 100;
    const change = async (appId, userId, { status = 'promoted', created = ago(30), promoted = ago(29), archived = null,
      reason = null, live = null, fromIssue = null } = {}) => (await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, created_at, promoted_at, archived_at, close_reason, live_at, merged_at,
                                  pr_number, branch_name, created_from_issue_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, 'feature/x', $10) RETURNING id`,
      [appId, userId, status, created, promoted, archived, reason, live, ++prN, fromIssue])).rows[0].id;
    const owedFor = async (sql) => (await pool.query(sql, [100])).rows.map((r) => `${r.user_id}:${r.session_id}`);
    const putKindLive = async (kind) => {
      const { rows: [draft] } = await pool.query(
        "SELECT id FROM email_templates WHERE action = $1 AND status = 'draft' AND deleted_at IS NULL", [kind]);
      await store.restoreTemplate(pool, draft.id, { draft: true }, null);
    };

    await t.test('up for a vote: their first change, waiting, a day old and under a week, at 11 AM their time', async () => {
      const p = await user(); await HOUR11(p);
      const app = await project(p);
      const first = await change(app.id, p, { created: ago(30) });
      const later = await change(app.id, p, { created: ago(26) });
      const owed = await owedFor(drip.OWED_CHANGE_VOTE_SQL);
      assert.ok(owed.includes(`${p}:${first}`), owed.join(','));
      assert.ok(!owed.includes(`${p}:${later}`), 'only the first change');
      const young = await user(); await HOUR11(young);
      const yApp = await project(young);
      const y = await change(yApp.id, young, { created: ago(5), promoted: ago(4) });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_VOTE_SQL)).includes(`${young}:${y}`), 'not before a day');
      const old = await user(); await HOUR11(old);
      const oApp = await project(old);
      const o = await change(oApp.id, old, { created: ago(24 * 8), promoted: ago(24 * 8) });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_VOTE_SQL)).includes(`${old}:${o}`), 'not past a week');
      const elsewhere = await user(); await notHour11(elsewhere);
      const eApp = await project(elsewhere);
      const e = await change(eApp.id, elsewhere, { created: ago(30) });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_VOTE_SQL)).includes(`${elsewhere}:${e}`), 'only at 11 AM their time');
    });

    await t.test('a change the bot built for somebody\'s request is theirs', async () => {
      const p = await user(); await HOUR11(p);
      const { rows: [bot] } = await pool.query(
        "INSERT INTO users (username, password, is_synthetic) VALUES ($1, 'x', TRUE) RETURNING id", [`drip_bot_${crypto.randomBytes(3).toString('hex')}`]);
      const app = await project(p);
      await pool.query('INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id) VALUES ($1, 7, $2)', [app.id, p]);
      const built = await change(app.id, bot.id, { created: ago(30), fromIssue: 7 });
      assert.ok((await owedFor(drip.OWED_CHANGE_VOTE_SQL)).includes(`${p}:${built}`));
    });

    await t.test('didn\'t make it: their first change voted down, the morning after, and not after a lone No or another change', async () => {
      const p = await user(); const zone = await HOUR11(p);
      const app = await project(p);
      // Closed before today began in their zone, and within three days.
      const { rows: [{ yesterday }] } = await pool.query(
        `SELECT ((date_trunc('day', NOW() AT TIME ZONE $1) - INTERVAL '2 hours') AT TIME ZONE $1) AS yesterday`, [zone]);
      const down = await change(app.id, p, { status: 'archived', archived: yesterday, reason: 'auto-rejected' });
      assert.ok((await owedFor(drip.OWED_CHANGE_FAILED_SQL)).includes(`${p}:${down}`));
      const lone = await user(); await HOUR11(lone);
      const lApp = await project(lone);
      const l = await change(lApp.id, lone, { status: 'archived', archived: yesterday, reason: 'approver-no' });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_FAILED_SQL)).includes(`${lone}:${l}`), 'a lone No is not the vote');
      const retried = await user(); await HOUR11(retried);
      const rApp = await project(retried);
      const r = await change(rApp.id, retried, { status: 'archived', created: ago(48), archived: yesterday, reason: 'auto-rejected' });
      await change(rApp.id, retried, { created: ago(1) });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_FAILED_SQL)).includes(`${retried}:${r}`), 'they already tried again');
    });

    await t.test('live: past their first three days, not a first version, and not if one went live in those days', async () => {
      const p = await user();
      await pool.query("UPDATE users SET created_at = NOW() - INTERVAL '10 days' WHERE id = $1", [p]);
      const app = await project(p);
      const went = await change(app.id, p, { status: 'merged', live: ago(2) });
      assert.ok((await owedFor(drip.OWED_CHANGE_LIVE_SQL)).includes(`${p}:${went}`), 'not tied to 11 AM');
      const quick = await user();
      await pool.query("UPDATE users SET created_at = NOW() - INTERVAL '10 days' WHERE id = $1", [quick]);
      const qApp = await project(quick);
      await change(qApp.id, quick, { status: 'merged', created: ago(24 * 9), live: ago(24 * 9) });
      const q = await change(qApp.id, quick, { status: 'merged', live: ago(2) });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_LIVE_SQL)).includes(`${quick}:${q}`), 'one went live in their first days');
      const maker = await user();
      await pool.query("UPDATE users SET created_at = NOW() - INTERVAL '10 days' WHERE id = $1", [maker]);
      const mApp = await project(maker);
      await pool.query('INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id, first_version) VALUES ($1, 1, $2, TRUE)', [mApp.id, maker]);
      const fv = await change(mApp.id, maker, { status: 'merged', live: ago(2), fromIssue: 1 });
      assert.ok(!(await owedFor(drip.OWED_CHANGE_LIVE_SQL)).includes(`${maker}:${fv}`), 'a first version is not this');
    });

    await t.test('once live, a change email is sent once with its project and link; the nudge limit holds back the next', async () => {
      await pool.query('DELETE FROM drip_mail_sends');
      await pool.query("UPDATE account_first_sign_ins SET signed_in_at = NOW() - INTERVAL '100 hours'");
      const p = await user({ displayName: 'Ana' });
      await pool.query("UPDATE users SET created_at = NOW() - INTERVAL '10 days' WHERE id = $1", [p]);
      await HOUR11(p);
      const app = await project(p);
      const first = await change(app.id, p, { created: ago(30) });
      const went = await change(app.id, p, { status: 'merged', created: ago(29), live: ago(2) });
      await putKindLive('drip_change_vote');
      await putKindLive('drip_change_live');
      mailPool = fresh;
      const before = sent.length;
      const vote = await drip.sendItem(config, pool, { kind: 'drip_change_vote', userId: p, sessionId: first });
      assert.equal(vote.said, 'sent');
      const m = sent[sent.length - 1];
      assert.equal(m.kind, 'drip_change_vote');
      assert.equal(m.firstName, 'Ana');
      assert.equal(m.appName, app.slug);
      assert.match(m.url, new RegExp(`/app/${app.slug}/dev/changes/\\d+$`));
      assert.deepEqual(await drip.sendItem(config, pool, { kind: 'drip_change_vote', userId: p, sessionId: first }), { said: 'settled' });
      // One nudge a day: the live email waits.
      assert.ok(!(await owedFor(drip.OWED_CHANGE_LIVE_SQL)).includes(`${p}:${went}`));
      assert.deepEqual(await drip.sendItem(config, pool, { kind: 'drip_change_live', userId: p, sessionId: went }), { said: 'settled' });
      await pool.query("UPDATE drip_mail_sends SET sent_at = NOW() - INTERVAL '25 hours' WHERE user_id = $1", [p]);
      const live = await drip.sendItem(config, pool, { kind: 'drip_change_live', userId: p, sessionId: went });
      assert.equal(live.said, 'sent');
      assert.equal(sent[sent.length - 1].replyTo, 'evan@onhomeroom.com');
      assert.equal(sent[sent.length - 1].from, 'Evan from Homeroom <evan@onhomeroom.com>');
      assert.equal(sent.length, before + 2);
      const { rows } = await pool.query('SELECT kind, session_id FROM drip_mail_sends WHERE user_id = $1 ORDER BY kind', [p]);
      assert.deepEqual(rows.map((r) => [r.kind, r.session_id]), [['drip_change_live', went], ['drip_change_vote', first]]);
    });

    await t.test('the clock lists only the emails that are live', async () => {
      const r = await drip.owedTargets(config, pool, { limit: 15 });
      assert.ok(r.items.every((i) => ['drip_welcome', 'drip_change_vote', 'drip_change_live'].includes(i.input.kind)), JSON.stringify(r.items));
    });

    // ── The project emails ───────────────────────────────────────────
    const running = async (ownerId, created = new Date()) => {
      const { rows: [made] } = await pool.query(
        `INSERT INTO apps (name, slug, created_by, status, created_at) VALUES ($1, $1, $2, 'running', $3) RETURNING id`,
        [`drip-proj-${++appN}-${crypto.randomBytes(3).toString('hex')}`, ownerId, created]);
      // Its community is made by a trigger after the insert.
      return (await pool.query('SELECT id, slug, community_id FROM apps WHERE id = $1', [made.id])).rows[0];
    };
    const member = (app, userId, source = 'joined', joined = new Date()) => pool.query(
      `INSERT INTO community_members (community_id, user_id, source, joined_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (community_id, user_id) DO UPDATE SET source = EXCLUDED.source, joined_at = EXCLUDED.joined_at`,
      [app.community_id, userId, source, joined]);
    const firstSignIn = (userId, at) => pool.query(
      `INSERT INTO account_first_sign_ins (user_id, signed_in_at) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET signed_in_at = EXCLUDED.signed_in_at`, [userId, at]);
    const link = async (app, makerId, { created = new Date(), shared = null } = {}) => (await pool.query(
      `INSERT INTO community_invites (token, community_id, app_id, created_by, expires_at, created_at, shared_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days', $5, $6) RETURNING id`,
      [crypto.randomBytes(8).toString('hex'), app.community_id, app.id, makerId, created, shared])).rows[0].id;
    const owedPairs = async (sql) => (await pool.query(sql, [100])).rows.map((r) => `${r.user_id}:${r.app_id == null ? '' : r.app_id}`);

    await t.test('no project yet: 1 to 3 days after the first sign-in, in no project as a member, at 11 AM', async () => {
      const lone = await user(); await HOUR11(lone); await firstSignIn(lone, ago(30));
      const pinned = await user(); await HOUR11(pinned); await firstSignIn(pinned, ago(30));
      const someone = await user();
      const theirs = await running(someone);
      await member(theirs, pinned, 'favorite');
      const joined = await user(); await HOUR11(joined); await firstSignIn(joined, ago(30));
      await member(theirs, joined, 'joined');
      const early = await user(); await HOUR11(early); await firstSignIn(early, ago(5));
      const owed = await owedPairs(drip.OWED_NO_PROJECT_SQL);
      assert.ok(owed.includes(`${lone}:`), owed.join(','));
      assert.ok(owed.includes(`${pinned}:`), 'a pin is not being in a project');
      assert.ok(!owed.includes(`${joined}:`), 'they joined one');
      assert.ok(!owed.includes(`${early}:`), 'not before a day');
    });

    await t.test('how to suggest a change: a day after joining, nothing done yet, about the project that deployed last', async () => {
      const owner = await user();
      const quiet = await running(owner);
      const busy = await running(owner);
      await pool.query("UPDATE apps SET last_deploy_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [busy.id]);
      const p = await user(); await HOUR11(p);
      await member(quiet, p, 'joined', ago(30));
      await member(busy, p, 'joined', ago(30));
      assert.ok((await owedPairs(drip.OWED_SUGGEST_CHANGE_SQL)).includes(`${p}:${busy.id}`));
      const voter = await user(); await HOUR11(voter);
      await member(quiet, voter, 'joined', ago(30));
      const ch = await change(quiet.id, owner, { created: ago(40) });
      await pool.query("INSERT INTO pr_votes (session_id, user_id, vote) VALUES ($1, $2, 'yes')", [ch, voter]);
      assert.ok(!(await owedPairs(drip.OWED_SUGGEST_CHANGE_SQL)).some((x) => x.startsWith(`${voter}:`)), 'they voted');
      const maker = await user(); await HOUR11(maker);
      const own = await running(maker);
      await member(own, maker, 'creator', ago(30));
      assert.ok(!(await owedPairs(drip.OWED_SUGGEST_CHANGE_SQL)).some((x) => x.startsWith(`${maker}:`)), 'making is not joining');
    });

    await t.test('not alone in here: 3 to 5 days after making a project nobody else joined', async () => {
      const p = await user(); await HOUR11(p);
      const empty = await running(p, ago(24 * 3 + 2));
      const owed = await owedPairs(drip.OWED_ALONE_SQL);
      assert.ok(owed.includes(`${p}:${empty.id}`), owed.join(','));
      const q = await user(); await HOUR11(q);
      const full = await running(q, ago(24 * 3 + 2));
      await member(full, await user(), 'joined');
      assert.ok(!(await owedPairs(drip.OWED_ALONE_SQL)).includes(`${q}:${full.id}`), 'someone joined');
      const r = await user(); await HOUR11(r);
      const fresh = await running(r, ago(24));
      assert.ok(!(await owedPairs(drip.OWED_ALONE_SQL)).includes(`${r}:${fresh.id}`), 'not before day 3');
      const hr = await user(); await HOUR11(hr);
      const homeroom = await running(hr, ago(24 * 3 + 2));
      await pool.query('UPDATE apps SET self_hosted = TRUE WHERE id = $1', [homeroom.id]);
      assert.ok(!(await owedPairs(drip.OWED_ALONE_SQL)).includes(`${hr}:${homeroom.id}`), 'never Homeroom itself');
    });

    await t.test('invite still waiting: 4 days after the latest invite, nobody joined through one, once a project', async () => {
      const p = await user(); await HOUR11(p);
      const app = await running(p, ago(24 * 10));
      await link(app, p, { created: ago(24 * 4 + 2) });
      const owed = await owedPairs(drip.OWED_INVITE_WAITING_SQL);
      assert.ok(owed.includes(`${p}:${app.id}`), 'a link made counts as sent, shared or not');
      const q = await user(); await HOUR11(q);
      const qApp = await running(q, ago(24 * 10));
      const qLink = await link(qApp, q, { created: ago(24 * 5), shared: ago(24 * 4 + 2) });
      await pool.query("INSERT INTO community_invite_redemptions (invite_id, user_id, status) VALUES ($1, $2, 'joined')", [qLink, await user()]);
      assert.ok(!(await owedPairs(drip.OWED_INVITE_WAITING_SQL)).includes(`${q}:${qApp.id}`), 'someone joined through it');
      const r = await user(); await HOUR11(r);
      const rApp = await running(r, ago(24 * 10));
      await pool.query(`INSERT INTO app_email_invites (app_id, email, invited_by, created_at) VALUES ($1, $2, $3, $4)`,
        [rApp.id, `friend${++n}@example.test`, r, ago(24 * 4 + 2)]);
      assert.ok((await owedPairs(drip.OWED_INVITE_WAITING_SQL)).includes(`${r}:${rApp.id}`), 'an email invite counts');
      await link(rApp, r, { created: ago(2) });
      assert.ok(!(await owedPairs(drip.OWED_INVITE_WAITING_SQL)).includes(`${r}:${rApp.id}`), 'a newer invite starts the wait again');
    });

    await t.test('once live, a project email is sent once a project, with its name and page, and settles after', async () => {
      await pool.query('DELETE FROM drip_mail_sends');
      const p = await user({ displayName: 'Lea' }); await HOUR11(p);
      const a1 = await running(p, ago(24 * 10));
      await link(a1, p, { created: ago(24 * 4 + 2) });
      await putKindLive('drip_invite_waiting');
      mailPool = await (async () => { const { Pool: P } = require('pg'); return new P({ connectionString: String(url), max: 2 }); })();
      const before = sent.length;
      const r1 = await drip.sendItem(config, pool, { kind: 'drip_invite_waiting', userId: p, appId: a1.id });
      assert.equal(r1.said, 'sent');
      const m = sent[sent.length - 1];
      assert.equal(m.kind, 'drip_invite_waiting');
      assert.equal(m.appName, a1.slug);
      assert.equal(m.url, `https://app.onhomeroom.com/app/${a1.slug}`);
      assert.deepEqual(await drip.sendItem(config, pool, { kind: 'drip_invite_waiting', userId: p, appId: a1.id }), { said: 'settled' });
      const { rows: [row] } = await pool.query("SELECT scope, app_id FROM drip_mail_sends WHERE user_id = $1 AND kind = 'drip_invite_waiting'", [p]);
      assert.deepEqual([row.scope, row.app_id], [String(a1.id), a1.id]);
      // A second project waits for tomorrow (one nudge a day), then goes too.
      const a2 = await running(p, ago(24 * 10));
      await link(a2, p, { created: ago(24 * 4 + 1) });
      assert.ok(!(await owedPairs(drip.OWED_INVITE_WAITING_SQL)).includes(`${p}:${a2.id}`));
      await pool.query("UPDATE drip_mail_sends SET sent_at = NOW() - INTERVAL '25 hours' WHERE user_id = $1", [p]);
      assert.ok((await owedPairs(drip.OWED_INVITE_WAITING_SQL)).includes(`${p}:${a2.id}`), 'once a project, not once a person');
      assert.equal(sent.length, before + 1);
      await mailPool.end();
      mailPool = fresh;
    });

    // ── The quiet emails and the monthly note ───────────────────────
    const DAY = 24;
    const pairsOf = async (sql) => (await pool.query(sql, [100])).rows.map((r) => `${r.user_id}:${r.app_id == null ? '' : r.app_id}`);
    const withNewMailPool = async (fn) => {
      mailPool = new Pool({ connectionString: String(url), max: 2 });
      try { return await fn(); } finally { await mailPool.end(); mailPool = fresh; }
    };

    await t.test('here\'s what you missed: 7 to 9 days after their last visit, about the project that matters to them, not when nothing happened', async () => {
      const maker = await user();
      const busy = await running(maker, ago(DAY * 30));
      await change(busy.id, maker, { status: 'merged', live: ago(DAY * 2) });
      await change(busy.id, maker, { status: 'promoted', created: ago(DAY * 3), promoted: ago(DAY * 3) });
      const still = await running(maker, ago(DAY * 30));

      const quiet = await user(); await signIn(quiet, ago(DAY * 8)); await HOUR11(quiet);
      await member(busy, quiet);
      const quietStill = await user(); await signIn(quietStill, ago(DAY * 8)); await HOUR11(quietStill);
      await member(still, quietStill);
      const back = await user(); await signIn(back, ago(DAY * 8)); await signIn(back, ago(2)); await HOUR11(back);
      await member(busy, back);
      const long = await user(); await signIn(long, ago(DAY * 12)); await HOUR11(long);
      await member(busy, long);
      const notNow = await user(); await signIn(notNow, ago(DAY * 8)); await notHour11(notNow);
      await member(busy, notNow);
      // Their own project somebody joined comes before the one they spent most time in.
      const owner = await user(); await signIn(owner, ago(DAY * 8)); await HOUR11(owner);
      const own = await running(owner, ago(DAY * 20));
      await member(own, owner, 'creator');
      await member(own, await user());
      await change(own.id, owner, { status: 'merged', live: ago(DAY * 1) });
      await member(busy, owner);
      await pool.query('INSERT INTO app_activity (app_id, user_id, seconds_spent, date) VALUES ($1, $2, 5000, CURRENT_DATE - 9)', [busy.id, owner]);

      const list = await pairsOf(drip.OWED_MISSED_SQL);
      assert.ok(list.includes(`${quiet}:${busy.id}`));
      assert.ok(list.includes(`${owner}:${own.id}`), 'their own project others joined');
      for (const id of [quietStill, back, long, notNow]) assert.ok(!list.some((x) => x.startsWith(`${id}:`)), String(id));

      await putKindLive('drip_missed');
      await withNewMailPool(async () => {
        const r = await drip.sendItem(config, pool, { kind: 'drip_missed', userId: quiet, appId: busy.id });
        assert.equal(r.said, 'sent');
        const m = sent[sent.length - 1];
        assert.equal(m.kind, 'drip_missed');
        assert.equal(m.url, `https://app.onhomeroom.com/app/${busy.slug}`);
        assert.equal(m.changesShipped, 1);
        assert.equal(m.changesWaiting, 1);
        assert.equal(m.replyTo, undefined, 'the team\'s');
        assert.equal(m.from, undefined, 'the team\'s: the deploy\'s sender');
        assert.deepEqual(await drip.sendItem(config, pool, { kind: 'drip_missed', userId: quiet, appId: busy.id }), { said: 'settled' },
          'once a quiet spell');
      });
    });

    await t.test('honest question: 21 to 23 days after their last visit, from Evan, once a quiet spell', async () => {
      const gone = await user({ displayName: 'Sam' }); await signIn(gone, ago(DAY * 22)); await HOUR11(gone);
      const early = await user(); await signIn(early, ago(DAY * 20)); await HOUR11(early);
      const back = await user(); await signIn(back, ago(DAY * 22)); await signIn(back, ago(DAY * 5)); await HOUR11(back);
      const list = await pairsOf(drip.OWED_HONEST_QUESTION_SQL);
      assert.ok(list.includes(`${gone}:`));
      assert.ok(!list.includes(`${early}:`));
      assert.ok(!list.includes(`${back}:`), 'they came back');
      await putKindLive('drip_honest_question');
      await withNewMailPool(async () => {
        const r = await drip.sendItem(config, pool, { kind: 'drip_honest_question', userId: gone });
        assert.equal(r.said, 'sent');
        const m = sent[sent.length - 1];
        assert.equal(m.kind, 'drip_honest_question');
        assert.equal(m.firstName, 'Sam');
        assert.equal(m.replyTo, 'evan@onhomeroom.com');
        assert.equal(m.from, 'Evan from Homeroom <evan@onhomeroom.com>');
        assert.deepEqual(await drip.sendItem(config, pool, { kind: 'drip_honest_question', userId: gone }), { said: 'settled' });
      });
      assert.ok(!(await pairsOf(drip.OWED_HONEST_QUESTION_SQL)).includes(`${gone}:`));
    });

    await t.test('the monthly note: not while a part is left to write; then each live version once to everyone who signed in', async () => {
      await pool.query('DELETE FROM drip_mail_sends');
      const reader = await user(); await signIn(reader, ago(DAY * 40)); await notHour11(reader);
      const never = await user();
      await putKindLive('drip_monthly');
      const { rows: [seeded] } = await pool.query(
        "SELECT * FROM email_templates WHERE action = 'drip_monthly' AND status = 'live' AND deleted_at IS NULL");
      assert.ok(seeded.live_at, 'putting it live stamps when');
      assert.deepEqual(await pairsOf(drip.OWED_MONTHLY_SQL), [], 'the seed still has its {curly braces}');

      const written = (s) => s.replace(/(^|[^{])\{([^{}]*)\}/g, '$1$2');
      const saved = await store.saveTemplate(pool, {
        action: 'drip_monthly', name: seeded.name, layoutFamilyId: seeded.layout_family_id,
        subject: written(seeded.subject), preheader: written(seeded.preheader), why: seeded.why,
        html: written(seeded.html), text: written(seeded.text), expectedLiveId: seeded.id,
      }, null);
      assert.ok(saved.live_at);
      const list = await pairsOf(drip.OWED_MONTHLY_SQL);
      assert.ok(list.includes(`${reader}:`), 'not held to 11 AM');
      assert.ok(!list.includes(`${never}:`), 'never signed in');
      await withNewMailPool(async () => {
        const r = await drip.sendItem(config, pool, { kind: 'drip_monthly', userId: reader });
        assert.equal(r.said, 'sent');
        assert.equal(sent[sent.length - 1].replyTo, 'evan@onhomeroom.com');
        assert.equal(sent[sent.length - 1].from, 'Evan from Homeroom <evan@onhomeroom.com>');
      });
      assert.ok(!(await pairsOf(drip.OWED_MONTHLY_SQL)).includes(`${reader}:`), 'once a version');
      // A new version within 25 days does not go to them again; one put live
      // long ago goes to nobody.
      await pool.query("UPDATE drip_mail_sends SET scope = 'older' WHERE user_id = $1 AND kind = 'drip_monthly'", [reader]);
      assert.ok(!(await pairsOf(drip.OWED_MONTHLY_SQL)).includes(`${reader}:`), 'not twice in 25 days');
      await pool.query("UPDATE email_templates SET live_at = NOW() - INTERVAL '15 days' WHERE id = $1", [saved.id]);
      assert.deepEqual(await pairsOf(drip.OWED_MONTHLY_SQL), []);
    });

    await t.test('a send the mailer refused before any provider had it is owed again', async () => {
      const id = await user(); await signIn(id, ago(3));
      const claimed = await drip.claimWelcome(pool, id);
      const broken = { ...config, mailTransport: null, mailProvider: 'none' };
      const out = await drip.deliverWelcome(broken, pool, claimed);
      assert.equal(out.owedAgain, true, JSON.stringify(out));
      assert.ok((await owed()).includes(id));
    });
  });
