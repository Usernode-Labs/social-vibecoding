'use strict';
// #6049 item 3: the signed-out report form (/report). The link reader, the
// page and the route's answers, without a database; the queue itself is
// tests/public-report-postgres.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const moderation = require('../src/services/moderation');
const { publicReportRoutes, REASONS } = require('../src/routes/public-report');

test('a Homeroom link is read into what it shows, whatever the host', () => {
  const read = (link) => moderation.parseReportLink(link);
  assert.deepEqual(read('https://my.onhomeroom.com/#app/plant-pal'), { targetType: 'app', target: 'plant-pal' });
  assert.deepEqual(read('https://my.onhomeroom.com/app/plant-pal/workshop?ws=needs'), { targetType: 'app', target: 'plant-pal' });
  assert.deepEqual(read('/#apps/plant-pal'), { targetType: 'app', target: 'plant-pal' });
  assert.deepEqual(read('https://my.onhomeroom.com/#app/plant-pal/dev/issues/12'), { targetType: 'request', target: 'plant-pal/12' });
  assert.deepEqual(read('https://my.onhomeroom.com/#app/plant-pal/dev/proposals/9'), { targetType: 'change', target: 9 });
  assert.deepEqual(read('https://my.onhomeroom.com/#app/plant-pal/dev/shared/9'), { targetType: 'change', target: 9 });
  assert.deepEqual(read('https://my.onhomeroom.com/#app/plant-pal/dev/changes/77'), { targetType: 'change', slug: 'plant-pal', prNumber: 77 });
  assert.deepEqual(read('  https://my.onhomeroom.com/#profile/jo%2Ebe  '), { targetType: 'user', target: 'jo.be' });
  for (const bad of ['', '   ', 'javascript:alert(1)', 'https://my.onhomeroom.com/#homeroom-bot', 'https://my.onhomeroom.com/#messages/4', `https://x/#app/${'a'.repeat(2000)}`]) {
    assert.throws(() => read(bad), { status: 400 }, bad);
  }
  assert.throws(() => read(42), { status: 400 });
});

test('a signed-out notice can name only what anybody may open', () => {
  assert.deepEqual([...moderation.GUEST_TYPES].sort(), ['app', 'change', 'request', 'user']);
  for (const [key] of REASONS) assert.ok(moderation.REASONS.has(key), key);
  assert.equal(REASONS[0][0], moderation.CHILD_SAFETY, 'child safety first, as everywhere a reason is listed');
});

async function serve(t, submitNotice) {
  const original = moderation.submitNotice;
  moderation.submitNotice = submitNotice;
  t.after(() => { moderation.submitNotice = original; });
  const app = express();
  app.use(publicReportRoutes({}, { pool: {}, limiter: (req, res, next) => next() }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: (q = '') => fetch(`${base}/report${q}`),
    post: (fields) => fetch(`${base}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    }),
  };
}

const FILLED = { link: 'https://my.onhomeroom.com/#app/plant-pal', reason: 'spam', detail: 'It sells fake things', email: 'a@example.test', confirm: 'yes' };

test('the form is a page that runs no script and keeps the link it was opened with', async (t) => {
  const site = await serve(t, async () => { throw new Error('not called'); });
  const res = await site.get('?link=%22%3E%3Cscript%3Ex%3C%2Fscript%3E');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /<form method="post" action="\/report" id="public-report-form">/);
  assert.match(html, /value="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/, 'the link is escaped');
  assert.doesNotMatch(html, /<script/);
  for (const name of ['link', 'reason', 'detail', 'email', 'confirm']) assert.match(html, new RegExp(`name="${name}"`), name);
  assert.match(html, /Your email \(optional\)/);
  assert.match(html, /accurate and complete/);
});

test('a sent notice is filed as a signed-out one and answered with its number', async (t) => {
  const calls = [];
  const site = await serve(t, async (pool, input) => { calls.push(input); return { id: 314, received: true }; });
  const res = await site.post(FILLED);
  assert.equal(res.status, 202);
  const html = await res.text();
  assert.match(html, /id="report-received"/);
  assert.match(html, /<strong>314<\/strong>/);
  assert.match(html, /write to the address you gave/);
  assert.equal(typeof calls[0].ip, 'string', 'the address goes to the service, for the per-sender limit');
  delete calls[0].ip;
  assert.deepEqual(calls, [{ link: FILLED.link, reason: 'spam', detail: 'It sells fake things', email: 'a@example.test' }]);
});

test('a refused notice gives the form back, filled in, with what to fix', async (t) => {
  const calls = [];
  const site = await serve(t, async (pool, input) => {
    calls.push(input);
    if (input.reason === 'other') throw new moderation.ModerationError(404, 'Target unavailable');
    if (input.reason === 'scam') throw new moderation.ModerationError(429, 'Reporting limit reached. Please try again later.');
    throw new moderation.ModerationError(400, 'Check the email address.');
  });
  let res = await site.post({ ...FILLED, confirm: '' });
  assert.equal(res.status, 400);
  let html = await res.text();
  assert.match(html, /Please confirm that the report is accurate and complete\./);
  assert.match(html, /It sells fake things<\/textarea>/, 'what was typed is kept');
  assert.equal(calls.length, 0);

  res = await site.post({ ...FILLED, reason: 'other' });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /could not find anything that can be reported at that link/);

  res = await site.post({ ...FILLED, reason: 'scam' });
  assert.equal(res.status, 429);
  html = await res.text();
  assert.match(html, /Reporting limit reached/);
  assert.doesNotMatch(html, /id="public-report-form"/);

  res = await site.post(FILLED);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Check the email address\./);

  // The hidden field: answered as received, nothing filed.
  const before = calls.length;
  res = await site.post({ ...FILLED, website: 'https://spam.example' });
  assert.equal(res.status, 202);
  assert.equal(calls.length, before);
});

test('the form is mounted before sign-in, limited per address, and linked from Home', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const server = read('server.js');
  const mounted = server.indexOf("require('./src/routes/public-report').publicReportRoutes(config)");
  assert.ok(mounted > 0 && mounted < server.indexOf('app.use(authMiddleware(config));'));
  const limits = read('src/middleware/rate-limits.js');
  assert.match(limits, /const publicReportLimiter = makeLimiter\(\{\n  windowMs: 60 \* 60 \* 1000,\n  max: 10,\n  name: 'public-report',\n  shared: true,\n  logIp: false,/);
  assert.match(read('frontend/src/features/home/home-footer.tsx'), /\['home:foot\.link\.report', '\/report'\]/);
  const { message } = require('./lib/platform-i18n');
  assert.equal(message('home:foot.link.report'), 'Report Content');
  assert.match(read('frontend/src/features/admin/admin-moderation.tsx'), /From a signed-out visitor/);
});
