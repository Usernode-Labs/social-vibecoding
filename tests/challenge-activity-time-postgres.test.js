'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const activity = require('../src/services/app-activity');
const scorer = require('../src/services/topochain/challenge-scorer');
const migrate = require('../src/db/migrate');
const { activityTimePrecision } = require('../src/services/topochain/activity-time');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const NOW = Date.parse('2026-10-03T20:00:00Z');

test('challenge credits retain the qualifying usage time through delayed and concurrent delivery (PostgreSQL)',
  { timeout: 180000 }, async (t) => {
    const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
    try { await admin.query('SELECT 1'); } catch (error) {
      await admin.end();
      if (process.env.TEST_DATABASE_URL) throw error;
      t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
    }
    const name = `challenge_time_${crypto.randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN); url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: String(url), max: 4 });
    t.after(async () => {
      await activity._awaitReceiptCleanupForTests();
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    });
    await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
    await require('../src/db/reference-data').seedReferenceData(pool);
    await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
    let seq = 0;
    const person = async () => (await pool.query(
      `INSERT INTO users (username, password) VALUES ($1, 'unused') RETURNING id`,
      [`time_person_${++seq}`]
    )).rows[0];
    const owner = await person();
    const project = async () => (await pool.query(
      `INSERT INTO apps (slug, name, created_by, view_visibility, collab_visibility)
       VALUES ($1, 'Clock app', $2, 'public', 'public') RETURNING id, slug`,
      [`time-app-${++seq}`, owner.id]
    )).rows[0];
    const season = (await pool.query(
      `INSERT INTO seasons (name, starts_at, ends_at, is_active)
       VALUES ('Clock season', '2026-10-01', '2026-10-20', TRUE) RETURNING id`
    )).rows[0];
    const event = (await pool.query(
      `INSERT INTO season_events (name, starts_at, ends_at, is_active, scoring_formula, season_id, type)
       VALUES ('Clock event', '2026-10-01', '2026-10-20', TRUE, '{}'::jsonb, $1, 'season') RETURNING id`,
      [season.id]
    )).rows[0];
    const challenge = async (measure) => {
      const template = (await pool.query(
        `INSERT INTO challenge_templates (category, goal, task, reward, metric_target)
         VALUES ('PERSISTENT', $1, 'Use the clock app', '100 pts', 1) RETURNING id`, [measure]
      )).rows[0];
      const c = (await pool.query(
        `INSERT INTO challenges (season_event_id, challenge_template_id) VALUES ($1, $2) RETURNING id`,
        [event.id, template.id]
      )).rows[0];
      await pool.query(
        `INSERT INTO challenge_scoring_rules (name, measure, challenge_template_id)
         VALUES ($1, $1, $2)`, [measure, template.id]
      );
      return Number(c.id);
    };
    const TRY = await challenge('TRY_APPS');
    const MINUTES = await challenge('USE_APPS_MINUTES');
    const credits = async (user, id) => (await pool.query(
      'SELECT points, activity_at, metadata FROM user_activities WHERE user_id = $1 AND challenge_id = $2',
      [user.id, id]
    )).rows;
    const payload = (ranges, batchId = crypto.randomUUID()) => {
      const byDay = new Map();
      for (const [start, end] of ranges) {
        const startedAt = new Date(start).toISOString();
        const endedAt = new Date(end).toISOString();
        const date = startedAt.slice(0, 10);
        const entry = byDay.get(date) || { date, seconds: 0, intervals: [] };
        entry.seconds += (Date.parse(endedAt) - Date.parse(startedAt)) / 1000;
        entry.intervals.push({ startedAt, endedAt });
        byDay.set(date, entry);
      }
      const parsed = activity.parseActivityRequest({ version: 2, batchId, entries: [...byDay.values()] }, new Date(NOW));
      assert.ok(parsed, 'test usage is a valid delayed upload');
      return parsed;
    };
    const record = (user, app, request) => activity.recordActivityBatch(pool, { user, slug: app.slug, request });

    await t.test('an afternoon threshold is retained after delayed upload, scoring, retry and later use', async () => {
      const user = await person(); const app = await project();
      const request = payload([['2026-10-01T15:16:50Z', '2026-10-01T15:17:00Z']]);
      assert.equal((await record(user, app, request)).duplicate, false);
      assert.equal((await record(user, app, request)).duplicate, true);
      const summary = await scorer.score(pool, { now: NOW });
      assert.equal(summary.credits, 1);
      const [credit] = await credits(user, TRY);
      assert.equal(credit.activity_at.toISOString(), '2026-10-01T15:17:00.000Z');
      assert.equal(activityTimePrecision(credit), 'instant');
      assert.equal(Number(credit.points), 100);
      await record(user, app, payload([['2026-10-02T18:00:00Z', '2026-10-02T18:00:20Z']]));
      await scorer.score(pool, { now: NOW });
      assert.equal((await credits(user, TRY))[0].activity_at.toISOString(), credit.activity_at.toISOString());
      assert.equal((await credits(user, TRY)).length, 1);
    });

    await t.test('minutes across apps resolve the threshold inside its original interval', async () => {
      const user = await person(); const a = await project(); const b = await project();
      await record(user, a, payload([['2026-10-01T15:00:00Z', '2026-10-01T15:00:20Z']]));
      await record(user, b, payload([['2026-10-01T16:00:00Z', '2026-10-01T16:01:00Z']]));
      await scorer.score(pool, { now: NOW });
      const [credit] = await credits(user, MINUTES);
      assert.equal(credit.activity_at.toISOString(), '2026-10-01T16:00:40.000Z');
      assert.equal(credit.metadata.timestamp_precision, 'instant');
    });

    await t.test('real noon and midnight completions keep explicit instant precision', async () => {
      for (const [start, end] of [
        ['2026-10-01T11:59:50Z', '2026-10-01T12:00:00Z'],
        ['2026-10-01T23:59:50Z', '2026-10-02T00:00:00Z'],
      ]) {
        const user = await person(); const app = await project();
        await record(user, app, payload([[start, end]]));
        await scorer.score(pool, { now: NOW });
        const [credit] = await credits(user, TRY);
        assert.equal(credit.activity_at.toISOString(), new Date(end).toISOString());
        assert.equal(activityTimePrecision(credit), 'instant');
      }
    });

    await t.test('a precise source is clipped to the challenge window, not its whole calendar day', async () => {
      const user = await person(); const app = await project();
      await record(user, app, payload([['2026-10-01T14:59:58Z', '2026-10-01T15:00:10Z']]));
      const window = { startMs: Date.parse('2026-10-01T15:00:05Z'), endMs: Date.parse('2026-10-01T17:00:00Z') };
      let rows = await scorer.loadCandidates(pool, 'TRY_APPS', window, { target: 1 });
      assert.ok(!rows.some((r) => Number(r.userId) === user.id), 'only five qualifying seconds are inside the window');
      await record(user, app, payload([['2026-10-01T15:00:20Z', '2026-10-01T15:00:30Z']]));
      rows = await scorer.loadCandidates(pool, 'TRY_APPS', window, { target: 1 });
      assert.equal(rows.find((r) => Number(r.userId) === user.id).activityAt, '2026-10-01T15:00:25.000Z');
    });

    await t.test('overlapping concurrent receipts acknowledge both uploads and count their union once', async () => {
      const user = await person(); const app = await project();
      let arrived = 0;
      let releaseReceipts;
      const receiptsWritten = new Promise((resolve) => { releaseReceipts = resolve; });
      // Both transactions must hold their receipt's foreign-key lock before
      // either asks for the usage lock. This deterministically exposes a
      // FOR UPDATE upgrade deadlock instead of relying on scheduler timing.
      const simultaneousPool = {
        query: pool.query.bind(pool),
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql, params) {
              const result = await client.query(sql, params);
              if (sql.trim().startsWith('INSERT INTO app_activity_receipts')) {
                if (++arrived === 2) releaseReceipts();
                await receiptsWritten;
              }
              return result;
            },
            release() { client.release(); },
          };
        },
      };
      const results = await Promise.allSettled([
        activity.recordActivityBatch(simultaneousPool, { user, slug: app.slug,
          request: payload([['2026-10-01T15:00:00Z', '2026-10-01T15:00:10Z']]) }),
        activity.recordActivityBatch(simultaneousPool, { user, slug: app.slug,
          request: payload([['2026-10-01T15:00:00Z', '2026-10-01T15:00:10Z']]) }),
      ]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2,
        JSON.stringify(results.filter((r) => r.status === 'rejected').map((r) => r.reason.message)));
      assert.equal((await pool.query('SELECT seconds_spent FROM app_activity WHERE user_id = $1', [user.id])).rows[0].seconds_spent, 10);
      assert.equal((await pool.query('SELECT count(*)::int n FROM app_usage_intervals WHERE user_id = $1', [user.id])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT count(*)::int n FROM app_activity_receipts WHERE user_id = $1', [user.id])).rows[0].n, 2);
    });

    await t.test('a partially overlapping upload preserves new time and fractional remainders', async () => {
      const user = await person(); const app = await project();
      await record(user, app, payload([['2026-10-01T15:00:00Z', '2026-10-01T15:00:10Z']]));
      await record(user, app, payload([['2026-10-01T15:00:05.500Z', '2026-10-01T15:00:15.500Z']]));
      await record(user, app, payload([['2026-10-01T15:00:15Z', '2026-10-01T15:00:16Z']]));
      const [day] = (await pool.query('SELECT seconds_spent, precise_milliseconds FROM app_activity WHERE user_id = $1', [user.id])).rows;
      assert.equal(day.seconds_spent, 16);
      assert.equal(Number(day.precise_milliseconds), 16_000);
      assert.equal((await pool.query('SELECT count(*)::int n FROM app_usage_intervals WHERE user_id = $1', [user.id])).rows[0].n, 1,
        'continuous time stays compact across receipts');
    });

    await t.test('combined minutes preserve the real threshold time when different apps overlap', async () => {
      const user = await person(); const a = await project(); const b = await project();
      await record(user, a, payload([['2026-10-01T15:00:00Z', '2026-10-01T15:01:00Z']]));
      await record(user, b, payload([['2026-10-01T15:00:00Z', '2026-10-01T15:01:00Z']]));
      await scorer.score(pool, { now: NOW });
      const [credit] = await credits(user, MINUTES);
      assert.equal(credit.activity_at.toISOString(), '2026-10-01T15:00:30.000Z',
        'the existing sum-across-apps measure crosses a minute after thirty seconds of parallel use');
    });

    await t.test('old day-only data continues to score without fabricating an occurrence time', async () => {
      const user = await person(); const app = await project();
      const request = activity.parseActivityRequest({ version: 1, batchId: crypto.randomUUID(),
        entries: [{ date: '2026-10-01', seconds: 10 }],
      }, new Date(NOW));
      await record(user, app, request);
      await scorer.score(pool, { now: NOW });
      const [credit] = await credits(user, TRY);
      assert.equal(activityTimePrecision(credit), 'day');
      assert.equal(credit.activity_at.toISOString(), '2026-10-01T12:00:00.000Z');
      assert.equal(activityTimePrecision({ metadata: { measure: 'TRY_APPS' } }), 'day', 'old scorer metadata remains identifiable');
      assert.equal(activityTimePrecision({ metadata: {}, activity_at: credit.activity_at }), 'instant', 'a clock hour alone never labels other actions date-only');
    });

    await t.test('the day-only backfill marks midnight rows from the date-only writers and leaves the rest alone', async () => {
      const user = await person(); const app = await project();
      // One challenge per source, so each row's own source is what decides.
      const insert = (source, at, metadata = null) => pool.query(
        `INSERT INTO user_activities
           (user_id, season_event_id, activity_type, points, metadata, activity_at, source, challenge_id)
         VALUES ($1, $2, 'challenge_completion', 1, $3::jsonb, $4, $5, $6) RETURNING id`,
        [user.id, event.id, metadata ? JSON.stringify(metadata) : null, at, source, TRY]
      );
      const midnightApi = (await insert('api', '2026-10-01T00:00:00.000Z')).rows[0].id;
      const midnightScorer = (await insert('challenge_scorer', '2026-10-01T00:00:00.000Z')).rows[0].id;
      const afternoonApi = (await insert('api', '2026-10-01T15:42:00.000Z')).rows[0].id;
      const alreadyMarked = (await insert('api', '2026-10-01T00:00:00.000Z',
        { timestamp_precision: 'instant' })).rows[0].id;
      const midnightAdmin = (await insert('admin_ui', '2026-10-01T00:00:00.000Z')).rows[0].id;
      const midnightMobile = (await insert('zkpassport', '2026-10-01T00:00:00.000Z')).rows[0].id;

      const precisionOf = async (id) => (await pool.query(
        'SELECT metadata FROM user_activities WHERE id = $1', [id]
      )).rows[0].metadata;

      const first = await migrate.markBareDateActivities(pool);
      assert.equal(first, 3, 'the two midnight date-only writers rows are marked, and the row already carrying a precision is not');

      for (const id of [midnightApi, midnightAdmin, midnightMobile]) {
        assert.deepEqual(await precisionOf(id), { timestamp_precision: 'day' });
      }
      assert.equal(await precisionOf(midnightScorer), null, 'the scorer writes a real instant, never a bare date');
      assert.equal(await precisionOf(afternoonApi), null, 'an afternoon row keeps its hour');
      assert.deepEqual(await precisionOf(alreadyMarked), { timestamp_precision: 'instant' },
        'a row that already says when it happened is left exactly as it is');

      const activityAt = (await pool.query(
        'SELECT activity_at FROM user_activities WHERE id = $1', [midnightApi]
      )).rows[0].activity_at;
      assert.equal(activityAt.toISOString(), '2026-10-01T00:00:00.000Z', 'the backfill does not move the time');

      assert.equal(await migrate.markBareDateActivities(pool), 0, 'a second run matches nothing');
      // The read path is unchanged: the marked row now reads as day-only,
      // and the afternoon row still reads as an exact time.
      const marked = (await pool.query('SELECT metadata, activity_at FROM user_activities WHERE id = $1', [midnightApi])).rows[0];
      assert.equal(activityTimePrecision(marked), 'day');
      const afternoon = (await pool.query('SELECT metadata, activity_at FROM user_activities WHERE id = $1', [afternoonApi])).rows[0];
      assert.equal(activityTimePrecision(afternoon), 'instant');
    });

    await t.test('the midnight day-marker migration marks unmarked midnight rows from any source, metadata only', async () => {
      const fs = require('node:fs');
      const path = require('node:path');
      const sql = fs.readFileSync(path.join(__dirname, '..', 'src/db/migrations/user-activities-midnight-day-marker.sql'), 'utf8');
      // Clear anything an earlier subtest left unmarked, so the first run
      // below is measured only on this subtest's own rows.
      await pool.query(sql);

      const user = await person();
      const insert = (source, at, metadata = null) => pool.query(
        `INSERT INTO user_activities
           (user_id, season_event_id, activity_type, points, metadata, activity_at, source, challenge_id)
         VALUES ($1, $2, 'challenge_completion', 1, $3::jsonb, $4, $5, $6) RETURNING id`,
        [user.id, event.id, metadata === null ? null : JSON.stringify(metadata), at, source, TRY]
      );
      const midnightCopied = (await insert('topochain_load', '2026-10-01T00:00:00.000Z')).rows[0].id;
      const midnightObject = (await insert('api', '2026-10-01T00:00:00.000Z', {})).rows[0].id;
      const afternoon = (await insert('topochain_load', '2026-10-01T15:42:00.000Z')).rows[0].id;
      const markedInstant = (await insert('topochain_load', '2026-10-01T00:00:00.000Z',
        { timestamp_precision: 'instant' })).rows[0].id;
      const arrayMetadata = (await insert('topochain_load', '2026-10-01T00:00:00.000Z', [1, 2])).rows[0].id;

      assert.equal((await pool.query(sql)).rowCount, 2,
        'only the two unmarked object rows at midnight are marked');

      const rowOf = async (id) => (await pool.query(
        'SELECT metadata, activity_at FROM user_activities WHERE id = $1', [id]
      )).rows[0];
      for (const id of [midnightCopied, midnightObject]) {
        const row = await rowOf(id);
        assert.deepEqual(row.metadata, { timestamp_precision: 'day' });
        assert.equal(row.activity_at.toISOString(), '2026-10-01T00:00:00.000Z', 'the stored time never moves');
        assert.equal(activityTimePrecision(row), 'day');
      }
      assert.equal((await rowOf(afternoon)).metadata, null, 'an afternoon row keeps its hour and its metadata');
      assert.deepEqual((await rowOf(markedInstant)).metadata, { timestamp_precision: 'instant' },
        'a row that already says when it happened is left as it is');
      assert.deepEqual((await rowOf(arrayMetadata)).metadata, [1, 2], 'non-object metadata is never appended to');

      assert.equal((await pool.query(sql)).rowCount, 0, 'a second run changes nothing');
    });
  });
