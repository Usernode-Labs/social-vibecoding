'use strict';

// The live drafts routes (src/routes/live-drafts.js): every one is the
// signed-in person's own and checks its input; a thread about Homeroom
// itself is offered a draft to its admins only (#6961), and never when the
// app is another self-hosted one; writes are refused unless the Homeroom
// page itself sent them; and each write hands the service (stood in for
// here, src/services/live-drafts.js has its own suite) the person and the
// thread or draft it names (and, 24 Nov 2026, the proposal a draft starts
// from; 4 Dec 2026, the title a new draft is given). 4 Dec 2026: Undo is a
// write like the others, gated the same way.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const poolModule = require('../src/db/pool');
const liveDrafts = require('../src/services/live-drafts');

test('the live drafts routes', async (t) => {
  const threads = new Map([[9, { slug: 'gym', self_hosted: false }], [10, { slug: 'usernode-self', self_hosted: false }], [11, { slug: 'plat', self_hosted: true }]]);
  const pool = {
    async query(sql, params) {
      if (/FROM private_threads pt JOIN apps a/.test(sql)) {
        const row = threads.get(Number(params[0]));
        return { rows: row && params[1] === 7 ? [row] : [] };
      }
      return { rows: [] };
    },
  };
  const realGetPool = poolModule.getPool;
  poolModule.getPool = () => pool;
  const real = { ...liveDrafts };
  const calls = [];
  const freshened = [];
  let undoAnswer = { status: 200, body: { ok: true, draft: { id: 3 }, undone: { summary: 'Dark mode' } } };
  let catchUpAnswer = { status: 200, body: { ok: true, draft: { id: 3 } } };
  const draftRow = { id: 3, state: 'open', live_state: 'live', session_id: 5, root_message_id: 9, app_slug: 'gym', app_name: 'Gym', edits: 1 };
  Object.assign(liveDrafts, {
    forThread: async ({}, { userId, rootId }) => (userId === 7 && rootId === 9 ? draftRow : null),
    enabled: async () => true,
    // 24 Nov 2026: and the proposal it starts from, when one is named.
    open: async (_p, _c, args) => {
      calls.push(['open', args.user.id, args.rootId, ...(args.proposalNumber ? [args.proposalNumber] : []),
        ...('title' in args ? [{ title: args.title }] : [])]);
      return { status: 200, body: { ok: true } };
    },
    // 4 Dec 2026: Undo of the draft's newest change; `undoAnswer` is what the service says.
    undoLast: async (_p, _c, args) => { calls.push(['undo', args.user.id, args.draftId]); return undoAnswer; },
    // Request 7506: a read notes main's head for the draft; the button brings it in.
    freshen: async (_p, _c, args) => { freshened.push(args.draft?.id || null); },
    catchUp: async (_p, _c, args) => {
      calls.push(['catch-up', args.user.id, args.draftId, (args.resolved || []).length]);
      return catchUpAnswer;
    },
    propose: async (_p, _c, args) => { calls.push(['propose', args.user.id, args.draftId, args.title]); return { status: 200, body: { ok: true } }; },
    close: async (_p, args) => { calls.push(['close', args.user.id, args.draftId]); return { status: 200, body: { ok: true } }; },
    // 20 Nov 2026 (C): Update proposal.
    updateProposal: async (_p, _c, args) => { calls.push(['update', args.user.id, args.draftId]); return { status: 200, body: { ok: true } }; },
    byId: async (_p, id, { userId } = {}) => (Number(id) === 3 && (!userId || userId === 7) ? draftRow : null),
    syncPreview: async () => { calls.push(['sync']); return { ok: true, synced: true }; },
  });
  const { liveDraftRoutes } = require('../src/routes/live-drafts');
  const app = express();
  app.use((req, _res, next) => {
    if (req.headers['x-test-user']) req.user = { id: Number(req.headers['x-test-user']), username: 'evan', isAdmin: req.headers['x-test-admin'] === '1' };
    next();
  });
  app.use(liveDraftRoutes({ selfAppSlug: 'usernode-self' }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => {
    server.close();
    poolModule.getPool = realGetPool;
    Object.assign(liveDrafts, real);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, { user = 7, site = 'same-origin', body, admin = false } = {}) => fetch(`${base}${path}`, {
    method,
    headers: {
      ...(user ? { 'x-test-user': String(user) } : {}),
      ...(admin ? { 'x-test-admin': '1' } : {}),
      ...(site ? { 'sec-fetch-site': site } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  await t.test('reads: signed in, a thread named, Homeroom itself only to its admins', async () => {
    assert.equal((await call('GET', '/api/live-drafts?rootId=9', { user: null })).status, 401);
    assert.equal((await call('GET', '/api/live-drafts')).status, 400);
    const mine = await (await call('GET', '/api/live-drafts?rootId=9')).json();
    assert.deepEqual([mine.enabled, mine.draft.id, mine.draft.live], [true, 3, 'live']);
    assert.equal(freshened.at(-1), 3, 'a read notes main\'s head for the draft (request 7506)');
    // #6961: the platform, by its slug, to an admin; not to anyone else.
    assert.equal((await (await call('GET', '/api/live-drafts?rootId=10', { admin: true })).json()).enabled, true, 'the platform to its admin');
    assert.equal((await (await call('GET', '/api/live-drafts?rootId=10')).json()).enabled, false, 'the platform to anyone else');
    assert.equal((await (await call('GET', '/api/live-drafts?rootId=11', { admin: true })).json()).enabled, false, 'a self-hosted app, admins included');
    assert.equal((await (await call('GET', '/api/live-drafts?rootId=11')).json()).enabled, false, 'a self-hosted app');
    const other = await (await call('GET', '/api/live-drafts?rootId=9', { user: 8 })).json();
    assert.deepEqual([other.enabled, other.draft], [false, null], 'someone else\'s thread');
  });

  await t.test('writes: only from the Homeroom page, with the person and what they name', async () => {
    assert.equal((await call('POST', '/api/live-drafts', { site: 'cross-site', body: { rootId: 9 } })).status, 403);
    assert.equal((await call('POST', '/api/live-drafts', { body: {} })).status, 400);
    assert.equal((await call('POST', '/api/live-drafts', { body: { rootId: 9 } })).status, 200);
    assert.equal((await call('POST', '/api/live-drafts/3/propose', { body: { title: 'Bigger button' } })).status, 200);
    assert.equal((await call('POST', '/api/live-drafts/3/update', { site: 'cross-site' })).status, 403);
    assert.equal((await call('POST', '/api/live-drafts/3/update')).status, 200);
    assert.equal((await call('POST', '/api/live-drafts/x/update')).status, 404);
    assert.equal((await call('POST', '/api/live-drafts/3/close')).status, 200);
    assert.equal((await call('POST', '/api/live-drafts/x/close')).status, 404);
    const preview = await (await call('POST', '/api/live-drafts/3/preview')).json();
    assert.deepEqual([preview.ok, preview.synced], [true, true]);
    assert.equal((await call('POST', '/api/live-drafts/3/preview', { user: 8 })).status, 404, 'not theirs');
    assert.deepEqual(calls, [['open', 7, 9], ['propose', 7, 3, 'Bigger button'], ['update', 7, 3], ['close', 7, 3], ['sync']]);
  });

  // 24 Nov 2026: a draft can start from a proposal, named by its PR number;
  // the service reads it in the thread's project (live-drafts.js open).
  await t.test('open: a proposal named by its PR number goes to the service; anything else is refused', async () => {
    calls.length = 0;
    assert.equal((await call('POST', '/api/live-drafts', { body: { rootId: 9, proposal: 142 } })).status, 200);
    assert.equal((await call('POST', '/api/live-drafts', { body: { rootId: 9, proposal: '143' } })).status, 200);
    const bad = await call('POST', '/api/live-drafts', { body: { rootId: 9, proposal: 'x' } });
    assert.deepEqual([bad.status, (await bad.json()).error], [400, 'bad_proposal']);
    assert.equal((await call('POST', '/api/live-drafts', { body: { rootId: 9, proposal: -1 } })).status, 400);
    assert.deepEqual(calls, [['open', 7, 9, 142], ['open', 7, 9, 143]]);
  });

  // 4 Dec 2026: a new draft can be given a title; the service keeps it plain.
  await t.test('open: a title goes to the service as text, and anything else is left out', async () => {
    calls.length = 0;
    // Another person, so this file's writes stay under one person's hourly limit.
    const as = { user: 12 };
    assert.equal((await call('POST', '/api/live-drafts', { ...as, body: { rootId: 9, title: 'Dark mode' } })).status, 200);
    assert.equal((await call('POST', '/api/live-drafts', { ...as, body: { rootId: 9, title: 'Wider rows', proposal: 142 } })).status, 200);
    assert.equal((await call('POST', '/api/live-drafts', { ...as, body: { rootId: 9, title: { a: 1 } } })).status, 200);
    assert.equal((await call('POST', '/api/live-drafts', { ...as, body: { rootId: 9, title: '   ' } })).status, 200);
    assert.deepEqual(calls, [
      ['open', 12, 9, { title: 'Dark mode' }], ['open', 12, 9, 142, { title: 'Wider rows' }], ['open', 12, 9], ['open', 12, 9],
    ]);
  });

  // 4 Dec 2026: the draft's newest change taken back (live-drafts.js undoLast).
  await t.test('undo: signed in, from the Homeroom page, a draft named; the service\'s answer is the route\'s', async () => {
    calls.length = 0;
    assert.equal((await call('POST', '/api/live-drafts/3/undo', { user: null })).status, 401);
    assert.equal((await call('POST', '/api/live-drafts/3/undo', { site: 'cross-site' })).status, 403);
    const bad = await call('POST', '/api/live-drafts/x/undo');
    assert.deepEqual([bad.status, await bad.json()], [404, { ok: false, error: 'no_draft' }]);
    assert.deepEqual(calls, [], 'none of those reached the service');
    const done = await call('POST', '/api/live-drafts/3/undo');
    assert.deepEqual([done.status, await done.json()], [200, { ok: true, draft: { id: 3 }, undone: { summary: 'Dark mode' } }]);
    // Whose draft it is, is the service's to say: the route hands it the person.
    undoAnswer = { status: 404, body: { ok: false, error: 'no_draft', message: 'No open draft of yours.' } };
    const theirs = await call('POST', '/api/live-drafts/3/undo', { user: 8 });
    assert.deepEqual([theirs.status, (await theirs.json()).error], [404, 'no_draft']);
    undoAnswer = { status: 409, body: { ok: false, error: 'nothing_to_undo', message: 'There is nothing to undo in this draft.' } };
    const nothing = await call('POST', '/api/live-drafts/3/undo');
    assert.deepEqual([nothing.status, await nothing.json()],
      [409, { ok: false, error: 'nothing_to_undo', message: 'There is nothing to undo in this draft.' }]);
    assert.deepEqual(calls, [['undo', 7, 3], ['undo', 8, 3], ['undo', 7, 3]]);
  });

  // Request 7506: the one button that brings main's new version in.
  await t.test('catch-up: signed in, from the Homeroom page, only the owner, and resolved files passed through', async () => {
    calls.length = 0;
    assert.equal((await call('POST', '/api/live-drafts/3/catch-up', { user: null })).status, 401);
    assert.equal((await call('POST', '/api/live-drafts/3/catch-up', { site: 'cross-site' })).status, 403);
    const bad = await call('POST', '/api/live-drafts/x/catch-up');
    assert.deepEqual([bad.status, await bad.json()], [404, { ok: false, error: 'no_draft' }]);
    assert.deepEqual(calls, [], 'none of those reached the service');
    assert.equal((await call('POST', '/api/live-drafts/3/catch-up')).status, 200);
    // Whose draft it is, is the service's to say: it is handed the person.
    catchUpAnswer = { status: 404, body: { ok: false, error: 'no_draft', message: 'No open draft of yours.' } };
    assert.equal((await call('POST', '/api/live-drafts/3/catch-up', { user: 8 })).status, 404);
    // A conflict names the files, and the resolved files go through bounded.
    catchUpAnswer = { status: 409, body: { ok: false, error: 'conflict', message: 'The new version changes the same files: app.js.', files: ['app.js'] } };
    const conflict = await call('POST', '/api/live-drafts/3/catch-up', {
      user: 13,
      body: { resolved: [{ path: 'app.js', content: 'combined' }, { path: 'bad.js' }, { path: 'x.js', content: 7 }] },
    });
    assert.deepEqual([conflict.status, (await conflict.json()).files], [409, ['app.js']]);
    assert.deepEqual(calls, [['catch-up', 7, 3, 0], ['catch-up', 8, 3, 0], ['catch-up', 13, 3, 1]]);
  });
});
