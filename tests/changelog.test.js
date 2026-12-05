'use strict';
// The public changelog (src/services/changelog.js): grouping merged, live
// changes by their UTC day, the day's lead, the four lists, paging with
// `before` / `next`, and the newest day. The queries themselves run against
// PostgreSQL in tests/changelog-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const changelog = require('../src/services/changelog');

const APP = { id: 7, slug: 'usernode-2d5619' };

function fakeDb({ app = APP, days = [], changes = [], dates = [], stills = [], votes = [] } = {}) {
  return {
    async query(sql) {
      if (sql === changelog.PLATFORM_APP_SQL) return { rows: app ? [app] : [] };
      if (sql === changelog.DAYS_SQL) return { rows: days.map((day) => ({ day })) };
      if (sql === changelog.CHANGES_SQL) return { rows: changes };
      if (sql === changelog.DATES_SQL) return { rows: dates.map((day) => ({ day })) };
      if (sql.includes('FROM topic_attribute_votes')) return { rows: votes };
      if (sql.includes('JOIN shot_runs')) return { rows: stills };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

const change = (id, day, extra = {}) => ({
  id, pr_number: 7000 + id, title: `Change ${id}`, pr_summary_md: `What ${id} does.\n\nMore.`,
  merged_at: new Date(Date.UTC(2026, 11, 3, 10, id)), linked_issues: null, day, ...extra,
});

const stillRow = (sessionId, artifactId) => ({
  session_id: sessionId, slug: APP.slug, id: artifactId, story_id: 'c1', viewport: 'phone', side: 'head', variant: 'context',
});

test('changes are grouped by their UTC day, newest day first, one lead each', async () => {
  const db = fakeDb({
    days: ['2026-12-03', '2026-12-02'],
    changes: [change(3, '2026-12-03'), change(1, '2026-12-03'), change(2, '2026-12-02')],
  });
  const page = await changelog.loadChangelog(db, {});
  assert.deepEqual(page.days.map((d) => d.day), ['2026-12-03', '2026-12-02']);
  const first = page.days[0];
  assert.equal(first.lead.id, 3, 'no picture: the day\'s first change leads');
  assert.equal(first.lead.summary, 'What 3 does.');
  assert.deepEqual(first.lists.improvements.map((e) => e.id), [1]);
  assert.equal(first.lists.improvements[0].href, '/app/usernode-2d5619/dev/changes/7001');
  // The lead is not repeated in a list.
  assert.equal(first.lists.improvements.some((e) => e.id === 3), false);
});

test('the day\'s lead is its first change with a picture; the rest keep their order', async () => {
  const db = fakeDb({
    days: ['2026-12-03'],
    changes: [change(1, '2026-12-03'), change(2, '2026-12-03'), change(3, '2026-12-03')],
    stills: [stillRow(2, 'a'.repeat(32))],
  });
  const [day] = (await changelog.loadChangelog(db, {})).days;
  assert.equal(day.lead.id, 2);
  assert.equal(day.lead.picture, `/api/public/changelog/stills/2/${'a'.repeat(32)}`);
  assert.deepEqual(day.lists.improvements.map((e) => e.id), [1, 3]);
  assert.equal(day.lists.improvements[0].picture, undefined, 'a list line carries no picture');
});

test('a bug vote sorts a change into Fixes, an MCP word into MCP server', async () => {
  const db = fakeDb({
    days: ['2026-12-03'],
    changes: [
      change(1, '2026-12-03', { title: 'Lead change' }),
      change(2, '2026-12-03', { title: 'A card reads the MCP tools' }),
      change(3, '2026-12-03', { title: 'Tidy the row', linked_issues: [4100] }),
    ],
    votes: [{ ref: 4100, field: 'category', norm: 'bug', count: 2, first_at: '2026-12-01', display_value: 'bug' }],
  });
  const [day] = (await changelog.loadChangelog(db, {})).days;
  assert.deepEqual(day.lists.mcp.map((e) => e.id), [2]);
  assert.deepEqual(day.lists.fixes.map((e) => e.id), [3], 'the category on its first request decides');
});

test('a page holds two weeks and `next` names the day before the oldest one', async () => {
  const days = Array.from({ length: 15 }, (_, i) => `2026-11-${String(30 - i).padStart(2, '0')}`);
  const db = fakeDb({ days });
  const page = await changelog.loadChangelog(db, { before: '2026-12-04' });
  assert.equal(page.next, days[13]);
  const short = await changelog.loadChangelog(fakeDb({ days: days.slice(0, 3) }), {});
  assert.equal(short.next, null);
});

test('an unreadable `before` is ignored, and a day with nothing live is no day', async () => {
  assert.equal(changelog.cleanBefore('2026-02-31'), null);
  assert.equal(changelog.cleanBefore('../etc/passwd'), null);
  assert.equal(changelog.cleanBefore('2026-12-03'), '2026-12-03');
  const none = await changelog.loadChangelog(fakeDb({ app: null }), {});
  assert.deepEqual(none, { days: [], dates: [], next: null });
});

test('the newest day is the newest live day, or null', async () => {
  const db = { async query(sql) {
    if (sql === changelog.PLATFORM_APP_SQL) return { rows: [APP] };
    if (sql === changelog.NEWEST_DAY_SQL) return { rows: [{ day: '2026-12-03' }] };
    throw new Error('unexpected');
  } };
  assert.equal(await changelog.newestDay(db), '2026-12-03');
  assert.equal(await changelog.newestDay(fakeDb({ app: null })), null);
});

test('an entry carries no author, voter or requester', async () => {
  const db = fakeDb({ days: ['2026-12-03'], changes: [change(1, '2026-12-03')] });
  const body = JSON.stringify(await changelog.loadChangelog(db, {}));
  for (const word of ['user_id', 'author', 'voter', 'requester', 'creator']) {
    assert.equal(body.includes(word), false, `${word} is not in the changelog`);
  }
});
