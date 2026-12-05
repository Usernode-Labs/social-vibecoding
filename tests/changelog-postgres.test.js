'use strict';
require('./lib/media-store').useMemoryMedia(require('node:test'));
const { fixtureKey } = require('./lib/media-store');
// The public changelog's reads (src/services/changelog.js) against the full
// PostgreSQL schema: merged, live changes of the platform's own project
// grouped by their UTC day, the day's lead and its picture, the four lists,
// paging, the dates list and the newest day. A project that is not the
// platform's, a change not merged or not live, and a change with no pull
// request are left out.
//
// Set TEST_DATABASE_URL to require it; without a reachable server it skips.
//
// Run with: TEST_DATABASE_URL=postgres://… node --test tests/changelog-postgres.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const { loadChangelog, newestDay, DAYS_PER_PAGE } = require('../src/services/changelog');
const { changelogStillBytes } = require('../src/services/shots-public');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const SHA = (c) => c.repeat(40).slice(0, 40);
const ART = () => crypto.randomBytes(16).toString('hex');

test('the public changelog against the full PostgreSQL schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'changelog_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));

  const { rows: [owner] } = await pool.query(`INSERT INTO users (username, password) VALUES ('cl-owner', 'x') RETURNING id`);
  const { rows: [platform] } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, status, view_visibility, collab_visibility, self_hosted)
     VALUES ('homeroom', 'homeroom-changelog', $1, 'running', 'private', 'private', TRUE) RETURNING id, slug`,
    [owner.id]);
  const { rows: [other] } = await pool.query(
    `INSERT INTO apps (name, slug, created_by, status, view_visibility, collab_visibility, self_hosted)
     VALUES ('other', 'other-changelog', $1, 'running', 'private', 'private', FALSE) RETURNING id, slug`,
    [owner.id]);

  async function change(app, {
    pr = null, status = 'merged', live = '2026-12-03T10:00:00Z', merged = '2026-12-03T09:00:00Z',
    title = 'A change', summary = 'What it does.\n\nMore.', issues = null,
  } = {}) {
    const { rows: [s] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, pr_number, pr_title, pr_summary_md, merged_at, live_at, linked_issues, reviewed_head_sha)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::int[], $10) RETURNING id`,
      [app.id, owner.id, status, pr, title === null ? 'Title' : title, summary, merged, live, issues || [], SHA('a')]);
    return s.id;
  }

  // A merged change with a cleared member-account phone still.
  async function pictured(app, { pr, live, merged = '2026-12-03T09:00:00Z' }) {
    const id = await change(app, { pr, live, merged });
    const run = crypto.randomBytes(16).toString('hex');
    const intent = {
      version: 1, impact: 'ui', rationale: null,
      stories: [{ id: 'c1', claim: 'It works', persona: 'member', viewports: [{ name: 'phone', width: 390, height: 844 }],
        intent: { startPath: '/', steps: ['Open'], baseState: 'present', animation: 'none' } }],
    };
    await pool.query(
      `INSERT INTO shot_runs (id, session_id, base_sha, head_sha, intent, state, plan_hash, hard_verdict, completed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'verified', $6, '{}'::jsonb, NOW())`,
      [run, id, SHA('b'), SHA('a'), JSON.stringify(intent), SHA('c').padEnd(64, 'c')]);
    await pool.query(`UPDATE chat_sessions SET shots_run_id = $2, shots_state = 'verified' WHERE id = $1`, [id, run]);
    const artifact = ART();
    for (const [side, safe] of [['base', true], ['head', true]]) {
      const key = await fixtureKey(pool, Buffer.from('89504e47', 'hex'));
      await pool.query(
        `INSERT INTO shot_artifacts (id, run_id, story_id, viewport, side, variant, media, theme, content_type, object_key,
                                     width, height, bytes, sha256, public_safe)
         VALUES ($1, $2, 'c1', 'phone', $3, 'context', 'png', 'light', 'image/png', $4, 390, 844, 4,
                 $5, $6)`,
        [side === 'head' ? artifact : ART(), run, side, key,
          crypto.createHash('sha256').update(Buffer.from('89504e47', 'hex')).digest('hex'), safe]);
    }
    return { id, artifact };
  }

  // Three on 3 December (the pictured one second), one on 2 December.
  const plain = await change(platform, { pr: 7101, title: 'Fix the bell', live: '2026-12-03T08:00:00Z', merged: '2026-12-03T07:00:00Z' });
  const shot = await pictured(platform, { pr: 7102, live: '2026-12-03T10:00:00Z' });
  const mcp = await change(platform, { pr: 7103, title: 'Add the MCP tools', live: '2026-12-03T11:00:00Z', merged: '2026-12-03T11:00:00Z' });
  const old = await change(platform, { pr: 7000, title: 'Earlier card', live: '2026-12-02T23:30:00Z', merged: '2026-12-02T23:00:00Z' });
  // Left out: not merged, no pull request, and another project's.
  await change(platform, { pr: 7105, status: 'promoted' });
  await change(platform, { pr: null });
  await change(other, { pr: 7106, title: 'Another project', live: '2026-12-03T12:00:00Z' });

  // A bug vote on the request the fix's change links to.
  const bugVoted = await change(platform, { pr: 7107, title: 'Tidy the row', live: '2026-12-03T12:00:00Z', issues: [4200] });
  await pool.query(
    `INSERT INTO topic_attribute_votes (app_id, target_type, target_ref, field, value, user_id)
     VALUES ($1, 'issue', 4200, 'category', 'bug', $2)`,
    [platform.id, owner.id]);

  const page = await loadChangelog(pool, {});
  await t.test('days are grouped by their UTC day, newest first', () => {
    assert.deepEqual(page.days.map((d) => d.day), ['2026-12-03', '2026-12-02']);
    assert.deepEqual(page.dates, ['2026-12-03', '2026-12-02']);
    assert.equal(page.next, null);
  });

  await t.test('the day leads with its pictured change, and it is not repeated in a list', () => {
    const day = page.days[0];
    assert.equal(day.lead.id, shot.id);
    assert.equal(day.lead.picture, `/api/public/changelog/stills/${shot.id}/${shot.artifact}`);
    assert.equal(day.lead.href, `/app/${platform.slug}/dev/changes/7102`);
    const listed = Object.values(day.lists).flat().map((e) => e.id);
    assert.equal(listed.includes(shot.id), false);
    assert.deepEqual(day.lists.mcp.map((e) => e.id), [mcp]);
    assert.deepEqual(day.lists.fixes.map((e) => e.id).sort((a, b) => a - b), [plain, bugVoted].sort((a, b) => a - b));
    assert.equal(day.lists.fixes.find((e) => e.id === plain).pr_number, 7101);
  });

  await t.test('another project\'s changes, and ones not merged, live or numbered, stay out', () => {
    const all = page.days.flatMap((d) => [...Object.values(d.lists).flat(), d.lead]);
    assert.equal(all.some((e) => e.title === 'Another project'), false);
    assert.equal(all.length, 5, JSON.stringify(all.map((e) => [e.pr_number, e.title])));
    assert.equal(all.some((e) => e.pr_number === 7105 || e.pr_number === null), false);
  });

  await t.test('a page before an earlier day reads the days before it, and the newest day is the newest live one', async () => {
    const before = await loadChangelog(pool, { before: '2026-12-03' });
    assert.deepEqual(before.days.map((d) => d.day), ['2026-12-02']);
    assert.equal(before.days[0].lead.id, old);
    const bad = await loadChangelog(pool, { before: 'not-a-day' });
    assert.equal(bad.days[0].day, '2026-12-03');
    assert.equal(await newestDay(pool), '2026-12-03');
    assert.ok(DAYS_PER_PAGE >= 7);
  });

  await t.test('the picture\'s bytes are served only for that change\'s current after still', async () => {
    const ok = await changelogStillBytes(pool, { changeId: shot.id, artifactId: shot.artifact });
    assert.ok(ok && ok.sizeBytes === 4);
    assert.equal(await changelogStillBytes(pool, { changeId: shot.id, artifactId: ART() }), null);
    assert.equal(await changelogStillBytes(pool, { changeId: plain, artifactId: shot.artifact }), null);
  });
});
