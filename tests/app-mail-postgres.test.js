'use strict';

// Email an app sends (src/services/app-mail/, docs/app-mail.md), against the
// full PostgreSQL schema and a provider that only writes down what it was
// asked to send: who gets on a list and off it, what a press of Send does
// and how often it may be pressed, and what stops a community.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');
const schemaDb = require('./lib/schema-db');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const TOPIC = 'arn:aws:sns:us-east-1:000000000000:app-mail';
const ENV = {
  APP_MAIL_SES_ACCESS_KEY_ID: 'test-key', APP_MAIL_SES_SECRET_ACCESS_KEY: 'test-only',
  APP_MAIL_FROM: 'Homeroom <letters@example.test>',
  APP_MAIL_SES_IDENTITY_ARN: 'arn:aws:ses:us-east-1:000000000000:identity/example.test',
  APP_MAIL_SES_CONFIGURATION_SET: 'apps', APP_MAIL_SNS_TOPIC_ARN: TOPIC, APP_MAIL_DAILY_MAX: '6',
};

test('email an app sends', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = `ut_app_mail_${crypto.randomBytes(6).toString('hex')}`;
  await schemaDb.create(admin, dbName);
  const url = new URL(DSN); url.pathname = `/${dbName}`;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  await require('../src/db/email-template-seeds').seedEmailTemplates(pool);
  const appMail = require('../src/services/app-mail');
  const { SesError } = require('../src/services/app-mail/ses');
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const count = async (sql, params) => Number((await one(sql, params)).count);

  const sent = [];
  const tenants = [];
  let failWith = null;
  const deps = { provider: {
    makeTenant: async (_s, name) => { tenants.push(name); },
    send: async (_s, message) => {
      if (failWith) throw failWith;
      sent.push(message);
      return `receipt-${sent.length}`;
    },
  } };
  const last = () => sent[sent.length - 1];

  const user = (name, email) => one(
    "INSERT INTO users (username, password, email, email_confirmed) VALUES ($1, 'x', $2, TRUE) RETURNING id", [name, email]);
  const maya = await user('mail_maya', 'maya@example.test');
  const theo = await user('mail_theo', 'theo@example.test');
  const outsider = await user('mail_out', 'out@example.test');
  const makeApp = (name, slug, home = null) => one(
    `INSERT INTO apps (name, slug, created_by, status, collab_visibility, view_visibility, home_app_id)
     VALUES ($1, $2, $3, 'running', 'private', 'private', $4) RETURNING id, slug, name`, [name, slug, maya.id, home]);
  const home = await makeApp('Runs', 'mail-runs');
  await pool.query("INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member'), ($1, $3, 'member')", [home.id, maya.id, theo.id]);
  const news = await makeApp('Club News', 'mail-news', home.id);
  // The app reads its list first: that makes the page people subscribe on.
  await appMail.view(pool, { appId: news.id, env: ENV });
  const subscribe = (email) => appMail.askToSubscribe(pool, { app: news, email, env: ENV, deps });
  const tokenOf = async (email) => (await one('SELECT token FROM app_mail_subscribers WHERE app_id = $1 AND email = $2', [news.id, email]))?.token;
  const send = (input, userId = theo.id) => appMail.sendIssue(pool, { appId: news.id, userId, input, env: ENV, deps });
  const run = async () => {
    const { items } = await appMail.owedTargets(pool, { env: ENV });
    const out = [];
    for (const item of items) out.push(await appMail.sendOwed(pool, { ...item.input, env: ENV, deps }));
    return out;
  };

  await t.test('an address is on the list once it says yes to the one email it is sent', async () => {
    assert.equal((await subscribe('not an address')).code, 'bad_email');
    assert.deepEqual(await subscribe(' Ada@Example.test '), { ok: true, sent: true });
    assert.equal(last().to, 'ada@example.test');
    assert.equal(last().fromName, 'Runs via Homeroom', 'the community writes, and says through whom');
    assert.equal(last().tenant, `community-${home.id}`);
    assert.deepEqual(tenants, [`community-${home.id}`]);
    const token = await tokenOf('ada@example.test');
    assert.ok(last().text.includes(`/mail/list/confirm/${token}`));
    assert.equal((await appMail.view(pool, { appId: news.id, env: ENV })).subscribers, 0);
    // Asked again at once: nothing more goes out, and the answer says nothing.
    assert.deepEqual(await subscribe('ada@example.test'), { ok: true, sent: true });
    assert.equal(sent.length, 1);
    assert.deepEqual(await appMail.confirm(pool, token), { appName: 'Club News', confirmed: true });
    assert.equal((await appMail.view(pool, { appId: news.id, env: ENV })).subscribers, 1);
    assert.equal(await appMail.confirm(pool, 'x'.repeat(32)), null);
  });

  await t.test('a confirmation that could not go out can be asked for again', async () => {
    failWith = new SesError(500, 'InternalFailure', 'down');
    assert.deepEqual(await subscribe('bo@example.test'), { ok: true, sent: false });
    failWith = null;
    assert.deepEqual(await subscribe('bo@example.test'), { ok: true, sent: true });
    assert.equal((await one('SELECT asks FROM app_mail_subscribers WHERE email = $1', ['bo@example.test'])).asks, 1);
    // Three asks are all an address gets.
    for (let i = 0; i < 4; i += 1) {
      await pool.query("UPDATE app_mail_subscribers SET asked_at = NOW() - INTERVAL '1 hour' WHERE email = 'bo@example.test'");
      await subscribe('bo@example.test');
    }
    assert.equal(sent.filter((m) => m.to === 'bo@example.test').length, 3);
    await pool.query("UPDATE app_mail_subscribers SET created_at = NOW() - INTERVAL '8 days' WHERE email = 'bo@example.test'");
    await appMail.owedTargets(pool, { env: ENV });
    assert.equal(await tokenOf('bo@example.test'), undefined, 'an address that never answered is forgotten');
  });

  await t.test('somebody signed in uses their account\'s own address', async () => {
    assert.deepEqual(await appMail.setSubscribed(pool, { appId: news.id, userId: theo.id, on: true }), { ok: true, subscribed: true });
    assert.equal((await appMail.view(pool, { appId: news.id, userId: theo.id, env: ENV })).subscribed, true);
    const seen = JSON.stringify(await appMail.view(pool, { appId: news.id, userId: maya.id, env: ENV }));
    assert.ok(!seen.includes('@example.test'), 'an app is never told an address');
    await pool.query("UPDATE users SET email_confirmed = FALSE WHERE id = $1", [maya.id]);
    assert.equal((await appMail.setSubscribed(pool, { appId: news.id, userId: maya.id, on: true })).code, 'no_confirmed_email');
  });

  await t.test('a member presses Send, and each reader gets one copy', async () => {
    assert.equal((await send({ subject: 'x', text: 'y', key: 'a b' })).code, 'bad_request');
    assert.equal((await send({ key: 'june', subject: 'June', text: 'Hello' }, outsider.id)).code, 'not_a_member');
    assert.equal((await appMail.sendIssue(pool, { appId: news.id, userId: theo.id, input: { key: 'june', subject: 'June', text: 'Hello' }, env: {}, deps })).code, 'email_off');
    const before = sent.length;
    const issue = { key: 'june', subject: 'June', text: '# Hello\n\nSee <b>this</b> and https://example.test/run' };
    const [a, b] = await Promise.all([send(issue), send(issue)]);
    assert.deepEqual([a.to, b.to], [2, 2]);
    assert.equal([a, b].filter((r) => r.already).length, 1, 'the same key twice is one issue');
    assert.equal(sent.length, before, 'nothing leaves inside the request');
    assert.deepEqual(await run(), [{ said: 'sent', sent: 2 }]);
    assert.deepEqual(sent.slice(before).map((m) => m.to).sort(), ['ada@example.test', 'theo@example.test']);
    const copy = sent.slice(before).find((m) => m.to === 'ada@example.test');
    const leave = `/mail/list/leave/${await tokenOf('ada@example.test')}`;
    assert.equal(copy.subject, 'June');
    assert.ok(copy.html.includes('&lt;b&gt;this&lt;/b&gt;'), 'an app\'s text is never HTML');
    assert.ok(copy.text.includes(leave) && copy.headers['List-Unsubscribe'].includes(leave));
    assert.equal(copy.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.deepEqual(await run(), [], 'and nothing is owed afterwards');
    const [row] = (await appMail.view(pool, { appId: news.id, env: ENV })).issues;
    assert.deepEqual([row.key, row.to, row.sent, row.sentBy, row.done], ['june', 2, 2, 'mail_theo', true]);
  });

  await t.test('a rehearsal goes to whoever asked, alone', async () => {
    const before = sent.length;
    assert.deepEqual(await send({ subject: 'Draft', text: 'Hi', test: true }), { ok: true, test: true, to: 1 });
    assert.deepEqual(sent.slice(before).map((m) => m.to), ['theo@example.test']);
    assert.equal((await send({ subject: 'Draft', text: 'Hi', test: true }, maya.id)).code, 'no_confirmed_email');
  });

  await t.test('an issue wears the community\'s own look, with pictures it keeps on Homeroom', async () => {
    const { USERNODE_DOMAIN } = require('../src/services/caddy');
    const at = (id) => `https://${USERNODE_DOMAIN}/app-files/${id}`;
    const file = async (id, appId, extra = {}) => {
      const f = { type: 'image/png', visibility: 'public', staging: false, ...extra };
      await pool.query(`INSERT INTO app_files (id, app_id, filename, content_type, size_bytes, visibility, staging) VALUES ($1, $2, 'x.png', $3, 9, $4, $5)`,
        [id, appId, f.type, f.visibility, f.staging]);
      return at(id);
    };
    const header = await file('a'.repeat(32), news.id);
    const shelf = await file('b'.repeat(32), news.id);
    const look = { name: 'Maple {{why}} & <Co>', picture: header, type: 'serif', colors: { page: '#FBF5EC', header: '#FAD3AC', ink: '#2B211C', link: '#B94A28' } };
    const text = `# From the blog\n\n![A tool shelf](${shelf})\n\nRead [it](https://example.test/post)`;
    const rehearse = (more) => send({ subject: 'Look', text, test: true, look, ...more });
    assert.equal((await appMail.view(pool, { appId: news.id, env: ENV })).looks, true);
    assert.deepEqual(await rehearse(), { ok: true, test: true, to: 1 });
    const { html, text: plain } = last();
    assert.ok(html.includes('background:#fbf5ec') && html.includes('Georgia') && html.includes('color:#b94a28'));
    assert.ok(html.includes('Maple &#123;&#123;why&#125;&#125; &amp; &lt;Co&gt;'), 'a name is never a field or markup');
    assert.ok(html.includes(`src="${header}"`) && html.includes(`src="${shelf}"`) && html.includes('alt="A tool shelf"'));
    assert.ok(!html.includes('homeroom-logotype'), 'in place of Homeroom\'s logo');
    assert.match(html, /you asked for Club News, an app made on Homeroom/);
    assert.match(html, /Unsubscribe/);
    assert.ok(plain.includes('A tool shelf') && !plain.includes('app-files'));

    // Somebody else's picture, a private one, a preview's, a file that is none.
    const others = await Promise.all([file('c'.repeat(32), home.id), file('d'.repeat(32), news.id, { visibility: 'private' }),
      file('e'.repeat(32), news.id, { staging: true }), file('f'.repeat(32), news.id, { type: 'application/pdf' })]);
    for (const url of [...others, at('9'.repeat(32)), 'https://elsewhere.test/pixel.png']) {
      assert.equal((await rehearse({ text: `![x](${url})` })).code, 'bad_picture', url);
    }
    assert.equal((await rehearse({ look: { ...look, picture: others[0] } })).code, 'bad_picture');

    // What was asked for at Send is what every copy wears.
    await pool.query("UPDATE app_mail_issues SET created_at = NOW() - INTERVAL '2 days'");
    assert.equal((await send({ key: 'dressed', subject: 'Dressed', text, look })).to, 2);
    const before = sent.length;
    await run();
    assert.equal(sent.length, before + 2);
    for (const copy of sent.slice(before)) assert.ok(copy.html.includes('#fad3ac') && copy.html.includes('/mail/list/leave/'));
    await pool.query("DELETE FROM app_mail_issues WHERE key = 'dressed'");
    await pool.query("UPDATE app_mail_issues SET created_at = NOW()");
  });

  await t.test('what a day allows', async () => {
    await pool.query("INSERT INTO app_mail_subscribers (app_id, email, token, confirmed_at) SELECT $1, 'r' || n || '@example.test', 'reader-token-long-enough-' || n, NOW() FROM generate_series(1, 3) n", [news.id]);
    const over = await send({ key: 'july', subject: 'July', text: 'Hello' });
    assert.equal(over.code, 'mail_limit', 'two went today, five more would be seven of six');
    assert.match(over.message, /6 emails a day/);
    await pool.query("DELETE FROM app_mail_subscribers WHERE email = 'r3@example.test'");
    assert.equal((await send({ key: 'july', subject: 'July', text: 'Hello' })).to, 4);
    assert.match((await send({ key: 'august', subject: 'August', text: 'Hello' })).message, /2 issues a day/);
  });

  await t.test('a provider that says later keeps the copies owed', async () => {
    failWith = new SesError(429, 'TooManyRequestsException', 'slow down');
    assert.deepEqual(await run(), [{ said: 'held', sent: 0 }]);
    assert.equal(await count("SELECT COUNT(*) FROM app_mail_deliveries WHERE status = 'owed'"), 4);
    failWith = null;
    // One who left between the press and the run gets nothing.
    await appMail.leave(pool, 'reader-token-long-enough-1');
    assert.deepEqual(await run(), [{ said: 'sent', sent: 3 }]);
    assert.ok(!sent.some((m) => m.to === 'r1@example.test'));
  });

  await t.test('a complaint takes the address off for good, and enough of them hold the community', async () => {
    // One issue's three readers: a reader's copies of two issues would be one address.
    const receipts = (await pool.query(
      `SELECT d.provider_message_id AS id FROM app_mail_deliveries d JOIN app_mail_issues i ON i.id = d.issue_id
        WHERE i.key = 'july' AND d.status = 'sent' ORDER BY d.id`)).rows;
    assert.equal(receipts.length, 3);
    const complain = (id) => appMail.recordReport(pool, { eventType: 'Complaint', mail: { messageId: id }, complaint: { complainedRecipients: [] } });
    assert.equal(await appMail.recordReport(pool, { eventType: 'Bounce', bounce: { bounceType: 'Transient' }, mail: { messageId: receipts[0].id } }), false);
    await complain(receipts[0].id);
    await complain(receipts[1].id);
    assert.equal((await appMail.view(pool, { appId: news.id, env: ENV })).paused, null);
    await complain(receipts[2].id);
    assert.equal((await appMail.view(pool, { appId: news.id, env: ENV })).paused, 'complaints');
    assert.equal((await send({ subject: 'x', text: 'y', test: true })).code, 'email_paused');
    assert.deepEqual(await subscribe('new@example.test'), { ok: true, sent: false });
    assert.equal(await count('SELECT COUNT(*) FROM app_mail_suppressions'), 3);
    assert.equal(await count('SELECT COUNT(*) FROM mail_suppressions'), 0, 'a newsletter never stops a sign-in code');
    const [row] = (await appMail.overview(pool, { env: ENV })).communities;
    assert.deepEqual([row.slug, row.paused_reason, row.complained], ['mail-runs', 'complaints', 3]);
    await appMail.setPaused(pool, { homeId: home.id, reason: null, by: maya.id });
    const before = sent.length;
    assert.deepEqual(await subscribe('theo@example.test'), { ok: true, sent: true }, 'and the page does not say why');
    assert.equal(sent.length, before);
  });

  await t.test('the reader\'s pages: opening a link changes nothing, pressing does', async (st) => {
    const poolId = require.resolve('../src/db/pool');
    require.cache[poolId] = { id: poolId, filename: poolId, loaded: true, exports: { getPool: () => pool }, paths: [] };
    const { appMailPublicRoutes } = require('../src/routes/app-mail');
    const app = express();
    app.use(appMailPublicRoutes({}));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    st.after(() => server.close());
    const at = `http://127.0.0.1:${server.address().port}`;
    const get = async (path, options) => {
      const response = await fetch(at + path, options);
      return { status: response.status, text: await response.text() };
    };
    const press = (path, body) => get(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body || '' });
    await pool.query("INSERT INTO app_mail_subscribers (app_id, email, token) VALUES ($1, 'page@example.test', 'page-token-long-enough-1')", [news.id]);
    const { code } = await one('SELECT code FROM app_mail_lists WHERE app_id = $1', [news.id]);

    const list = await get(`/mail/list/${code}`);
    assert.match(list.text, /Club News/);
    assert.match(list.text, /Email is not on yet/);
    const asked = await press(`/mail/list/${code}`, 'email=x%40example.test');
    assert.equal(asked.status, 503, 'with no keys nothing went out, and the page says so');
    assert.match(asked.text, /could not send the email just now/);
    assert.equal((await get('/mail/list/nothing-here')).status, 404);

    assert.match((await get('/mail/list/confirm/page-token-long-enough-1')).text, /Yes, send it to me/);
    assert.equal((await one("SELECT confirmed_at FROM app_mail_subscribers WHERE email = 'page@example.test'")).confirmed_at, null);
    assert.match((await press('/mail/list/confirm/page-token-long-enough-1')).text, /You are on the list/);
    assert.match((await get('/mail/list/leave/page-token-long-enough-1')).text, /Unsubscribe/);
    assert.ok(await one("SELECT 1 FROM app_mail_subscribers WHERE email = 'page@example.test'"));
    assert.match((await press('/mail/list/leave/page-token-long-enough-1')).text, /You are unsubscribed/);
    assert.equal(await one("SELECT 1 FROM app_mail_subscribers WHERE email = 'page@example.test'"), undefined, 'nothing about them is kept');
    assert.equal((await press('/mail/list/leave/page-token-long-enough-1')).status, 200, 'twice is no error');
    const forged = await get('/api/mail/webhooks/ses', { method: 'POST', body: JSON.stringify({ Type: 'Notification', Message: '{}', TopicArn: TOPIC }) });
    assert.equal(forged.status, 401);
  });
});
