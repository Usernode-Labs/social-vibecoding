'use strict';

// A project's usage (#5624): GET /api/apps/:slug/usage (services/app-usage.js,
// routes/app-usage.js) and the members' Usage sheet it feeds
// (frontend/src/features/popularity/usage-sheet.tsx), opened from one row of
// a project's Settings & rules.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const usage = require('../src/services/app-usage');

test('the window is 7 or 30 days, and anything else is 7', () => {
  assert.deepEqual([...usage.WINDOWS], [7, 30]);
  assert.equal(usage.windowDays('30'), 30);
  assert.equal(usage.windowDays(7), 7);
  for (const raw of [undefined, '', '90', '0', '-7', 'all', '30days']) {
    assert.equal(usage.windowDays(raw), raw === '30days' ? 30 : 7, String(raw));
  }
});

test('an app with nothing recorded answers the empty shape, never an error', async () => {
  usage._clearCache();
  assert.deepEqual(usage.empty(7), { days: 7, daily: [], plays: 0, people: 0, returning: 0, hearts: 0, newHearts: 0, previousPlays: 0, visitSeconds: null });
  assert.deepEqual(usage.shape(undefined, 30), usage.empty(30));
  const none = { query: async () => ({ rows: [] }) };
  assert.deepEqual(await usage.forApp(none, 5, '7'), usage.empty(7));
  assert.deepEqual(await usage.forApp({ query: async () => { throw new Error('not asked'); } }, null, 30), usage.empty(30));
});

test('the figures: plays added up from the days, people, who came back, hearts', async () => {
  usage._clearCache();
  const seen = [];
  const pool = {
    query: async (sql, params) => {
      seen.push([sql, params]);
      return {
        rows: [{
          daily: [{ day: '2026-12-09', plays: '3' }, { day: '2026-12-10', plays: 0 }, { day: '2026-12-11', plays: 5 }, { plays: 9 }],
          people: '4', returning: '2', hearts: '11', new_hearts: '1',
          previous_plays: '5', timed_people: '3', visit_seconds: '187.4',
        }],
      };
    },
  };
  const found = await usage.forApp(pool, 12, '30', { now: 1000 });
  assert.deepEqual(found, {
    days: 30,
    daily: [{ day: '2026-12-09', plays: 3 }, { day: '2026-12-10', plays: 0 }, { day: '2026-12-11', plays: 5 }],
    plays: 8, people: 4, returning: 2, hearts: 11, newHearts: 1,
    previousPlays: 5, visitSeconds: 187,
  });
  assert.deepEqual(seen[0][1], [12, 30]);
  assert.doesNotMatch(JSON.stringify(found), /user|name/i, 'counts only: nobody is named');
});

test('the average time waits for three people, so it never points at one', () => {
  const row = (timed_people, visit_seconds) => usage.shape({ daily: [], timed_people, visit_seconds }, 7).visitSeconds;
  assert.equal(usage.MIN_PEOPLE_FOR_TIME, 3);
  assert.equal(row(0, null), null);
  assert.equal(row(2, 600), null);
  assert.equal(row(3, 600), 600);
  assert.equal(row(3, null), null);
});

test('one read a minute per app and window', async () => {
  usage._clearCache();
  let reads = 0;
  const pool = { query: async () => { reads += 1; return { rows: [{ daily: [], people: reads }] }; } };
  const first = await usage.forApp(pool, 3, 7, { now: 0 });
  assert.equal((await usage.forApp(pool, 3, 7, { now: usage.CACHE_MS - 1 })), first);
  assert.equal(reads, 1);
  await usage.forApp(pool, 3, 30, { now: 1 });
  await usage.forApp(pool, 4, 7, { now: 1 });
  assert.equal(reads, 3, 'another window or app is its own read');
  assert.equal((await usage.forApp(pool, 3, 7, { now: usage.CACHE_MS })).people, 4, 'read again once the minute is up');
});

test('the query reads only what hearts and plays already keep, without test accounts', () => {
  const sql = usage.USAGE_SQL;
  const tables = [...sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(tables)].sort(),
    ['app_activity', 'app_hearts', 'app_visitor_plays', 'days', 'member', 'per_user', 'users'].sort());
  assert.match(sql, /generate_series\(CURRENT_DATE - \(\$2::int - 1\), CURRENT_DATE, interval '1 day'\)/, 'every day of the window, the empty ones too');
  assert.match(sql, /aa\.date > CURRENT_DATE - \$2::int/);
  assert.equal((sql.match(/is_synthetic IS NOT TRUE/g) || []).length, 4);
  assert.match(sql, /FROM per_user WHERE days_used > 1\) AS returning/);
  assert.doesNotMatch(sql, /username|email/);
  assert.match(sql, /pa\.date > CURRENT_DATE - 2 \* \$2::int\s+AND pa\.date <= CURRENT_DATE - \$2::int/, 'the window before ends where this one starts');
});

test('the route: signed in, able to see the project, and a member of it', () => {
  const route = read('src/routes/app-usage.js');
  assert.match(route, /router\.get\('\/api\/apps\/:slug\/usage'/);
  assert.match(route, /if \(!req\.user\?\.id\) return res\.status\(401\)/);
  assert.match(route, /appAccess\.getAppForUser\(\s*pool, req\.params\.slug, req\.user, 'view', appAccess\.ACCESS_COLUMNS\s*\);\s*if \(!app\) return res\.status\(404\)/,
    'a project the viewer cannot see is not disclosed');
  assert.match(route, /if \(!req\.user\.isAdmin && !\(await communities\.isMember\(pool, app\.id, req\.user\.id\)\)\) \{\s*return res\.status\(403\)\.json\(\{ error: 'members_only' \}\);/);
  assert.match(route, /if \(app\.self_hosted\) return res\.json\(appUsage\.empty\(days\)\);/, 'the platform has no app: empty, not an error');
  assert.match(route, /res\.set\('Cache-Control', 'private, max-age=60'\)/);
  assert.match(read('server.js'), /app\.use\(appUsageRoutes\(config\)\);/);
});

test('the sheet: one row of Settings & rules opens it, never on the platform’s own project', () => {
  const frame = read('frontend/src/features/dev-board/actions-row.tsx');
  assert.match(frame, /\{selfHosted \? null : \(\s*<PlusRow\s+data-plus="usage"\s+icon=\{<ChartBarIcon className=\{PLUS_ICON_CLS\} aria-hidden="true" \/>\}\s+title=\{t\('project:menu\.usage\.title'\)\}\s+sub=\{t\('project:menu\.usage\.sub'\)\}\s+onClick=\{\(\) => \{ callAppView\('_closePlusMenu'\); setUsageOpen\(true\); \}\}/);
  assert.match(frame, /usageOpen && appData\?\.slug && !selfHosted \? createPortal\(<UsageSheet /);
  assert.deepEqual([message('project:menu.usage.title'), message('project:menu.usage.sub')], ['Usage', 'How much it was used, day by day']);
});

test('the sheet draws the days as bars for the eye and as words for a screen reader', () => {
  const sheet = read('frontend/src/features/popularity/usage-sheet.tsx');
  assert.match(sheet, /useSheet\(\{ kind: 'modal', onClose \}\)/);
  assert.match(sheet, /<Tabs kind="radio" look="segment" size="md" fill values=\{USAGE_WINDOWS\}/);
  assert.match(sheet, /className="mt-2 flex h-24 items-end gap-px" aria-hidden="true"/, 'the bars are a picture');
  assert.match(sheet, /<ul className="sr-only">\s*\{usage\.daily\.map\(\(d\) => \(\s*<li key=\{d\.day\}>\{t\('project:usage\.days\.day', \{ day: dayLabel\(d\.day\), count: d\.plays \}\)\}<\/li>/);
  assert.match(sheet, /fetch\(`\/api\/apps\/\$\{encodeURIComponent\(slug\)\}\/usage\?days=/);
  assert.doesNotMatch(sheet, /gray-|indigo-/);
  assert.equal(message('project:usage.lead'), 'Counts only. Nobody is named.');
  assert.equal(message('project:usage.none.week'), 'Nobody used it in the last 7 days.');
});

test('the sheet says which way plays went, and the time once there is one', () => {
  const sheet = read('frontend/src/features/popularity/usage-sheet.tsx');
  assert.match(sheet, /if \(!previous\) return 'first';\s*if \(plays > previous\) return 'up';\s*return plays < previous \? 'down' : 'same';/);
  assert.match(sheet, /\{usage\.plays \|\| usage\.previousPlays \? \(/, 'an app nobody used in either span has no trend');
  assert.match(sheet, /note=\{usage\.visitSeconds \? t\('project:usage\.time\.note'\) : t\('project:usage\.time\.few'\)\}/);
  assert.equal(message('project:usage.trend.up_other'), 'Up from {{count}} plays in the {{days}} days before.');
  assert.equal(message('project:usage.trend.first.week'), 'No plays in the 7 days before.');
  assert.equal(message('project:usage.time.few'), 'Shown once 3 signed-in people have used it');
});
