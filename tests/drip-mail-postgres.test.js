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
    const poolPath = require.resolve('../src/db/pool');
    const originalPool = require.cache[poolPath];
    t.after(async () => {
      if (originalPool) require.cache[poolPath] = originalPool;
      else delete require.cache[poolPath];
      await pool.end();
      await second.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
    });
    await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));
    // The mailer's bookkeeping finds this database through db/pool.
    require.cache[poolPath] = {
      exports: { getPool: () => pool },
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

    await t.test('a send the mailer refused before any provider had it is owed again', async () => {
      const id = await user(); await signIn(id, ago(3));
      const claimed = await drip.claimWelcome(pool, id);
      const broken = { ...config, mailTransport: null, mailProvider: 'none' };
      const out = await drip.deliverWelcome(broken, pool, claimed);
      assert.equal(out.owedAgain, true, JSON.stringify(out));
      assert.ok((await owed()).includes(id));
    });
  });
