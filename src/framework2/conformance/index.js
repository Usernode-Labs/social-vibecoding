'use strict';

// The conformance suite of a new-framework app's API (STEP2-BACKEND-DESIGN.md
// B13): HTTP checks of the table API, /me, /live and the functions, run
// against any base URL that serves this directory's project (project/). The
// dev host runs it in tests/framework2-conformance.test.js; the same checks
// run against the real table service, data service and runner behind a
// gate, so a difference between the two is a bug in the dev host.
//
//   const { runConformance, PROJECT_DIR } = require('src/framework2/conformance');
//   const { passed, failed } = await runConformance({ baseUrl, headersFor });
//
// `headersFor(name, role)` answers the headers that make a request come from
// that person (role guest, signed_in, member or admin); the default is the
// dev host's (x-homeroom-dev-as, x-homeroom-dev-role). The suite makes its
// own rows, tagged with a run id, so it may run again on the same database.
//
// From a shell: node src/framework2/conformance/index.js http://127.0.0.1:4400

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { tableAccess, ALLOWED_PAIRS } = require('../declarations');

const PROJECT_DIR = path.join(__dirname, 'project');
const API = '/_homeroom/v1';
const AUDIENCES = Object.freeze(['guest', 'signed_in', 'member', 'owner', 'admin']);
// Who plays each audience: `owner` owns the seeded rows; `member` is
// another member; `admin` is an admin who does not own them.
const CAST = Object.freeze(new Map([
  ['guest', { name: null, role: 'guest' }],
  ['signed_in', { name: 'sam', role: 'signed_in' }],
  ['member', { name: 'ben', role: 'member' }],
  ['owner', { name: 'ana', role: 'member' }],
  ['admin', { name: 'boss', role: 'admin' }],
]));
const PAIRS = [...ALLOWED_PAIRS].flatMap(([read, writes]) => [...writes].map((write) => ({ read, write, table: `p_${read}_${write}` })));

function devHeaders(name, role) {
  if (role === 'guest') return { 'x-homeroom-dev-role': 'guest' };
  return { 'x-homeroom-dev-as': name, 'x-homeroom-dev-role': role };
}

function clientFor(baseUrl, headers) {
  return async function request(method, p, body, extra = {}) {
    const h = { accept: 'application/json', ...headers, ...extra };
    let payload;
    if (body !== undefined) {
      h['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    if (method !== 'GET' && method !== 'HEAD' && !h['x-homeroom-op']) h['x-homeroom-op'] = crypto.randomUUID();
    const res = await fetch(new URL(API + p, baseUrl), { method, headers: h, body: payload });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
    return { status: res.status, body: json, text };
  };
}

const where = (...conds) => conds.map((c) => `where=${encodeURIComponent(c)}`).join('&');

function expectStatus(r, status, what) {
  assert.equal(r.status, status, `${what}: expected ${status}, got ${r.status} ${r.text.slice(0, 300)}`);
}

function expectError(r, status, code, what) {
  expectStatus(r, status, what);
  if (code) assert.equal(r.body && r.body.error && r.body.error.code, code, `${what}: expected code ${code}, got ${r.text.slice(0, 300)}`);
}

/** What a refused write answers (http.rs `may`, then the row's visibility). */
function refusal(t, audience, canRead) {
  if (t.write === 'none' || (t.write === 'admin' && audience !== 'admin')) return [403, 'forbidden'];
  if (audience === 'guest') return [401, 'account_required'];
  if (audience === 'signed_in') return [403, 'join_required'];
  return canRead ? [403, 'forbidden'] : [404, 'not_found'];
}

// ── The checks ───────────────────────────────────────────────────────────

function checks() {
  const list = [];
  const check = (name, fn) => list.push({ name, fn });

  check('/me answers who is asking', async ({ as, ids }) => {
    const g = await as('guest')('GET', '/me');
    expectStatus(g, 200, 'guest /me');
    assert.equal(g.body, null, 'a guest is null');
    for (const audience of ['signed_in', 'member', 'owner', 'admin']) {
      const r = await as(audience)('GET', '/me');
      expectStatus(r, 200, `${audience} /me`);
      const { name, role } = CAST.get(audience);
      assert.equal(r.body.username, name);
      assert.equal(r.body.role, role);
      assert.equal(typeof r.body.id, 'number');
      assert.equal(r.body.id, ids.get(audience));
    }
  });

  check('every preset pair answers every audience as its rule says', async ({ as, ids, run }) => {
    // One row of each table per audience, owned by `owner`, made by a function.
    const seeded = new Map();
    for (const audience of AUDIENCES) {
      const r = await as('admin')('POST', '/f/seed', { owner: ids.get('owner'), label: `${run}-${audience}` });
      expectStatus(r, 200, 'seed');
      seeded.set(audience, r.body);
    }
    for (const t of PAIRS) {
      const access = tableAccess(t.read, t.write);
      for (const audience of AUDIENCES) {
        const call = as(audience);
        const id = seeded.get(audience)[t.table];
        const label = `${run}-${audience}`;
        const what = `${t.table} as ${audience}`;
        const canRead = access.get('read').has(audience);
        // get
        const g = await call('GET', `/t/${t.table}/${id}`);
        if (canRead) {
          expectStatus(g, 200, `${what}: get`);
          assert.equal(g.body.id, id);
          assert.equal(g.body.owner_id, ids.get('owner'));
        } else if (t.read === 'none') expectError(g, 403, 'forbidden', `${what}: get`);
        else expectError(g, 404, 'not_found', `${what}: get`);
        // list and count
        const l = await call('GET', `/t/${t.table}?${where(`label.eq.${label}`)}`);
        const c = await call('GET', `/t/${t.table}/count?${where(`label.eq.${label}`)}`);
        if (t.read === 'none') {
          expectError(l, 403, 'forbidden', `${what}: list`);
          expectError(c, 403, 'forbidden', `${what}: count`);
        } else {
          expectStatus(l, 200, `${what}: list`);
          assert.deepEqual(l.body.rows.map((x) => x.id), canRead ? [id] : [], `${what}: list`);
          expectStatus(c, 200, `${what}: count`);
          assert.equal(c.body.count, canRead ? 1 : 0, `${what}: count`);
        }
        // create
        const made = await call('POST', `/t/${t.table}`, { label: `${run}-made` });
        if (access.get('create').has(audience)) {
          expectStatus(made, 201, `${what}: create`);
          assert.equal(made.body.owner_id, ids.get(audience), `${what}: create stamps owner_id`);
        } else {
          const [s, code] = refusal(t, audience, false);
          expectError(made, s, code, `${what}: create`);
        }
        // update, then delete
        const u = await call('PATCH', `/t/${t.table}/${id}`, { label: `${label}-changed` });
        if (access.get('update').has(audience)) {
          expectStatus(u, 200, `${what}: update`);
          assert.equal(u.body.label, `${label}-changed`);
        } else {
          const [s, code] = refusal(t, audience, canRead);
          expectError(u, s, code, `${what}: update`);
        }
        const d = await call('DELETE', `/t/${t.table}/${id}`);
        if (access.get('delete').has(audience)) {
          expectStatus(d, 200, `${what}: delete`);
          assert.equal(d.body.id, id);
        } else {
          const [s, code] = refusal(t, audience, canRead);
          expectError(d, s, code, `${what}: delete`);
        }
      }
    }
  });

  check('a list pages by cursor, with nulls, in either direction', async ({ as, run }) => {
    const ana = as('owner');
    const batch = `${run}-paging`;
    const names = ['ada', 'Zoe', 'Émile', 'bob', 'Ada', 'emma', 'Ölaf', 'zed', null, 'Bob', 'éclair', 'ab'];
    const rows = [];
    for (let i = 0; i < 23; i++) {
      rows.push({ batch, rank: i % 4 === 0 ? null : (i * 7) % 5, name: names[i % names.length], nat: `item ${(i * 3) % 13}` });
    }
    const made = await ana('POST', '/t/paged', rows);
    expectStatus(made, 201, 'create many');
    assert.equal(made.body.rows.length, 23);
    const all = made.body.rows;
    const collator = new Intl.Collator('und');
    const natural = new Intl.Collator('und', { numeric: true });
    const cmpNullsLast = (a, b, cmp) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : cmp(a, b));
    const num = (a, b) => a - b;
    const cases = [
      ['rank', 4, (a, b) => cmpNullsLast(a.rank, b.rank, num) || a.id - b.id],
      ['-rank', 5, (a, b) => -cmpNullsLast(a.rank, b.rank, num) || b.id - a.id],
      ['-rank,name', 3, (a, b) => -cmpNullsLast(a.rank, b.rank, num) || cmpNullsLast(a.name, b.name, collator.compare) || a.id - b.id],
      ['name', 6, (a, b) => cmpNullsLast(a.name, b.name, collator.compare) || a.id - b.id],
      ['-name', 7, (a, b) => -cmpNullsLast(a.name, b.name, collator.compare) || b.id - a.id],
      ['nat', 5, (a, b) => natural.compare(a.nat, b.nat) || a.id - b.id],
    ];
    for (const [order, limit, cmp] of cases) {
      const want = [...all].sort(cmp).map((r) => r.id);
      const got = [];
      let cursor = null;
      for (let page = 0; page < 30; page++) {
        const q = `${where(`batch.eq.${batch}`)}&order=${encodeURIComponent(order)}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const r = await ana('GET', `/t/paged?${q}`);
        expectStatus(r, 200, `order ${order}`);
        assert.ok(r.body.rows.length <= limit);
        got.push(...r.body.rows.map((x) => x.id));
        cursor = r.body.next;
        if (!cursor) break;
      }
      assert.deepEqual(got, want, `order ${order} in pages of ${limit}`);
    }
    const nulls = await ana('GET', `/t/paged?${where(`batch.eq.${batch}`, 'rank.null.true')}`);
    assert.deepEqual(nulls.body.rows.map((r) => r.id).sort(num), all.filter((r) => r.rank === null).map((r) => r.id).sort(num), 'rank.null.true');
    const ne = await ana('GET', `/t/paged?${where(`batch.eq.${batch}`, 'rank.ne.1')}`);
    assert.deepEqual(ne.body.rows.map((r) => r.id).sort(num), all.filter((r) => r.rank !== 1).map((r) => r.id).sort(num), 'ne keeps nulls');
    const inn = await ana('GET', `/t/paged?${where(`batch.eq.${batch}`, 'rank.in.[1,2]')}`);
    assert.deepEqual(inn.body.rows.map((r) => r.id).sort(num), all.filter((r) => r.rank === 1 || r.rank === 2).map((r) => r.id).sort(num), 'in');
    const gt = await ana('GET', `/t/paged/count?${where(`batch.eq.${batch}`, 'rank.gte.2')}`);
    assert.equal(gt.body.count, all.filter((r) => r.rank !== null && r.rank >= 2).length, 'count with gte');
    const sel = await ana('GET', `/t/paged?${where(`batch.eq.${batch}`)}&select=id,name&limit=1`);
    assert.deepEqual(Object.keys(sel.body.rows[0]).sort(), ['id', 'name']);
    const big = await ana('GET', `/t/paged?limit=201`);
    expectError(big, 400, 'bad_request', 'limit above 200');
  });

  check('values go in and out as the contract writes them', async ({ as, run }) => {
    const ana = as('owner');
    const r = await ana('POST', '/t/paged', { batch: `${run}-values`, day: '2026-12-09', at: '2026-12-09T10:00:00+01:00', rank: 9007199254740991 });
    expectStatus(r, 201, 'create');
    assert.equal(r.body.day, '2026-12-09');
    assert.equal(r.body.at, '2026-12-09T09:00:00.000Z');
    assert.equal(r.body.rank, 9007199254740991);
    assert.match(r.body.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    for (const [row, field] of [
      [{ batch: 'x', day: '2026-02-30' }, 'day'],
      [{ batch: 'x', rank: 1.5 }, 'rank'],
      [{ batch: 'x', rank: 9007199254740992 }, 'rank'],
      [{ batch: 'x', at: 'yesterday' }, 'at'],
      [{ batch: 'x', name: 'x'.repeat(81) }, 'name'],
      [{ batch: 'x', nope: 1 }, 'nope'],
      [{ batch: 'x', owner_id: 1 }, 'owner_id'],
      [{ rank: 1 }, 'batch'],
    ]) {
      const bad = await ana('POST', '/t/paged', row);
      expectError(bad, 400, 'bad_request', `create ${JSON.stringify(row)}`);
      assert.equal(bad.body.error.field, field, `field of ${JSON.stringify(row)}`);
    }
    const up = await ana('PATCH', `/t/paged/${r.body.id}`, { owner_id: 5 });
    expectError(up, 400, 'bad_request', 'update owner_id');
  });

  check('rules: unique, oneOf, min and max', async ({ as, run }) => {
    const ben = as('member');
    const name = `${run}-tag`;
    expectStatus(await ben('POST', '/t/tags', { name }), 201, 'first tag');
    const dup = await ben('POST', '/t/tags', { name });
    expectError(dup, 409, 'conflict', 'a duplicate');
    assert.equal(dup.body.error.field, 'name');
    const color = await ben('POST', '/t/tags', { name: `${name}-c`, color: 'blue' });
    expectError(color, 400, 'bad_request', 'oneOf');
    assert.equal(color.body.error.field, 'color');
    const size = await ben('POST', '/t/tags', { name: `${name}-s`, size: 11 });
    expectError(size, 400, 'bad_request', 'max');
    assert.equal(size.body.error.field, 'size');
  });

  check('a row others point at is in use; refs and zones are checked', async ({ as, run }) => {
    const ben = as('member');
    const g = await ben('POST', '/t/groups', { name: `${run}-g` });
    expectStatus(g, 201, 'group');
    const e = await ben('POST', '/t/entries', { grp: g.body.id, zone: 'Asia/Calcutta' });
    expectStatus(e, 201, 'entry');
    assert.equal(e.body.zone, 'Asia/Kolkata', 'an old zone name is stored as its current one');
    const missing = await ben('POST', '/t/entries', { grp: 2 ** 40 });
    expectError(missing, 400, 'bad_request', 'a ref to no row');
    assert.equal(missing.body.error.field, 'grp');
    const mars = await ben('POST', '/t/entries', { grp: g.body.id, zone: 'Mars/Base' });
    expectError(mars, 400, 'bad_request', 'an unknown zone');
    assert.equal(mars.body.error.field, 'zone');
    const z = await ben('GET', `/t/entries?${where(`grp.eq.${g.body.id}`, 'zone.eq.Asia/Calcutta')}`);
    assert.deepEqual(z.body.rows.map((r) => r.id), [e.body.id], 'a zone filter compares current names');
    expectError(await ben('DELETE', `/t/groups/${g.body.id}`), 409, 'in_use', 'delete a group in use');
    expectStatus(await ben('DELETE', `/t/entries/${e.body.id}`), 200, 'delete the entry');
    expectStatus(await ben('DELETE', `/t/groups/${g.body.id}`), 200, 'delete the group');
    expectError(await ben('GET', `/t/groups/${g.body.id}`), 404, 'not_found', 'the group is gone');
  });

  check('a write sent twice under one operation is done once', async ({ as, run }) => {
    const ben = as('member');
    const op = crypto.randomUUID();
    const name = `${run}-once`;
    const a = await ben('POST', '/t/tags', { name }, { 'x-homeroom-op': op });
    const b = await ben('POST', '/t/tags', { name }, { 'x-homeroom-op': op });
    expectStatus(a, 201, 'first');
    expectStatus(b, 201, 'repeat');
    assert.equal(b.body.id, a.body.id, 'the repeat answers the first row');
    const c = await ben('GET', `/t/tags/count?${where(`name.eq.${name}`)}`);
    assert.equal(c.body.count, 1);
    const other = await ben('POST', '/t/tags', { name: `${name}-2` }, { 'x-homeroom-op': op });
    expectStatus(other, 201, 'another body under the same id is another write');
    assert.notEqual(other.body.id, a.body.id);
    const sam = await as('owner')('POST', '/t/tags', { name }, { 'x-homeroom-op': op });
    expectError(sam, 409, 'conflict', 'another person under the same id is another write');
    const del1 = await ben('DELETE', `/t/tags/${a.body.id}`, undefined, { 'x-homeroom-op': op });
    expectStatus(del1, 200, 'delete');
    const del2 = await ben('DELETE', `/t/tags/${a.body.id}`, undefined, { 'x-homeroom-op': op });
    expectStatus(del2, 200, 'a repeated delete answers as the first');
  });

  check('functions: who may call, input, answers, failures', async ({ as, run }) => {
    expectError(await as('guest')('POST', '/f/echo', { n: 1 }), 401, 'account_required', 'a guest calling a function');
    expectError(await as('signed_in')('POST', '/f/echo', { n: 1 }), 403, 'join_required', 'signed in, not joined');
    expectError(await as('member')('POST', '/f/adminOnly', {}), 403, 'forbidden', 'a member calling an admin function');
    const admin = await as('admin')('POST', '/f/adminOnly', {});
    expectStatus(admin, 200, 'admin function');
    assert.deepEqual(admin.body, { ok: true, user: 'boss', role: 'admin' });
    const ok = await as('member')('POST', '/f/echo', { n: 3, s: 'hey', z: 'Europe/Lisbon', pick: 'a' });
    expectStatus(ok, 200, 'echo');
    assert.deepEqual(ok.body.input, { n: 3, s: 'hey', z: 'Europe/Lisbon', pick: 'a' });
    assert.equal(ok.body.user.username, 'ben');
    assert.equal(ok.body.role, 'member');
    assert.equal(ok.body.fetchRefused, true, 'fetch throws');
    assert.equal(ok.body.intl, false, 'no Intl unless the code names it');
    assert.equal(ok.body.now, true, 'ctx.now is a Date');
    const optional = await as('member')('POST', '/f/echo', { n: 4 });
    assert.deepEqual(optional.body.input, { n: 4 }, 'an optional parameter not sent is absent');
    for (const [input, field] of [[{ n: 'x' }, 'n'], [{}, 'n'], [{ n: 1, s: 'toolong' }, 's'], [{ n: 1, extra: 1 }, 'extra'], [{ n: 1, pick: 'c' }, 'pick'], [{ n: 1, z: 'x'.repeat(65) }, 'z']]) {
      const r = await as('member')('POST', '/f/echo', input);
      expectError(r, 400, 'bad_request', `echo ${JSON.stringify(input)}`);
      assert.equal(r.body.error.field, field, `field of ${JSON.stringify(input)}`);
    }
    expectError(await as('member')('POST', '/f/echo', '{not json'), 400, 'bad_request', 'a body that is not JSON');
    expectError(await as('member')('POST', '/f/echo', '[1]'), 400, 'bad_request', 'an input that is not an object');
    expectError(await as('member')('POST', '/f/nothing', {}), 404, 'not_found', 'an unknown function');
    const refused = await as('member')('POST', '/f/refuse', { code: 'full' });
    expectError(refused, 409, 'full', 'ctx.fail');
    assert.equal(refused.body.error.message, 'Refused: full');
    expectError(await as('member')('POST', '/f/boom', {}), 500, 'function_failed', 'a function that throws');

    // A row a function writes is the caller's unless it names another owner.
    const benId = Number((await as('member')('GET', '/me')).body.id);
    const bossId = Number((await as('admin')('GET', '/me')).body.id);
    const owned = await as('member')('POST', '/f/owner', { batch: `${run}-owner`, other: bossId });
    expectStatus(owned, 200, 'owner');
    assert.deepEqual(owned.body, { owner: benId, named: bossId, role: 'member' }, 'a statement on its own carries the caller');
  });

  check('a function call repeated under one operation runs once', async ({ as, run }) => {
    const ben = as('member');
    const batch = `${run}-tally`;
    const op = crypto.randomUUID();
    const first = await ben('POST', '/f/tally', { batch }, { 'x-homeroom-op': op });
    expectStatus(first, 200, 'first');
    assert.deepEqual(first.body, { n: 1, callersRow: true }, 'the row a transaction inserts is the caller\'s');
    const again = await ben('POST', '/f/tally', { batch }, { 'x-homeroom-op': op });
    assert.deepEqual(again.body, { n: 1, callersRow: true }, 'the repeat gets the first answer');
    const [x, y] = await Promise.all([
      ben('POST', '/f/tally', { batch }, { 'x-homeroom-op': `${op.slice(0, -4)}beef` }),
      ben('POST', '/f/tally', { batch }, { 'x-homeroom-op': `${op.slice(0, -4)}beef` }),
    ]);
    assert.deepEqual(x.body, y.body, 'two at once under one operation answer the same');
    assert.deepEqual(x.body, { n: 2, callersRow: true });
    const next = await ben('POST', '/f/tally', { batch });
    assert.deepEqual(next.body, { n: 3, callersRow: true }, 'a new operation runs');
  });

  check('/live says a change happened, and only that', async ({ baseUrl, headersFor, as, run }) => {
    const ctrl = new AbortController();
    const { name, role } = CAST.get('member');
    const res = await fetch(new URL(`${API}/live`, baseUrl), { headers: { accept: 'text/event-stream', ...headersFor(name, role) }, signal: ctrl.signal });
    try {
      expectStatus({ status: res.status, text: '' }, 200, 'live');
      assert.match(res.headers.get('content-type') || '', /^text\/event-stream/);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let seen = '';
      const until = async (re, ms) => {
        const end = Date.now() + ms;
        while (!re.test(seen)) {
          const left = end - Date.now();
          if (left <= 0) return false;
          const r = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve(null), left))]);
          if (!r || r.done) return re.test(seen);
          seen += dec.decode(r.value, { stream: true });
        }
        return true;
      };
      assert.ok(await until(/retry: 3000/, 3000), 'the stream opens with retry: 3000');
      expectStatus(await as('member')('POST', '/t/tags', { name: `${run}-live` }), 201, 'a write');
      assert.ok(await until(/event: change\ndata: \{\}/, 3000), `a change is signalled: ${JSON.stringify(seen)}`);
      assert.ok(!seen.includes(`${run}-live`), 'the signal carries no data');
    } finally {
      ctrl.abort();
    }
  });

  return list;
}

/**
 * Runs every check against `baseUrl`. Answers { passed: [name], failed:
 * [{ name, message }] }; `log(line)` hears each result.
 */
async function runConformance({ baseUrl, headersFor = devHeaders, log = () => {}, only = null } = {}) {
  if (!baseUrl) throw new Error('runConformance needs the base URL of a server serving the conformance project');
  const run = `c${crypto.randomBytes(4).toString('hex')}`;
  const clients = new Map();
  const as = (audience) => {
    if (!clients.has(audience)) {
      const { name, role } = CAST.get(audience);
      clients.set(audience, clientFor(baseUrl, headersFor(name, role)));
    }
    return clients.get(audience);
  };
  const ids = new Map();
  for (const audience of AUDIENCES) {
    if (audience === 'guest') continue;
    const me = await as(audience)('GET', '/me');
    if (me.status !== 200 || !me.body) throw new Error(`GET /me as ${audience} answered ${me.status} ${me.text.slice(0, 200)}: is ${baseUrl} serving the conformance project?`);
    ids.set(audience, me.body.id);
  }
  const passed = [];
  const failed = [];
  for (const c of checks()) {
    if (only && !only.includes(c.name)) continue;
    try {
      await c.fn({ as, ids, run, baseUrl, headersFor });
      passed.push(c.name);
      log(`ok    ${c.name}`);
    } catch (err) {
      failed.push({ name: c.name, message: err && err.message ? err.message : String(err) });
      log(`FAIL  ${c.name}\n      ${String(err && err.message || err).split('\n').join('\n      ')}`);
    }
  }
  return { passed, failed };
}

module.exports = { runConformance, PROJECT_DIR, devHeaders, checkNames: () => checks().map((c) => c.name) };

if (require.main === module) {
  const baseUrl = process.argv[2];
  runConformance({ baseUrl, log: (l) => process.stdout.write(`${l}\n`) }).then(({ passed, failed }) => {
    process.stdout.write(`${passed.length} passed, ${failed.length} failed\n`);
    process.exit(failed.length ? 1 : 0);
  }, (err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  });
}
