'use strict';

// `homeroom.people()`: the page's own call (public/usernode-bridge), over
// HTTP, against the platform's answer (src/framework2/people.js), and
// the platform's decision around it. The members themselves come from
// services/user-directory.js, tested in app-members-postgres.test.js.
// test:changed: when public/usernode-bridge/v1/bridge.js (runs the page's SDK)

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const people = require('../src/framework2/people');
const decision = require('../src/framework2-platform/decision');

const members = ['ana', 'Ben', 'benita', 'cleo'].map((username, i) => ({ id: i + 1, username }));

async function serve(t) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    seen.push(req.url);
    const { status, body } = await people.answer({ role: req.headers['x-role'], uri: req.url, lookup: people.among(members) });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { homeroomFor } = await import('../src/framework2/dev-host/node-sdk.ts');
  const url = `http://127.0.0.1:${server.address().port}`;
  return { seen, as: (role) => homeroomFor(url, { headers: { 'x-role': role } }) };
}

const names = (answer) => answer.people.map((p) => p.username);

test('a member lists the project, names stored ids and finds people by the start of a name', async (t) => {
  const { as, seen } = await serve(t);
  const page = as('member');
  assert.deepEqual(await page.people(), { people: members, more: false });
  assert.deepEqual(names(await page.people({ ids: [4, 1, 99] })), ['ana', 'cleo']);
  // The dev host's people have ids far past an account's.
  assert.deepEqual((await people.answer({ role: 'member', uri: '/_homeroom/v1/people?ids=281474976710000', lookup: people.among([{ id: 281474976710000, username: 'dev' }]) })).body.people.length, 1);
  assert.deepEqual(names(await page.people({ search: 'be' })), ['Ben', 'benita']);
  assert.deepEqual(await page.people({ search: 'be', limit: 1 }), { people: [members[1]], more: true });
  assert.deepEqual(names(await as('admin').people({ limit: 2 })), ['ana', 'Ben']);
  const asked = seen.length;
  assert.deepEqual(await page.people({ ids: [] }), { people: [], more: false });
  assert.equal(seen.length, asked, 'nobody to name: nothing is asked');
});

test('somebody the app is shared with is told nobody\'s name, and nobody is looked up for them', async () => {
  const lookup = () => assert.fail('somebody was looked up');
  for (const role of ['guest', 'signed_in']) {
    const ask = async (q) => (await people.answer({ role, visitor: true, uri: `/_homeroom/v1/people${q}`, lookup })).body;
    assert.deepEqual(await ask('?ids=4503599627370495,1'), { people: [{ id: 4503599627370495, username: 'Member' }, { id: 1, username: 'Member' }], more: false });
    assert.deepEqual(await ask(''), { people: [], more: false });
    assert.deepEqual(await ask('?search=an'), { people: [], more: false });
    assert.deepEqual(await ask('?ids=1&search=an'), { people: [], more: false }, 'a search never says who matches');
    assert.equal((await people.answer({ role, visitor: true, uri: '/_homeroom/v1/people?limit=500', lookup })).status, 400);
  }
});

test('only members may read it, and a wrong question is told what is wrong', async (t) => {
  const { as } = await serve(t);
  await assert.rejects(as('guest').people(), { status: 401, code: 'account_required' });
  await assert.rejects(as('signed_in').people(), { status: 403, code: 'join_required' });
  await assert.rejects(as('member').people({ limit: 500 }), { status: 400, code: 'bad_request' });
  await assert.rejects(as('member').people({ ids: ['ana'] }), { status: 400, code: 'bad_request' });
  await assert.rejects(as('member').people({ ids: Array.from({ length: 201 }, (_, i) => i + 1) }), { status: 400 });
});

// The gate asks the platform with the request's address; what comes back.
function reply() {
  const out = { headers: {}, code: 0, text: '' };
  const res = {
    set(name, value) { out.headers[name.toLowerCase()] = value; return res; },
    status(code) { out.code = code; return res; },
    type() { return res; },
    send(text) { out.text = text; return res; },
  };
  return { res, out };
}
const release = { seq: 3, frontendHash: 'a'.repeat(64), declarationsHash: 'b'.repeat(64), oldest: 1, spa: false, db: null };

test('the first-version check sees its own two members, never the project\'s', async () => {
  const { res, out } = reply();
  await decision.probe(res, { appId: 7, sessionId: 5, release, kind: 'people', uri: '/_homeroom/v1/people?ids=2', user: 1 });
  assert.equal(out.code, 200);
  assert.equal(out.headers['x-usernode-kind'], 'people');
  assert.equal(out.headers['x-usernode-pass'], undefined, 'the list needs no pass');
  assert.deepEqual(JSON.parse(out.text), { people: [{ id: 2, username: 'probe2' }], more: false });
});

test('a creator\'s draft lists the real members of the project', async () => {
  const { res, out } = reply();
  const asked = [];
  const pool = { query: async (sql, params) => { asked.push(params); return { rows: [{ id: 9, username: 'maker' }] }; } };
  await decision.creatorDraft(pool, res, { app_id: 7, session_id: 5, creator_id: 9, username: 'maker', release_seq: 3,
    frontend_hash: release.frontendHash, declarations_hash: release.declarationsHash, oldest_api_version: 1, spa: false, draft_db: null },
  { kind: 'people', uri: '/_homeroom/v1/people' });
  assert.equal(asked[0][0], 7);
  assert.deepEqual(JSON.parse(out.text), { people: [{ id: 9, username: 'maker' }], more: false });
});
