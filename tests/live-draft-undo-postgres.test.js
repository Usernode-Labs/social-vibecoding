'use strict';

// 4 Dec 2026: a live draft's title, the list of changes in it, and Undo of
// its newest change (src/services/live-drafts.js open's `title`, describe's
// `changes`, undoLast and its conductor half undoEdit, the `draft.undo`
// operation), against the full PostgreSQL schema. The code host is a
// stand-in that keeps every commit's files, so "put back as it was before
// the change" is read from a real earlier commit: a file the change made is
// deleted, a file it changed gets its earlier text. The preview machine, the
// supervisor, the promote and the conductor are stand-ins recording what
// they were asked; the conductor's runs the real undoEdit.
//
// The rule under all of it: "N changes not in the proposal yet" and each
// change's `inProposal` are one rule, and an undo never makes a change
// pending. A proposal that holds changes 1 and 2 with change 3 undone has
// nothing new, and Update proposal says so.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const liveDrafts = require('../src/services/live-drafts');
const supervisor = require('../src/services/live-draft-supervisor');
const github = require('../src/services/github');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const SHA = (c) => c.repeat(40).slice(0, 40);
const BASE = SHA('1');
const CONFIG = { appRuntime: 'docker', workerJwtSecret: 'w'.repeat(48), selfAppSlug: 'usernode-self' };
// An em dash, never written out here (tests/no-em-dash-in-copy.test.js reads sources).
const EM = String.fromCharCode(0x2014);

test('titleOf: plain text on one line, no em dash, at most 120 characters', () => {
  assert.equal(liveDrafts.titleOf('  Dark   mode\n for the list '), 'Dark mode for the list');
  assert.equal(liveDrafts.titleOf(`Dark mode ${EM} for the list`), 'Dark mode, for the list');
  assert.ok(!liveDrafts.titleOf(`${EM} ${EM}`).includes(EM), 'a dash standing alone goes too');
  assert.equal(liveDrafts.titleOf('x'.repeat(300)).length, 120);
  for (const none of [null, undefined, '', '   ', 7, {}, ['a']]) assert.equal(liveDrafts.titleOf(none), null);
});

test('describe: a title and the changes as the row read them; a row read some other way has none', () => {
  const row = { id: 3, state: 'open', live_state: 'live', root_message_id: 9, app_slug: 'gym', edits: 2 };
  const bare = liveDrafts.describe(row);
  assert.deepEqual([bare.title, bare.changes], [null, []]);
  const full = liveDrafts.describe({
    ...row, title: ' Dark mode ',
    changes: [{ n: 1, summary: 'Bigger   button', inProposal: true }, { n: 2, summary: 'y'.repeat(400), inProposal: false }],
  });
  assert.equal(full.title, 'Dark mode');
  assert.deepEqual(full.changes[0], { n: 1, summary: 'Bigger button', inProposal: true });
  assert.deepEqual([full.changes[1].n, full.changes[1].summary.length, full.changes[1].inProposal], [2, 160, false]);
  // A driver that hands JSON back as text reads the same.
  assert.deepEqual(liveDrafts.describe({ ...row, changes: JSON.stringify([{ n: 4, summary: 'a', inProposal: false }]) }).changes,
    [{ n: 4, summary: 'a', inProposal: false }]);
  assert.deepEqual(liveDrafts.describe({ ...row, changes: 'not json' }).changes, []);
  assert.deepEqual(liveDrafts.changesOf({ changes: [{ summary: 'no number' }, null] }), []);
  // What existed before is still there, as it was.
  assert.deepEqual([bare.edits, bare.proposal, bare.id, bare.state], [2, null, 3, 'open']);
});

test('pushFiles on GitHub: a file given as { path, delete: true } leaves the tree', async (t) => {
  const trees = [];
  github._setOctokitFactoryForTests(() => ({
    rest: {
      git: {
        getRef: async () => ({ data: { object: { sha: 'parent' } } }),
        getCommit: async () => ({ data: { tree: { sha: 'base-tree' } } }),
        createTree: async (args) => { trees.push(args); return { data: { sha: 'new-tree' } }; },
        createCommit: async () => ({ data: { sha: SHA('c') } }),
        updateRef: async () => ({ data: {} }),
      },
    },
  }));
  t.after(() => github._setOctokitFactoryForTests(null));
  const commit = await github.pushFiles('acme', 'gym', [
    { path: 'server.js', content: 'v1' }, { path: 'public/new.css', delete: true },
  ], { branch: 'dev/draft-1', message: 'Undo: Dark mode' });
  assert.equal(commit.sha, SHA('c'));
  assert.equal(trees[0].base_tree, 'base-tree');
  assert.deepEqual(trees[0].tree, [
    { path: 'server.js', mode: '100644', type: 'blob', content: 'v1' },
    { path: 'public/new.css', mode: '100644', type: 'blob', sha: null },
  ]);
});

test('a live draft\'s title, its changes and Undo, against the full PostgreSQL schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'live_draft_undo_' + crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(DSN); url.pathname = '/' + dbName;
  const pool = new Pool({ connectionString: String(url), max: 5 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
  await pool.query(fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8'));

  let seq = 0;
  const user = async () => (await pool.query(
    `INSERT INTO users (username, password) VALUES ($1, 'x') RETURNING id, username`, [`ldu_${++seq}`])).rows[0];
  const owner = await user();
  const project = (await pool.query(
    `INSERT INTO apps (name, slug, created_by, repo_url) VALUES ('ldu-app', 'ldu-app', $1, 'https://github.com/acme/ldu-app') RETURNING *`,
    [owner.id])).rows[0];
  const thread = async (u) => {
    const { rows: [c] } = await pool.query(`INSERT INTO conversations (kind, created_by) VALUES ('direct', $1) RETURNING id`, [u.id]);
    const { rows: [m] } = await pool.query(
      `INSERT INTO conversation_messages (conversation_id, sender_id, content) VALUES ($1, $2, 'make it blue') RETURNING id`, [c.id, u.id]);
    await pool.query(
      `INSERT INTO private_threads (user_id, conversation_id, root_message_id, app_id) VALUES ($1, $2, $3, $4)`,
      [u.id, c.id, m.id, project.id]);
    return m.id;
  };

  // ── Stand-ins ─────────────────────────────────────────────────────────
  // The code host keeps every commit's files, and where each branch is.
  const commits = new Map([[BASE, new Map([['server.js', 'v1'], ['public/index.html', '<p>one</p>']])]]);
  const branches = new Map();
  const calls = { push: [], preview: [], fetch: [], ws: [], operations: [], promote: [] };
  let unreadable = false;
  const treeAt = (ref) => commits.get(ref) || commits.get(branches.get(ref)) || null;
  const host = {
    async getBranchSha(_o, _r, branch) { return branches.get(branch) || BASE; },
    async pushFiles(_o, _r, list, opts) {
      const parent = branches.get(opts.branch) || BASE;
      const tree = new Map(commits.get(parent));
      for (const f of list) { if (f.delete) tree.delete(f.path); else tree.set(f.path, f.content); }
      const sha = crypto.createHash('sha1').update(`${parent}:${calls.push.length}:${opts.message}`).digest('hex');
      commits.set(sha, tree);
      branches.set(opts.branch, sha);
      calls.push.push({ list, opts, sha, parent });
      return { sha };
    },
    async getFileContent(_o, _r, p, ref) { const tree = treeAt(ref); return tree && tree.has(p) ? tree.get(p) : null; },
    async listRepoFiles(_o, _r, ref) {
      const tree = unreadable ? null : treeAt(ref);
      return tree ? { files: [...tree.keys()].map((p) => ({ path: p, size: 1 })) } : null;
    },
    async listChangedFiles(_o, _r, basehead) {
      const [from, to] = basehead.split('...').map(treeAt);
      return [...new Set([...from.keys(), ...to.keys()])].filter((p) => from.get(p) !== to.get(p));
    },
  };
  const lifecycle = {
    async ensureSessionBranch({ pool: p, sessionId, fromSessionId = null }) {
      const branchName = `dev/draft-${sessionId}`;
      await p.query('UPDATE chat_sessions SET branch_name = $2 WHERE id = $1', [sessionId, branchName]);
      if (fromSessionId) {
        const { rows: [src] } = await p.query('SELECT branch_name FROM chat_sessions WHERE id = $1', [fromSessionId]);
        branches.set(branchName, branches.get(src.branch_name) || BASE);
      }
      return { branchName, created: true };
    },
  };
  const previewWorkflow = { async request(args) { calls.preview.push(args); return { status: 'accepted' }; } };
  // The supervisor: it says which commit its files are at, and takes files.
  let preview = null;
  const fakeFetch = async (href, init = {}) => {
    calls.fetch.push({ href, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (!preview) throw new Error('connect ECONNREFUSED');
    const route = href.split(supervisor.CONTROL_PREFIX)[1];
    const [status, body] = route === 'status' ? [200, { ok: true, head: preview.head }] : preview.apply(JSON.parse(init.body));
    return { status, json: async () => body };
  };
  const serve = (head, apply = null) => {
    preview = { head, apply: apply || ((body) => { preview.head = body.head; return [200, { ok: true, bootMs: 5 }]; }) };
  };
  const ws = { pushToUser(id, payload) { calls.ws.push({ id, payload }); return 1; } };
  const platform = { async promoteProposal(args) { calls.promote.push(args); return { status: 200, body: { ok: true, status: 'promoted' } }; } };
  const deps = {
    github: host, sessionLifecycle: lifecycle, previewWorkflow, fetch: fakeFetch, ws, platform,
    dm: { async botAccount() { return { id: 1 }; }, async sendDm() { return { messageId: 1 }; } },
    appAccess: { ...require('../src/services/app-access'), checkAppAccess: async () => true },
    communities: { appNeedsJoin: async () => null },
  };
  // The conductor: `draft.undo` runs the real undoEdit, and `draft.update`
  // records the head the proposal moved to, as its operation does.
  let undoReply = null;
  deps.platformOperations = {
    async request(args) {
      calls.operations.push(args);
      if (args.op === 'draft.undo') {
        if (undoReply) return undoReply;
        return liveDrafts.undoEdit(pool, CONFIG, { draftId: args.input.draftId, userId: args.userId, editId: args.input.editId, deps });
      }
      await pool.query('UPDATE live_drafts SET proposed_head_sha = $2, proposed_at = NOW() WHERE id = $1', [args.input.draftId, args.input.head]);
      return { ok: true, updated: true, rebuilding: false };
    },
  };

  const row = (id) => liveDrafts.byId(pool, id);
  const now = async (id) => liveDrafts.describe(await row(id));
  // The preview machine published the draft's preview, at the draft's head.
  const publish = async (id) => {
    const d = await row(id);
    await pool.query(
      `UPDATE chat_sessions SET staging_url = 'https://x--s1.example', staging_runtime_kind = 'docker',
         staging_runtime_name = $2, staging_commit_sha = $3 WHERE id = $1`, [d.session_id, `usernode-staging-s${d.session_id}`, d.head_sha]);
    await pool.query("UPDATE live_drafts SET live_state = 'live' WHERE id = $1", [id]);
    serve(d.head_sha);
  };
  const openDraft = async (person, extra = {}) => {
    const out = await liveDrafts.open(pool, CONFIG, { user: person, rootId: await thread(person), deps, ...extra });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    await publish(out.body.draft.id);
    return out.body.draft;
  };
  const edit = async (draft, person, files, summary) => {
    const out = await liveDrafts.applyEdit(pool, CONFIG, { draftId: draft.id, userId: person.id, files, summary, deps });
    assert.equal(out.ok, true, JSON.stringify(out));
    return out.head;
  };
  const undo = (draft, person) => liveDrafts.undoLast(pool, CONFIG, { user: person, draftId: draft.id, deps });
  const edits = async (id) => (await pool.query(
    'SELECT id, commit_sha, summary, restored_sha FROM live_draft_edits WHERE draft_id = $1 ORDER BY id', [id])).rows;
  const filesAtHead = async (id) => Object.fromEntries(commits.get((await row(id)).head_sha));

  await t.test('a title is kept on a new draft only, and comes back with the draft', async () => {
    const person = await user();
    const root = await thread(person);
    const out = await liveDrafts.open(pool, CONFIG, { user: person, rootId: root, title: `  Dark   mode ${EM} for the list `, deps });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.draft.title, 'Dark mode, for the list');
    assert.deepEqual(out.body.draft.changes, []);
    assert.equal((await pool.query('SELECT title FROM live_drafts WHERE id = $1', [out.body.draft.id])).rows[0].title, 'Dark mode, for the list');
    // Opened again with another title: the draft that is open keeps its own.
    const again = await liveDrafts.open(pool, CONFIG, { user: person, rootId: root, title: 'Something else', deps });
    assert.deepEqual([again.body.reused, again.body.draft.id, again.body.draft.title], [true, out.body.draft.id, 'Dark mode, for the list']);
    // The thread's read (GET /api/live-drafts?rootId) and the tabs' push say it too.
    assert.equal(liveDrafts.describe(await liveDrafts.forThread(pool, { userId: person.id, rootId: root, deps })).title, 'Dark mode, for the list');
    assert.equal(calls.ws.at(-1).payload.draft.title, 'Dark mode, for the list');
    // Without one, none; and anything that is not text is none.
    const plain = await liveDrafts.open(pool, CONFIG, { user: person, rootId: await thread(person), deps });
    assert.equal(plain.body.draft.title, null);
    await liveDrafts.close(pool, { user: person, draftId: plain.body.draft.id, deps });
    const odd = await liveDrafts.open(pool, CONFIG, { user: person, rootId: await thread(person), title: { a: 1 }, deps });
    assert.equal(odd.body.draft.title, null);
  });

  await t.test('changes: every edit in order, none in a proposal the draft does not have', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }], 'Bigger start button');
    await edit(draft, person, [{ path: 'public/index.html', content: '<p>two</p>' }], 'Notes field');
    const d = await now(draft.id);
    assert.deepEqual(d.changes, [
      { n: 1, summary: 'Bigger start button', inProposal: false },
      { n: 2, summary: 'Notes field', inProposal: false },
    ]);
    assert.deepEqual([d.edits, d.proposal], [2, null], 'what was there before is as it was');
    // The newest thirty, each with its place among all of them.
    await pool.query(
      `INSERT INTO live_draft_edits (draft_id, commit_sha, summary, paths)
       SELECT $1, md5(g::text) || '00000000', 'Change ' || g, ARRAY['server.js'] FROM generate_series(3, 35) g`, [draft.id]);
    const many = (await now(draft.id)).changes;
    assert.equal(many.length, liveDrafts.MAX_CHANGES);
    assert.deepEqual([many[0].n, many[0].summary, many.at(-1).n, many.at(-1).summary], [6, 'Change 6', 35, 'Change 35']);
  });

  await t.test('Undo takes back the newest change: its files as they were, a file it made deleted, the preview told', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }], 'Bigger start button');
    const second = await edit(draft, person, [{ path: 'public/index.html', content: '<p>two</p>' }], 'Notes field');
    const third = await edit(draft, person, [
      { path: 'server.js', content: 'v3 dark' }, { path: 'public/dark.css', content: 'body{background:#000}' },
    ], 'Dark mode');
    assert.deepEqual(await filesAtHead(draft.id), { 'server.js': 'v3 dark', 'public/index.html': '<p>two</p>', 'public/dark.css': 'body{background:#000}' });
    const [, , newest] = await edits(draft.id);
    calls.fetch.length = 0; calls.ws.length = 0; calls.operations.length = 0;
    const pushesBefore = calls.push.length;

    const out = await undo(draft, person);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.deepEqual(Object.keys(out.body), ['ok', 'draft', 'undone']);
    assert.deepEqual([out.body.ok, out.body.undone], [true, { summary: 'Dark mode' }]);
    // The conductor was asked for it, by the change the person saw as newest.
    assert.deepEqual(calls.operations.map((o) => [o.op, o.appId, o.userId, o.input]),
      [['draft.undo', project.id, person.id, { draftId: draft.id, editId: newest.id }]]);
    // One commit on the draft's branch, on top of the change it undoes.
    assert.equal(calls.push.length, pushesBefore + 1);
    const pushed = calls.push.at(-1);
    assert.deepEqual([pushed.opts.branch, pushed.opts.message, pushed.parent], [`dev/draft-${draft.sessionId}`, 'Undo: Dark mode', third]);
    assert.deepEqual(pushed.list, [{ path: 'server.js', content: 'v2' }, { path: 'public/dark.css', delete: true }]);
    assert.deepEqual(await filesAtHead(draft.id), { 'server.js': 'v2', 'public/index.html': '<p>two</p>' }, 'the code is the second change\'s again');
    // The draft: its head is that commit, the change is gone from its list, one edit fewer.
    const d = out.body.draft;
    assert.deepEqual([d.headSha, d.edits, d.live, d.error], [pushed.sha, 2, 'live', null]);
    assert.deepEqual(d.changes, [
      { n: 1, summary: 'Bigger start button', inProposal: false },
      { n: 2, summary: 'Notes field', inProposal: false },
    ]);
    const left = await edits(draft.id);
    assert.deepEqual(left.map((e) => e.summary), ['Bigger start button', 'Notes field'], 'the undo is not an edit itself');
    assert.deepEqual([left[1].commit_sha, left[1].restored_sha], [second, pushed.sha], 'the newest change left knows the commit its code is back at');
    assert.deepEqual((await liveDrafts.editsOf(pool, draft.id)).map((e) => e.commit), left.map((e) => e.commit_sha));
    // The running preview got the same files, from the head it was at.
    const applied = calls.fetch.filter((c) => c.method === 'POST');
    assert.equal(applied.length, 1);
    assert.deepEqual(applied[0].body, {
      files: [{ path: 'server.js', content: 'v2' }, { path: 'public/dark.css', delete: true }], head: pushed.sha,
    });
    // And the person's tabs, as after an edit: reload, with the draft as it stands.
    const told = calls.ws.at(-1);
    assert.deepEqual([told.id, told.payload.type, told.payload.reload, told.payload.draft.edits, told.payload.draft.changes.length],
      [person.id, 'live_draft_changed', true, 2, 2]);

    // Again: the one before it, back to the first change's code.
    const again = await undo(draft, person);
    assert.deepEqual([again.status, again.body.undone.summary, again.body.draft.edits], [200, 'Notes field', 1]);
    assert.deepEqual(await filesAtHead(draft.id), { 'server.js': 'v2', 'public/index.html': '<p>one</p>' });
    // And the first, back to where the draft started; then there is nothing left.
    const first = await undo(draft, person);
    assert.deepEqual([first.status, first.body.draft.edits, first.body.draft.changes], [200, 0, []]);
    assert.deepEqual(await filesAtHead(draft.id), Object.fromEntries(commits.get(BASE)));
    const none = await undo(draft, person);
    assert.deepEqual([none.status, none.body], [409, { ok: false, error: 'nothing_to_undo', message: 'There is nothing to undo in this draft.' }]);
    const empty = await liveDrafts.propose(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(empty.body.error, 'no_edits', 'with every change undone there is nothing to propose');
  });

  await t.test('a change in the vote is not undone here; one made since is, and an undo is never something new for the vote', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }], 'Bigger start button');
    await edit(draft, person, [{ path: 'public/index.html', content: '<p>two</p>' }], 'Notes field');
    await edit(draft, person, [{ path: 'extra.js', content: 'x' }], 'An extra');
    // Undone before Propose: the proposal starts at the undo's commit, and holds both changes left.
    assert.equal((await undo(draft, person)).status, 200);
    await publish(draft.id);
    const proposed = await liveDrafts.propose(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
    let d = proposed.body.draft;
    assert.equal(d.proposal.headSha, d.headSha);
    assert.deepEqual([d.proposal.pending, d.changes.map((c) => c.inProposal)], [0, [true, true]], 'nothing pending right after Propose');
    await pool.query("UPDATE chat_sessions SET status = 'promoted', pr_number = 142 WHERE id = $1", [d.proposal.sessionId]);
    const inVote = await undo(draft, person);
    assert.deepEqual([inVote.status, inVote.body], [409, {
      ok: false, error: 'nothing_to_undo', message: 'That change is already in the vote, so it cannot be undone here.',
    }]);
    assert.equal((await edits(draft.id)).length, 2, 'nothing was taken back');

    // Two changes since: both pending, and only they can be undone.
    await edit(draft, person, [{ path: 'server.js', content: 'v3' }], 'Wider rows');
    await edit(draft, person, [{ path: 'server.js', content: 'v4' }], 'Hover tint');
    d = await now(draft.id);
    assert.deepEqual([d.proposal.pending, d.changes.map((c) => c.inProposal)], [2, [true, true, false, false]]);
    assert.equal((await undo(draft, person)).status, 200);
    d = await now(draft.id);
    assert.deepEqual([d.proposal.pending, d.changes.map((c) => [c.n, c.summary, c.inProposal])],
      [1, [[1, 'Bigger start button', true], [2, 'Notes field', true], [3, 'Wider rows', false]]]);
    // Update proposal moves the proposal to the draft's head, which is the
    // undo's commit: the change left is in it, and nothing reads as pending.
    const updated = await liveDrafts.updateProposal(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.deepEqual(calls.operations.at(-1).input, { draftId: draft.id, sessionId: d.proposal.sessionId, head: d.headSha });
    d = await now(draft.id);
    assert.deepEqual([d.proposal.pending, d.proposal.headSha, d.changes.map((c) => c.inProposal)], [0, d.headSha, [true, true, true]]);
    assert.equal((await liveDrafts.updateProposal(pool, CONFIG, { user: person, draftId: draft.id, deps })).body.error, 'nothing_new');
    assert.equal((await undo(draft, person)).body.error, 'nothing_to_undo', 'it is in the vote now');

    // One more change, undone: the proposal holds everything left, so there
    // is nothing new, though the draft's head moved twice since.
    await edit(draft, person, [{ path: 'server.js', content: 'v5' }, { path: 'made.js', content: 'm' }], 'A mistake');
    assert.equal((await now(draft.id)).proposal.pending, 1);
    const back = await undo(draft, person);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    d = back.body.draft;
    assert.notEqual(d.headSha, d.proposal.headSha, 'the head is the undo\'s commit, not the proposal\'s');
    assert.deepEqual([d.edits, d.proposal.pending, d.changes.map((c) => c.inProposal)], [3, 0, [true, true, true]]);
    assert.deepEqual(await filesAtHead(draft.id), { 'server.js': 'v3', 'public/index.html': '<p>two</p>' });
    const asked = calls.operations.length;
    const nothing = await liveDrafts.updateProposal(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.deepEqual([nothing.status, nothing.body.error], [409, 'nothing_new']);
    assert.equal(calls.operations.length, asked, 'the conductor is not asked to move it');
    // The change the proposal is at keeps its own mark: the next change is pending, alone.
    await edit(draft, person, [{ path: 'server.js', content: 'v6' }], 'Rounder corners');
    d = await now(draft.id);
    assert.deepEqual([d.proposal.pending, d.changes.map((c) => c.inProposal)], [1, [true, true, true, false]]);
  });

  await t.test('refusals: not theirs, closed, switched off, being proposed, changed since, and a start that cannot be read', async () => {
    const person = await user();
    const stranger = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }], 'Bigger start button');
    const pushes = calls.push.length;
    const untouched = async (why) => {
      assert.equal(calls.push.length, pushes, `${why}: nothing committed`);
      assert.deepEqual([(await edits(draft.id)).length, (await row(draft.id)).edits], [1, 1], `${why}: the change is still there`);
    };
    const none = { ok: false, error: 'no_draft', message: 'No open draft of yours.' };

    assert.deepEqual(await undo(draft, stranger), { status: 404, body: none });
    assert.deepEqual(await liveDrafts.undoLast(pool, CONFIG, { user: person, draftId: draft.id + 9999, deps }), { status: 404, body: none });
    assert.equal((await liveDrafts.undoLast(pool, CONFIG, { user: null, draftId: draft.id, deps })).status, 401);
    await untouched('somebody else\'s');

    await liveDrafts.setEnabled(pool, { on: false });
    const off = await undo(draft, person);
    assert.deepEqual([off.status, off.body.error], [503, 'drafts_off']);
    await liveDrafts.setEnabled(pool, { on: true });
    await untouched('switched off');

    // Being put up for a vote right now: what goes up does not change under it.
    await pool.query('UPDATE live_drafts SET proposing_at = NOW() WHERE id = $1', [draft.id]);
    const busy = await undo(draft, person);
    assert.deepEqual([busy.status, busy.body], [409, { ok: false, error: 'proposing', message: 'It is being put up for a vote right now.' }]);
    await pool.query("UPDATE live_drafts SET proposing_at = NOW() - interval '1 hour' WHERE id = $1", [draft.id]);
    await untouched('being proposed');

    // The conductor's half reads it all again. A change that is no longer
    // the newest (a second tap, an edit that landed) undoes nothing.
    const [only] = await edits(draft.id);
    const stale = await liveDrafts.undoEdit(pool, CONFIG, { draftId: draft.id, userId: person.id, editId: only.id + 1000, deps });
    assert.deepEqual([stale.ok, stale.status, stale.code], [false, 409, 'draft_changed']);
    assert.equal((await liveDrafts.undoEdit(pool, CONFIG, { draftId: draft.id, userId: stranger.id, editId: only.id, deps })).status, 404);
    await untouched('changed since');

    // The commit before it cannot be read: never taken as "no file existed".
    unreadable = true;
    const blind = await undo(draft, person);
    unreadable = false;
    assert.deepEqual([blind.status, blind.body], [503, {
      ok: false, error: 'not_undone', message: 'The change could not be undone just now. Try again in a moment.',
    }]);
    await untouched('unreadable');
    // What the conductor refuses is said, not swallowed.
    undoReply = { ok: false, status: 503, code: 'operation_pending', error: 'This is taking longer than usual and will finish on its own.' };
    const pending = await undo(draft, person);
    undoReply = null;
    assert.deepEqual([pending.status, pending.body.error, pending.body.message],
      [503, 'operation_pending', 'This is taking longer than usual and will finish on its own.']);
    await untouched('refused on the conductor');

    // Put away, it is no draft of theirs to change.
    await liveDrafts.close(pool, { user: person, draftId: draft.id, deps });
    assert.deepEqual(await undo(draft, person), { status: 404, body: none });
    assert.equal((await liveDrafts.undoEdit(pool, CONFIG, { draftId: draft.id, userId: person.id, editId: only.id, deps })).status, 404);
    await untouched('closed');
  });

  await t.test('the preview after an undo: built again when it cannot be reached, and an app that does not start is said', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }], 'Bigger start button');
    await edit(draft, person, [{ path: 'server.js', content: 'oops(' }], 'Broken');
    // No preview to reach: the undo is saved, and the preview is built at its commit.
    preview = null;
    calls.preview.length = 0; calls.ws.length = 0;
    const gone = await undo(draft, person);
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.deepEqual([calls.preview.length, calls.preview[0].reason, calls.preview[0].head], [1, 'preview', gone.body.draft.headSha]);
    assert.equal((await row(draft.id)).live_state, 'rebuilding');
    assert.equal(calls.ws.at(-1).payload.reload, false, 'nothing to reload until it is up');
    assert.deepEqual(await filesAtHead(draft.id), { 'server.js': 'v2', 'public/index.html': '<p>one</p>' });
    // A draft whose preview is being built can still undo: an edit is not refused there either.
    serve(gone.body.draft.headSha, () => [200, { ok: false, why: 'exited', log: 'Error: boom' }]);
    const crashed = await undo(draft, person);
    assert.equal(crashed.status, 200, JSON.stringify(crashed.body));
    assert.deepEqual([crashed.body.draft.edits, crashed.body.draft.error], [0, 'The app did not start after the last change was undone.']);
    assert.equal(calls.ws.at(-1).payload.reload, false);
  });

  // Until `draft.undo` is one of this build's platform operations, the commit
  // is made where the route runs when that process may write to the code
  // host, and refused at once where it may not.
  await t.test('with no conductor to ask: undone here by a process that may write to the code host, refused at once by one that may not', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }], 'Bigger start button');
    const listed = require('../src/services/platform-operations').OPERATIONS.has('draft.undo');
    const { platformOperations: _conductor, ...alone } = deps;
    const pushes = calls.push.length;
    if (!listed) {
      const web = await liveDrafts.undoLast(pool, CONFIG, { user: person, draftId: draft.id, deps: { ...alone, processRole: 'web' } });
      assert.deepEqual([web.status, web.body.error, calls.push.length], [503, 'not_undone', pushes]);
      assert.equal((await edits(draft.id)).length, 1, 'nothing was taken back');
      const here = await liveDrafts.undoLast(pool, CONFIG, { user: person, draftId: draft.id, deps: { ...alone, processRole: 'all' } });
      assert.deepEqual([here.status, here.body.undone, here.body.draft.edits, calls.push.length],
        [200, { summary: 'Bigger start button' }, 0, pushes + 1]);
      assert.deepEqual(await filesAtHead(draft.id), Object.fromEntries(commits.get(BASE)));
    }
  });

  await t.test('draft.undo, as the conductor runs it: the author\'s own draft, read again, then the same undo', async (t2) => {
    const person = await user();
    const stranger = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'v2' }, { path: 'made.js', content: 'm' }], 'Bigger start button');
    const [only] = await edits(draft.id);
    const op = liveDrafts.undoOperation;
    const access = require('../src/services/app-access');
    const saved = { check: access.checkAppAccess, list: github.listRepoFiles, read: github.getFileContent, push: github.pushFiles };
    t2.after(() => {
      access.checkAppAccess = saved.check; github.listRepoFiles = saved.list; github.getFileContent = saved.read; github.pushFiles = saved.push;
    });
    let allowed = true;
    access.checkAppAccess = async () => allowed;
    Object.assign(github, { listRepoFiles: host.listRepoFiles, getFileContent: host.getFileContent, pushFiles: host.pushFiles });
    const request = { op: 'draft.undo', appId: project.id, userId: person.id, input: { draftId: draft.id, editId: only.id } };
    const none = { status: 404, code: 'no_draft', error: 'No open draft of yours.' };
    assert.deepEqual(await op.authorize({ pool }, request, stranger), none);
    assert.deepEqual(await op.authorize({ pool }, { ...request, appId: project.id + 1 }, person), none);
    assert.equal((await op.authorize({ pool }, { ...request, input: { draftId: draft.id } }, person)).status, 400);
    allowed = false;
    assert.deepEqual(await op.authorize({ pool }, request, person), none, 'no longer able to change the project');
    allowed = true;
    assert.equal(await op.authorize({ pool }, request, person), null);
    // Each write is a step: kept, a retry does not commit again.
    const kept = new Map();
    const steps = { has: (k) => kept.has(k), async once(k, fn) { if (!kept.has(k)) kept.set(k, await fn()); return kept.get(k); } };
    const pushes = calls.push.length;
    const out = await op.run({ config: CONFIG, pool }, request, person, steps);
    assert.deepEqual([out.ok, out.summary, out.paths, out.since], [true, 'Bigger start button', ['server.js', 'made.js'], only.commit_sha]);
    assert.deepEqual([...kept.keys()], ['push', 'record']);
    const again = await op.run({ config: CONFIG, pool }, request, person, steps);
    assert.deepEqual([again.head, calls.push.length], [out.head, pushes + 1]);
    const d = await row(draft.id);
    assert.deepEqual([d.head_sha, d.edits, (await edits(draft.id)).length], [out.head, 0, 0]);
    assert.deepEqual(await filesAtHead(draft.id), Object.fromEntries(commits.get(BASE)));
    // Asked afresh, the change is gone: nothing more is undone.
    const fresh = await op.run({ config: CONFIG, pool }, request, person, { has: () => false, once: async (_k, fn) => fn() });
    assert.deepEqual([fresh.ok, fresh.status, fresh.code, calls.push.length], [false, 409, 'nothing_to_undo', pushes + 1]);
  });
});
