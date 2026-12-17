'use strict';

// Visits to an app's own address (src/services/direct-visits.js): what a
// visit is counted as, and what is never kept. The SQL half is
// tests/direct-visits-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const visits = require('../src/services/direct-visits');
const { message } = require('./lib/platform-i18n');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('a page is its path, with ids and secrets written as *', () => {
  const cases = {
    '/': '/', '': '/', '/b/ferritin': '/b/ferritin', '/b/ferritin/?q=me#x': '/b/ferritin',
    '/b/25-hydroxyvitamin-d': '/b/25-hydroxyvitamin-d', '/elections-2027': '/elections-2027',
    '/orders/48213': '/orders/*', '/i/550e8400-e29b-41d4-a716-446655440000': '/i/*',
    '/invite/aB3dE5fG7hJ9kL': '/invite/*', '/u/ana@example.com': '/u/*', '/u/ana%40example.com': '/u/*',
    '/page.html': '/page.html',
  };
  for (const [uri, page] of Object.entries(cases)) assert.equal(visits.pageOf(uri), page, uri);
  for (const uri of ['/app.js', '/logo.png', '/robots.txt', '/api/books', '/__usernode_access', '/usernode-bridge/v1/bridge.js']) {
    assert.equal(visits.pageOf(uri), null, uri);
  }
});

test('where a visit came from is a host, never an address', () => {
  assert.equal(visits.siteOf('https://www.reddit.com/r/books/comments/1?u=me'), 'reddit.com');
  for (const none of ['', undefined, 'nope', 'android-app://com.x/', 'http://localhost:3000/']) assert.equal(visits.siteOf(none), null);
  assert.equal(visits.siteOf('https://a.onhomeroom.app/x', ['a.onhomeroom.app', 'app.onhomeroom.com']), null);
  assert.equal(visits.siteOf('https://app.onhomeroom.com/', ['a.onhomeroom.app', 'app.onhomeroom.com']), null);
});

test('the visitor is the address before the gate’s own peer', () => {
  const req = (headers) => ({ headers, socket: { remoteAddress: '10.0.0.9' } });
  assert.equal(visits.visitorIp(req({ 'x-usernode-gate': 'kubernetes', 'x-forwarded-for': '203.0.113.7, 10.0.0.4' })), '203.0.113.7');
  assert.equal(visits.visitorIp(req({ 'x-usernode-gate': 'kubernetes', 'x-forwarded-for': '1.1.1.1, 203.0.113.7, 10.0.0.4' })), '203.0.113.7',
    'an entry the visitor wrote is not believed');
  assert.equal(visits.visitorIp(req({ 'x-forwarded-for': '203.0.113.7, 10.0.0.4' })), '10.0.0.9');
});

function recorder() {
  const rows = [];
  return { rows, query: async (sql, params) => { rows.push(params); return { rows: [] }; } };
}
const person = (ip, extra = {}) => ({
  headers: { 'user-agent': 'Mozilla/5.0 Chrome/140', 'x-usernode-gate': 'kubernetes', 'x-forwarded-for': `${ip}, 10.0.0.4`, ...extra },
  socket: { remoteAddress: '10.0.0.9' },
});
const visit = { appId: 5, host: 'a.onhomeroom.app', platformHost: 'app.onhomeroom.com', uri: '/b/x?y=1', key: 'k', now: 0 };

test('one page once a person a day, and nothing written names them', async () => {
  visits._resetForTest();
  const pool = recorder();
  const ana = person('203.0.113.7', { referer: 'https://news.example/post?u=ana' });
  await visits.record(pool, ana, { ...visit, arrived: false });
  assert.deepEqual(pool.rows, [[5, 'from', 'news.example']], 'the hop says only where they came from');
  await visits.record(pool, ana, visit);
  await visits.record(pool, ana, visit);
  assert.deepEqual(pool.rows.slice(1, 2), [[5, 'page', '/b/x']]);
  assert.equal(pool.rows.length, 3, 'the same page again adds nothing');
  assert.match(pool.rows[2][1], /^direct:[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(pool.rows), /203\.0|ana|y=1|\/post/);
  await visits.record(pool, person('203.0.113.8'), visit);
  assert.equal(pool.rows.length, 5, 'somebody else is counted');
});

test('crawlers, files and requests with no browser are not visits', async () => {
  visits._resetForTest();
  const pool = recorder();
  await visits.record(pool, person('203.0.113.7', { 'user-agent': 'Googlebot/2.1' }), visit);
  await visits.record(pool, person('203.0.113.7', { 'user-agent': '' }), visit);
  await visits.record(pool, person('203.0.113.7'), { ...visit, uri: '/sitemap.xml' });
  assert.deepEqual(pool.rows, []);
});

test('a failed count never reaches the page', async () => {
  visits._resetForTest();
  visits.note({ query: async () => { throw new Error('down'); } }, person('203.0.113.7'), visit);
  await new Promise((resolve) => setImmediate(resolve));
});

test('the sheet names a page only once several people opened it', async () => {
  const rows = [
    { kind: 'visit', key: '', visits: '9', busiest: '9' }, { kind: 'page', key: '/', visits: '7', busiest: '5' },
    { kind: 'page', key: '/letter/ana', visits: '12', busiest: '2' },
    { kind: 'from', key: 'news.example', visits: '6', busiest: '6' }, { kind: 'from', key: 'wiki.family.example', visits: '7', busiest: '1' },
  ];
  assert.deepEqual(await visits.forApp({ query: async () => ({ rows }) }, 5, 7), {
    visits: 9, pages: [{ path: '/', visits: 7 }], from: [{ site: 'news.example', visits: 6 }],
  });
});

test('a very long address is cut before it is read', () => {
  const started = Date.now();
  assert.ok(visits.pageOf(`/${'/'.repeat(500_000)}x`).length <= 120);
  assert.ok(Date.now() - started < 100);
});

test('counted at the gate, on an app’s production address, and shown apart from plays', () => {
  const gate = read('src/services/edge-gate.js');
  assert.match(gate, /const noteVisit = \(arrived\) => \{\s*if \(!isProduction\) return;/);
  assert.match(gate, /if \(topNav && !agent\) noteVisit\(true\);/);
  assert.match(read('src/routes/app-usage.js'), /return res\.json\(\{ \.\.\.usage, direct \}\);/);
  const sheet = read('frontend/src/features/popularity/usage-sheet.tsx');
  assert.match(sheet, /data-usage-direct=\{String\(usage\.direct\.visits\)\}/);
  assert.match(message('project:usage.direct.note'), /comes back within 30 days is usually not counted again/);
  assert.doesNotMatch(read('public/usernode-bridge/v1/bridge.js'), /direct-visits|direct_visits/, 'nothing in the page reports a visit');
});
