'use strict';

// The staging fixture behind the before & after shots of a "What you'd see"
// picture whose card sentence was cut into two lines (src/db/migrate.js
// seedStagingSeenSentenceCard), against the REAL schema in a throwaway
// PostgreSQL database: a change on Homeroom's own project, by a fake person,
// whose stored picture is the two-line shape every build reads. Pinned here:
// it writes nothing outside staging; a second boot adds nothing; and the
// server reads its picture back as stored, its after side one sentence.
// Skipped when no server is reachable, and required when TEST_DATABASE_URL is
// set, the same contract as the other *-postgres suites.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client, Pool } = require('pg');

const { seedStagingSeenSentenceCard, SEEN_SENTENCE_DIAGRAM } = require('../src/db/migrate');
const diagram = require('../src/services/diagram');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const CONFIG = { selfAppSlug: 'usernode-2d5619' };

const savedEnvironment = process.env.USERNODE_ENV;
test.after(() => {
  if (savedEnvironment === undefined) delete process.env.USERNODE_ENV;
  else process.env.USERNODE_ENV = savedEnvironment;
});

test('the seen-sentence fixture never writes outside staging', async () => {
  process.env.USERNODE_ENV = 'production';
  await seedStagingSeenSentenceCard({ connect() { assert.fail('must not seed production'); } }, CONFIG);
});

test('a staging copy holds a change whose picture shows a card sentence cut in two (PostgreSQL)', async (t) => {
  const root = new Client({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await root.connect(); }
  catch (err) {
    await root.end().catch(() => {});
    if (process.env.TEST_DATABASE_URL) throw err;
    return t.skip(`Local test database unavailable: ${err.code}`);
  }
  const database = `seen_sentence_${crypto.randomBytes(6).toString('hex')}`;
  let pool;
  try {
    await require('./lib/schema-db').create(root, database);
    const url = new URL(DSN); url.pathname = `/${database}`;
    pool = new Pool({ connectionString: url.toString() });
    pool.on('error', () => {});
    const owner = (await pool.query(
      `INSERT INTO users (username, password) VALUES ('staging-demo-owner', 'staging-demo-not-a-login') RETURNING id`
    )).rows[0];
    await pool.query(
      `INSERT INTO users (username, password) VALUES ('usernode-capture', 'staging-demo-not-a-login')`
    );
    await pool.query(
      `INSERT INTO apps (name, slug, status, view_visibility, created_by, self_hosted)
       VALUES ('Homeroom', 'usernode-2d5619', 'running', 'public', $1, TRUE)`,
      [owner.id]
    );

    process.env.USERNODE_ENV = 'staging';
    assert.equal(await seedStagingSeenSentenceCard(pool, CONFIG), undefined, 'it wrote');
    await seedStagingSeenSentenceCard(pool, CONFIG);
    const rows = (await pool.query(
      `SELECT cs.*, u.username AS author FROM chat_sessions cs JOIN users u ON u.id = cs.user_id
        WHERE cs.branch_name = 'staging-fixture/seen-sentence-card'`
    )).rows;
    assert.equal(rows.length, 1, 'a second boot adds nothing');
    const row = rows[0];
    assert.equal(row.status, 'promoted');
    assert.equal(row.pr_number, 9173);
    assert.match(row.pr_title, /^Staging demo/);
    assert.equal(row.author, 'staging-demo-card-author', 'a fake person, not the shots member');
    assert.equal(row.pr_diagram_source, 'author');

    // Read back as the change's page reads it (routes/votes.js), unchanged:
    // two lines, so a build from before this change draws it too.
    const stored = diagram.storedDiagram(row.pr_diagram);
    assert.deepEqual(stored, SEEN_SENTENCE_DIAGRAM);
    assert.equal(diagram.seenBody(stored.after).text,
      'A sample cookbook with a pretend cook for your free time, intended effort and the ingredients you already have.');
    assert.match(diagram.toMarkdown(stored), /- After: Staging demo cookbook\. A sample cookbook with a pretend cook for your free time, intended effort/);
  } finally {
    await pool?.end().catch(() => {});
    await root.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
    await root.end().catch(() => {});
  }
});
