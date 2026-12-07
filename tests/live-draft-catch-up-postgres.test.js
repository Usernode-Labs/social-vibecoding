'use strict';

// Request 7506: a live draft started from main keeps up with the project.
// Against the full PostgreSQL schema: with no edits it moves to main's head
// by itself when a change goes live (branch, base and head, then its
// preview), an edit that lands while it does is kept, a draft with edits is
// told how many changes went live and merges main as one commit (not an
// edit), a conflict changes nothing and names the files, and a draft
// started from a proposal is never moved to main.
//
// The code host and the mirror are stand-ins on an in-memory git model (a
// commit is its files and its parents), so a real two-parent merge and a
// real three-way merge are exercised without GitHub.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');

const liveDrafts = require('../src/services/live-drafts');
const supervisor = require('../src/services/live-draft-supervisor');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const SHA = (c) => c.repeat(40).slice(0, 40);
const BASE = SHA('1');
const CONFIG = { appRuntime: 'docker', workerJwtSecret: 'w'.repeat(48), selfAppSlug: 'usernode-self' };
const hash = (text) => crypto.createHash('sha1').update(text).digest('hex');

test('behindOf: only a draft from main that main has moved past is behind, and conflicts only for that main', () => {
  const row = { built_on_session_id: null, main_sha: SHA('a'), base_sha: BASE, went_live: 2 };
  assert.deepEqual(liveDrafts.behindOf(row), { changes: 2, conflicts: [] });
  assert.equal(liveDrafts.behindOf({ ...row, main_sha: BASE }), null);
  assert.equal(liveDrafts.behindOf({ ...row, built_on_session_id: 9 }), null);
  assert.equal(liveDrafts.behindOf({ ...row, main_sha: null }), null);
  assert.deepEqual(liveDrafts.behindOf({ ...row, catch_up_conflicts: ['a.js'], catch_up_conflicts_sha: SHA('a') }),
    { changes: 2, conflicts: ['a.js'] });
  assert.deepEqual(liveDrafts.behindOf({ ...row, catch_up_conflicts: ['a.js'], catch_up_conflicts_sha: SHA('b') }),
    { changes: 2, conflicts: [] });
});

test('a live draft catches up with the project, against the full PostgreSQL schema', { timeout: 120000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check'); return;
  }
  const dbName = 'live_draft_catch_up_' + crypto.randomBytes(6).toString('hex');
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
    `INSERT INTO users (username, password) VALUES ($1, 'x') RETURNING id, username`, [`ldc_${++seq}`])).rows[0];
  const owner = await user();
  const project = (await pool.query(
    `INSERT INTO apps (name, slug, created_by, repo_url) VALUES ('ldc-app', 'ldc-app', $1, 'https://github.com/acme/ldc-app') RETURNING *`,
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

  // ── An in-memory git: a commit is its files and its parents ────────────
  const commits = new Map();
  const trees = new Map();
  const branches = new Map();
  const blobs = new Map();
  let mainSha = BASE;
  const putCommit = (files, parents, message = 'commit') => {
    const sha = hash(`${message}:${[...files].sort().join('|')}:${parents.join(',')}:${commits.size}`);
    commits.set(sha, { files: new Map(files), parents });
    return sha;
  };
  commits.set(BASE, { files: new Map([['server.js', 'v1'], ['public/index.html', '<p>one</p>']]), parents: [] });
  branches.set('main', BASE);
  const treeOf = (ref) => commits.get(ref.replace(/\^.*$/, '')) || null;
  const filesOf = (ref) => trees.get(ref) || treeOf(ref)?.files || null;
  const isAncestor = (maybe, descendant) => {
    const seen = new Set();
    const walk = (sha) => {
      if (sha === maybe) return true;
      if (seen.has(sha)) return false;
      seen.add(sha);
      return (commits.get(sha)?.parents || []).some(walk);
    };
    return walk(descendant);
  };
  const mergeBase = (a, b) => {
    const fromA = new Set();
    const collect = (sha) => {
      if (fromA.has(sha)) return;
      fromA.add(sha);
      for (const p of commits.get(sha)?.parents || []) collect(p);
    };
    collect(a);
    let found = null;
    const walk = (sha) => {
      if (found || !commits.has(sha)) return;
      if (fromA.has(sha)) { found = sha; return; }
      for (const p of commits.get(sha)?.parents || []) walk(p);
    };
    walk(b);
    return found;
  };
  // ── A three-way line merge, so a file both sides changed in DIFFERENT
  // places merges as git does, rather than being called a conflict ────────
  const hunks = (base, other) => {
    const n = base.length; const m = other.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = base[i] === other[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    let cur = null;
    const change = () => { if (!cur) cur = { start: i, end: i, lines: [] }; };
    let i = 0; let j = 0;
    while (i < n && j < m) {
      if (base[i] === other[j]) { if (cur) { out.push(cur); cur = null; } i += 1; j += 1; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { change(); cur.end = i + 1; i += 1; }
      else { change(); cur.lines.push(other[j]); j += 1; }
    }
    while (i < n) { change(); cur.end = i + 1; i += 1; }
    while (j < m) { change(); cur.lines.push(other[j]); j += 1; }
    if (cur) out.push(cur);
    return out;
  };
  const mergeThreeLines = (base, ours, theirs) => {
    const ho = hunks(base, ours);
    const ht = hunks(base, theirs);
    for (const a of ho) {
      for (const e of ht) {
        const bothInsertSamePlace = a.start === a.end && e.start === e.end && a.start === e.start;
        const overlap = bothInsertSamePlace
          || Math.max(a.start, e.start) < Math.min(a.end, e.end);
        if (overlap) return null;
      }
    }
    const all = [...ho, ...ht].sort((x, y) => x.start - y.start || x.end - y.end);
    const out = []; let at = 0;
    for (const h of all) { out.push(...base.slice(at, h.start), ...h.lines); at = h.end; }
    out.push(...base.slice(at));
    return out.join('\n');
  };
  let advanceFails = false;
  const calls = { push: [], advance: [], preview: [], fetch: [], ws: [], operations: [] };
  const mirror = {
    async ensureMirror() { return 'mirror-dir'; },
    async defaultBranchSha() { return mainSha; },
    async mergeTree(_dir, ours, theirs) {
      const base = mergeBase(ours, theirs);
      const b = filesOf(base) || new Map();
      const o = filesOf(ours) || new Map();
      const t = filesOf(theirs) || new Map();
      const out = new Map();
      const conflicts = [];
      for (const p of new Set([...o.keys(), ...t.keys(), ...b.keys()])) {
        const ov = o.get(p); const tv = t.get(p); const bv = b.get(p);
        if (ov === tv) { if (ov != null) out.set(p, ov); continue; }
        if (ov === bv) { if (tv != null) out.set(p, tv); else out.delete(p); continue; }
        if (tv === bv) { if (ov != null) out.set(p, ov); else out.delete(p); continue; }
        // Both sides changed it: a real three-way merge inside the file
        // keeps both when their lines do not overlap.
        const merged = mergeThreeLines(String(bv ?? '').split('\n'), String(ov).split('\n'), String(tv).split('\n'));
        if (merged != null) { out.set(p, merged); continue; }
        conflicts.push(p);
        out.set(p, `<<<<<<< ${ov} ======= ${tv} >>>>>>>`);
      }
      const tree = hash(`tree:${[...out].sort().join('|')}:${trees.size}`);
      trees.set(tree, out);
      return { clean: !conflicts.length, tree, conflicts: conflicts.sort() };
    },
    async changedPaths(_dir, from, to) {
      const a = filesOf(from) || new Map();
      const b = filesOf(to) || new Map();
      return [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
    },
    async fileEntry(_dir, ref, p) {
      const files = filesOf(ref);
      if (!files || !files.has(p)) return null;
      const content = files.get(p);
      const sha = hash(`blob:${p}:${content}`);
      blobs.set(sha, content);
      return { sha, mode: '100644' };
    },
    async fileContent(_dir, ref, p) {
      const files = filesOf(ref);
      return files && files.has(p) ? files.get(p) : null;
    },
  };
  const host = {
    async getBranchSha(_o, _r, branch) { return branch === 'main' ? mainSha : branches.get(branch) || BASE; },
    async advanceBranchToSha(_o, _r, branch, sha) {
      calls.advance.push({ branch, sha });
      if (advanceFails) throw Object.assign(new Error('non fast forward'), { code: 'non_fast_forward' });
      const current = branches.get(branch) || BASE;
      if (!isAncestor(current, sha)) throw Object.assign(new Error('non fast forward'), { code: 'non_fast_forward' });
      branches.set(branch, sha);
      return { sha, updated: current !== sha };
    },
    async pushFiles(_o, _r, list, opts) {
      const parent = branches.get(opts.branch) || BASE;
      if (opts.expectParent && parent !== opts.expectParent) throw Object.assign(new Error('moved'), { code: 'moved', status: 409 });
      const files = new Map((filesOf(parent) || new Map()));
      for (const f of list) {
        if (f.delete) files.delete(f.path);
        else files.set(f.path, f.sha ? blobs.get(f.sha) : f.content);
      }
      const parents = [parent, ...(opts.mergeParent ? [opts.mergeParent] : [])];
      const sha = putCommit(files, parents, opts.message);
      branches.set(opts.branch, sha);
      calls.push.push({ list, opts, sha, parents });
      return { sha, parents: parents.map((s) => ({ sha: s })) };
    },
    async getFileContent(_o, _r, p, ref) {
      const files = filesOf(ref);
      return files && files.has(p) ? files.get(p) : null;
    },
    async listRepoFiles(_o, _r, ref) {
      const files = filesOf(ref);
      return files ? { files: [...files.keys()].map((p) => ({ path: p, size: 1 })) } : null;
    },
    async listChangedFiles(_o, _r, basehead) {
      const [from, to] = basehead.split('...').map(filesOf);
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
      } else {
        // A draft from main starts at main's head.
        branches.set(branchName, mainSha);
      }
      return { branchName, created: true };
    },
  };
  const previewWorkflow = { async request(args) { calls.preview.push(args); return { status: 'accepted' }; } };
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
  const deps = {
    github: host, repoMirror: mirror, sessionLifecycle: lifecycle, previewWorkflow, fetch: fakeFetch, ws,
    withLock: async (_id, fn) => fn(),
    dm: { async botAccount() { return { id: 1 }; }, async sendDm() { return { messageId: 1 }; } },
    appAccess: { ...require('../src/services/app-access'), checkAppAccess: async () => true },
    communities: { appNeedsJoin: async () => null },
    platformOperations: { async request() { return { ok: false, status: 500, code: 'unused', error: 'unused' }; } },
  };
  // The route's conductor: `draft.catchUp` runs the real catchUpDraft.
  deps.platformOperations = {
    async request(args) {
      calls.operations.push(args);
      if (args.op === 'draft.catchUp') {
        return liveDrafts.catchUpDraft(pool, CONFIG, {
          draftId: args.input.draftId, userId: args.userId, expectHead: args.input.expectHead,
          resolved: args.input.resolved || [], deps,
        });
      }
      if (args.op === 'draft.undo') {
        return liveDrafts.undoEdit(pool, CONFIG, {
          draftId: args.input.draftId, userId: args.userId, editId: args.input.editId, deps,
        });
      }
      return { ok: false, status: 500, code: 'unused', error: 'unused' };
    },
  };

  const row = (id) => liveDrafts.byId(pool, id);
  const now = async (id) => liveDrafts.describe(await row(id));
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
  // A change went live on the project: a merged session with live_at now.
  const changeWentLive = async (title) => {
    const { rows: [s] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, pr_number, pr_title, merged_at, live_at)
       VALUES ($1, $2, 'merged', $3, $4, NOW(), NOW()) RETURNING id`,
      [project.id, owner.id, ++seq, title]);
    return s.id;
  };
  // Main moves on: one commit that only main changes.
  const mainMoves = (changes, message = 'A change went live') => {
    const files = new Map(filesOf(mainSha) || []);
    for (const [p, v] of changes) files.set(p, v);
    const sha = putCommit(files, [mainSha], message);
    mainSha = sha;
    branches.set('main', sha);
    return sha;
  };

  await t.test('no edits: when a change goes live the draft moves its branch, base and head, and syncs its preview', async () => {
    const person = await user();
    const draft = await openDraft(person);
    const before = await row(draft.id);
    const main = mainMoves([['server.js', 'v1'], ['public/index.html', '<p>one</p>'], ['public/new.css', 'body{}']]);
    await changeWentLive('Bigger start button');
    calls.advance.length = 0; calls.push.length = 0; calls.fetch.length = 0;
    const out = await liveDrafts.catchUpProject(pool, CONFIG, { appId: project.id, deps });
    assert.equal(out.drafts, 1);
    const after = await row(draft.id);
    assert.deepEqual([after.base_sha, after.head_sha, after.main_sha], [main, main, main]);
    assert.equal(branches.get(after.branch_name), main, 'the branch moved to main');
    assert.deepEqual(calls.advance, [{ branch: after.branch_name, sha: main }]);
    assert.equal(calls.push.length, 0, 'no commit: the branch only moved');
    assert.ok(calls.fetch.some((c) => c.method === 'POST'), 'the preview was sent the new files');
    assert.equal(preview.head, main);
    assert.equal((await now(draft.id)).behind, null);
    assert.notEqual(before.head_sha, after.head_sha);
  });

  await t.test('an edit that lands first makes the fast-forward fail, and nothing changes', async () => {
    const person = await user();
    const draft = await openDraft(person);
    const before = await row(draft.id);
    mainMoves([['server.js', 'v2'], ['public/index.html', '<p>one</p>']]);
    await changeWentLive('A new version');
    advanceFails = true;
    calls.fetch.length = 0;
    await liveDrafts.catchUpProject(pool, CONFIG, { appId: project.id, deps });
    advanceFails = false;
    const after = await row(draft.id);
    assert.deepEqual([after.base_sha, after.head_sha, after.edits], [before.base_sha, before.head_sha, 0]);
    assert.ok(!calls.fetch.some((c) => c.method === 'POST'), 'the preview is not sent anything');
  });

  await t.test('an edit that lands after the move is kept, and the base is main', async () => {
    const person = await user();
    const draft = await openDraft(person);
    const main = mainMoves([['server.js', 'v2'], ['public/index.html', '<p>one</p>']]);
    await changeWentLive('A new version');
    // The branch moves to main, then an edit lands before the draft's row moves.
    const realAdvance = host.advanceBranchToSha;
    host.advanceBranchToSha = async (...args) => {
      const out = await realAdvance(...args);
      const landed = putCommit(new Map([['server.js', 'edit'], ['public/index.html', '<p>one</p>']]), [main], 'Live draft edit');
      branches.set((await row(draft.id)).branch_name, landed);
      await pool.query('UPDATE live_drafts SET head_sha = $2, edits = 1 WHERE id = $1', [draft.id, landed]);
      await pool.query(
        `INSERT INTO live_draft_edits (draft_id, commit_sha, summary, paths) VALUES ($1, $2, 'Bigger button', ARRAY['server.js'])`,
        [draft.id, landed]);
      return out;
    };
    const out = await liveDrafts.catchUpDraft(pool, CONFIG, {
      draftId: draft.id, userId: person.id, expectHead: (await row(draft.id)).head_sha, deps,
    });
    host.advanceBranchToSha = realAdvance;
    const after = await row(draft.id);
    assert.equal(out.ok, true);
    assert.equal(after.edits, 1, 'the edit is kept');
    assert.equal(after.head_sha, branches.get(after.branch_name), 'the head is the edit');
    assert.equal(after.base_sha, main, 'the base is main');
    assert.deepEqual(await liveDrafts.editsOf(pool, draft.id), [{
      commit: after.head_sha, summary: 'Bigger button', paths: ['server.js'], at: (await liveDrafts.editsOf(pool, draft.id))[0].at,
    }]);
  });

  await t.test('with edits: the header says how many went live, and the button merges and syncs', async () => {
    const person = await user();
    const draft = await openDraft(person);
    const editHead = await edit(draft, person, [{ path: 'server.js', content: 'draft edit' }], 'Bigger start button');
    await changeWentLive('Notes field');
    await changeWentLive('Dark mode');
    const main = mainMoves([['public/index.html', '<p>two</p>'], ['public/extra.css', 'body{color:red}']]);
    calls.push.length = 0; calls.operations.length = 0; calls.fetch.length = 0;
    // The preview's read notes main's head (at most once a minute).
    await liveDrafts.freshen(pool, CONFIG, { draft: await row(draft.id), deps });
    const seen = await now(draft.id);
    assert.deepEqual(seen.behind, { changes: 2, conflicts: [] });
    assert.deepEqual([seen.edits, seen.changes.length], [1, 1], 'the draft has one change of its own');
    const out = await liveDrafts.catchUp(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.deepEqual(calls.operations.map((o) => [o.op, o.input.expectHead]), [['draft.catchUp', editHead]]);
    const pushed = calls.push.at(-1);
    assert.deepEqual(pushed.parents, [editHead, main], 'the merge has two parents');
    assert.deepEqual([pushed.opts.mergeParent, pushed.opts.expectParent], [main, editHead]);
    const after = out.body.draft;
    assert.deepEqual([after.headSha, after.edits], [pushed.sha, 1], 'the merge is not an edit');
    const afterRow = await row(draft.id);
    assert.equal(afterRow.base_sha, main);
    assert.deepEqual(after.changes, [{ n: 1, summary: 'Bigger start button', inProposal: false }]);
    // What the draft changed is still only the person's edit.
    const changed = await liveDrafts.changesSince(afterRow, deps);
    assert.deepEqual(changed.files.map((f) => [f.path, f.before, f.after]), [['server.js', 'v2', 'draft edit']]);
    assert.equal(preview.head, pushed.sha, 'the preview was sent to the merge');
    assert.ok(filesOf(afterRow.head_sha).has('public/extra.css'), 'the merge holds the file main added');
    const between = await liveDrafts.filesBetween(afterRow, editHead, afterRow.head_sha, deps);
    assert.deepEqual(between.map((f) => f.path).sort(), ['public/extra.css', 'public/index.html'], JSON.stringify(between));
    assert.equal(after.behind, null);
    // The files sent: main's own blob for the file main changed and the
    // draft did not, and the resolved content for the one it did.
    const sent = calls.fetch.filter((c) => c.method === 'POST').at(-1).body.files;
    assert.deepEqual(sent.map((f) => f.path).sort(), ['public/extra.css', 'public/index.html']);
    // In the commit, a path only main changed is sent as main's own blob.
    const html = pushed.list.find((f) => f.path === 'public/index.html');
    assert.ok(html.sha && !('content' in html), 'an unchanged side is sent as main\'s blob');
  });

  await t.test('a conflict changes nothing and names the files both sides changed', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'draft edit' }], 'Bigger start button');
    mainMoves([['server.js', 'main edit'], ['public/index.html', '<p>one</p>']]);
    await changeWentLive('A conflicting change');
    const before = await row(draft.id);
    calls.push.length = 0; calls.fetch.length = 0;
    const out = await liveDrafts.catchUp(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(out.status, 409, JSON.stringify(out.body));
    assert.deepEqual([out.body.error, out.body.files], ['conflict', ['server.js']]);
    assert.match(out.body.message, /server\.js/);
    const after = await row(draft.id);
    assert.deepEqual([after.base_sha, after.head_sha], [before.base_sha, before.head_sha]);
    assert.equal(calls.push.length, 0, 'nothing was written to git');
    assert.equal(preview.head, before.head_sha, 'the preview is unchanged');
    assert.deepEqual((await now(draft.id)).behind, { changes: 1, conflicts: ['server.js'] });
    // Resolved files merge, with the given content.
    const ok = await liveDrafts.catchUp(pool, CONFIG, {
      user: person, draftId: draft.id, deps, resolved: [{ path: 'server.js', content: 'both edits' }],
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const merged = calls.push.at(-1);
    assert.deepEqual(merged.list.find((f) => f.path === 'server.js'), { path: 'server.js', content: 'both edits' });
    assert.equal((await now(draft.id)).behind, null);
  });

  await t.test('both sides editing different lines of one file keep both (review)', async () => {
    const person = await user();
    // A three-line file both sides can change in different places.
    const baseHtml = '<style>body{}</style>\n<p>one</p>\n<footer>old</footer>';
    mainMoves([['public/index.html', baseHtml]]);
    const draft = await openDraft(person);
    await changeWentLive('A header');
    await liveDrafts.catchUpProject(pool, CONFIG, { appId: project.id, deps });
    const editHead = await edit(draft, person, [{
      path: 'public/index.html', content: '<style>body{}</style>\n<p>one</p>\n<footer>draft</footer>',
    }], 'Change the footer');
    // Main changes a different line of the same file.
    const main = mainMoves([['public/index.html', '<style>body{color:red}</style>\n<p>one</p>\n<footer>old</footer>']]);
    await changeWentLive('Restyle the page');
    calls.push.length = 0;
    const out = await liveDrafts.catchUp(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const after = await row(draft.id);
    const merged = filesOf(after.head_sha).get('public/index.html');
    assert.match(merged, /body\{color:red\}/, 'main\'s line is in the merge');
    assert.match(merged, /<footer>draft<\/footer>/, 'the person\'s line is in the merge');
    // The pushed file is the merged one, never main's copy of it.
    const pushed = calls.push.at(-1);
    assert.equal(pushed.list.find((f) => f.path === 'public/index.html').content, merged);
    assert.deepEqual(pushed.parents, [editHead, main]);
  });

  await t.test('Undo after a catch-up keeps the change that went live (review)', async () => {
    const person = await user();
    const draft = await openDraft(person);
    // E2: the person's own change, made before main moved.
    await edit(draft, person, [{ path: 'server.js', content: 'edit two' }], 'Second change');
    // Main adds a file, and the draft brings it in.
    mainMoves([['new.css', 'main style']]);
    await changeWentLive('New stylesheet');
    const caught = await liveDrafts.catchUp(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(caught.status, 200, JSON.stringify(caught.body));
    const mergeSha = (await row(draft.id)).head_sha;
    // E3: a change made AFTER the catch-up, on the file main added.
    const e3 = await edit(draft, person, [{ path: 'new.css', content: 'draft style' }], 'Style the list');
    const { rows: [e3row] } = await pool.query(
      'SELECT parent_sha FROM live_draft_edits WHERE commit_sha = $1', [e3],
    );
    assert.equal(e3row.parent_sha, mergeSha, 'the edit remembers the merge it was made on');
    const out = await liveDrafts.undoLast(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const after = await row(draft.id);
    assert.equal(filesOf(after.head_sha).get('new.css'), 'main style', 'the change that went live is still there');
    assert.equal(after.edits, 1, 'only the person\'s own change was undone');
  });

  await t.test('Undo is refused when the new version changed the same file after the edit (review)', async () => {
    mainMoves([['notes.txt', 'one\ntwo\nthree']]);
    const person = await user();
    const draft = await openDraft(person);
    const e1 = await edit(draft, person, [{ path: 'notes.txt', content: 'one\ntwo\ndraft' }], 'Change the notes');
    mainMoves([['notes.txt', 'MAIN\ntwo\nthree']]);
    await changeWentLive('Notes header');
    const out = await liveDrafts.catchUp(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(filesOf((await row(draft.id)).head_sha).get('notes.txt'), 'MAIN\ntwo\ndraft');
    const undo = await liveDrafts.undoLast(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.deepEqual([undo.status, undo.body.error], [409, 'caught_up']);
    assert.equal(filesOf((await row(draft.id)).head_sha).get('notes.txt'), 'MAIN\ntwo\ndraft',
      'nothing was undone, so the change that went live stays');
  });

  await t.test('a save made on a stale head is refused rather than written (review)', async () => {
    const person = await user();
    const draft = await openDraft(person);
    // A competing save lands between the draft's read and its push.
    const realPush = host.pushFiles;
    host.pushFiles = async (...args) => {
      const branch = args[3].branch;
      branches.set(branch, putCommit(new Map([['server.js', 'someone else']]), [branches.get(branch)], 'other'));
      return realPush(...args);
    };
    const out = await liveDrafts.applyEdit(pool, CONFIG, {
      draftId: draft.id, userId: person.id, files: [{ path: 'server.js', content: 'mine' }], summary: 'Mine', deps,
    });
    host.pushFiles = realPush;
    assert.deepEqual([out.ok, out.code], [false, 'draft_changed']);
    const after = await row(draft.id);
    assert.equal(after.edits, 0, 'nothing was recorded');
    assert.equal(filesOf(after.head_sha).get('server.js'), 'main edit', 'the draft\'s row and branch are untouched by this save');
  });

  await t.test('a change already merged into the draft\'s base is not counted as one that went live (review)', async () => {
    const person = await user();
    const draft = await openDraft(person);
    await edit(draft, person, [{ path: 'server.js', content: 'draft edit' }], 'A change');
    // Merged before the draft opened, but production only ran it afterwards:
    // it is in the base, so it must not be counted.
    await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, pr_number, pr_title, merged_at, live_at)
       VALUES ($1, $2, 'merged', $3, 'Already in the base', $4, NOW())`,
      [project.id, owner.id, ++seq, new Date(Date.now() - 10 * 60 * 1000)],
    );
    await changeWentLive('Merged after the draft opened');
    mainMoves([['public/index.html', '<p>four</p>']]);
    await liveDrafts.freshen(pool, CONFIG, { draft: await row(draft.id), deps });
    const seen = await now(draft.id);
    assert.equal(seen.behind.changes, 1, 'only the change merged after the base counts');
  });

  await t.test('a draft started from a proposal is never moved to main', async () => {
    const person = await user();
    // A proposal up for a vote, with a branch of its own.
    const { rows: [proposal] } = await pool.query(
      `INSERT INTO chat_sessions (app_id, user_id, status, branch_name, pr_number, pr_title)
       VALUES ($1, $2, 'promoted', 'dev/proposal', 11, 'A proposal') RETURNING *`,
      [project.id, person.id]);
    const onProposal = putCommit(new Map([['server.js', 'proposal code'], ['public/index.html', '<p>one</p>']]), [BASE], 'proposal');
    branches.set('dev/proposal', onProposal);
    const out = await liveDrafts.open(pool, CONFIG, {
      user: person, rootId: await thread(person), proposalSessionId: proposal.id, deps,
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const draft = out.body.draft;
    const before = await row(draft.id);
    mainMoves([['server.js', 'main moves on'], ['public/index.html', '<p>one</p>']]);
    await changeWentLive('Another change');
    await liveDrafts.catchUpProject(pool, CONFIG, { appId: project.id, deps });
    const after = await row(draft.id);
    assert.deepEqual([after.base_sha, after.head_sha], [before.base_sha, before.head_sha], 'not moved');
    assert.equal((await now(draft.id)).behind, null, 'a draft from a proposal is never behind main');
    const refused = await liveDrafts.catchUp(pool, CONFIG, { user: person, draftId: draft.id, deps });
    assert.deepEqual([refused.status, refused.body.error], [409, 'from_proposal']);
  });
});
