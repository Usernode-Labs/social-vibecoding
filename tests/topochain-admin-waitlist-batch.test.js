// The admin waitlist's search box and batch-admit tool.
//
//   - GET /api/v4/admin/waitlist?q=   (and export-csv?q=) — search by address
//     or linked username.
//   - POST /api/v4/admin/waitlist/resolve — a pasted list of addresses,
//     resolved to what each one is on the waitlist. Reads only.
//   - POST /api/v4/admin/waitlist/bulk-release — admit many rows at once.
//
// Same "fake Postgres" idiom as tests/topochain-admin-waitlist-api.test.js,
// through the FULL composer app so the router-wide adminReadGate runs too.
// The search's SQL itself (the ILIKE, the ESCAPE, the username EXISTS) is
// validated against a real parser by `npm run lint:sql` only as far as its
// dynamic-baseline entry goes; what this file pins is that the typed text
// only ever reaches the database as a bound parameter, and at the right
// placeholder for each of the three queries that share the clause.
//
// Run with: node --test tests/topochain-admin-waitlist-batch.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const poolMod = require('../src/db/pool');
let currentMockPool = null;
poolMod.getPool = () => currentMockPool;

// The route calls waitlist.releaseWaitlistSignup through the module object,
// so a test can stand in for it; the release itself (access grant, account
// backfill) is services/waitlist.js's own, and tested with it.
const waitlistService = require('../src/services/waitlist');
const realRelease = waitlistService.releaseWaitlistSignup;
const realGrant = waitlistService.grantPlatformAccess;
const realRowsForGrant = waitlistService.releaseRowsForGrant;
const realReleaseText = waitlistService.sendReleaseText;

const { topochainAdminRoutes } = require('../src/routes/topochain/admin');
const { RESOLVE_MAX, BULK_ADMIT_MAX } = require('../src/routes/topochain/admin/waitlist');
const { renderComponent, loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const SCREEN = 'frontend/src/features/admin/topochain/waitlist.tsx';
const screenSource = fs.readFileSync(path.join(ROOT, SCREEN), 'utf8');

// ─── Fixtures + mock pool ───────────────────────────────────────────────

let signupRows;
let accountRows;
let settings;
let dueRows = [];
const seen = [];

function resetFixtures() {
  signupRows = [
    { id: 1, email: 'waiting@example.invalid', released_at: null, confirmed_at: new Date(), linked_username: 'waiter', has_platform_access: false },
    { id: 2, email: 'unconfirmed@example.invalid', released_at: null, confirmed_at: null, linked_username: null, has_platform_access: null },
    { id: 3, email: 'in@example.invalid', released_at: new Date(), confirmed_at: new Date(), linked_username: null, has_platform_access: null },
  ];
  accountRows = [
    { email: 'member@example.invalid', username: 'member', has_platform_access: true },
    { email: 'stuck@example.invalid', username: 'stuck', has_platform_access: false },
  ];
  settings = {};
  dueRows = [];
}

function collapse(sql) {
  return sql.replace(/\s+/g, ' ').trim();
}

function handleQuery(rawSql, params = []) {
  const sql = collapse(rawSql);
  seen.push({ sql, params });
  // Who is waiting now, and who a "Let them all in" run still has to reach
  // (services/waitlist-open.js); the list's own count is the line after.
  if (sql.startsWith('SELECT COUNT(*)::int AS c FROM waitlist_signups w WHERE w.released_at IS NULL AND NOT EXISTS')) {
    const inRun = (r) => !sql.includes('w.id > $1') || (r.id > params[0] && r.id <= params[1]);
    return { rows: [{ c: signupRows.filter((r) => !r.released_at && inRun(r)).length }] };
  }
  if (sql.startsWith('SELECT COUNT(*)::int AS c FROM waitlist_signups w')) return { rows: [{ c: 0 }] };
  if (sql.startsWith('SELECT w.id, w.email') && sql.includes('LIMIT $1 OFFSET $2')) return { rows: [] };
  if (sql.startsWith('SELECT w.id, w.email') && sql.includes('user_social_identities')) return { rows: [] };
  if (sql.startsWith('SELECT w.id, w.email') && sql.includes('w.email = ANY($1::text[])')) {
    return { rows: signupRows.filter((r) => params[0].includes(r.email)) };
  }
  if (sql.startsWith('SELECT lower(email) AS email, username, has_platform_access FROM users')) {
    return { rows: accountRows.filter((r) => params[0].includes(r.email)) };
  }
  if (sql.startsWith('SELECT os, update_url FROM app_version_configs')) return { rows: [] };
  if (sql === 'SELECT id FROM users WHERE id = $1') return { rows: params[0] === 404 ? [] : [{ id: params[0] }] };
  if (sql.startsWith('SELECT COUNT(*) FILTER (WHERE invite_generation = 0')) return { rows: [{ roots: 0, through_links: 0 }] };
  if (sql.startsWith('SELECT s.value, s.updated_at, u.username AS updated_by FROM platform_settings s')) {
    return { rows: params[0] in settings ? [{ value: settings[params[0]], updated_at: new Date(), updated_by: 'full' }] : [] };
  }
  // The waitlist switch's own reads (services/waitlist-open.js).
  if (sql === 'SELECT value FROM platform_settings WHERE key = $1') {
    return { rows: params[0] in settings ? [{ value: settings[params[0]] }] : [] };
  }
  if (sql.startsWith('SELECT COALESCE(MAX(w.id), 0)::bigint AS max_id')) {
    const waiting = signupRows.filter((r) => !r.released_at);
    return { rows: [{ max_id: String(Math.max(0, ...waiting.map((r) => r.id))), c: waiting.length }] };
  }
  if (sql.startsWith('INSERT INTO platform_settings')) {
    settings[params[0]] = params[1];
    return { rows: [] };
  }
  // The reminders' due list (services/waitlist-reminders.js dueNow).
  if (sql.startsWith('SELECT COUNT(*) FILTER (WHERE w.reminder_1_sent_at IS NULL)::int AS first')) {
    return { rows: [{ first: dueRows.filter((r) => r.reminder === 1).length, last: dueRows.filter((r) => r.reminder === 2).length }] };
  }
  if (sql.startsWith('SELECT w.id, w.email, w.released_at, CASE WHEN w.reminder_1_sent_at IS NULL THEN 1 ELSE 2 END AS reminder')) {
    return { rows: dueRows.slice(0, params[0]) };
  }
  throw new Error(`Unhandled mock query: ${sql}`);
}

function makeMockPool() {
  return {
    query: async (sql, params) => handleQuery(sql, params),
    connect: async () => ({ query: async (sql, params) => handleQuery(sql, params), release: () => {} }),
  };
}

// ─── App ────────────────────────────────────────────────────────────────

let mailed;

function buildApp(role) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (role === 'readonly') req.user = { id: 901, username: 'ro', isAdmin: true, canAdminWrite: false };
    else req.user = { id: 902, username: 'full', isAdmin: true, canAdminWrite: true };
    next();
  });
  // No databaseUrl: the mailer skips its throttle bookkeeping and sends
  // straight to the injected transport, which is what this file counts.
  app.use(topochainAdminRoutes({
    mailTransport: { provider: 'test', send: async (m) => { mailed.push(m); } },
  }));
  return app;
}

async function call(method, url, body, role = 'admin') {
  const server = buildApp(role).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* CSV */ }
    return { status: res.status, body: json, text };
  } finally { server.close(); }
}

test.beforeEach(() => {
  resetFixtures();
  seen.length = 0;
  mailed = [];
  currentMockPool = makeMockPool();
  restoreWaitlist();
});

function restoreWaitlist() {
  waitlistService.releaseWaitlistSignup = realRelease;
  waitlistService.grantPlatformAccess = realGrant;
  waitlistService.releaseRowsForGrant = realRowsForGrant;
  waitlistService.sendReleaseText = realReleaseText;
}

test.after(restoreWaitlist);

// ─── parseEmailList ─────────────────────────────────────────────────────

test('a pasted list splits on lines, commas, semicolons and spaces, in paste order', () => {
  const { entries, skipped, duplicates } = waitlistService.parseEmailList(
    'Jane Doe <Jane@Example.com>, bob@x.io; BOB@x.io\n"carol@y.org"\tmailto:dan@z.co. (eve@q.net) broken@',
  );
  assert.deepEqual(entries.map((e) => e.email),
    ['jane@example.com', 'bob@x.io', 'carol@y.org', 'dan@z.co', 'eve@q.net', null]);
  // The input is kept as typed (minus the wrapping), so an admin can find it.
  assert.equal(entries[0].input, 'Jane@Example.com');
  assert.equal(entries[5].input, 'broken@');
  assert.equal(skipped, 2, '"Jane" and "Doe" have no @ and are skipped, not reported');
  assert.equal(duplicates, 1, 'the upper-case repeat of bob@x.io is dropped');
});

test('an empty or non-string paste has no candidates', () => {
  for (const v of ['', '   \n  ', null, undefined, 42]) {
    assert.deepEqual(waitlistService.parseEmailList(v).entries, [], String(v));
  }
});

// ─── Search ─────────────────────────────────────────────────────────────

test('?q= reaches the database only as a bound, LIKE-escaped parameter', async () => {
  const typed = "o'brien_100%";
  const res = await call('GET', `/api/v4/admin/waitlist?status=pending&q=${encodeURIComponent(`  ${typed} `)}`);
  assert.equal(res.status, 200);
  const count = seen.find((s) => s.sql.startsWith('SELECT COUNT(*)::int AS c'));
  const page = seen.find((s) => s.sql.includes('LIMIT $1 OFFSET $2'));
  for (const { sql } of [count, page]) {
    assert.ok(!sql.includes('brien'), 'the typed text is never spliced into the SQL');
    assert.match(sql, /w\.released_at IS NULL AND \(w\.email ILIKE/, 'the search ANDs onto the status filter');
    assert.match(sql, /su\.username ILIKE/, 'and also searches the linked account’s username');
    assert.match(sql, /ESCAPE '\\'/);
  }
  // The count binds only the search; the page binds LIMIT and OFFSET first.
  assert.deepEqual(count.params, ['%o\'brien\\_100\\%%']);
  assert.match(count.sql, /ILIKE \$1 ESCAPE/);
  assert.equal(page.params.length, 3);
  assert.equal(page.params[2], '%o\'brien\\_100\\%%');
  assert.match(page.sql, /ILIKE \$3 ESCAPE/);
});

test('no ?q= (or a blank one) adds no clause and no parameter', async () => {
  await call('GET', '/api/v4/admin/waitlist?q=%20%20');
  const count = seen.find((s) => s.sql.startsWith('SELECT COUNT(*)::int AS c'));
  const page = seen.find((s) => s.sql.includes('LIMIT $1 OFFSET $2'));
  assert.ok(!count.sql.includes('ILIKE'));
  assert.deepEqual(count.params, []);
  assert.equal(page.params.length, 2);
});

test('Export CSV applies the same search, bound as $1', async () => {
  const res = await call('GET', '/api/v4/admin/waitlist/export-csv?q=acme');
  assert.equal(res.status, 200);
  const q = seen.find((s) => s.sql.includes('user_social_identities'));
  assert.match(q.sql, /ILIKE \$1 ESCAPE/);
  assert.deepEqual(q.params, ['%acme%']);
});

// ─── Resolve ────────────────────────────────────────────────────────────

test('resolve says what each pasted address is, in paste order', async () => {
  const res = await call('POST', '/api/v4/admin/waitlist/resolve', {
    text: 'IN@example.invalid\nwaiting@example.invalid, member@example.invalid stuck@example.invalid '
      + 'nobody@example.invalid unconfirmed@example.invalid not-an-address@',
  });
  assert.equal(res.status, 200);
  const { entries, admit_max: admitMax } = res.body.data;
  assert.deepEqual(entries.map((e) => [e.email, e.match]), [
    ['in@example.invalid', 'admitted'],
    ['waiting@example.invalid', 'waiting'],
    ['member@example.invalid', 'not_found'],
    ['stuck@example.invalid', 'not_found'],
    ['nobody@example.invalid', 'not_found'],
    ['unconfirmed@example.invalid', 'waiting'],
    [null, 'invalid'],
  ]);
  assert.equal(admitMax, BULK_ADMIT_MAX);
  assert.equal(entries[1].signup.id, 1);
  assert.equal(entries[1].signup.linked_username, 'waiter');
  assert.deepEqual(entries[2].account, { username: 'member', has_platform_access: true });
  assert.deepEqual(entries[3].account, { username: 'stuck', has_platform_access: false });
  assert.equal(entries[4].account, null);
  // Only addresses with no waitlist row are looked up as accounts.
  const accounts = seen.find((s) => s.sql.includes('FROM users'));
  assert.deepEqual(accounts.params[0].sort(),
    ['member@example.invalid', 'nobody@example.invalid', 'stuck@example.invalid']);
});

test('resolve refuses an empty paste and one past its bound', async () => {
  const empty = await call('POST', '/api/v4/admin/waitlist/resolve', { text: 'no addresses here' });
  assert.equal(empty.status, 422);
  const list = Array.from({ length: RESOLVE_MAX + 1 }, (_, i) => `p${i}@example.invalid`).join('\n');
  const tooMany = await call('POST', '/api/v4/admin/waitlist/resolve', { text: list });
  assert.equal(tooMany.status, 422);
  assert.match(tooMany.body.error, new RegExp(`at most ${RESOLVE_MAX}`));
  assert.equal(seen.length, 0, 'neither reaches the database');
});

test('resolve and bulk-release are write-admin only', async () => {
  const r = await call('POST', '/api/v4/admin/waitlist/resolve', { text: 'a@example.invalid' }, 'readonly');
  assert.equal(r.status, 403);
  const b = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [1] }, 'readonly');
  assert.equal(b.status, 403);
});

// ─── Bulk release ───────────────────────────────────────────────────────

function fakeRelease({ failOn = [] } = {}) {
  const calls = [];
  waitlistService.releaseWaitlistSignup = async (_pool, id) => {
    calls.push(id);
    if (failOn.includes(id)) throw new Error('boom');
    const row = signupRows.find((r) => r.id === id);
    if (!row) return null;
    if (row.email == null) throw new waitlistService.WaitlistReleaseError('needs_sms', 'Needs SMS (#4096).');
    const newly = row.released_at == null;
    row.released_at = row.released_at || new Date();
    return { id, email: row.email, released_at: row.released_at, linked_user_id: null, more_token: `t${id}`, newly_released: newly };
  };
  return calls;
}

test('bulk-release admits each id, mails only the newly admitted, and reports every outcome', async () => {
  const calls = fakeRelease();
  const res = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [1, '2', 3, 404, 1, 'x'] });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [1, 2, 3, 404], 'deduped, unparseable ids dropped, order kept');
  assert.deepEqual(res.body.data, { admitted: [1, 2], already_admitted: [3], not_found: [404], needs_sms: [], duplicate: [], failed: [] });
  assert.deepEqual(mailed.map((m) => [m.kind, m.to]).sort(), [
    ['waitlist_released', 'unconfirmed@example.invalid'],
    ['waitlist_released', 'waiting@example.invalid'],
  ]);

  // Again: all idempotent, nobody mailed twice.
  mailed = [];
  const again = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [1, 2] });
  assert.deepEqual(again.body.data.admitted, []);
  assert.deepEqual(again.body.data.already_admitted, [1, 2]);
  assert.equal(mailed.length, 0);
});

test('one row failing does not strand the rows already admitted unmailed', async () => {
  fakeRelease({ failOn: [2] });
  const res = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [2, 1] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.failed, [2]);
  assert.deepEqual(res.body.data.admitted, [1]);
  assert.deepEqual(mailed.map((m) => m.to), ['waiting@example.invalid']);
});

// #4223: a phone row (no email) waits on outbound SMS (#4096). A batch
// skips it and says so rather than failing it or the rows around it, and
// the one-row Admit answers with the reason.
test('a phone row is held for SMS: a batch skips it, the one-row Admit refuses it', async () => {
  signupRows.push({ id: 7, email: null, released_at: null, confirmed_at: new Date(), linked_username: 'phoney', has_platform_access: false });
  fakeRelease();
  const res = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [7, 1] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.needs_sms, [7]);
  assert.deepEqual(res.body.data.failed, []);
  assert.deepEqual(res.body.data.admitted, [1]);
  assert.deepEqual(mailed.map((m) => m.to), ['waiting@example.invalid']);
  const one = await call('POST', '/api/v4/admin/waitlist/7/release');
  assert.equal(one.status, 409);
  assert.match(one.body.error, /#4096/);
});

// #4083: a direct grant is a way of letting somebody in like Admit, so it
// sends the same "you're in" mail: once, from the grant that let them in,
// never when a row's own release already sent it, and never to no address.
function fakeGrant({ letIn = true, release }) {
  const calls = { grants: [], rows: [], texts: [] };
  waitlistService.grantPlatformAccess = async (_pool, id, opts) => {
    calls.grants.push([id, opts]);
    return letIn;
  };
  waitlistService.releaseRowsForGrant = async (_pool, id) => {
    calls.rows.push(id);
    return release;
  };
  waitlistService.sendReleaseText = async (_pool, signup) => { calls.texts.push(signup); return false; };
  return calls;
}

test('a direct grant that lets somebody in sends the "you\'re in" mail, once', async () => {
  const calls = fakeGrant({ release: { id: 5, email: 'granted@example.invalid', linked_user_id: 77, more_token: null } });
  const res = await call('POST', '/api/v4/admin/users/77/grant-access');
  assert.equal(res.status, 200);
  assert.deepEqual(calls.grants, [[77, { manualRelease: true }]]);
  assert.deepEqual(calls.rows, [77]);
  assert.deepEqual(mailed.map((m) => [m.kind, m.to]), [['waitlist_released', 'granted@example.invalid']]);
  assert.match(mailed[0].url, /\?login=1$/, 'the account exists, so the mail says sign in');

  // Granting again lets nobody in, so it mails nobody and touches no row.
  mailed = [];
  const again = fakeGrant({ letIn: false, release: { id: 5, email: 'granted@example.invalid', linked_user_id: 77 } });
  assert.equal((await call('POST', '/api/v4/admin/users/77/grant-access')).status, 200);
  assert.deepEqual(again.rows, []);
  assert.equal(mailed.length, 0);
});

test('a direct grant mails nothing when a row\'s release already did, and texts an account with no address', async () => {
  fakeGrant({ release: null });
  assert.equal((await call('POST', '/api/v4/admin/users/78/grant-access')).status, 200);
  assert.equal(mailed.length, 0);

  const calls = fakeGrant({ release: { id: null, email: null, linked_user_id: 79, more_token: null } });
  assert.equal((await call('POST', '/api/v4/admin/users/79/grant-access')).status, 200);
  assert.equal(mailed.length, 0);
  assert.equal(calls.texts.length, 1, 'the SMS hook is told, as for a phone row');
});

test('a direct grant whose notice fails still grants', async () => {
  const calls = fakeGrant({ release: null });
  waitlistService.releaseRowsForGrant = async () => { throw new Error('boom'); };
  const res = await call('POST', '/api/v4/admin/users/80/grant-access');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.has_platform_access, true);
  assert.equal(calls.grants.length, 1);
  assert.equal(mailed.length, 0);
});

// #5971: Admin → Waitlist's Release email switch. Off, admitting still lets
// people in and sends no email; a phone row's text is not the email's switch.
test('with the release email switched off, admitting lets people in and emails nobody', async () => {
  settings.waitlist_release_email = 'false';
  fakeRelease();
  const one = await call('POST', '/api/v4/admin/waitlist/1/release');
  assert.equal(one.status, 200);
  const many = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [2] });
  assert.deepEqual(many.body.data.admitted, [2]);
  const calls = fakeGrant({ release: { id: 5, email: 'granted@example.invalid', linked_user_id: 77, more_token: null } });
  assert.equal((await call('POST', '/api/v4/admin/users/77/grant-access')).status, 200);
  assert.deepEqual(calls.grants, [[77, { manualRelease: true }]], 'the grant itself stands');
  assert.equal(mailed.length, 0);

  const phone = fakeGrant({ release: { id: null, email: null, linked_user_id: 79, more_token: null } });
  assert.equal((await call('POST', '/api/v4/admin/users/79/grant-access')).status, 200);
  assert.equal(phone.texts.length, 1, 'a phone row is still texted');
});

test('the release email switch reads on by default and is saved by a write admin only', async () => {
  const read = await call('GET', '/api/v4/admin/release-email', undefined, 'readonly');
  assert.equal(read.status, 200);
  assert.equal(read.body.data.enabled, true);

  assert.equal((await call('PUT', '/api/v4/admin/release-email', { enabled: false }, 'readonly')).status, 403);
  assert.equal(settings.waitlist_release_email, undefined);
  assert.equal((await call('PUT', '/api/v4/admin/release-email', { enabled: 'no' })).status, 422);

  const saved = await call('PUT', '/api/v4/admin/release-email', { enabled: false });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.enabled, false);
  assert.equal(saved.body.data.updated_by, 'full');
  assert.equal(settings.waitlist_release_email, 'false');
});

// The waitlist's own switch (#6633). What switching it off does to sign-ups
// and to the people waiting, against the real schema:
// tests/waitlist-open-postgres.test.js.
test('the waitlist switch reads on by default, and only a write admin turns it off, saying what happens to the people waiting', async () => {
  const read = await call('GET', '/api/v4/admin/waitlist-enabled', undefined, 'readonly');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.data, {
    enabled: true, updated_at: null, updated_by: null, waiting: 2, admitting: null, release_email: true,
  });

  assert.equal((await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: false, waiting: 'admit' }, 'readonly')).status, 403);
  assert.equal(settings.waitlist_enabled, undefined);
  assert.equal(settings.waitlist_admit_all, undefined);
  assert.equal((await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: 'no' })).status, 422);
  // Off always carries the choice: there is no default for the people waiting.
  assert.equal((await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: false })).status, 422);
  assert.equal((await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: false, waiting: 'all' })).status, 422);
  assert.equal(settings.waitlist_enabled, undefined);

  // Keep them waiting: the switch alone.
  const kept = await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: false, waiting: 'keep' });
  assert.equal(kept.status, 200);
  assert.equal(kept.body.data.enabled, false);
  assert.equal(kept.body.data.updated_by, 'full');
  assert.equal(kept.body.data.waiting, 2);
  assert.equal(kept.body.data.admitting, null);
  assert.equal(settings.waitlist_enabled, 'false');
  assert.equal(settings.waitlist_admit_all, undefined, 'no run was started');
  assert.equal(mailed.length, 0, 'the request itself admits and mails nobody');

  // Let them all in: a stored run for the clock, covering who waits now.
  const admit = await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: false, waiting: 'admit' });
  assert.equal(admit.status, 200);
  assert.deepEqual(JSON.parse(settings.waitlist_admit_all), { lastId: 0, maxId: 2, by: 902 });
  assert.ok(admit.body.data.admitting, 'the run shows as in progress');
  assert.equal(mailed.length, 0, 'the run is the clock\'s, not the request\'s');

  // Back on: the run ends where it stands.
  const on = await call('PUT', '/api/v4/admin/waitlist-enabled', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.data.enabled, true);
  assert.equal(on.body.data.admitting, null);
  assert.equal(settings.waitlist_enabled, 'true');
  assert.equal(settings.waitlist_admit_all, '');
});

test('the Waitlist panel leads the settings, and unticking it asks about the people waiting before anything is switched', () => {
  assert.match(screenSource, /<WaitlistSwitchPanel onChanged=\{onBatchAdmitted\} \/>\s+<StoryLandingPanel \/>/);
  // The setting is a row of the Settings tab's group now, its control a
  // switch in place of a tick box (request 7224).
  assert.match(screenSource, /<SettingRow\s+wrapId="admin-topo-wl-switch"\s+id="admin-topo-wl-switch-enabled"\s+title="New accounts wait to be admitted"/);
  assert.match(screenSource, /checked=\{setting \? setting\.enabled && !asking : null\}\s+onChange=\{toggle\}\s+canEdit=\{canWrite\(\)\}/);
  // Unticking only opens the question; its two buttons carry the choice.
  assert.match(screenSource, /if \(next\) \{\s+setAsking\(false\);\s+if \(!setting\?\.enabled\) save\(\{ enabled: true \}\);\s+return;\s+\}\s+load\(\);\s+setAsking\(true\);/);
  assert.match(screenSource, /id="admin-topo-wl-switch-keep"[^>]+onClick=\{\(\) => save\(\{ enabled: false, waiting: 'keep' \}\)\}/);
  assert.match(screenSource, /id="admin-topo-wl-switch-admit"[^>]+onClick=\{\(\) => save\(\{ enabled: false, waiting: 'admit' \}\)\}/);
  assert.match(screenSource, /Nobody is emailed, because the release email is off\./);
  // The row asks whether its viewer may write as it renders, so the render
  // needs the console it asks (request 7224).
  const window = globalThis.window;
  globalThis.window = { ...(window || {}), AdminTopochain: { canWrite: () => true } };
  try {
    const html = renderComponent(SCREEN, 'WaitlistSwitchPanel', {});
    assert.match(html, /id="admin-topo-wl-switch"/);
    assert.doesNotMatch(html, /admin-topo-wl-switch-ask/, 'nothing is asked until the switch is turned off');
    assert.doesNotMatch(html, /role="switch"/, 'and no switch is offered before the setting is read');
  } finally {
    globalThis.window = window;
  }
});

test('the Release email panel sits beside Landing, and Admit says when nobody is emailed', () => {
  assert.match(screenSource, /<StoryLandingPanel \/>\s+<ReleaseEmailPanel \/>/);
  assert.match(screenSource, /id="admin-topo-wl-release-email-enabled"/);
  assert.match(screenSource, /They will not be emailed: the release email is switched off\./);
  assert.match(screenSource, /Nobody is emailed: the release email is switched off\./);
});

// The waitlist reminders' switch (services/release-mail-setting.js) and an
// admitted row's "Send a reminder now" (services/waitlist-reminders.js; its
// rules against the real schema: tests/waitlist-reminders-postgres.test.js).
test('the Reminders setting reads Dry run by default, takes three modes from a write admin only, and is not the release email\'s', async () => {
  const at = new Date('2026-11-01T09:00:00Z');
  dueRows = [
    { id: 3, email: 'first@example.invalid', released_at: at, reminder: 1 },
    { id: 4, email: 'last@example.invalid', released_at: at, reminder: 2 },
  ];
  const read = await call('GET', '/api/v4/admin/reminder-email', undefined, 'readonly');
  assert.equal(read.status, 200);
  assert.equal(read.body.data.mode, 'dry_run');
  assert.equal(read.body.data.enabled, false, 'Dry run sends nothing');
  // Who is owed one now, by the clock's rules: what On would send.
  assert.deepEqual(read.body.data.due, {
    first: 1, last: 1,
    rows: [
      { id: 3, email: 'first@example.invalid', released_at: '2026-11-01T09:00:00.000+00:00', reminder: 1 },
      { id: 4, email: 'last@example.invalid', released_at: '2026-11-01T09:00:00.000+00:00', reminder: 2 },
    ],
  });
  assert.equal((await call('PUT', '/api/v4/admin/reminder-email', { mode: 'on' }, 'readonly')).status, 403);
  assert.equal(settings.waitlist_reminder_email, undefined);
  assert.equal((await call('PUT', '/api/v4/admin/reminder-email', { enabled: true })).status, 422, 'the old boolean is refused');
  assert.equal((await call('PUT', '/api/v4/admin/reminder-email', { mode: 'sometimes' })).status, 422);
  const on = await call('PUT', '/api/v4/admin/reminder-email', { mode: 'on' });
  assert.equal(on.status, 200);
  assert.equal(on.body.data.mode, 'on');
  assert.equal(on.body.data.enabled, true);
  assert.equal(on.body.data.updated_by, 'full');
  assert.equal(settings.waitlist_reminder_email, 'on');
  const off = await call('PUT', '/api/v4/admin/reminder-email', { mode: 'off' });
  assert.equal(off.body.data.mode, 'off');
  assert.equal(off.body.data.enabled, false);
  // Independent: the release email is still on, and setting it touches only its own key.
  assert.equal((await call('GET', '/api/v4/admin/release-email')).body.data.enabled, true);
  await call('PUT', '/api/v4/admin/release-email', { enabled: false });
  await call('PUT', '/api/v4/admin/reminder-email', { mode: 'dry_run' });
  assert.deepEqual(settings, { waitlist_release_email: 'false', waitlist_reminder_email: 'dry_run' });
});

test('Send a reminder now: a write admin only, and a refusal is the sentence the screen shows', async (t) => {
  const reminders = require('../src/services/waitlist-reminders');
  const asked = [];
  t.mock.method(reminders, 'remindNow', async (_config, _pool, id) => {
    asked.push(id);
    if (id === 7) throw new reminders.ReminderRefused('signed_in', 'They have signed in since they were admitted, so they need no reminder.');
    if (id === 8) throw new reminders.ReminderRefused('had_both', 'They have had both reminders already. There is no third.');
    return { reminder: 1, kind: 'waitlist_reminder', status: 'sent', error: null };
  });
  assert.equal((await call('POST', '/api/v4/admin/waitlist/3/remind', {}, 'readonly')).status, 403);
  assert.deepEqual(asked, [], 'a read-only admin sends nothing');
  const ok = await call('POST', '/api/v4/admin/waitlist/3/remind', {});
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.data, { id: 3, reminder: 1, kind: 'waitlist_reminder', status: 'sent', error: null });
  const refused = await call('POST', '/api/v4/admin/waitlist/7/remind', {});
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { success: false, error: 'They have signed in since they were admitted, so they need no reminder.', code: 'signed_in' });
  assert.equal((await call('POST', '/api/v4/admin/waitlist/8/remind', {})).body.code, 'had_both');
  assert.equal((await call('POST', '/api/v4/admin/waitlist/abc/remind', {})).status, 404);
  assert.deepEqual(asked, [3, 7, 8]);
});

test('the Reminders panel sits beside Release email, and a row\'s details show the admit email, both reminders and the stop', () => {
  // The screen is tabs now: Reminders has a tab of its own, beside the
  // Settings tab that holds Release email, and both are rendered whichever
  // tab is on screen, neither one lazy (request 7224).
  assert.match(screenSource, /<TabPanel tabsId=\{WL_TABS_ID\} tab="reminders" active=\{tab === 'reminders'\}>\s+<ReminderEmailPanel \/>\s+<\/TabPanel>\s+<TabPanel tabsId=\{WL_TABS_ID\} tab="settings" active=\{tab === 'settings'\}>/);
  assert.match(screenSource, /<TabPanel tabsId=\{WL_TABS_ID\} tab="settings" active=\{tab === 'settings'\}>\s+<SettingsGroup[^>]*>\s+<WaitlistSwitchPanel onChanged=\{onBatchAdmitted\} \/>\s+<StoryLandingPanel \/>\s+<ReleaseEmailPanel \/>\s+<\/SettingsGroup>/);
  assert.match(screenSource, /id="admin-topo-wl-reminder-email-mode"/);
  assert.match(screenSource, /id="admin-topo-wl-reminder-due"/);
  assert.match(screenSource, /Dry run: send nothing, list who would get one/);
  assert.match(screenSource, /fetchJson\('\/api\/v4\/admin\/reminder-email'\)/);
  assert.match(screenSource, /send\('POST', `\/api\/v4\/admin\/waitlist\/\$\{row\.id\}\/remind`\)/);
  const at = (iso) => new Date(iso).toISOString();
  const row = {
    id: 3, email: 'in@example.invalid', released_at: at('2026-11-01T09:00:00Z'), confirmed_at: at('2026-10-01T09:00:00Z'),
    invite_email: { status: 'sent', created_at: at('2026-11-01T09:00:01Z') },
    reminders: { first: { sent_at: at('2026-11-03T09:00:00Z'), status: 'sent' }, last: null, stopped_at: null },
  };
  const window = globalThis.window;
  globalThis.window = { ...(window || {}), AdminTopochain: { canWrite: () => true } };
  try {
    const html = renderComponent(SCREEN, 'WaitlistDetails', { row, reload() {} });
    assert.match(html, /Admit email: <\/span>Sent/);
    assert.match(html, /Reminder 1: <\/span>Sent /);
    assert.match(html, /Reminder 2: <\/span>Not sent\./);
    assert.match(html, /Reminders stopped: <\/span>No/);
    assert.match(html, /data-remind-wl="3"[^>]*>Send a reminder now<\/button>/);
    const done = renderComponent(SCREEN, 'WaitlistDetails', {
      row: { ...row, reminders: { ...row.reminders, last: { sent_at: at('2026-11-07T09:00:00Z'), status: 'suppressed_bounce' } } }, reload() {},
    });
    assert.match(done, /Reminder 2: <\/span>[^<]*\(suppressed_bounce\)/);
    assert.doesNotMatch(done, /Send a reminder now/, 'none after both');
    const stopped = renderComponent(SCREEN, 'WaitlistDetails', { row: { ...row, reminders: { ...row.reminders, stopped_at: at('2026-11-04T09:00:00Z') } }, reload() {} });
    assert.match(stopped, /Reminders stopped: <\/span>Yes, from the link in one/);
    assert.doesNotMatch(stopped, /Send a reminder now/);
    const waiting = renderComponent(SCREEN, 'WaitlistDetails', { row: { ...row, released_at: null, reminders: null }, reload() {} });
    assert.doesNotMatch(waiting, /Reminder 1|Send a reminder now/, 'only an admitted row');
  } finally {
    globalThis.window = window;
  }
});

test('bulk-release refuses no ids and more than one batch', async () => {
  const calls = fakeRelease();
  assert.equal((await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids: [] })).status, 422);
  const ids = Array.from({ length: BULK_ADMIT_MAX + 1 }, (_, i) => i + 1);
  const res = await call('POST', '/api/v4/admin/waitlist/bulk-release', { ids });
  assert.equal(res.status, 422);
  assert.match(res.body.error, new RegExp(`at most ${BULK_ADMIT_MAX}`));
  assert.deepEqual(calls, [], 'an oversized batch admits nobody');
});

// The bound exists because admitting mails, and the platform's hourly mail
// ceiling is one budget shared with sign-in codes. A batch must leave most
// of it standing.
test('one batch cannot spend the hourly mail budget sign-in codes share', () => {
  const { DEFAULT_MAX_PER_HOUR } = require('../src/services/mail/rate-limit');
  assert.ok(BULK_ADMIT_MAX <= DEFAULT_MAX_PER_HOUR / 3,
    `a batch of ${BULK_ADMIT_MAX} is too large a share of ${DEFAULT_MAX_PER_HOUR} mails/hour`);
});

// ─── The screen ─────────────────────────────────────────────────────────

const screen = loadTsx(SCREEN);

test('the search box commits on Enter or blur, not on every keystroke', () => {
  assert.match(screenSource, /id: 'admin-topo-wl-search'/);
  assert.match(screenSource, /onBlur=\{\(e\) => commitSearch\(e\.currentTarget\.value\)\}/);
  assert.match(screenSource, /if \(e\.key === 'Enter'\)/);
  // onChange commits only the EMPTY value (clearing the box), never text.
  assert.match(screenSource, /onChange=\{\(e\) => \{ if \(!e\.currentTarget\.value\) commitSearch\(''\); \}\}/);
  assert.match(screenSource, /if \(search && q\) params\.set\('q', q\);/,
    'the search rides filterParams, so Export CSV carries it too');
});

test('Batch admit renders only for a write admin', () => {
  assert.match(screenSource, /toolbar=\{write \? \(\s*<button\s+id="admin-topo-wl-batch"/);
});

test('the batch panel starts empty, with nothing to admit until a lookup', () => {
  const html = renderComponent(SCREEN, 'BatchAdmitPanel', { onClose() {}, onAdmitted() {} });
  assert.match(html, /id="admin-topo-wl-batch-input"/);
  assert.match(html, /id="admin-topo-wl-batch-resolve"[^>]*disabled/, 'Look up waits for a paste');
  assert.ok(!html.includes('admin-topo-wl-batch-admit'), 'no Admit button before a lookup');
});

test('each resolved address reads as a sentence about what it is', () => {
  const { resolvedDetail } = screen;
  assert.match(resolvedDetail({ input: 'x', email: null, match: 'invalid' }), /doesn’t look like an email/);
  assert.match(resolvedDetail({ input: 'a', email: 'a', match: 'not_found', account: null }),
    /Nobody with this address/);
  assert.match(resolvedDetail({
    input: 'a', email: 'a', match: 'not_found', account: { username: 'stuck', has_platform_access: false },
  }), /has an account \(stuck\) without access\. Grant it from Users\./);
  assert.match(resolvedDetail({
    input: 'a', email: 'a', match: 'not_found', account: { username: 'm', has_platform_access: true },
  }), /already has access/);
  assert.match(resolvedDetail({
    input: 'a', email: 'a', match: 'waiting', signup: { id: 1, email: 'a', confirmed_at: null, linked_username: null },
  }), /^Never confirmed their address · no account yet/);
});

test('the lookup summary counts every outcome, and says what it dropped', () => {
  const { resolutionSummary } = screen;
  const line = resolutionSummary({
    entries: [
      { input: 'a', email: 'a', match: 'waiting' },
      { input: 'b', email: 'b', match: 'waiting' },
      { input: 'c', email: 'c', match: 'admitted' },
      { input: 'd', email: 'd', match: 'not_found' },
      { input: 'e', email: null, match: 'invalid' },
    ],
    skipped: 2,
    duplicates: 1,
    admit_max: BULK_ADMIT_MAX,
  });
  assert.equal(line, '5 addresses: 2 waiting · 1 already admitted · 1 not on the waitlist · '
    + '1 not an address. (1 repeat dropped, 2 words without an @ ignored.)');
});

test('a marked duplicate is named in the lookup and left out of its counts', () => {
  const { resolutionSummary, resolvedDetail } = screen;
  const line = resolutionSummary({
    entries: [
      { input: 'a', email: 'a', match: 'waiting' },
      { input: 'b', email: 'b', match: 'duplicate', signup: { id: 2, email: 'b', duplicate_at: '2026-12-01T10:00:00Z' } },
    ],
    skipped: 0,
    duplicates: 0,
    admit_max: BULK_ADMIT_MAX,
  });
  assert.match(line, /1 waiting · 0 already admitted · 0 not on the waitlist · 1 marked duplicate/);
  assert.match(resolvedDetail({
    input: 'b', email: 'b', match: 'duplicate', signup: { id: 2, email: 'b', duplicate_at: '2026-12-01T10:00:00Z' },
  }), /Marked as a duplicate on .*Unmark it in the list to admit it\./);
});

test('the admit outcome says how many marked duplicates were not admitted', () => {
  const { admitOutcomeLine } = screen;
  assert.equal(admitOutcomeLine({
    admitted: [1], already_admitted: [], not_found: [], duplicate: [2, 3], failed: [],
  }), 'Admitted 1 signup. 2 marked as duplicates were not admitted.');
  assert.equal(admitOutcomeLine({
    admitted: [], already_admitted: [], not_found: [], duplicate: [2], failed: [],
  }), 'Admitted 0 signups. 1 marked as a duplicate was not admitted.');
});

test('the admit outcome names everything that did not simply succeed', () => {
  const { admitOutcomeLine } = screen;
  assert.equal(admitOutcomeLine({ admitted: [1, 2], already_admitted: [], not_found: [], failed: [] }),
    'Admitted 2 signups.');
  assert.equal(admitOutcomeLine({ admitted: [1], already_admitted: [3], not_found: [4], failed: [5, 6] }),
    'Admitted 1 signup. 1 was already in. 1 had been deleted from the waitlist. '
    + '2 could not be admitted; look the list up again and retry.');
});

test('an empty search result says it is the search, and how to widen it', () => {
  const { waitlistEmpty } = screen;
  const narrowed = waitlistEmpty({ status: 'pending', only: 'any', q: 'zed' });
  assert.equal(narrowed.title, 'No waiting signup matches “zed”');
  assert.match(narrowed.body, /set the filters to All and Everyone/);
  const wide = waitlistEmpty({ status: 'all', only: 'any', q: 'zed' });
  assert.match(wide.body, /Clear the search to see the rest\.$/);
  // Without a search the old empty states are unchanged.
  assert.equal(waitlistEmpty({ status: 'pending', only: 'any', q: '' }).title, 'Nobody is waiting');
  const dupe = waitlistEmpty({ status: 'duplicate', only: 'any', q: '' });
  assert.equal(dupe.title, 'No signup is marked as a duplicate');
  assert.match(dupe.body, /Mark duplicate on a waiting row/);
  assert.match(waitlistEmpty({ status: 'duplicate', only: 'any', q: 'zed' }).title,
    /No marked duplicate signup matches/);
});
