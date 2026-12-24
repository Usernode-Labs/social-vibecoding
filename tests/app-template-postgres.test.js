// Templates (docs/plans/versions.md, "Templates") against a real PostgreSQL:
// the two columns the migration adds, the deploy's reconcile on an original
// and on a version, and what the payloads say of a template: on the public
// directory and the project page (src/services/public-app-directory.js,
// public-project.js) and on the app and community reads
// (src/services/version-links.js). The pure half is tests/app-template.test.js.
//
// Run with: node --test tests/app-template-postgres.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const appManifest = require('../src/services/app-manifest');
const appTemplate = require('../src/services/app-template');
const versionLinks = require('../src/services/version-links');
const { listPublicApps } = require('../src/services/public-app-directory');
const { loadProjectOverview } = require('../src/services/public-project');

const DSN = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

const BLOCK = appTemplate.normalize({
  enabled: true,
  options: [{ id: 'look', label: 'Look', pick: 'one', choices: [{ id: 'porch', label: 'Porch' }, { id: 'fieldday', label: 'Field day' }] }],
  asks: { getIn: true, approval: true },
});

test('a template\'s block, its versions and their plays, as the payloads say them (PostgreSQL)',
  { timeout: 180000 }, async (t) => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2_000 });
    try { await admin.query('SELECT 1'); } catch (error) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw error;
      t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
      return;
    }
    const name = `app_template_${crypto.randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN);
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: String(url), max: 4 });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    });
    await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);

    // The migration: two nullable JSONB columns, beside the starter column
    // (`template`, a string) they are not.
    const { rows: columns } = await pool.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'apps' AND column_name IN ('template', 'template_block', 'template_setup')
        ORDER BY column_name`);
    assert.deepEqual(columns, [
      { column_name: 'template', data_type: 'character varying', is_nullable: 'YES' },
      { column_name: 'template_block', data_type: 'jsonb', is_nullable: 'YES' },
      { column_name: 'template_setup', data_type: 'jsonb', is_nullable: 'YES' },
    ]);

    const makeUser = async (username, synthetic = false) => (await pool.query(
      `INSERT INTO users (username, password, is_synthetic) VALUES ($1, 'unused', $2) RETURNING id`,
      [username, synthetic]
    )).rows[0].id;
    const ana = await makeUser('template_ana');
    const ben = await makeUser('template_ben');
    const bot = await makeUser('template_bot', true);
    const makeApp = async (slug, { view = 'public', upstream = null } = {}) => (await pool.query(
      `INSERT INTO apps (slug, name, created_by, view_visibility, collab_visibility, status, upstream)
       VALUES ($1, $1, $2, $3, $3, 'running', $4::jsonb) RETURNING id`,
      [slug, ana, view, upstream ? JSON.stringify(upstream) : null]
    )).rows[0].id;
    const organizer = await makeApp('template-organizer');
    const plain = await makeApp('template-plain');
    const link = (appId, slug, following = true) => ({ appId, slug, following });
    const maple = await makeApp('template-maple', { view: 'private', upstream: link(organizer, 'template-organizer') });
    const fieldDay = await makeApp('template-field-day', { upstream: link(organizer, 'template-organizer', false) });
    const plainVersion = await makeApp('template-plain-version', { upstream: link(plain, 'template-plain') });

    const blockOf = async (id) => (await pool.query('SELECT template_block FROM apps WHERE id = $1', [id])).rows[0].template_block;

    // The deploy's reconcile: the block lands on an original, changes only
    // when it differs, and is cleared when the file stops saying so.
    assert.equal(await appManifest.reconcileAppTemplate(pool, { id: organizer, slug: 'template-organizer' }, { template: BLOCK }), true);
    assert.deepEqual(await blockOf(organizer), BLOCK);
    assert.equal(await appManifest.reconcileAppTemplate(pool, { id: organizer }, { template: BLOCK }), false, 'unchanged: nothing written');
    assert.equal(await appManifest.reconcileAppTemplate(pool, { id: plain }, { template: null }), false, 'never one: nothing written');
    // A version is never itself a template, whatever its dapp.json says.
    assert.equal(await appManifest.reconcileAppTemplate(pool, { id: maple }, { template: BLOCK }), false);
    assert.equal(await blockOf(maple), null);
    await pool.query('UPDATE apps SET template_block = $2::jsonb WHERE id = $1', [fieldDay, JSON.stringify(BLOCK)]);
    assert.equal(await appManifest.reconcileAppTemplate(pool, { id: fieldDay }, { template: BLOCK }), true, 'one that slipped in is cleared');
    assert.equal(await blockOf(fieldDay), null);

    // Plays, counted as the directory counts them: one per person per day,
    // none from an account that is not a person, plus visitors.
    const spend = (appId, userId, daysAgo) => pool.query(
      `INSERT INTO app_activity (app_id, user_id, seconds_spent, date) VALUES ($1, $2, 90, CURRENT_DATE - $3::int)`,
      [appId, userId, daysAgo]
    );
    await spend(organizer, ana, 0);                    // the template's own: 1
    await spend(maple, ana, 0);                        // a private version: 3
    await spend(maple, ben, 0);
    await spend(maple, ben, 1);
    await spend(maple, bot, 0);
    await spend(fieldDay, ben, 2);                     // a public version: 1 + 4 visitors
    await pool.query(
      `INSERT INTO app_visitor_plays (app_id, day, plays) VALUES ($1, CURRENT_DATE, 4), ($2, CURRENT_DATE, 2)`,
      [fieldDay, organizer]);
    await spend(plain, ana, 0);                        // an ordinary app: 1
    await spend(plainVersion, ben, 0);                 // and its version: 1

    const apps = await listPublicApps(pool, { includeWallets: false });
    const card = (slug) => apps.find((a) => a.slug === slug);
    assert.equal(card('template-maple'), undefined, 'a private version is not listed, though it is counted');
    const t1 = card('template-organizer');
    assert.equal(t1.template, true);
    assert.equal(t1.communities, 2, 'every version made from it, public or not');
    assert.equal(t1.plays, 3, 'its own plays are as they were');
    assert.equal(t1.template_plays, 3 + 3 + 5, 'its own, plus every version\'s');
    assert.equal('template_block' in t1, false, 'the list never carries the block');
    // An ordinary original: not a template, its versions counted, and no
    // version's plays added.
    const p1 = card('template-plain');
    assert.deepEqual([p1.template, p1.communities, p1.plays, p1.template_plays], [false, 1, 1, 1]);
    // A version: never a template, with none of its own.
    const v1 = card('template-field-day');
    assert.deepEqual([v1.template, v1.communities, v1.plays, v1.template_plays], [false, 0, 5, 5]);

    // The project page's read: the same three, and the block.
    const [one] = await listPublicApps(pool, { includeWallets: false, slug: 'template-organizer', templateBlock: true });
    assert.deepEqual([one.template, one.communities, one.template_plays], [true, 2, 11]);
    assert.deepEqual(one.template_block, BLOCK);
    const overview = await loadProjectOverview(pool, 'template-organizer', { gh: { isEnabled: () => false } });
    assert.deepEqual(overview.template_block, BLOCK);
    assert.deepEqual([overview.app.template, overview.app.communities, overview.app.template_plays], [true, 2, 11]);
    assert.deepEqual(overview.app.template_block, BLOCK);
    const plainOverview = await loadProjectOverview(pool, 'template-plain', { gh: { isEnabled: () => false } });
    assert.equal(plainOverview.template_block, null);
    assert.equal(plainOverview.app.template, false);

    // The app and community reads.
    assert.deepEqual(await versionLinks.communityFields(pool, { id: organizer }), {
      made_from: null, versions: { count: 2, following: 1 }, template: BLOCK, template_communities: 2,
    });
    const asApp = await versionLinks.appFields(pool, { id: organizer }, null);
    assert.deepEqual([asApp.template, asApp.template_communities], [BLOCK, 2]);
    const asVersion = await versionLinks.communityFields(pool, { id: maple });
    assert.deepEqual([asVersion.template, asVersion.template_communities, asVersion.made_from.slug],
      [null, 0, 'template-organizer']);

    // What a version made from it keeps of its maker's choices.
    const setup = appTemplate.parseSetup(BLOCK, { picks: { look: 'fieldday' }, getIn: 'ask', approval: 'group' }).setup;
    await pool.query(
      'UPDATE apps SET template_setup = $2::jsonb, governance_rules = $3::jsonb WHERE id = $1',
      [maple, JSON.stringify(setup), JSON.stringify(appTemplate.storedGovernanceFor(BLOCK, setup.approval))]);
    const { rows: [kept] } = await pool.query('SELECT template_setup, governance_rules FROM apps WHERE id = $1', [maple]);
    assert.deepEqual(appTemplate.readSetup(kept), setup);
    assert.equal(kept.governance_rules.preset, 'group_vote');

    // It stops being a template: the tag and the block go; the count stays.
    assert.equal(await appManifest.reconcileAppTemplate(pool, { id: organizer }, { template: null }), true);
    const [after] = await listPublicApps(pool, { includeWallets: false, slug: 'template-organizer', templateBlock: true });
    assert.deepEqual([after.template, after.communities, after.template_plays, after.template_block], [false, 2, 3, null]);
  });

test('the preview\'s template fixture: a template with three versions, written once, and nothing outside staging (PostgreSQL)',
  { timeout: 180000 }, async (t) => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2_000 });
    try { await admin.query('SELECT 1'); } catch (error) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw error;
      t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
      return;
    }
    const name = `app_template_seed_${crypto.randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN);
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: String(url), max: 4 });
    const env = process.env.USERNODE_ENV;
    t.after(async () => {
      if (env === undefined) delete process.env.USERNODE_ENV; else process.env.USERNODE_ENV = env;
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    });
    await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
    const seed = require('../src/db/migrate').STAGING_SEEDS.find((entry) => entry.name === 'seedStagingTemplate');
    const count = async () => (await pool.query("SELECT COUNT(*)::int AS n FROM apps WHERE slug LIKE 'staging-demo-template%'")).rows[0].n;

    process.env.USERNODE_ENV = 'production';
    await seed.run(pool, {});
    assert.equal(await count(), 0, 'nothing outside staging');

    process.env.USERNODE_ENV = 'staging';
    await seed.run(pool, {});
    await seed.run(pool, {});
    assert.equal(await count(), 4, 'a second boot adds nothing');

    const [row] = await listPublicApps(pool, { slug: 'staging-demo-template', templateBlock: true });
    assert.equal(row.template, true);
    assert.equal(row.communities, 3);
    assert.deepEqual(appTemplate.normalize(row.template_block), row.template_block, 'the block is one the platform would keep as it is');
    assert.deepEqual(row.template_block.options.map((o) => [o.id, o.choices.length]), [['tools', 3], ['look', 2]]);

    // The before copy's database, whose build has no template_block column.
    await pool.query("DELETE FROM apps WHERE slug LIKE 'staging-demo-template%'");
    await pool.query('ALTER TABLE apps DROP COLUMN template_block');
    await seed.run(pool, {});
    assert.equal(await count(), 4, 'an older schema still gets the project and its versions');
  });
