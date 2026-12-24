'use strict';

// Apple and Google sign-in against the FULL PostgreSQL schema
// (src/services/sign-in-providers.js, src/routes/sign-in-providers.js): who
// a provider's sign-in signs in, makes, or refuses, the username step, and
// the whole HTTP round trip with the provider's exchange stubbed.
// The settings, the exchange and the ID token's checks run without a
// database in tests/sign-in-providers.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const cookieParser = require('cookie-parser');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const providers = require('../src/services/sign-in-providers');

async function createSession(client, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 86400000);
  await client.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [token, userId, expiresAt]);
  return { token, expiresAt };
}

function cookiesFrom(res) {
  const out = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const at = pair.indexOf('=');
    out[pair.slice(0, at)] = decodeURIComponent(pair.slice(at + 1));
  }
  return out;
}

test('Apple and Google sign-in against the full PostgreSQL schema', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `sign_in_providers_${crypto.randomBytes(6).toString('hex')}`;
  // The whole schema, copied from a template (tests/lib/schema-db.js).
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });

  let n = 0;
  async function account({ email, passwordSet = true, confirmed = true, isAdmin = false, chosen = true } = {}) {
    n += 1;
    const { rows } = await pool.query(
      `INSERT INTO users (username, password, email, email_confirmed, password_set, is_admin,
                          needs_username_choice, has_platform_access)
       VALUES ($1, 'x', $2, $3, $4, $5, $6, TRUE) RETURNING id, username`,
      [`person_${n}`, email, confirmed, passwordSet, isAdmin, !chosen]
    );
    return rows[0];
  }
  const claims = (subject, email, emailVerified = true) => ({ subject, email, emailVerified, name: null });
  const count = async (sql, params) => (await pool.query(sql, params)).rows[0].n;

  await t.test('a new verified address makes an account that picks its username before it gets a session', async () => {
    const result = await providers.signIn(pool, 'google', claims('g-1', 'new@example.com'), { createSession });
    assert.equal(result.next, 'username');
    assert.equal(result.created, true);
    const { rows: [u] } = await pool.query(
      `SELECT email, email_confirmed, password_set, needs_username_choice, needs_communities_choice,
              getting_started_gate, username
         FROM users WHERE id = $1`, [result.userId]);
    assert.equal(u.email, 'new@example.com');
    assert.equal(u.email_confirmed, true, 'the provider verified it');
    assert.equal(u.password_set, false, 'no password: it signs in with Google, or an email code');
    assert.equal(u.needs_username_choice, true);
    assert.match(u.username, /^member_/, 'a placeholder, never the address');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = $1', [result.userId]), 0);
    assert.equal(await count(`SELECT COUNT(*)::int AS n FROM user_oauth_identities WHERE user_id = $1 AND provider = 'google' AND subject = 'g-1'`, [result.userId]), 1);

    // The username step: a taken name keeps the continuation, a free one spends it.
    await account({ email: 'taken@example.com' });
    await assert.rejects(
      providers.completeUsername(pool, { signupToken: result.signupToken, username: `person_${n}`, createSession }),
      { code: 'username_taken' });
    await assert.rejects(
      providers.completeUsername(pool, { signupToken: result.signupToken, username: 'no spaces', createSession }),
      { code: 'invalid_username' });
    const done = await providers.completeUsername(pool, { signupToken: result.signupToken, username: 'ada_g', createSession });
    assert.equal(done.user.username, 'ada_g');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = $1', [result.userId]), 1);
    await assert.rejects(
      providers.completeUsername(pool, { signupToken: result.signupToken, username: 'ada_g2', createSession }),
      { code: 'invalid_signup_session' }, 'single use');

    // Next time the subject finds it, whatever the address says now.
    const again = await providers.signIn(pool, 'google', claims('g-1', 'renamed@example.com', false), { createSession });
    assert.equal(again.next, 'signed-in');
    assert.equal(again.userId, result.userId);
    assert.equal(again.created, false);
  });

  await t.test('an existing account with the verified address is linked and signed in', async () => {
    const existing = await account({ email: 'Grace@Example.com' });
    const result = await providers.signIn(pool, 'apple', claims('a-1', 'grace@example.com'), { createSession });
    assert.equal(result.next, 'signed-in');
    assert.equal(result.userId, existing.id);
    assert.equal(result.user.username, existing.username);
    assert.equal(await count(`SELECT COUNT(*)::int AS n FROM user_oauth_identities WHERE user_id = $1 AND provider = 'apple'`, [existing.id]), 1);
    // A second Apple identity with the same address is not swapped in.
    const other = await providers.signIn(pool, 'apple', claims('a-2', 'grace@example.com'), { createSession });
    assert.deepEqual(other, { refuse: 'linked_elsewhere' });
    // An account with no password yet and an unconfirmed address gets it confirmed.
    const halfway = await account({ email: 'halfway@example.com', passwordSet: false, confirmed: false });
    const linked = await providers.signIn(pool, 'google', claims('g-halfway', 'halfway@example.com'), { createSession });
    assert.equal(linked.userId, halfway.id);
    assert.equal((await pool.query('SELECT email_confirmed FROM users WHERE id = $1', [halfway.id])).rows[0].email_confirmed, true);
  });

  await t.test('admins sign in like anyone: by a linked identity and by a verified address', async () => {
    const boss = await account({ email: 'boss@example.com', isAdmin: true });
    await pool.query(
      `INSERT INTO user_oauth_identities (user_id, provider, subject, email, last_used_at)
       VALUES ($1, 'google', 'g-boss', 'boss@example.com', NOW())`,
      [boss.id]
    );
    const linked = await providers.signIn(pool, 'google', claims('g-boss', 'boss@example.com'), { createSession });
    assert.equal(linked.next, 'signed-in');
    assert.equal(linked.userId, boss.id);
    assert.equal(linked.user.isAdmin, true);
    // No identity at the provider yet: the verified address links and signs in.
    const byAddress = await providers.signIn(pool, 'apple', claims('a-boss', 'boss@example.com'), { createSession });
    assert.equal(byAddress.next, 'signed-in');
    assert.equal(byAddress.userId, boss.id);
    assert.equal(byAddress.user.isAdmin, true);
    // An admin who has not chosen a username can finish that step too.
    const picker = await account({ email: 'picker@example.com', isAdmin: true, chosen: false });
    const step = await providers.signIn(pool, 'google', claims('g-picker', 'picker@example.com'), { createSession });
    assert.equal(step.next, 'username');
    const finished = await providers.completeUsername(pool, {
      signupToken: step.signupToken, username: 'boss_pick', createSession,
    });
    assert.equal(finished.user.id, picker.id);

    await account({ email: 'unconfirmed@example.com', confirmed: false });
    assert.deepEqual(await providers.signIn(pool, 'google', claims('g-u', 'unconfirmed@example.com'), { createSession }),
      { refuse: 'password_required' });
    assert.deepEqual(await providers.signIn(pool, 'google', claims('g-nv', 'someone@example.com', false), { createSession }),
      { refuse: 'no_verified_email' });
    assert.deepEqual(await providers.signIn(pool, 'google', claims('g-none', null), { createSession }),
      { refuse: 'no_verified_email' });
    assert.equal(await count(`SELECT COUNT(*)::int AS n FROM users WHERE email = 'someone@example.com'`), 0, 'nothing made');
  });

  await t.test('the round trip over HTTP: start, callback, username step, session', async () => {
    const config = { cliAuthOrigin: 'http://localhost', dataEncryptionKey: 'pg-test-key', jwtSecret: 'test' };
    await providers.saveProvider(pool, config, 'google', {
      clientId: '123-abc.apps.googleusercontent.com', secret: 'GOCSPX-pg_test_secret', enabled: true,
    }, null);
    const poolMod = require('../src/db/pool');
    const priorPool = poolMod.getPool;
    poolMod.getPool = () => pool;
    const { signInProviderRoutes } = require('../src/routes/sign-in-providers');
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(signInProviderRoutes(config));
    poolMod.getPool = priorPool;
    const priorExchange = providers.exchangeCode;
    let nextClaims = null;
    const exchanged = [];
    providers.exchangeCode = async (_pool, _config, provider, { code, state }) => {
      exchanged.push({ provider, code, state });
      return nextClaims;
    };
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => { providers.exchangeCode = priorExchange; server.close(); });
    const base = `http://localhost:${server.address().port}`;
    const get = (path, cookie = '') => fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });

    // Start: off to Google, with the binder in an HttpOnly cookie.
    const start = await get('/api/auth/oauth/google/start?from=story&return=%2F');
    assert.equal(start.status, 302);
    const to = new URL(start.headers.get('location'));
    assert.equal(to.host, 'accounts.google.com');
    const binder = cookiesFrom(start).hr_oauth_binder;
    assert.ok(binder);
    assert.match(start.headers.getSetCookie().join('\n'), /hr_oauth_binder=[^;]+; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax/);

    // Without its binder, the callback signs nobody in.
    nextClaims = claims('g-http', 'http@example.com');
    const stray = await get(`/api/auth/oauth/google/callback?code=c0&state=${to.searchParams.get('state')}`);
    assert.equal(stray.status, 303);
    assert.equal(cookiesFrom(stray).hr_oauth_result, 'error-expired');
    assert.equal(exchanged.length, 0, 'the code is never exchanged');

    // A fresh trip, with its binder: a new account, so the username step.
    const start2 = await get('/api/auth/oauth/google/start?from=story&return=%2F');
    const state2 = new URL(start2.headers.get('location')).searchParams.get('state');
    const back = await get(`/api/auth/oauth/google/callback?code=c1&state=${state2}`, `hr_oauth_binder=${cookiesFrom(start2).hr_oauth_binder}`);
    assert.equal(back.status, 303);
    assert.equal(back.headers.get('location'), '/');
    const backCookies = cookiesFrom(back);
    assert.equal(backCookies.hr_oauth_result, 'username');
    assert.ok(backCookies.hr_oauth_signup);
    assert.equal(backCookies.session, undefined, 'no session before the username');
    assert.equal(exchanged[0].code, 'c1');
    const made = (await pool.query(
      `SELECT id, needs_communities_choice, getting_started_seen->>'first_session' AS first_session
         FROM users WHERE email = 'http@example.com'`)).rows[0];
    assert.equal(made.first_session, 'story', 'started from the story: asked what to make instead');
    assert.equal(made.needs_communities_choice, true, 'and asked until it answers, not answered by the start');

    const finish = await fetch(`${base}/api/auth/oauth/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: `hr_oauth_signup=${backCookies.hr_oauth_signup}` },
      body: JSON.stringify({ username: 'http_person' }),
    });
    assert.equal(finish.status, 200);
    const body = await finish.json();
    assert.equal(body.user.username, 'http_person');
    assert.equal(body.user.isAdmin, false);
    assert.ok(cookiesFrom(finish).session, 'the ordinary web session');

    // ── The Join sheet's last step: a name in place of a username ──
    // What the sheet reads back from the trip. No invite brought the account
    // above, so it was the username step's; and the read is only for the
    // browser holding an unspent continuation.
    const pendingOf = (cookie) => get('/api/auth/oauth/pending', cookie);
    assert.equal((await pendingOf('')).status, 401);
    const spentRead = await pendingOf(`hr_oauth_signup=${backCookies.hr_oauth_signup}`);
    assert.equal(spentRead.status, 401, 'spent by /finish');
    assert.equal((await spentRead.json()).code, 'invalid_signup_session');
    assert.equal(backCookies.hr_oauth_name, '', 'Google gave no name on that trip: none is kept, and an older one is cleared');

    // Jordan's private group and a public one, each with a link.
    const invites = require('../src/services/community-invites');
    const jordan = await account({ email: 'jordan@example.com' });
    const linkTo = async (slug, visibility) => {
      await pool.query(
        `INSERT INTO apps (name, slug, created_by, view_visibility, collab_visibility) VALUES ($1, $2, $3, $4, $4)`,
        [slug, slug, jordan.id, visibility]
      );
      const { rows: [group] } = await pool.query(
        `SELECT id, slug, name, created_by, self_hosted, collab_visibility, view_visibility, community_id
           FROM apps WHERE slug = $1`, [slug]);
      await pool.query(
        "INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
        [group.id, jordan.id]);
      await pool.query(
        'INSERT INTO community_members (community_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [group.community_id, jordan.id]);
      const made = await invites.createInvite(pool, { app: group, user: { ...jordan, isAdmin: false, hasPlatformAccess: true } });
      assert.ok(made.ok, slug);
      return made.link.token;
    };
    const runClub = await linkTo('riverside-run-club', 'private');
    const openClub = await linkTo('open-run-club', 'public');
    // One trip from an invite's Join: the link's cookie rides the callback.
    const trip = async (subject, email, name, inviteToken) => {
      const started = await get('/api/auth/oauth/google/start?from=invite&follow=1&return=%2F');
      const state = new URL(started.headers.get('location')).searchParams.get('state');
      nextClaims = { ...claims(subject, email), name };
      const cookie = [`hr_oauth_binder=${cookiesFrom(started).hr_oauth_binder}`,
        ...(inviteToken ? [`${invites.INVITE_COOKIE}=${inviteToken}`] : [])].join('; ');
      const returned = await get(`/api/auth/oauth/google/callback?code=${subject}&state=${state}`, cookie);
      assert.equal(returned.status, 303);
      const set = cookiesFrom(returned);
      assert.equal(set.hr_oauth_result, 'username', subject);
      assert.equal(set.session, undefined, 'no session before the last step');
      return set;
    };
    const finishWith = (body, set) => fetch(`${base}/api/auth/oauth/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: `hr_oauth_signup=${set.hr_oauth_signup}` },
      body: JSON.stringify(body),
    });
    const continuation = (set) => [`hr_oauth_signup=${set.hr_oauth_signup}`,
      ...(set.hr_oauth_name ? [`hr_oauth_name=${encodeURIComponent(set.hr_oauth_name)}`] : [])].join('; ');
    const row = async (email) => (await pool.query(
      `SELECT username, display_name, needs_username_choice,
              username_provisional_since IS NOT NULL AS provisional
         FROM users WHERE email = $1`, [email])).rows[0];

    // A private community's invite: the name step, starting from Google's name.
    const sam = await trip('g-sam', 'sam.rivera@example.com', '  Sam   Rivera ', runClub);
    assert.equal(sam.hr_oauth_name, 'Sam Rivera', 'kept beside the continuation, tidied');
    const samStep = await pendingOf(continuation(sam));
    assert.equal(samStep.status, 200);
    assert.equal(samStep.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await samStep.json(), { ok: true, provider: 'google', askName: true, suggestedName: 'Sam Rivera' });
    assert.deepEqual(await (await pendingOf(`hr_oauth_signup=${sam.hr_oauth_signup}`)).json(),
      { ok: true, provider: 'google', askName: true, suggestedName: null }, 'without the name cookie, no suggestion');
    // A name the profile would not keep is no name: the username step's refusal, and nothing is spent.
    for (const bad of [{}, { name: '' }, { name: 'x'.repeat(41) }, { name: 7 }]) {
      const refused = await finishWith(bad, sam);
      assert.equal(refused.status, 422, JSON.stringify(bad));
      const refusedBody = await refused.json();
      assert.deepEqual([refusedBody.code, refusedBody.field], ['invalid_username', 'username']);
    }
    const samDone = await finishWith({ name: 'Sam Rivera', marketingEmail: true }, sam);
    assert.equal(samDone.status, 200);
    assert.equal((await samDone.json()).user.username, 'sam_rivera');
    const samCookies = cookiesFrom(samDone);
    assert.ok(samCookies.session, 'signed in by the name step');
    assert.equal(samCookies.hr_oauth_name, '', 'the name cookie goes with the continuation');
    assert.deepEqual(await row('sam.rivera@example.com'),
      { username: 'sam_rivera', display_name: 'Sam Rivera', needs_username_choice: false, provisional: true });
    assert.equal(await count(
      `SELECT COUNT(*)::int AS n FROM community_members m JOIN apps a ON a.community_id = m.community_id
         JOIN users u ON u.id = m.user_id
        WHERE a.slug = 'riverside-run-club' AND u.email = 'sam.rivera@example.com'`), 1, 'in the group the link is to');
    assert.equal((await finishWith({ name: 'Sam Rivera' }, sam)).status, 422, 'spent: nothing finishes twice');
    // The step's switch, on: Homeroom news by email, for the confirmed address.
    const prefs = require('../src/services/contact-preferences');
    const idOf = async (email) => (await pool.query('SELECT id FROM users WHERE email = $1', [email])).rows[0].id;
    assert.equal((await prefs.read(pool, await idOf('sam.rivera@example.com'))).marketingEmail, true);
    // Left off, nothing is sent and nothing is recorded.
    const ana = await trip('g-ana', 'ana@example.com', null, runClub);
    assert.deepEqual(await (await pendingOf(continuation(ana))).json(),
      { ok: true, provider: 'google', askName: true, suggestedName: null }, 'no name from the provider: an empty field');
    assert.equal((await finishWith({ name: 'Ana' }, ana)).status, 200);
    assert.equal((await prefs.read(pool, await idOf('ana@example.com'))).marketingEmail, false);

    // A public community's invite asks for a username, as before: a name is
    // not read, the continuation survives, and the username finishes it.
    const pat = await trip('g-pat', 'pat@example.com', 'Pat Lee', openClub);
    assert.deepEqual(await (await pendingOf(continuation(pat))).json(),
      { ok: true, provider: 'google', askName: false, suggestedName: null });
    // And so does a sign-up no invite brought.
    const lee = await trip('g-lee', 'lee@example.com', 'Lee Park', null);
    assert.deepEqual(await (await pendingOf(continuation(lee))).json(),
      { ok: true, provider: 'google', askName: false, suggestedName: null });
    for (const [set, email, handle] of [[pat, 'pat@example.com', 'pat_chosen'], [lee, 'lee@example.com', 'lee_chosen']]) {
      const refused = await finishWith({ name: 'Somebody Else' }, set);
      assert.equal(refused.status, 422, email);
      const refusedBody = await refused.json();
      assert.deepEqual([refusedBody.code, refusedBody.field], ['invalid_username', 'username'], email);
      assert.deepEqual(await row(email).then((r) => [r.display_name, r.needs_username_choice, r.provisional]),
        [null, true, false], `${email}: nothing was written by a refused name`);
      const chosen = await finishWith({ username: handle }, set);
      assert.equal(chosen.status, 200, email);
      assert.deepEqual(await row(email).then((r) => [r.username, r.needs_username_choice, r.provisional]), [handle, false, false]);
    }

    // Apple's form POST becomes the GET, fields and all.
    const posted = await fetch(`${base}/api/auth/oauth/apple/callback`, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'code=abc&state=xyz&user=%7B%7D',
    });
    assert.equal(posted.status, 303);
    assert.equal(posted.headers.get('location'), '/api/auth/oauth/apple/callback?code=abc&state=xyz');

    // A provider that is not set up sends the person back with the reason.
    const off = await get('/api/auth/oauth/apple/start?return=%2F');
    assert.equal(off.status, 303);
    assert.equal(cookiesFrom(off).hr_oauth_result, 'error-not_offered');
  });

  await t.test('inside the app over HTTP: a state and a nonce, the app\'s ID token, the account', async () => {
    const config = { cliAuthOrigin: 'http://localhost', dataEncryptionKey: 'pg-test-key', jwtSecret: 'test' };
    const { privateKey: appleKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await providers.saveProvider(pool, config, 'apple', {
      clientId: 'com.example.web', teamId: 'ABCDE12345', keyId: 'XYZ9876543',
      secret: appleKey.export({ type: 'pkcs8', format: 'pem' }), enabled: true,
    }, null);
    const { SignJWT, exportJWK, createLocalJWKSet } = await import('jose');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    const appleToken = (claims) => new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://appleid.apple.com').setAudience('com.onhomeroom.app').setIssuedAt().setExpirationTime('5m')
      .sign(privateKey);
    const realVerify = providers.verifyNativeIdToken;
    providers.verifyNativeIdToken = (p, c, provider, idToken, state) => realVerify(p, c, provider, idToken, state, { jwks });
    const poolMod = require('../src/db/pool');
    const priorPool = poolMod.getPool;
    poolMod.getPool = () => pool;
    const { signInProviderRoutes } = require('../src/routes/sign-in-providers');
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(signInProviderRoutes(config));
    poolMod.getPool = priorPool;
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => { providers.verifyNativeIdToken = realVerify; server.close(); });
    const base = `http://localhost:${server.address().port}`;
    const post = (path, body, cookie = '') => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

    // Not offered in the app until its client IDs are saved.
    assert.equal((await post('/api/auth/oauth/apple/native/start', { from: 'story' })).status, 404);
    await providers.saveProvider(pool, config, 'apple', { appClientIds: ['com.onhomeroom.app'] }, null);

    const begin = async () => {
      const res = await post('/api/auth/oauth/apple/native/start', { from: 'invite', follow: true });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.match(res.headers.getSetCookie().join('\n'), /hr_oauth_binder=[^;]+; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax/);
      return { ...body, binder: cookiesFrom(res).hr_oauth_binder };
    };

    // Without the binder of the web view that started it, nobody is signed in.
    const stray = await begin();
    const strayToken = await appleToken({ sub: '001.native', email: 'native@example.com', email_verified: 'true', nonce: sha(stray.nonce) });
    const refused = await post('/api/auth/oauth/apple/native', { state: stray.state, idToken: strayToken });
    assert.equal(refused.status, 422);
    assert.equal((await refused.json()).code, 'expired');

    // With it: a new account, so the username step, then the session.
    const first = await begin();
    const token = await appleToken({ sub: '001.native', email: 'native@example.com', email_verified: 'true', nonce: sha(first.nonce) });
    const made = await post('/api/auth/oauth/apple/native', { state: first.state, idToken: token }, `hr_oauth_binder=${first.binder}`);
    assert.equal(made.status, 200);
    // No invite brought the account: its last step is the username, so the
    // answer asks for no name and suggests none.
    assert.deepEqual(await made.json(), { next: 'username', created: true, askName: false, suggestedName: null });
    const madeCookies = cookiesFrom(made);
    assert.ok(madeCookies.hr_oauth_signup);
    assert.equal(madeCookies.session, undefined, 'no session before the username');
    assert.equal(await count(
      `SELECT COUNT(*)::int AS n FROM user_oauth_identities i JOIN users u ON u.id = i.user_id
        WHERE i.provider = 'apple' AND i.subject = '001.native' AND u.email = 'native@example.com'`), 1);
    const finish = await post('/api/auth/oauth/finish', { username: 'native_person' }, `hr_oauth_signup=${madeCookies.hr_oauth_signup}`);
    assert.equal(finish.status, 200);
    assert.equal((await finish.json()).user.username, 'native_person');

    // The same token again, on a fresh state: spent.
    const again = await begin();
    const replay = await post('/api/auth/oauth/apple/native', { state: again.state, idToken: token }, `hr_oauth_binder=${again.binder}`);
    assert.equal(replay.status, 502);
    assert.equal((await replay.json()).code, 'bad_token');

    // A second sign-in finds the linked account and signs straight in.
    const next = await begin();
    const token2 = await appleToken({ sub: '001.native', email: 'native@example.com', email_verified: 'true', nonce: sha(next.nonce) });
    const signedIn = await post('/api/auth/oauth/apple/native', { state: next.state, idToken: token2 }, `hr_oauth_binder=${next.binder}`);
    assert.equal(signedIn.status, 200);
    const body = await signedIn.json();
    assert.deepEqual([body.next, body.created, body.user.username, body.user.isAdmin], ['signed-in', false, 'native_person', false]);
    assert.ok(cookiesFrom(signedIn).session, 'the ordinary web session');

    // A token another nonce was given to signs nobody in.
    const other = await begin();
    const wrong = await appleToken({ sub: '001.native', email: 'native@example.com', email_verified: 'true', nonce: sha('not-this-one') });
    const mismatch = await post('/api/auth/oauth/apple/native', { state: other.state, idToken: wrong }, `hr_oauth_binder=${other.binder}`);
    assert.equal(mismatch.status, 502);
  });
});
