'use strict';

// A community with more than one app, against the full PostgreSQL schema
// (docs/plans/community-apps.md): what an added app shares and what stays its
// own, asking for one and making it, its public links, and what one app may
// read from another. Votes themselves are the governance machine's
// (workflow-governance-postgres.test.js); here a question is asked and its
// yes applied.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const schemaDb = require('./lib/schema-db');

process.env.EDGE_JWT_SECRET ||= 'only-for-tests-only-for-tests-only';
process.env.IFRAME_JWT_PRIVATE_KEY ||= crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
}).privateKey;

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a community with more than one app', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = `ut_community_apps_${crypto.randomBytes(6).toString('hex')}`;
  await schemaDb.create(admin, dbName);
  const url = new URL(DSN); url.pathname = `/${dbName}`;
  const pool = new Pool({ connectionString: String(url), max: 8 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  const communityApps = require('../src/services/community-apps');
  const communities = require('../src/services/communities');
  const appLinks = require('../src/services/app-links');
  const connections = require('../src/services/app-connections');
  const linkRules = require('../src/workflow/rules/app-links.ts');
  const connectionRules = require('../src/workflow/rules/app-connections.ts');

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const many = async (sql, params) => (await pool.query(sql, params)).rows;
  let seq = 0;
  const user = (name) => one('INSERT INTO users (username, password) VALUES ($1, \'x\') RETURNING id, username', [`${name}_${++seq}`]);
  // Nobody is told and no machine runs: a question is filed and stays open.
  const filed = [];
  const deps = {
    ws: { sendSystemMessage: async () => {}, pushIssueUpdate() {} },
    workflow: { fileProposal: async (id) => { filed.push(id); }, voteOnProposal: async (issue) => { filed.push(`yes:${issue.id}`); return { body: { vote: { applied: true } } }; } },
    notifications: { notifyIssueFiled() {} },
  };

  const maya = await user('maya');
  const theo = await user('theo');
  const lena = await user('lena');
  const home = await one(
    `INSERT INTO apps (name, slug, created_by, status, collab_visibility, view_visibility, governance_rules, approver_policy, approvals_required)
     VALUES ('Runs', 'runs-000001', $1, 'running', 'private', 'private', $2, 'anyone', 2) RETURNING *`,
    [maya.id, JSON.stringify({ preset: 'organizers' })]);
  const join = (id) => pool.query("INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member')", [home.id, id]);
  await join(maya.id);
  await join(theo.id);
  const homeRow = () => one('SELECT * FROM apps WHERE id = $1', [home.id]);
  const membersOf = async () => (await many(
    'SELECT m.user_id FROM community_members m JOIN apps a ON a.community_id = m.community_id WHERE a.id = $1 ORDER BY 1', [home.id])).map((r) => r.user_id);

  let news;
  await t.test('a member asks, the yes makes one app, and only one', async () => {
    const asked = await communityApps.ask(pool, {}, { app: await homeRow(), user: theo, deps,
      body: { name: '  Club News ', purpose: 'A weekly letter with the runs in it.', starter: 'newsletter', link: 'code' } });
    assert.equal(asked.ok, true);
    assert.equal(asked.decided, false, 'there are two of them, so it waits for a vote');
    assert.match(asked.href, /^#app\/runs-000001\/dev\/governance\/\d+$/);
    const issue = await one('SELECT * FROM issues WHERE id = $1', [asked.issueId]);
    assert.equal(issue.kind, 'community_app');
    assert.equal(issue.title, 'Add Club News to Runs');
    assert.deepEqual(issue.payload, { name: 'Club News', purpose: 'A weekly letter with the runs in it.', link: 'code', starter: 'newsletter', icon: null, template: null });

    const [a, b] = await Promise.all([communityApps.make(pool, {}, asked.issueId), communityApps.make(pool, {}, asked.issueId)]);
    assert.equal(a.id, b.id, 'two runs of the work make one app');
    news = a;
    assert.equal((await many('SELECT 1 FROM apps WHERE home_app_id = $1', [home.id])).length, 1);
    assert.match(news.slug, /^club-news-[0-9a-f]{6}$/);
    assert.equal(news.status, 'creating');
    assert.equal(news.created_by, maya.id, 'the community\'s founder, not whoever asked');
    assert.equal(news.community_id, (await homeRow()).community_id);
    assert.equal(news.view_visibility, 'private');
    assert.deepEqual(news.governance_rules, { preset: 'organizers' }, 'it starts with the community\'s rule');
    assert.equal(news.approvals_required, 2);
    const brief = await one('SELECT brief, user_id FROM homeroom_bot_first_versions WHERE app_id = $1', [news.id]);
    assert.equal(brief.user_id, theo.id, 'the bot answers whoever asked');
    assert.match(brief.brief, /^A weekly letter with the runs in it\./);
    assert.match(brief.brief, /whose other apps on Homeroom are: Runs\b/);
    assert.match(brief.brief, /never sees an email address/);
    const link = await one('SELECT kind, code, issue_id FROM app_public_links WHERE app_id = $1', [news.id]);
    assert.equal(link.kind, 'code');
    assert.equal(link.issue_id, asked.issueId, 'one vote turned its link on too');
    await pool.query("UPDATE issues SET status = 'closed' WHERE id = $1", [asked.issueId]);
  });

  await t.test('people come and go for the whole community', async () => {
    assert.deepEqual((await many('SELECT user_id FROM app_collaborators WHERE app_id = $1 ORDER BY 1', [news.id])).map((r) => r.user_id),
      (await many('SELECT user_id FROM app_collaborators WHERE app_id = $1 ORDER BY 1', [home.id])).map((r) => r.user_id));
    await join(lena.id);
    assert.ok(await one("SELECT 1 FROM app_collaborators WHERE app_id = $1 AND user_id = $2 AND status = 'member'", [news.id, lena.id]));
    assert.deepEqual(await membersOf(), [maya.id, theo.id, lena.id]);
    await pool.query('DELETE FROM app_collaborators WHERE app_id = $1 AND user_id = $2', [news.id, lena.id]);
    assert.ok((await membersOf()).includes(lena.id), 'a row that goes from an added app is not somebody leaving');
    await pool.query('INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, \'member\')', [news.id, lena.id]);
    // Leaving from the added app's page leaves the community, with all of it.
    const left = await communities.leave(pool, news, lena.id);
    assert.equal(left.ok, true);
    assert.deepEqual(await membersOf(), [maya.id, theo.id]);
    assert.equal((await many('SELECT 1 FROM app_collaborators WHERE user_id = $1', [lena.id])).length, 0);
  });

  await t.test('who it is open to is the first app\'s to say', async () => {
    await pool.query("UPDATE apps SET view_visibility = 'public' WHERE id = $1", [news.id]);
    assert.equal((await one('SELECT view_visibility FROM apps WHERE id = $1', [news.id])).view_visibility, 'private');
    await pool.query("UPDATE apps SET view_visibility = 'public', collab_visibility = 'public' WHERE id = $1", [home.id]);
    assert.equal((await one('SELECT view_visibility FROM apps WHERE id = $1', [news.id])).view_visibility, 'public');
    await pool.query("UPDATE apps SET view_visibility = 'private', collab_visibility = 'private' WHERE id = $1", [home.id]);
    assert.equal((await one('SELECT collab_visibility FROM apps WHERE id = $1', [news.id])).collab_visibility, 'private');
    await assert.rejects(pool.query('UPDATE apps SET home_app_id = NULL WHERE id = $1', [news.id]), /joins a community when it is made/);
    await assert.rejects(pool.query("INSERT INTO apps (name, slug, created_by, home_app_id) VALUES ('x', 'x-1', $1, $2)", [maya.id, news.id]), /cannot be the first app/);
    await assert.rejects(pool.query('DELETE FROM apps WHERE id = $1', [home.id]), /violates foreign key/);
  });

  await t.test('the shelf lists them and counts the places', async () => {
    const shelf = await communityApps.shelf(pool, { app: news, user: theo });
    assert.equal(shelf.home, home.slug);
    assert.deepEqual(shelf.apps.map((a) => [a.name, a.home, a.opens]), [['Runs', true, 'members'], ['Club News', false, 'link']]);
    assert.equal(shelf.apps[1].added_by, theo.username);
    assert.deepEqual(shelf.slots, { used: 2, max: 8 });
    assert.equal(shelf.canAdd, true);
    assert.equal((await communityApps.shelf(pool, { app: news, user: lena })).canAdd, false, 'not a member');
    // The one she did not make takes none of the founder's own places.
    const { rows: [n] } = await pool.query(`SELECT COUNT(*)::int AS n FROM apps WHERE created_by = $1 AND home_app_id IS NULL`, [maya.id]);
    assert.equal(n.n, 1);
  });

  await t.test('what it refuses', async () => {
    const ask = (body, who = theo) => homeRow().then((app) => communityApps.ask(pool, {}, { app, user: who, deps, body }));
    assert.equal((await ask({ name: 'X', purpose: 'Something to do together' }, lena)).code, 'join_required');
    assert.equal((await ask({ name: '!!', purpose: 'Something to do together' })).code, 'missing_name');
    assert.equal((await ask({ name: 'Bakes', purpose: 'short' })).code, 'missing_purpose');
    assert.equal((await ask({ name: 'Bakes', purpose: 'Who bakes what, when', link: 'everybody' })).code, 'bad_link');
    assert.equal((await ask({ template: { slug: 'nothing-here' } })).code, 'template_gone');
    process.env.COMMUNITY_APPS_MAX = '3';
    try {
      assert.equal((await ask({ name: 'Bakes', purpose: 'Who bakes what, when' })).ok, true);
      assert.equal((await ask({ name: 'Carpool', purpose: 'Who drives whom on Sunday' })).code, 'community_full', 'one being voted on holds a place');
    } finally { delete process.env.COMMUNITY_APPS_MAX; }
  });

  await t.test('active in one of its apps is active in all of them', async () => {
    const { getActiveUserStats, listActiveUserIds } = require('../src/services/active-users');
    // Joined long ago: a new app must not count everybody as a new arrival.
    await pool.query("UPDATE app_collaborators SET accepted_at = NOW() - INTERVAL '60 days' WHERE app_id = $1", [home.id]);
    const crowd = [];
    for (let i = 0; i < 6; i += 1) crowd.push((await user('crowd')).id);
    await pool.query("INSERT INTO app_collaborators (app_id, user_id, status, accepted_at) SELECT $1, UNNEST($2::int[]), 'member', NOW() - INTERVAL '60 days'", [home.id, crowd]);
    const bakes = await one(`INSERT INTO apps (name, slug, created_by, status, home_app_id) VALUES ('Bakes', 'bakes-000001', $1, 'running', $2) RETURNING id`, [maya.id, home.id]);
    const joined = await one('SELECT accepted_at FROM app_collaborators WHERE app_id = $1 AND user_id = $2', [bakes.id, crowd[0]]);
    assert.ok(Date.now() - new Date(joined.accepted_at) > 59 * 86_400_000, 'they keep the day they joined the community');
    for (const id of crowd.slice(0, 5)) {
      await pool.query('INSERT INTO app_activity (app_id, user_id, seconds_spent, date) VALUES ($1, $2, 90, CURRENT_DATE)', [home.id, id]);
    }
    for (const id of [home.id, bakes.id]) {
      assert.deepEqual((await listActiveUserIds(pool, id)).sort((a, b) => a - b), crowd.slice(0, 5), 'the same people, whichever app is asked about');
      assert.deepEqual(await getActiveUserStats(pool, id), { active: 5, majority: 3 });
    }
    await pool.query('DELETE FROM apps WHERE id = $1', [bakes.id]);
    assert.equal((await many('SELECT 1 FROM community_members m JOIN apps a ON a.community_id = m.community_id WHERE a.id = $1', [home.id])).length, 8,
      'an added app that goes takes nobody with it');
    await pool.query('DELETE FROM app_collaborators WHERE app_id = $1 AND user_id = ANY($2)', [home.id, crowd]);
  });

  await t.test('All in the Workshop: what is open on its other apps', async () => {
    const change = (app, status, title, more = {}) => {
      const row = { app_id: app.id, user_id: theo.id, branch_name: `b-${++seq}`, status, pr_title: title, shared_at: new Date(), ...more };
      return one(`INSERT INTO chat_sessions (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row));
    };
    const vote = await change(news, 'promoted', 'A photo at the top', { pr_number: 4 });
    await change(news, 'active', 'Being made');
    await change(news, 'active', 'Nobody was shown this', { shared_at: null });
    await change(news, 'merged', 'Live already');
    await change(home, 'promoted', 'The first app\'s own');
    const { apps } = await communityApps.openWork(pool, { home });
    assert.deepEqual(Object.keys(apps), [news.slug], 'the first app\'s own list has its own work');
    assert.equal(apps[news.slug].total, 2);
    assert.deepEqual(apps[news.slug].rows.map((r) => [r.kind, r.stage, r.title, r.by]), [
      ['change', 'vote', 'A photo at the top', theo.username], ['change', 'making', 'Being made', theo.username]]);
    assert.equal(apps[news.slug].rows[0].id, vote.id);
    for (let i = 0; i < 10; i += 1) await change(news, 'active', `More ${i}`);
    const more = (await communityApps.openWork(pool, { home })).apps[news.slug];
    assert.equal(more.rows.length, 8, 'the first few of each, and how many there are');
    assert.equal(more.total, 12);
    assert.equal(more.rows[0].stage, 'vote', 'what waits on people first');
  });

  await t.test('a request about people on an added app is answered by the first one', async () => {
    const poolPath = require.resolve('../src/db/pool');
    const prior = require.cache[poolPath];
    require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { getPool: () => pool } };
    try {
      const people = require('../src/routes/community-apps').peopleOfFirstApp({});
      const to = async (url) => { const req = { url }; await people(req, {}, (err) => { if (err) throw err; }); return req.url; };
      for (const what of ['collaborators', 'invites/3', 'invite-links?x=1', 'membership', 'visibility-pr']) {
        assert.equal(await to(`/api/apps/${news.slug}/${what}`), `/api/apps/${home.slug}/${what}`);
      }
      // Its own rule, its own page and the first app itself stay where they are.
      for (const url of [`/api/apps/${news.slug}/governance`, `/api/apps/${news.slug}`, `/api/apps/${home.slug}/membership`, '/api/apps/nobody-000009/membership']) {
        assert.equal(await to(url), url);
      }
    } finally {
      if (prior) require.cache[poolPath] = prior; else delete require.cache[poolPath];
      delete require.cache[require.resolve('../src/routes/community-apps')];
    }
  });

  await t.test('its rows in a list say whose community they are', async () => {
    const rows = await communityApps.attachShelves(pool, [{ id: home.id, home_app_id: null }, { id: news.id, home_app_id: home.id }]);
    assert.deepEqual(rows[0].added_apps.map((a) => a.slug), [news.slug]);
    assert.deepEqual([rows[1].home_slug, rows[1].home_name, rows[1].added_apps], [home.slug, 'Runs', undefined]);
  });

  await t.test('a name of its own: asked, voted in, shown for the community and never for its apps', async () => {
    const communityName = require('../src/services/community-name');
    const nameRules = require('../src/workflow/rules/community-name.ts');
    const invites = require('../src/services/community-invites');
    const homePins = require('../src/services/home-pins');
    const { NOTICE_PLACE_SQL } = require('../src/services/notifications');
    const ask = async (name, who = theo) => communityName.ask(pool, { home: await homeRow(), user: who, name, deps });
    const calls = async (id) => (await one('SELECT community_name($1) AS name', [id])).name;
    // With none, everything says what it always did.
    assert.deepEqual([await calls(home.id), await calls(news.id)], ['Runs', 'Runs']);
    let shelf = await communityApps.shelf(pool, { app: news, user: theo });
    assert.deepEqual([shelf.name, shelf.ownName, shelf.naming, shelf.canName], ['Runs', null, null, true]);

    assert.equal((await ask('Riverside Run Club', lena)).code, 'join_required');
    assert.equal((await ask('ab')).code, 'bad_name');
    assert.equal((await ask('x'.repeat(65))).code, 'bad_name');
    assert.equal((await ask('Runs')).code, 'same_name');
    assert.equal((await ask('')).code, 'same_name', 'it has none of its own to drop');

    const asked = await ask('  Riverside   Run Club ');
    assert.equal(asked.ok, true);
    assert.equal(asked.decided, false, 'the community votes on it');
    const issue = await one('SELECT * FROM issues WHERE id = $1', [asked.issueId]);
    assert.deepEqual([issue.kind, issue.app_id, issue.title, issue.payload],
      ['community_name', home.id, 'Call the community Riverside Run Club', { name: 'Riverside Run Club', oldName: 'Runs' }]);
    const again = await ask('Something Else');
    assert.deepEqual([again.code, again.href], ['already_asked', asked.href], 'one at a time');
    shelf = await communityApps.shelf(pool, { app: news, user: theo });
    assert.deepEqual([shelf.name, shelf.naming.name, shelf.naming.href], ['Runs', 'Riverside Run Club', asked.href]);
    assert.equal((await communityApps.shelf(pool, { app: news, user: lena })).naming, null, 'not somebody visiting');

    assert.equal(nameRules.nameRefusal(issue.payload), null);
    assert.equal(nameRules.nameRefusal({ name: ' ' }), 'missing_community_name');
    await nameRules.setCommunityName(pool, home.id, issue.payload.name);
    await pool.query("UPDATE issues SET status = 'closed' WHERE id = $1", [asked.issueId]);

    // The community, from any of its apps; the apps are called what they were.
    assert.deepEqual([await calls(home.id), await calls(news.id)], ['Riverside Run Club', 'Riverside Run Club']);
    shelf = await communityApps.shelf(pool, { app: news, user: theo });
    assert.deepEqual([shelf.name, shelf.ownName, shelf.naming], ['Riverside Run Club', 'Riverside Run Club', null]);
    assert.deepEqual(shelf.apps.map((a) => a.name), ['Runs', 'Club News']);
    const rows = await communityApps.attachShelves(pool, [{ id: home.id, name: 'Runs', home_app_id: null }, { id: news.id, name: 'Club News', home_app_id: home.id }]);
    assert.deepEqual(rows.map((r) => [r.name, r.community_name, r.home_name]), [['Runs', 'Riverside Run Club', undefined], ['Club News', undefined, 'Riverside Run Club']]);
    await pool.query("UPDATE apps SET view_visibility = 'public', collab_visibility = 'public' WHERE id = $1", [home.id]);
    assert.deepEqual((await communities.appNeedsJoin(pool, news.slug, lena)).app, { slug: news.slug, name: 'Riverside Run Club' });
    const listed = await require('../src/services/public-app-directory').listPublicApps(pool);
    assert.deepEqual(listed.map((a) => [a.name, a.community_name]), [['Runs', 'Riverside Run Club']]);
    await pool.query("UPDATE apps SET view_visibility = 'private', collab_visibility = 'private' WHERE id = $1", [home.id]);
    const { link } = await invites.createInvite(pool, { app: await homeRow(), user: theo });
    assert.equal((await invites.preview(pool, link.token)).project.name, 'Riverside Run Club');
    await homePins.pin(pool, { id: theo.id }, home.slug);
    await require('../src/services/community-pins').pin(pool, { id: theo.id }, home.slug);
    assert.deepEqual((await homePins.list(pool, theo.id)).map((x) => x.name), ['Riverside Run Club']);
    assert.deepEqual((await require('../src/services/community-pins').list(pool, theo.id)).map((x) => x.name), ['Riverside Run Club']);
    const said = async (kind) => (await one(`SELECT ${NOTICE_PLACE_SQL} AS name FROM (SELECT $2::text AS kind) n, apps a WHERE a.id = $1`, [news.id, kind])).name;
    assert.deepEqual([await said('member_joined'), await said('collab_invite'), await said('build_live')],
      ['Riverside Run Club', 'Riverside Run Club', 'Club News']);

    // Back to its first app's: a vote too.
    assert.equal((await ask('Riverside Run Club')).code, 'same_name');
    const back = await ask('');
    const dropped = await one('SELECT title, payload FROM issues WHERE id = $1', [back.issueId]);
    assert.deepEqual([dropped.title, dropped.payload], ['Call the community Runs, after its first app', { name: null, oldName: 'Riverside Run Club' }]);
    assert.equal(nameRules.nameRefusal(dropped.payload), null);
    await nameRules.setCommunityName(pool, home.id, dropped.payload.name);
    await pool.query("UPDATE issues SET status = 'closed' WHERE id = $1", [back.issueId]);
    assert.deepEqual([await calls(home.id), (await communityApps.shelf(pool, { app: news, user: theo })).ownName], ['Runs', null]);
  });

  await t.test('somebody alone in it has nobody to wait for', async () => {
    const solo = await one(`INSERT INTO apps (name, slug, created_by, status, collab_visibility, view_visibility)
      VALUES ('Shelf', 'shelf-000001', $1, 'running', 'private', 'private') RETURNING *`, [lena.id]);
    await pool.query("INSERT INTO app_collaborators (app_id, user_id, status) VALUES ($1, $2, 'member')", [solo.id, lena.id]);
    const app = await one('SELECT * FROM apps WHERE id = $1', [solo.id]);
    assert.equal((await communityApps.shelf(pool, { app, user: lena })).canName, false);
    assert.equal((await require('../src/services/community-name').ask(pool, { home: app, user: lena, name: 'My Things', deps })).code, 'one_app');
    const asked = await communityApps.ask(pool, {}, { app, user: lena, deps, body: { name: 'Site', purpose: 'A page about my shelf.', starter: 'website' } });
    assert.equal(asked.decided, true);
    assert.ok(filed.includes(`yes:${asked.issueId}`), 'asking is their yes');
  });

  await t.test('a public link: asked once, one address, off at once, replaced with a new code', async () => {
    const app = await homeRow();
    assert.equal((await appLinks.linksFor(pool, { app, user: theo })).lists, null, 'its own server decides what a visitor sees');
    // The same app as one on the new framework.
    await pool.query("INSERT INTO frontend_lists (app_id, sha256, files) VALUES ($1, $2, '{}')", [app.id, 'b'.repeat(64)]);
    const release = async (seq, tables) => {
      const declarations = require('../src/framework2/declarations').normalizeDeclarations({ tables });
      await pool.query(`INSERT INTO releases (app_id, seq, commit_sha, frontend_hash, declarations, declarations_hash, api_version, oldest_api_version, spa)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, 1, 1, false)`, [app.id, seq, 'a'.repeat(40), 'b'.repeat(64), JSON.stringify(declarations), 'c'.repeat(64)]);
      await pool.query('UPDATE apps SET current_release = $2 WHERE id = $1', [app.id, seq]);
      return (await appLinks.linksFor(pool, { app, user: theo })).lists;
    };
    const table = (more) => ({ preset: 'members', ...more, columns: { title: { type: 'text' } } });
    assert.deepEqual(await release(1, { notes: table({ private: true }) }), { open: [], closed: ['Notes'] });
    assert.deepEqual(await release(2, { notes: table({ private: true }), race_results: table(), diaries: table({ preset: 'private' }) }),
      { open: ['Race results'], closed: ['Notes', 'Diaries'] });
    const asked = await appLinks.ask(pool, { app, user: theo, kind: 'code', deps });
    assert.equal(asked.ok, true);
    const { description } = await one('SELECT description FROM issues WHERE id = $1', [asked.issueId]);
    assert.match(description, /They would see everything in these lists, but not who added it: Race results\. These stay with its members: Notes, Diaries\.$/, 'the vote says it');
    await pool.query('UPDATE apps SET current_release = NULL WHERE id = $1', [app.id]);
    // The project a staging copy shows it on, seeded twice as a restart would.
    await one("INSERT INTO users (username, password) VALUES ('usernode-capture', 'x') RETURNING id");
    const env = process.env.USERNODE_ENV;
    process.env.USERNODE_ENV = 'staging';
    try {
      for (let i = 0; i < 2; i += 1) await require('../src/db/migrate').seedStagingOpenListsProject(pool);
    } finally {
      if (env === undefined) delete process.env.USERNODE_ENV; else process.env.USERNODE_ENV = env;
    }
    const club = await one("SELECT * FROM apps WHERE slug = 'staging-demo-climbing-club'");
    const offered = await appLinks.linksFor(pool, { app: club, user: { id: club.created_by } });
    assert.deepEqual([offered.needed, offered.canAsk, offered.lists], [true, true, { open: ['Climbing events'], closed: ['Guest list'] }]);
    assert.equal((await appLinks.ask(pool, { app, user: theo, kind: 'code', deps })).code, 'already_asked');
    assert.equal(await linkRules.linkRefusal(pool, app.id, { linkKind: 'code' }), null);
    await linkRules.turnLinkOn(pool, { appId: app.id, kind: 'code', issueId: asked.issueId, createdBy: theo.id });
    await linkRules.turnLinkOn(pool, { appId: app.id, kind: 'code', issueId: asked.issueId, createdBy: theo.id });
    await pool.query("UPDATE issues SET status = 'closed' WHERE id = $1", [asked.issueId]).catch(() => {});
    const seen = await appLinks.linksFor(pool, { app, user: theo, origin: 'https://hr.test' });
    assert.equal(seen.links.length, 1);
    assert.equal(seen.links[0].askedBy, theo.username);
    const code = seen.links[0].url.match(/^https:\/\/hr\.test\/s\/([\w-]{22})$/)[1];
    const found = await appLinks.byCode(pool, code);
    assert.equal(found.id, app.id);

    // A member goes in as themselves, anybody else with the gate's pass.
    assert.match(await appLinks.open(pool, { app: found, user: theo }), /^https:\/\/[^/]+\/$/);
    const out = new URL(await appLinks.open(pool, { app: found, user: lena }));
    assert.equal(out.pathname, '/__usernode_access');
    const pass = require('../src/services/platform-jwt').verifyEdgeLink(out.searchParams.get('link'));
    assert.deepEqual([pass.appId, pass.linkId, !!pass.look], [app.id, found.link_id, false]);

    assert.equal((await appLinks.turnOff(pool, { app, user: lena, kind: 'code' })).status, 403);
    assert.equal((await appLinks.replace(pool, { app, user: maya })).ok, true);
    assert.equal(await appLinks.byCode(pool, code), null, 'the one shared before is dead');
    const next = await appLinks.linksFor(pool, { app, user: theo, origin: 'https://hr.test' });
    assert.notEqual(next.links[0].url, seen.links[0].url);
    assert.equal((await appLinks.turnOff(pool, { app, user: maya, kind: 'code' })).turnedOff, 1);
    assert.equal((await appLinks.linksFor(pool, { app, user: theo })).links.length, 0);
    const vis = await require('../src/services/app-access').getHostVisibility(pool, app.slug);
    assert.deepEqual(vis.links, {});
  });

  await t.test('a connection: only what is offered, only inside, only while it is on', async () => {
    const manifest = (extra) => JSON.stringify({ description: null, secrets: [], ...extra });
    await pool.query('UPDATE apps SET manifest_snapshot = $2 WHERE id = $1', [home.id, manifest({ offers: [{ key: 'upcoming', name: 'Upcoming runs', path: '/api/offers/upcoming' }] })]);
    await pool.query("UPDATE apps SET manifest_snapshot = $2, status = 'running' WHERE id = $1", [news.id, manifest({ reads: [{ offer: 'upcoming', why: 'To list them in each issue' }] })]);
    const homeApp = await homeRow();
    const seen = await connections.forCommunity(pool, { home: homeApp, user: theo });
    assert.equal(seen.connections.length, 1);
    assert.deepEqual([seen.connections[0].status, seen.connections[0].why], ['off', 'To list them in each issue']);
    const pick = { providerSlug: home.slug, readerSlug: news.slug, offer: 'upcoming' };
    assert.equal((await connections.ask(pool, { home: homeApp, user: theo, deps, ...pick, offer: 'members' })).code, 'no_such_offer');
    const calls = [];
    const world = {
      sleep: { access: async () => ({ ready: true }) },
      runtime: { productionTarget: async () => ({ origin: 'http://runs.internal', headers: {} }) },
      fetchImpl: async (to, init) => { calls.push([to, init]); return new Response(JSON.stringify([{ day: 'Saturday' }]), { status: 200 }); },
    };
    const read = () => connections.read(pool, {}, { readerId: news.id, providerSlug: home.slug, offer: 'upcoming', query: 'days=7' }, world);
    assert.equal((await read()).body.code, 'not_connected');
    const asked = await connections.ask(pool, { home: homeApp, user: theo, deps, ...pick });
    assert.equal(asked.ok, true);
    assert.equal((await one('SELECT app_id FROM issues WHERE id = $1', [asked.issueId])).app_id, home.id, 'asked of the app being read');
    await connectionRules.allowConnection(pool, home.id, { readerAppId: news.id, offer: 'upcoming' }, asked.issueId);
    const got = await read();
    assert.deepEqual([got.status, got.body.data], [200, [{ day: 'Saturday' }]]);
    assert.equal(calls[0][0], 'http://runs.internal/api/offers/upcoming?days=7');
    const claims = require('jsonwebtoken').decode(calls[0][1].headers['x-usernode-platform-token']);
    assert.deepEqual([claims.pur, claims.offer, claims.reader.slug, claims.id], ['app-read', 'upcoming', news.slug, undefined]);
    assert.equal((await connections.offersFor(pool, news.id))[0].offers[0].allowed, true);

    world.fetchImpl = async () => new Response('x'.repeat(connections.ANSWER_MAX_BYTES + 1), { status: 200 });
    assert.equal((await read()).body.code, 'offer_too_large');
    world.fetchImpl = async () => new Response('<html>', { status: 200 });
    assert.equal((await read()).body.code, 'offer_not_json');
    // The offer goes from the file, and with it the reading.
    await pool.query('UPDATE apps SET manifest_snapshot = $2 WHERE id = $1', [home.id, manifest({})]);
    assert.equal((await read()).body.code, 'offer_gone');
    assert.equal((await connections.turnOff(pool, { home: homeApp, user: maya, ...pick })).turnedOff, 1);
    assert.equal((await read()).body.code, 'not_connected');
    assert.equal(await connectionRules.connectionRefusal(pool, home.id, { readerAppId: 999999, offer: 'upcoming' }), 'reader_gone');
  });
});
