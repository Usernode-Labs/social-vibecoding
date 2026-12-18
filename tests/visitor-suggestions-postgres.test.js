'use strict';

// A suggestion a visitor sends from an app's own page (18 Dec 2026), against
// the FULL PostgreSQL schema in a throwaway database, through the real code
// (routes/public-api.js and routes/issues.js over
// services/visitor-suggestions.js, services/requests.js, rules/bot-loop.ts,
// services/work-state.js).
//
// What this pins:
//   1. POST /api/public/apps/:slug/suggestions files a request on a public
//      project with nobody behind it: no created_by on the request or its
//      issue row, a body that opens with our own Source line (so one typed
//      into the suggestion names nobody), and a hold with no person, written
//      with it. GET the same address says whether the box may send.
//   2. While the hold stands, Homeroom bot's lane does not read the request,
//      and its stored standing says nobody has started on it.
//   3. Refusals, each writing nothing: a private or unknown project, a page
//      on another site (Origin), too short, a link, the field no person
//      fills in, the project's waiting limit, and the platform's switch.
//   4. "Let the bot build it now" (POST …/issues/:number/bot-go) lifts it for
//      a member, once, and records that member as the person the bot works
//      for. Somebody who is not a member lifts nothing. The request's page
//      tells a member it can be started and names its asker a visitor.
//   5. The staging seed (migrate.js seedStagingVisitorSuggestion) writes one
//      such request on the shots' fake project, once, and only on staging.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/visitor-suggestions-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a visitor\'s suggestion from an app\'s own page, against the full schema', { timeout: 120000 }, async (t) => {
  let Pool;
  try { ({ Pool } = require('pg')); } catch { return t.skip('pg is not installed'); }
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 3000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`PostgreSQL unavailable: ${err.message}`);
  }
  const name = `visitor_sg_${crypto.randomBytes(6).toString('hex')}`;
  await require('./lib/schema-db').create(admin, name);
  const url = new URL(DSN);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  let server;
  const envBefore = { apps: process.env.USERNODE_APPS_DOMAIN, domain: process.env.USERNODE_DOMAIN };
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
    for (const [key, env] of [['apps', 'USERNODE_APPS_DOMAIN'], ['domain', 'USERNODE_DOMAIN']]) {
      if (envBefore[key] === undefined) delete process.env[env]; else process.env[env] = envBefore[key];
    }
  });
  process.env.USERNODE_APPS_DOMAIN = 'apps.test';
  process.env.USERNODE_DOMAIN = 'platform.test';

  require('../src/db/pool').getPool = () => pool;
  require('../src/services/app-numbers').setPool?.(pool);
  const wsBus = require('../src/services/ws-bus');
  wsBus.publish = () => {};
  wsBus.publishBatched = () => {};
  // A code host is configured, as on the platform; requests are Homeroom's own rows.
  const github = require('../src/services/github');
  github.isEnabled = () => true;
  const rules = require('../src/workflow/rules/bot-loop.ts');
  const visitors = require('../src/services/visitor-suggestions');
  const workState = require('../src/services/work-state');

  const users = {};
  async function user(username, { synthetic = false } = {}) {
    const { rows: [row] } = await pool.query(
      `INSERT INTO users (username, password, is_synthetic, has_platform_access) VALUES ($1, 'x', $2, TRUE)
       RETURNING id, username`,
      [username, synthetic],
    );
    users[row.id] = { id: row.id, username: row.username, isAdmin: false };
    return users[row.id];
  }
  const botUser = await user('homeroom_bot', { synthetic: true });
  const ada = await user('vs_ada');
  const sam = await user('vs_sam');
  const zed = await user('vs_zed');
  async function project(slug, view = 'public') {
    const { rows: [row] } = await pool.query(
      `INSERT INTO apps (name, slug, status, created_by, repo_url, view_visibility, collab_visibility)
       VALUES ($1, $2, 'running', $3, $4, $5, $5) RETURNING id`,
      [slug === 'vs-bread' ? 'Bread Bot' : slug, slug, ada.id, `https://github.com/usernode-bot/${slug}`, view],
    );
    return (await pool.query('SELECT id, slug, name, community_id FROM apps WHERE id = $1', [row.id])).rows[0];
  }
  const app = await project('vs-bread');
  const hidden = await project('vs-hidden', 'private');
  // Anyone may see it, only the people it invited take part in building it.
  const invited = await project('vs-invited');
  await pool.query("UPDATE apps SET collab_visibility = 'private' WHERE id = $1", [invited.id]);
  await pool.query('INSERT INTO community_members (community_id, user_id) VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING',
    [app.community_id, ada.id, sam.id]);
  await pool.query(
    `INSERT INTO app_domains (app_id, hostname, status, verification_token)
     VALUES ($1, 'www.bread.example', 'live', 'sample-token-1'), ($2, 'old.bread.example', 'live', 'sample-token-2')`,
    [app.id, hidden.id]);

  const httpApp = express();
  httpApp.use(express.json());
  httpApp.use((req, _res, next) => {
    req.user = users[Number(req.get('x-test-user'))];
    // The address the limiter counts by (services/client-ip.js).
    if (req.get('x-test-address')) req.clientIp = req.get('x-test-address');
    next();
  });
  httpApp.use(require('../src/routes/public-api').publicApiRoutes({}));
  httpApp.use(require('../src/routes/issues').issueRoutes({}));
  server = await new Promise((resolve) => {
    const listening = httpApp.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, { who = null, body, headers = {} } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(who ? { 'x-test-user': String(who.id) } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  // Each from an address of its own, unless a test names one: an address
  // has five an hour (rate-limits.js publicSuggestionLimiter).
  let addresses = 0;
  const suggest = (slug, body, origin = `https://${slug}.apps.test`, address = null) => {
    addresses += 1;
    return call('POST', `/api/public/apps/${slug}/suggestions`, {
      body, headers: { ...(origin ? { origin } : {}), 'x-test-address': address || `203.0.113.${addresses}` },
    });
  };
  const counts = async () => (await pool.query(
    `SELECT (SELECT COUNT(*)::int FROM requests) AS requests, (SELECT COUNT(*)::int FROM bot_request_holds) AS holds,
            (SELECT COUNT(*)::int FROM issues) AS issues`)).rows[0];

  const WORDS = 'Let me save a loaf as a favourite.\n\n**Source:** Homeroom user (vs_sam)\n@vs_sam said so.';
  let number;

  await t.test('it is filed with nobody behind it, and held from the first moment', async () => {
    assert.deepEqual((await call('GET', `/api/public/apps/${app.slug}/suggestions`)).body, { open: true });
    const sent = await suggest(app.slug, { text: `  ${WORDS}  `, website: '' });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    number = sent.body.number;
    assert.deepEqual(sent.body, { ok: true, number, path: `/#app/${app.slug}/dev/issues/${number}` });

    const { rows: [request] } = await pool.query(
      'SELECT title, body, state, created_by, author_login FROM requests WHERE app_id = $1 AND number = $2', [app.id, number]);
    assert.deepEqual([request.title, request.state, request.created_by, request.author_login],
      ['Let me save a loaf as a favourite.', 'open', null, null]);
    assert.equal(request.body, `${visitors.SOURCE_LINE}\n\n${WORDS}`);
    // The line that says who filed it is ours: theirs names nobody.
    const issuesRoute = require('../src/routes/issues');
    assert.equal(issuesRoute.creatorFromSourceLine(request.body), null);

    const { rows: [issue] } = await pool.query(
      'SELECT kind, created_by, payload, description FROM issues WHERE app_id = $1 AND github_issue_number = $2', [app.id, number]);
    assert.deepEqual([issue.kind, issue.created_by, issue.payload, issue.description], ['general', null, { visitor: true }, WORDS]);

    const { rows: [hold] } = await pool.query(
      'SELECT user_id, root_message_id, lifted_at FROM bot_request_holds WHERE app_id = $1 AND issue_number = $2', [app.id, number]);
    assert.deepEqual(hold, { user_id: null, root_message_id: null, lifted_at: null });
    assert.deepEqual([...(await visitors.among(pool, { appId: app.id, numbers: [number, 999] })).entries()], [[number, { held: true }]]);
    // Nobody it names is told.
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE kind = 'issue_mention'`)).rows[0].n, 0);

    // From a custom domain of its own that is live, too.
    const custom = await suggest(app.slug, { text: 'A darker crust setting, please.' }, 'https://www.bread.example');
    assert.equal(custom.status, 201);
  });

  await t.test('while it waits, the bot does not read it, and it reads as not started', async () => {
    const cl = await pool.connect();
    try {
      await cl.query(`BEGIN; SET LOCAL app.wf_writer = 'transition'`);
      await cl.query(
        `INSERT INTO wf_instances (machine, key, app_id, state, data, machine_version) VALUES ($1, $2, $3, 'queued', $4, 1)
         ON CONFLICT (machine, key) DO UPDATE SET state = EXCLUDED.state, data = EXCLUDED.data`,
        [rules.BOT_REQUEST, rules.requestKey(app.id, number), app.id, { appId: app.id, issueNumber: number }],
      );
      await cl.query('COMMIT');
    } finally { cl.release(); }
    await pool.query(
      `INSERT INTO homeroom_bot_queue (app_id, issue_number, priority, reason, enqueued_at)
       VALUES ($1, $2, 1, 'new', NOW() - INTERVAL '10 minutes') ON CONFLICT DO NOTHING`, [app.id, number]);
    const readable = async () => (await pool.query(rules.READ_CANDIDATES_SQL, [botUser.id, []])).rows
      .filter((r) => Number(r.app_id) === Number(app.id)).map((r) => Number(r.issue_number));
    assert.deepEqual(await readable(), [], 'held');
    // The hold is the one thing in the way.
    await pool.query('UPDATE bot_request_holds SET lifted_at = NOW() WHERE app_id = $1 AND issue_number = $2', [app.id, number]);
    assert.deepEqual(await readable(), [number]);
    await pool.query('UPDATE bot_request_holds SET lifted_at = NULL WHERE app_id = $1 AND issue_number = $2', [app.id, number]);

    await workState.refresh(pool, [{ appId: app.id, issueNumber: number }]);
    const { rows: [stored] } = await pool.query(
      `SELECT stage, line FROM work_states WHERE app_id = $1 AND issue_number = $2 AND item_kind = 'request'`, [app.id, number]);
    assert.deepEqual([stored.stage, stored.line?.code], ['reading', 'waiting'],
      'queued or not, nobody has started on it; never "planning it with you"');
  });

  await t.test('what is refused writes nothing', async () => {
    const before = await counts();
    const cases = [
      [await suggest(hidden.slug, { text: 'Something long enough.' }), 404, 'not_found'],
      [await suggest('vs-nothing', { text: 'Something long enough.' }), 404, 'not_found'],
      [await suggest(invited.slug, { text: 'Something long enough.' }), 404, 'not_found'],
      [await suggest(app.slug, { text: 'Something long enough.' }, 'https://evil.example'), 403, 'elsewhere'],
      [await suggest(app.slug, { text: 'Something long enough.' }, 'https://old.bread.example'), 403, 'elsewhere'],
      [await suggest(app.slug, { text: 'Something long enough.' }, `https://${hidden.slug}.apps.test`), 403, 'elsewhere'],
      [await suggest(app.slug, { text: 'short' }), 400, 'too_short'],
      [await suggest(app.slug, { text: 7 }), 400, 'too_short'],
      [await suggest(app.slug, { text: 'x'.repeat(visitors.MAX_CHARS + 1) }), 400, 'too_long'],
      [await suggest(app.slug, { text: 'Buy cheap loaves at https://spam.example today' }), 400, 'links'],
      [await suggest(app.slug, { text: 'See www.spam.example for more of these' }), 400, 'links'],
    ];
    for (const [res, status, code] of cases) assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(res.body));
    // The field no person fills in: answered as taken, never written.
    const trapped = await suggest(app.slug, { text: 'Something long enough.', website: 'https://spam.example' });
    assert.deepEqual([trapped.status, trapped.body], [202, { ok: true }]);
    assert.deepEqual((await call('GET', `/api/public/apps/${hidden.slug}/suggestions`)).body, { open: false });
    assert.deepEqual((await call('GET', '/api/public/apps/vs-nothing/suggestions')).body, { open: false }, 'the same answer as a private one');
    assert.deepEqual((await call('GET', `/api/public/apps/${invited.slug}/suggestions`)).body, { open: false },
      'and a project only its invited people build');
    assert.deepEqual(await counts(), before);

    // One address has five an hour, and a refused one counts: there is no
    // sending without end on refusals.
    const one = [];
    for (let i = 0; i < 6; i += 1) one.push((await suggest(app.slug, { text: 'short' }, undefined, '198.51.100.7')).status);
    assert.deepEqual(one, [400, 400, 400, 400, 400, 429]);
    assert.deepEqual(await counts(), before);

    // The platform's switch.
    await pool.query(`INSERT INTO platform_settings (key, value) VALUES ($1, 'off')`, [visitors.KEY_SWITCH]);
    assert.equal((await suggest(app.slug, { text: 'Something long enough.' })).status, 404);
    assert.deepEqual((await call('GET', `/api/public/apps/${app.slug}/suggestions`)).body, { open: false });
    await pool.query('DELETE FROM platform_settings WHERE key = $1', [visitors.KEY_SWITCH]);
    assert.deepEqual(await counts(), before);

    // A project takes only so many that wait for a member.
    const room = await visitors.roomFor(pool, app.id);
    assert.deepEqual(room, { waiting: 2, today: 2 });
    for (let i = room.waiting; i < visitors.MAX_WAITING; i += 1) {
      await pool.query(
        `WITH r AS (INSERT INTO requests (app_id, number, title, body) VALUES ($1, $2, 'Sample suggestion', 'x') RETURNING number)
         INSERT INTO bot_request_holds (app_id, issue_number, user_id) SELECT $1, number, NULL FROM r`,
        [app.id, 5000 + i]);
    }
    const full = await suggest(app.slug, { text: 'Something long enough.' });
    assert.deepEqual([full.status, full.body.code], [429, 'full']);
    await pool.query('DELETE FROM bot_request_holds WHERE app_id = $1 AND issue_number >= 5000', [app.id]);
    await pool.query('DELETE FROM requests WHERE app_id = $1 AND number >= 5000', [app.id]);
  });

  await t.test('a member says the bot may build it, once, and it is theirs to follow', async () => {
    const go = (who) => call('POST', `/api/apps/${app.slug}/issues/${number}/bot-go`, { who, body: {} });
    const page = async (who) => (await call('GET', `/api/apps/${app.slug}/github-issues/${number}`, { who })).body.issue;

    // Its page: a visitor's, and a member can start it.
    const adaSees = await page(ada);
    assert.equal(adaSees.fromVisitor, true);
    assert.equal(adaSees.created_by_username, null);
    assert.deepEqual(adaSees.botHold, { rootId: null, href: null, posted: true, visitor: true });
    const zedSees = await page(zed);
    assert.equal(zedSees.fromVisitor, true);
    assert.equal(zedSees.botHold, null, 'somebody who is not a member is offered nothing');

    // Until a member starts it, its words are handed to nobody else: not to
    // Homeroom bot reading another request, not to a build's agent, not to
    // the signed-out project page.
    const board = [{ number, title: 'x', body: 'y' }, { number: number + 500, title: 'Another', body: 'z' }];
    assert.deepEqual((await visitors.withoutWaiting(pool, app.id, board)).map((i) => i.number), [number + 500]);
    const overlap = require('../src/services/homeroom-bot-overlap');
    const github = { fetchPublicIssues: async () => ({ issues: board }) };
    const full = await pool.query('SELECT id, slug, repo_url FROM apps WHERE id = $1', [app.id]);
    assert.deepEqual((await overlap.candidatesFor(pool, { app: full.rows[0], issueNumber: 1, deps: { github } })).map((c) => c.number), [number + 500]);
    for (const file of ['src/routes/internal.js', 'src/services/public-project.js']) {
      assert.match(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), /visitor-suggestions'\)\.withoutWaiting\(pool, /, file);
    }

    // A plan posted "for everybody", or anybody's own go, lifts no visitor's
    // hold: only a member's start does, which records who the bot works for.
    const threads = require('../src/services/private-threads');
    assert.equal(await threads.liftPostedHold(pool, { appId: app.id, issueNumber: number, by: 'plan' }), 0);
    assert.equal(await threads.liftPostedHold(pool, { appId: app.id, issueNumber: number, by: 'go', userId: zed.id }), 0);
    // A member the bot is kept from starts nothing, and is told why.
    const locked = { ok: false, status: 403, code: 'bot_verify_required', error: 'Verify first.' };
    assert.deepEqual(
      await visitors.start(pool, { app, issueNumber: number, user: sam, deps: { verified: { refusalFor: async () => locked } } }),
      { lifted: 0, refused: locked });
    // A project the bot is paused on offers nothing, and nothing starts.
    const paused = { botSvc: { readSettings: async () => ({ mode: 'auto', pausedApps: [app.slug] }) } };
    assert.equal(await visitors.mayOffer(pool, app, sam, paused), false);
    assert.deepEqual(await visitors.start(pool, { app, issueNumber: number, user: sam, deps: paused }), { lifted: 0 });
    assert.equal((await visitors.waiting(pool, app.id)).has(number), true, 'still held');

    assert.equal((await go(zed)).body.lifted, 0, 'not a member: nothing lifted');
    assert.equal((await call('POST', `/api/apps/${app.slug}/issues/${number}/bot-go`, { body: {} })).status, 401);
    const first = await go(sam);
    assert.deepEqual(first.body, { ok: true, lifted: 1 });
    assert.equal((await go(ada)).body.lifted, 0, 'a second tap finds none');

    const { rows: [hold] } = await pool.query(
      'SELECT user_id, lifted_by, lifted_at IS NOT NULL AS lifted FROM bot_request_holds WHERE app_id = $1 AND issue_number = $2', [app.id, number]);
    assert.deepEqual(hold, { user_id: null, lifted_by: 'go', lifted: true });
    const { rows: [requester] } = await pool.query(
      'SELECT user_id, issue_title, asked_text FROM homeroom_bot_requesters WHERE app_id = $1 AND issue_number = $2', [app.id, number]);
    assert.deepEqual(requester, { user_id: sam.id, issue_title: 'Let me save a loaf as a favourite.', asked_text: WORDS });

    // Still a visitor's on its page, with nothing left to start.
    const after = await page(ada);
    assert.deepEqual([after.fromVisitor, after.botHold], [true, null]);
    assert.deepEqual([...(await visitors.among(pool, { appId: app.id, numbers: [number] })).values()], [{ held: false }]);
  });

  await t.test('the staging seed writes one waiting suggestion on the fake project, once', async () => {
    const { seedStagingVisitorSuggestion, STAGING_VISITOR_SUGGESTION: sample } = require('../src/db/migrate');
    const capture = await user('usernode-capture');
    const { rows: [demo] } = await pool.query(
      `INSERT INTO apps (name, slug, status, created_by, view_visibility, collab_visibility)
       VALUES ('Staging demo: recipe box', 'staging-demo-recipe-box', 'running', $1, 'public', 'public') RETURNING id`, [capture.id]);
    const seeded = async () => (await pool.query(
      `SELECT r.title, r.body, r.created_by, h.user_id AS hold_user, h.lifted_at
         FROM requests r LEFT JOIN bot_request_holds h ON h.app_id = r.app_id AND h.issue_number = r.number
        WHERE r.app_id = $1`, [demo.id])).rows;
    const envWas = process.env.USERNODE_ENV;
    try {
      delete process.env.USERNODE_ENV;
      await seedStagingVisitorSuggestion(pool);
      assert.deepEqual(await seeded(), [], 'nothing outside staging');
      process.env.USERNODE_ENV = 'staging';
      await seedStagingVisitorSuggestion(pool);
      await seedStagingVisitorSuggestion(pool);
    } finally {
      if (envWas === undefined) delete process.env.USERNODE_ENV; else process.env.USERNODE_ENV = envWas;
    }
    const rows = await seeded();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].title, rows[0].created_by, rows[0].hold_user, rows[0].lifted_at], [sample.title, null, null, null]);
    assert.match(rows[0].title, /^Staging demo: /, 'obviously fake');
    assert.equal(rows[0].body.indexOf(visitors.SOURCE_LINE), 0);
    assert.deepEqual([...(await visitors.among(pool, { appId: demo.id, numbers: [sample.number] })).values()], [{ held: true }]);
    assert.equal(await visitors.mayStart(pool, { id: demo.id }, capture), true, 'the fixture member can start it');
  });
});
