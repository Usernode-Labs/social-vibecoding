// worker/session-branch.sh: the session-branch integrity helpers the worker's
// bootstrap and both runners share, and the push proxy's script that settles
// the branch the same way (worker-git-push.buildExportScript).
//
// Every case is from Sheep countrr (usernode-bot/sheep-countrr-a08857#48):
//   - #34: an agent found another member's unmerged branch with
//     `git branch -a` and copied its commit into its own proposal.
//   - #38 (session 5030): a build committed on a local `wolf-mechanic`
//     branch; the runner only warned, the push heal reported that commit as
//     pushed while GitHub had nothing, and recovery replayed it ~1,357 times.
//   - #38 again: a stopped turn's screenshots, left untracked, were swept into
//     a later turn's commit.
//
// These run the real shell against real git repositories in a temp dir (a
// bare "origin" and a working clone); nothing reaches a network.
//
// Run with: node --test tests/session-branch.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'worker', 'session-branch.sh');
const worker = require('../src/services/worker');
const gitPush = require('../src/services/worker-git-push');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function commitFile(cwd, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

// origin (bare) with main, this session's dev/me (one commit ahead of main)
// and another member's dev/other; `ws` is a full clone, as every worker's
// was before this change, checked out on dev/me.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-branch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  commitFile(seed, 'app.js', 'v1\n', 'main');
  git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'checkout', '-q', '-b', 'dev/me');
  const mine = commitFile(seed, 'mine.js', 'mine\n', 'my earlier turn');
  git(seed, 'push', '-q', 'origin', 'dev/me');
  git(seed, 'checkout', '-q', '-b', 'dev/other', 'main');
  const theirs = commitFile(seed, 'round.js', 'Round X of 9\n', "another member's feature");
  git(seed, 'push', '-q', 'origin', 'dev/other');
  const ws = path.join(dir, 'ws');
  git(dir, 'clone', '-q', origin, ws);
  git(ws, 'checkout', '-q', 'dev/me');
  return { dir, origin, ws, mine, theirs };
}

// Run a snippet with the library sourced, BRANCH set, in the workspace.
function sh(cwd, snippet, { branch = 'dev/me' } = {}) {
  const r = spawnSync('sh', ['-c', `set -u; BRANCH='${branch}'; . '${LIB}'\n${snippet}`], {
    cwd, env: GIT_ENV, encoding: 'utf8',
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const remoteRefs = (ws) => git(ws, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/')
  .split('\n').filter(Boolean).sort();

test('the first React starter commit keeps source edits and leaves the prepared dependency link local', async (t) => {
  const { starterFiles } = require('../src/framework2/starter');
  const { prepare } = require('../src/framework2/react-toolchain');
  const { dir, ws } = fixture(t);
  git(ws, 'config', 'core.excludesFile', '/dev/null');
  for (const { path: name, content } of starterFiles()) {
    const dest = path.join(ws, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  git(ws, 'add', '-A');
  git(ws, 'commit', '-qm', 'Initialize project from starter');
  const start = git(ws, 'rev-parse', 'HEAD');
  const cache = path.join(dir, 'toolchain');
  fs.mkdirSync(path.join(cache, 'node_modules'), { recursive: true });
  fs.copyFileSync(path.join(ws, 'package-lock.json'), path.join(cache, 'package-lock.json'));
  const previous = process.env.HOMEROOM_REACT_TOOLCHAIN;
  t.after(() => {
    if (previous === undefined) delete process.env.HOMEROOM_REACT_TOOLCHAIN;
    else process.env.HOMEROOM_REACT_TOOLCHAIN = previous;
  });
  process.env.HOMEROOM_REACT_TOOLCHAIN = cache;
  await prepare(ws);
  assert.equal(fs.readlinkSync(path.join(ws, 'node_modules')), path.join(cache, 'node_modules'));
  fs.appendFileSync(path.join(ws, 'src/routes/index.tsx'), '\n// First screen edit\n');
  const result = sh(ws, `usernode_commit_leftovers '${start}' 'First version'`);
  assert.equal(result.code, 0, result.out);
  assert.equal(git(ws, 'diff', '--name-only', start, 'HEAD'), 'src/routes/index.tsx');
});

test('the checkout knows main and its own branch, never another member\'s (#34)', (t) => {
  const { ws } = fixture(t);
  assert.ok(remoteRefs(ws).includes('refs/remotes/origin/dev/other'), 'a full clone sees every branch');

  const r = sh(ws, 'usernode_fetch_session_refs');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(remoteRefs(ws).filter((ref) => ref !== 'refs/remotes/origin/HEAD'),
    ['refs/remotes/origin/dev/me', 'refs/remotes/origin/main']);
  assert.equal(git(ws, 'config', '--get-all', 'remote.origin.fetch'), '+refs/heads/main:refs/remotes/origin/main');
  // A plain `git fetch` (what an agent runs) no longer brings the others back.
  git(ws, 'fetch', '-q', 'origin');
  assert.ok(!remoteRefs(ws).includes('refs/remotes/origin/dev/other'));
  assert.doesNotMatch(git(ws, 'branch', '-a'), /dev\/other/);
});

test('a fresh session, before its branch exists on GitHub, still fetches main', (t) => {
  const { ws, dir } = fixture(t);
  const seed = path.join(dir, 'seed');
  git(seed, 'checkout', '-q', 'main');
  const newMain = commitFile(seed, 'app.js', 'v2\n', 'main moves');
  git(seed, 'push', '-q', 'origin', 'main');
  const r = sh(ws, 'usernode_fetch_session_refs', { branch: 'dev/brand-new' });
  assert.equal(r.code, 0, r.out);
  assert.equal(git(ws, 'rev-parse', 'refs/remotes/origin/main'), newMain);
});

test('a single-branch clone plus the session fetch is what the bootstrap leaves', (t) => {
  const { dir, origin, mine } = fixture(t);
  const fresh = path.join(dir, 'fresh');
  git(dir, 'clone', '-q', '--single-branch', origin, fresh);
  // git's `checkout dev/me` shorthand cannot see origin's copy once the
  // refspec names main alone, which is why the bootstrap spells it out.
  assert.notEqual(spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/dev/me'], { cwd: fresh }).status, 0);
  const r = sh(fresh, 'usernode_fetch_session_refs && usernode_checkout_session_branch');
  assert.equal(r.code, 0, r.out);
  assert.equal(git(fresh, 'symbolic-ref', '--short', 'HEAD'), 'dev/me');
  assert.equal(git(fresh, 'rev-parse', 'HEAD'), mine, "the session branch is GitHub's copy, not a new branch from main");
  // A session whose branch does not exist on GitHub yet starts from main.
  const fresh2 = path.join(dir, 'fresh2');
  git(dir, 'clone', '-q', '--single-branch', origin, fresh2);
  const n = sh(fresh2, 'usernode_fetch_session_refs && usernode_checkout_session_branch', { branch: 'dev/brand-new' });
  assert.equal(n.code, 0, n.out);
  assert.equal(git(fresh2, 'rev-parse', 'HEAD'), git(fresh2, 'rev-parse', 'refs/remotes/origin/main'));
  assert.deepEqual(remoteRefs(fresh).filter((ref) => ref !== 'refs/remotes/origin/HEAD'),
    ['refs/remotes/origin/dev/me', 'refs/remotes/origin/main']);
});

test('a turn starts on the session branch whatever an earlier turn left checked out, without its leftovers', (t) => {
  const { ws } = fixture(t);
  fs.writeFileSync(path.join(ws, '.gitignore'), 'node_modules/\n');
  git(ws, 'add', '.gitignore');
  git(ws, 'commit', '-q', '-m', 'ignore deps');
  git(ws, 'push', '-q', 'origin', 'dev/me');
  const tip = git(ws, 'rev-parse', 'HEAD');
  // An earlier turn switched to a branch of its own, committed, and was
  // stopped with a screenshot and an edit lying around.
  git(ws, 'checkout', '-q', '-b', 'wolf-mechanic');
  const stray = commitFile(ws, 'wolf.js', 'wolf\n', 'wolf');
  fs.writeFileSync(path.join(ws, 'page-1.png'), 'png');
  fs.writeFileSync(path.join(ws, 'app.js'), 'half-edited\n');
  fs.mkdirSync(path.join(ws, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'node_modules', 'x', 'index.js'), '1');

  const r = sh(ws, 'usernode_fetch_session_refs; usernode_start_turn_on_session_branch clean_untracked');
  assert.equal(r.code, 0, r.out);
  assert.equal(git(ws, 'symbolic-ref', '--short', 'HEAD'), 'dev/me', 'back on the session branch');
  assert.equal(git(ws, 'rev-parse', 'HEAD'), tip, "at GitHub's copy of it");
  assert.equal(git(ws, 'status', '--porcelain'), '', 'no leftovers for the commit step to sweep');
  assert.ok(!fs.existsSync(path.join(ws, 'page-1.png')));
  assert.ok(fs.existsSync(path.join(ws, 'node_modules', 'x', 'index.js')), 'ignored files stay');
  assert.equal(git(ws, 'rev-parse', 'wolf-mechanic'), stray, "the earlier branch is kept, so its commit can be found");

  // A scout (no clean_untracked) keeps untracked files it did not make.
  fs.writeFileSync(path.join(ws, 'notes.md'), 'kept');
  assert.equal(sh(ws, 'usernode_start_turn_on_session_branch').code, 0);
  assert.ok(fs.existsSync(path.join(ws, 'notes.md')));
});

test('work committed on a branch of the agent\'s own is moved onto the session branch (session 5030)', (t) => {
  const { ws, mine } = fixture(t);
  git(ws, 'checkout', '-q', '-b', 'wolf-mechanic');
  const wolf = commitFile(ws, 'wolf.js', 'wolf\n', 'Add the wolf');
  fs.writeFileSync(path.join(ws, 'wolf.js'), 'wolf, uncommitted tweak\n');

  const r = sh(ws, 'usernode_settle_session_branch; echo "rc=$? mismatch=[$USERNODE_BRANCH_MISMATCH]"');
  assert.match(r.out, /rc=0 mismatch=\[\]/);
  assert.match(r.out, /__USERNODE_WARN__ The agent committed on wolf-mechanic instead of the session branch dev\/me; its commits were moved onto dev\/me\./);
  assert.equal(git(ws, 'symbolic-ref', '--short', 'HEAD'), 'dev/me');
  assert.equal(git(ws, 'rev-parse', 'dev/me'), wolf);
  assert.equal(git(ws, 'merge-base', '--is-ancestor', mine, 'dev/me'), '');
  assert.match(git(ws, 'status', '--porcelain'), /wolf\.js/, 'the uncommitted tweak comes along');

  // A detached HEAD that grew from the session branch is the same case.
  git(ws, 'checkout', '-q', '--detach');
  const detached = commitFile(ws, 'more.js', 'more\n', 'detached work');
  const d = sh(ws, 'usernode_settle_session_branch; echo "rc=$?"');
  assert.match(d.out, /rc=0/);
  assert.match(d.out, /committed on a detached HEAD at [0-9a-f]+ instead of the session branch/);
  assert.equal(git(ws, 'rev-parse', 'dev/me'), detached);
});

test('work on a line that does not build on the session branch is neither committed nor pushed', (t) => {
  const { ws, mine, theirs } = fixture(t);
  // An agent that fetched another member's branch explicitly and worked there.
  git(ws, 'fetch', '-q', 'origin', 'dev/other');
  git(ws, 'checkout', '-q', '-b', 'borrowed', theirs);
  commitFile(ws, 'calm.js', 'calm\n', 'Calm mode');

  const r = sh(ws, 'usernode_settle_session_branch; echo "rc=$? mismatch=[$USERNODE_BRANCH_MISMATCH]"');
  assert.match(r.out, /rc=1 mismatch=\[1\]/);
  assert.match(r.out, /__USERNODE_WARN__ The agent ended on borrowed, which does not build on the session branch dev\/me; nothing from this turn was committed or pushed\./);
  assert.equal(git(ws, 'rev-parse', 'dev/me'), mine, 'the session branch is untouched');
  assert.equal(git(ws, 'symbolic-ref', '--short', 'HEAD'), 'borrowed', 'the work is left where it is');
});

test('an agent that committed its own work keeps its choice: new files it left out stay out', (t) => {
  const { ws } = fixture(t);
  const start = git(ws, 'rev-parse', 'HEAD');
  commitFile(ws, 'feature.js', 'feature\n', 'Agent commit');
  fs.writeFileSync(path.join(ws, 'feature.js'), 'feature, forgot to commit this line\n');
  fs.writeFileSync(path.join(ws, 'screenshot.png'), 'png');

  const r = sh(ws, `usernode_commit_leftovers '${start}' 'Changes via Homeroom'`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /__USERNODE_WARN__ Left out of the commit \(new files the agent did not commit\): screenshot\.png/);
  assert.deepEqual(git(ws, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['feature.js'],
    'the forgotten edit to a tracked file is committed');
  assert.equal(git(ws, 'status', '--porcelain'), '?? screenshot.png');
});

test('an agent that committed nothing has its working tree committed, as the Homeroom bot relies on', (t) => {
  const { ws } = fixture(t);
  const start = git(ws, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws, 'new-file.js'), 'new\n');
  fs.writeFileSync(path.join(ws, 'app.js'), 'v1 edited\n');
  const r = sh(ws, `usernode_commit_leftovers '${start}' 'Homeroom bot: #12'`);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(git(ws, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['app.js', 'new-file.js']);
  assert.equal(git(ws, 'log', '-1', '--format=%s'), 'Homeroom bot: #12');
  assert.equal(sh(ws, `usernode_commit_leftovers '${start}' 'x'`).code, 0, 'a clean tree commits nothing');
  assert.equal(git(ws, 'log', '-1', '--format=%s'), 'Homeroom bot: #12');
});

// ── The worker export and trusted push ───────────────────────────────────

async function runPushScript(ws, branch, origin) {
  const pushed = await gitPush.push({ remoteUrl: origin, branchName: branch, token: 'fake-local-token',
    exportWorker: async () => {
      const stdout = execFileSync('sh', ['-c', gitPush.buildExportScript({ workspace: ws, branchName: branch })], { env: GIT_ENV, encoding: 'utf8' });
      return { stdout, stderr: '' };
    },
  });
  execFileSync('sh', ['-c', gitPush.buildRecordPushScript({ workspace: ws, branchName: branch, sha: pushed.sha })], { env: GIT_ENV });
  return { code: 0, stdout: pushed.sha, stderr: pushed.stderr };
}

test('the push heal pushes the stray branch\'s work and reports the commit it pushed (session 5030)', async (t) => {
  const { ws, origin } = fixture(t);
  git(ws, 'checkout', '-q', '-b', 'wolf-mechanic');
  const wolf = commitFile(ws, 'wolf.js', 'wolf\n', 'Add the wolf');
  const r = await runPushScript(ws, 'dev/me', origin);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split('\n').pop(), wolf);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/dev/me'), wolf, 'GitHub has the wolf now');
});

test('the push heal never reports a commit it did not push', async (t) => {
  const { ws, origin, mine, theirs } = fixture(t);
  git(ws, 'fetch', '-q', 'origin', 'dev/other');
  git(ws, 'checkout', '-q', '-b', 'borrowed', theirs);
  const stray = commitFile(ws, 'calm.js', 'calm\n', 'Calm mode');
  const r = await runPushScript(ws, 'dev/me', origin);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split('\n').pop(), mine, 'the session branch, not HEAD');
  assert.notEqual(r.stdout.split('\n').pop(), stray);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/dev/me'), mine);
});

// ── A failed first version's work, kept (worker.buildPartialCommitScript) ──

function runPartialScript(ws, branch, msg = 'Homeroom bot: #1 Plant log') {
  const script = `BRANCH='${branch}'\nCOMMIT_MSG='${msg}'\n${worker.buildPartialCommitScript({ workspace: ws, lib: LIB })}`;
  const r = spawnSync('sh', ['-c', script], { env: GIT_ENV, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, parsed: worker.parsePartialCommit(r.stdout), stderr: r.stderr };
}

test('a failed turn\'s uncommitted work is committed on the session branch, and how far it is ahead is read', (t) => {
  const { ws } = fixture(t);
  fs.writeFileSync(path.join(ws, 'board.js'), 'half a board\n');
  fs.writeFileSync(path.join(ws, 'app.js'), 'v1 and more\n');
  const r = runPartialScript(ws, 'dev/me');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.parsed.ahead, 2, 'its earlier turn and this one');
  assert.equal(r.parsed.sha, git(ws, 'rev-parse', 'HEAD'));
  assert.equal(git(ws, 'log', '-1', '--format=%s'), 'Homeroom bot: #1 Plant log');
  assert.equal(git(ws, 'status', '--porcelain'), '', 'everything it left is in the commit');
});

test('a checkout with nothing past main keeps nothing, and a turn that ended on another line is not committed', (t) => {
  const { ws } = fixture(t);
  git(ws, 'checkout', '-q', '-b', 'dev/fresh', 'origin/main');
  const r = runPartialScript(ws, 'dev/fresh');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.parsed, { ahead: 0, sha: git(ws, 'rev-parse', 'HEAD') });

  const other = fixture(t);
  git(other.ws, 'fetch', '-q', 'origin', 'dev/other');
  git(other.ws, 'checkout', '-q', '-b', 'borrowed', other.theirs);
  fs.writeFileSync(path.join(other.ws, 'calm.js'), 'calm\n');
  const mismatch = runPartialScript(other.ws, 'dev/me');
  assert.deepEqual(mismatch.parsed, { ahead: 0, sha: null });
  assert.equal(worker.parsePartialCommit('no line'), null);
});

// ── The runners, end to end ────────────────────────────────────────────────

function runnerEnv(t, ws, agentScript, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-branch-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\n${agentScript}\necho '{"type":"result","result":"done"}'\n`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const prompt = path.join(dir, 'prompt.txt');
  const system = path.join(dir, 'system.txt');
  fs.writeFileSync(prompt, 'build it');
  fs.writeFileSync(system, 'handbook');
  return {
    ...GIT_ENV,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    PROMPT_FILE: prompt, SYSTEM_PROMPT_FILE: system,
    SESSION_ID: '1', PLATFORM_URL: 'http://127.0.0.1:9', WORKER_JWT: 'jwt',
    MODE: 'build', BRANCH: 'dev/me', WORKSPACE_DIR: ws,
    BROWSER_MCP_CONFIG: path.join(dir, 'no-mcp.json'),
    INLOOP_PGDATA: path.join(dir, 'no-pgdata'),
    ...extra,
  };
}

function result(out) {
  const line = out.split('\n').find((l) => l.startsWith('__USERNODE_RESULT__')) || '';
  return Object.fromEntries(line.replace('__USERNODE_RESULT__ ', '').split(' ').map((kv) => kv.split('=')));
}

test('run-cc.sh: a build that committed on its own branch reports that commit, on the session branch', (t) => {
  const { ws } = fixture(t);
  const env = runnerEnv(t, ws, [
    'git checkout -q -b wolf-mechanic',
    'echo wolf > wolf.js && git add wolf.js && git commit -q -m "Add the wolf"',
    'echo png > page-1.png',
  ].join('\n'));
  const r = spawnSync('sh', [path.join(ROOT, 'worker', 'run-cc.sh')], { env, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  const res = result(out);
  assert.match(out, /its commits were moved onto dev\/me/);
  assert.equal(git(ws, 'symbolic-ref', '--short', 'HEAD'), 'dev/me');
  assert.equal(res.sha, git(ws, 'rev-parse', 'dev/me'));
  assert.equal(git(ws, 'log', '-1', '--format=%s', 'dev/me'), 'Add the wolf');
  assert.equal(res.ahead, '2');
  assert.equal(res.branch_mismatch, undefined);
  assert.match(out, /Left out of the commit \(new files the agent did not commit\): page-1\.png/);
  // No push helper exists outside the image, so the push fails here; the
  // host's heal is what pushes it (the trusted push above).
  assert.equal(res.push_ok, '0');
});

test('run-cc.sh: a build that ended on another line reports no changes and branch_mismatch=1', (t) => {
  const { ws } = fixture(t);
  const env = runnerEnv(t, ws, [
    'git checkout -q -b borrowed origin/main',
    'echo calm > calm.js && git add calm.js && git commit -q -m "Calm mode"',
  ].join('\n'));
  const r = spawnSync('sh', [path.join(ROOT, 'worker', 'run-cc.sh')], { env, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  const res = result(out);
  assert.equal(res.branch_mismatch, '1');
  assert.equal(res.ahead, '0');
  assert.equal(res.sha, '');
  assert.equal(res.push_ok, '0');

  const state = worker.newWatchState();
  worker.parseLine(out.split('\n').find((l) => l.startsWith('__USERNODE_RESULT__')), () => {}, state);
  assert.equal(state.branchMismatch, true);
  assert.equal(state.ahead, 0);
});

test('run-codex-agent.sh settles the branch the same way', (t) => {
  const { ws } = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-branch-codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh
cat > /dev/null
git checkout -q -b wolf-mechanic
echo wolf > wolf.js && git add wolf.js && git commit -q -m "Add the wolf"
echo '{"type":"thread.started","thread_id":"t-1"}'
exit 0
`);
  fs.chmodSync(path.join(bin, 'codex'), 0o755);
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, 'build it');
  const env = {
    ...GIT_ENV,
    PATH: `${bin}:${process.env.PATH}`, HOME: dir,
    PROMPT_FILE: prompt, BRANCH: 'dev/me', MODE: 'build',
    WORKER_JWT: 'jwt', SESSION_ID: '1', PLATFORM_URL: 'http://127.0.0.1:9',
    OPENROUTER_API_KEY: 'sk-or-v1-test', OPENROUTER_API_BASE: 'https://openrouter.ai/api/v1',
    AGENT_MODEL: 'z-ai/glm-5.3-flash',
    WORKSPACE_DIR: ws, CODEX_HOME: path.join(dir, 'codex-home'),
    INLOOP_PGDATA: path.join(dir, 'no-pgdata'),
  };
  const r = spawnSync('sh', [path.join(ROOT, 'worker', 'run-codex-agent.sh')], { env, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /its commits were moved onto dev\/me/, out);
  const res = result(out);
  assert.equal(res.sha, git(ws, 'rev-parse', 'dev/me'));
  assert.equal(git(ws, 'log', '-1', '--format=%s', 'dev/me'), 'Add the wolf');
});

// ── Wiring ─────────────────────────────────────────────────────────────────

test('the bootstrap and both runners use the library, and the image ships it', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const bootstrap = read('worker/worker-run.sh');
  assert.match(bootstrap, /git clone --single-branch --recurse-submodules --shallow-submodules "\$CLONE_URL" \./);
  assert.ok(bootstrap.indexOf('. "$(dirname "$0")/session-branch.sh"') > bootstrap.indexOf(': "${CLONE_URL'),
    'sourced below the prelude tests/worker-run-clone-error.test.js runs on its own');
  assert.equal((bootstrap.match(/FETCH_OUT="\$\(usernode_fetch_session_refs\)"/g) || []).length, 2,
    'both the cold clone and the existing checkout fetch the narrow set');
  assert.equal((bootstrap.match(/CHECKOUT_OUT="\$\(usernode_checkout_session_branch\)"/g) || []).length, 2,
    'and both check out the session branch explicitly');
  assert.doesNotMatch(bootstrap, /git fetch origin --quiet/);
  for (const runner of ['worker/run-cc.sh', 'worker/run-codex-agent.sh']) {
    const src = read(runner);
    assert.match(src, /\. "\$\(dirname "\$0"\)\/session-branch\.sh"/, runner);
    assert.match(src, /if ! usernode_fetch_session_refs; then/, runner);
    assert.match(src, /usernode_start_turn_on_session_branch clean_untracked/, runner);
    assert.match(src, /if usernode_settle_session_branch; then\n\s+usernode_commit_leftovers "\$TURN_START_SHA" "\$COMMIT_MSG"\nfi/, runner);
    assert.doesNotMatch(src, /git reset --hard "origin\/\$BRANCH"/, `${runner}: the old reset moved whatever branch HEAD was on`);
    assert.doesNotMatch(src, /^if \[ -n "\$\(git status --porcelain\)" \]; then\n\s+git add -A/m, runner);
    assert.match(src, /branch_mismatch=1/, runner);
  }
  assert.match(read('worker/Dockerfile'), /COPY worker\/session-branch\.sh \/usr\/local\/bin\/session-branch\.sh/);
});

test('the host reads a branch mismatch off the turn, and pushes the session branch, never HEAD', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const host = read('src/services/worker.js');
  assert.match(host, /else if \(k === 'branch_mismatch'\) state\.branchMismatch = v === '1';/);
  assert.match(host, /workerGitPush\.push\(/);
  assert.doesNotMatch(host, /'git rev-parse HEAD';/, 'the push never reports HEAD as the pushed commit');
});

test('a measured React turn forwards only bounded Vite records after redirected tests', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(ROOT, 'worker/start-react-preview.sh');
  const marker = '__HR_VITE__ 5d67ec38-8125-4f0e-82a3-b5ccc6fc6c5f passed 25 -';
  // Exit the fake preview immediately. Even a failed preview may be
  // followed by app test, and the turn's own exit code must survive.
  fs.writeFileSync(path.join(dir, 'social-vibecoding'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  for (const measured of [true, false]) {
    const result = spawnSync('sh', ['-c', `
      . "$1"
      if [ -n "$HOMEROOM_VITE_OBSERVER" ]; then
        printf '%s\\n' 'private output' '__HR_VITE__ invalid' "$2" >>"$HOMEROOM_VITE_OBSERVER"
      fi
      exit 7
    `, 'turn', script, marker], {
      cwd: dir, encoding: 'utf8', env: { PATH: dir + ':' + process.env.PATH, HOMEROOM_VITE_OBSERVER: measured ? 'turn' : '' },
    });
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(result.stdout.split('\n').filter(l => l.startsWith('__HR_VITE__')), measured ? [marker] : []);
    assert.doesNotMatch(result.stdout, /private output/);
  }
});

test('first action nominates only the staged, passing tree once and preserves final new files', t => {
  const { dir, ws, mine } = fixture(t);
  const receipt = path.join(dir, 'candidate');
  const helper = path.join(ROOT, 'worker/first-action.cjs');
  const run = validation => spawnSync(process.execPath, ['-e', `
    const { nominate } = require(${JSON.stringify(helper)});
    nominate({ branch: 'dev/me', receipt: ${JSON.stringify(receipt)} }, async dir => {
      require('node:assert/strict').equal(require('node:fs').readFileSync(dir + '/task.js', 'utf8'), 'tested');
      ${validation}
    }).catch(err => { console.error(err.message); process.exitCode = 1; });
  `], { cwd: ws, env: GIT_ENV, encoding: 'utf8' });
  fs.writeFileSync(path.join(ws, 'task.js'), 'tested');
  git(ws, 'add', 'task.js');
  fs.writeFileSync(path.join(ws, 'task.js'), 'polished');
  assert.match(run("throw new Error('failed probe')").stderr, /failed probe/);
  assert.match(run("require('node:child_process').execFileSync('git', ['add', 'task.js'])").stderr, /Staged files changed/);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), mine);
  assert.equal(fs.existsSync(receipt), false);
  fs.writeFileSync(path.join(ws, 'task.js'), 'tested');
  git(ws, 'add', 'task.js');
  fs.writeFileSync(receipt + '.seen', '');
  const result = run('');
  assert.equal(result.status, 0, result.stderr);
  const sha = fs.readFileSync(receipt, 'utf8');
  assert.equal(sha, git(ws, 'rev-parse', 'HEAD'));
  assert.equal(git(ws, 'show', sha + ':task.js'), 'tested');
  fs.writeFileSync(path.join(ws, 'more.js'), 'later');
  assert.equal(run("throw new Error('duplicate')").status, 0);
  assert.equal(sh(ws, `usernode_commit_leftovers '${mine}' 'Complete build'`).code, 0);
  assert.equal(git(ws, 'show', 'HEAD:more.js'), 'later');
  assert.equal(git(ws, 'rev-parse', 'HEAD^'), sha);
});

test('a checkpoint export refuses to move the active branch even on a descendant', t => {
  const { ws, mine } = fixture(t);
  git(ws, 'checkout', '-qb', 'other');
  commitFile(ws, 'new.js', 'change', 'other change');
  const script = gitPush.buildExportScript({ workspace: ws, branchName: 'dev/me', checkpoint: true });
  assert.notEqual(spawnSync('sh', ['-c', script], { env: GIT_ENV }).status, 0);
  assert.equal(git(ws, 'rev-parse', 'dev/me'), mine);
});

test('main action requires a successful table write and a persisted row and status across separate contexts', async () => {
  const { exercise } = require('../worker/first-action.cjs');
  const url = 'http://127.0.0.1:4400';
  const action = { open: '', fields: [{ label: 'Task', type: 'text' }], submit: 'Add', transition: 'Finish', result: 'Done' };
  const run = async (failure, kind = 't/entries') => {
    let saved, contexts = 0, closed = 0;
    const browser = { async newContext() {
      const visit = ++contexts;
      const page = {
        setDefaultTimeout() {}, goto: async () => ({ ok: () => true }),
        getByLabel(name, opts) {
          assert.deepEqual([name, opts], ['Task', { exact: true }]);
          return { fill: async text => { saved = text; } };
        },
        getByRole(role, options) {
          if (role !== 'button') return page;
          assert.deepEqual(options, { exact: true, name: visit === 1 ? 'Add' : 'Finish' });
          return { click: async () => {} };
        },
        or: () => page,
        filter({ hasText }) { assert.ok(saved && hasText === saved); return page; },
        waitFor: async () => { if (failure === 'row') throw new Error('row missing'); },
        getByText(text, options) {
          if (text === 'Members notice') {
            assert.equal(options.exact, true);
            return { waitFor: async ({ state }) => {
              assert.equal(state, 'visible');
              if (failure === 'notice') throw new Error('missing');
            } };
          }
          assert.equal(text, 'Done');
          return { isVisible: async () => false, waitFor: async () => {
            if (failure === 'status') throw new Error('status missing');
          } };
        },
        async waitForResponse(matches) {
          assert.ok(matches({ url: () => url + '/_homeroom/v1/' + kind,
            request: () => ({ method: () => visit === 1 || kind.startsWith('f/') ? 'POST' : 'PATCH', postData: () => saved }) }));
          return { ok: () => failure !== 'write' };
        },
      };
      return { newPage: async () => page, close: async () => { closed++; } };
    } };
    try { await exercise(browser, url, action, failure ? ['Members notice'] : undefined); } finally { assert.equal(closed, contexts); }
    assert.equal(contexts, 3);
  };
  await run();
  await run(null, 'f/addTask');
  await assert.rejects(run('notice'), /sharing notice visible exactly once/);
  await assert.rejects(run('write'), /write failed/);
  await assert.rejects(run('row'), /row missing/);
  await assert.rejects(run('status'), /status missing/);
});

test('the independent browser requires a shared persisted change on the same row', async t => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch {
    try { ({ chromium } = require('playwright-core')); } catch { return t.skip('Playwright unavailable'); }
  }
  if (!fs.existsSync(chromium.executablePath())) return t.skip('Chromium unavailable');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const { exercise } = require('../worker/verify-first-build.cjs');
  const action = { open: '', fields: [{ label: 'Task', type: 'text' }], submit: 'Add', transition: 'Finish', result: 'Done' };
  const html = `<script src="/usernode-bridge/v1/bridge.js"></script>
    <label>Task<input></label><button>Add</button><article></article>
    <script>
    const path = '/_homeroom/v1/t/entries';
    const row = document.querySelector('article');
    document.querySelector('button').onclick = () => fetch(path, { method: 'POST',
      body: JSON.stringify({ text: document.querySelector('input').value }) });
    fetch(path).then(r => r.json()).then(({rows}) => {
      if (!rows.length) return;
      row.textContent = rows[0].text;
      if (rows[0].done) row.insertAdjacentHTML('beforeend', '<span>Done</span>');
      else {
        const finish = document.createElement('button');
        finish.textContent = 'Finish';
        finish.onclick = () => fetch(path + '/1', { method: 'PATCH', body: '{"done":true}' });
        row.append(finish);
      }
    });
    </script>`;
  // `leak`: what a table only its writer reads still gives the reader.
  let record, fake = false, hidden = false, leak = null;
  const assets = [];
  const server = require('node:http').createServer(async (req, res) => {
    if (req.url === '/usernode-bridge/v1/bridge.js') {
      assets.push(req.headers.authorization);
      res.setHeader('Content-Type', 'text/javascript');
      return res.end('');
    }
    const reader = req.headers.authorization === 'DraftProbe second';
    if (!reader && req.headers.authorization !== 'DraftProbe first') { res.writeHead(403); return res.end(); }
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end(reader && fake ? html.replace('if (rows[0].done)', 'if (true)') : html);
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && hidden && reader) {
      const one = req.url.endsWith('/1');
      if (one && leak !== 'row') { res.writeHead(404); return res.end('{"error":{"code":"not_found"}}'); }
      if (leak === 'refused') { res.writeHead(403); return res.end('{}'); }
      return res.end(JSON.stringify(one ? record : { rows: leak === 'list' ? [record] : [] }));
    }
    if (req.method === 'GET') return res.end(JSON.stringify({ rows: record ? [{ ...record, done: fake && reader ? false : record.done }] : [] }));
    let input = '';
    for await (const chunk of req) input += chunk;
    record = { id: 1, done: false, ...record, ...JSON.parse(input) };
    res.end(JSON.stringify(record));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const spec = { url: 'http://127.0.0.1:' + server.address().port + '/', action, writer: 'first', reader: 'second' };
  await exercise(browser, { ...spec, action: { ...action, transition: '', result: '' } });
  record = null;
  const stages = [];
  await exercise(browser, spec, stage => stages.push(stage));
  assert.deepEqual(stages, ['navigation', 'form', 'create', 'navigation', 'reload', 'transition',
    'navigation', 'result', 'navigation', 'sharing']);
  assert.equal(assets.length, 7);
  assert.ok(assets.every(value => value === undefined));
  record = null;
  fake = true;
  await assert.rejects(exercise(browser, spec), /Missing shared read/);
  // A table only its writer reads: the second person must not get the row.
  fake = false;
  hidden = true;
  const own = { ...spec, hidden: ['entries'] };
  record = null;
  await assert.rejects(exercise(browser, spec), Error, 'the shared check would have refused a private table');
  for (const [how, refused] of [[null, null], ['list', /Somebody else sees/], ['row', /Unexpected read/], ['refused', /Unexpected read/]]) {
    record = null;
    leak = how;
    if (refused) await assert.rejects(exercise(browser, own), refused, how);
    else await exercise(browser, own);
  }
});

test('the independent browser follows a main action that server functions do', async t => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch {
    try { ({ chromium } = require('playwright-core')); } catch { return t.skip('Playwright unavailable'); }
  }
  if (!fs.existsSync(chromium.executablePath())) return t.skip('Chromium unavailable');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const { exercise } = require('../worker/verify-first-build.cjs');
  const action = { open: '', fields: [{ label: 'Task', type: 'text' }], submit: 'Add', transition: 'Finish', result: 'Done' };
  // The finish is a row of another table, as a sign-up is.
  const html = `<label>Task<input></label><button>Add</button><article></article>
    <script>
    const api = '/_homeroom/v1/';
    const call = (name, body) => fetch(api + 'f/' + name, { method: 'POST', body: JSON.stringify(body) });
    const rows = name => fetch(api + 't/' + name).then(r => r.json()).then(r => r.rows);
    const row = document.querySelector('article');
    document.querySelector('button').onclick = () => call('addTask', { text: document.querySelector('input').value });
    rows('finishes').then(finishes => rows('tasks').then(([task]) => {
      if (!task) return;
      row.textContent = task.text;
      if (finishes.length) return row.insertAdjacentHTML('beforeend', '<span>Done</span>');
      const finish = document.createElement('button');
      finish.textContent = 'Finish';
      finish.onclick = () => call('finish', { task: task.id });
      row.append(finish);
    }));
    </script>`;
  let tables, mode;
  const server = require('node:http').createServer(async (req, res) => {
    const reader = req.headers.authorization === 'DraftProbe second';
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(html); }
    res.setHeader('Content-Type', 'application/json');
    let input = '';
    for await (const chunk of req) input += chunk;
    const [, , , kind, name, id] = req.url.split('/');
    if (kind === 'f') {
      if (mode === 'refused') { res.writeHead(409); return res.end('{"error":{"code":"refused"}}'); }
      const { text } = JSON.parse(input);
      if (name === 'addTask' && mode !== 'lost') tables.tasks.push({ id: 7, text });
      if (name === 'finish' && mode !== 'nothing') tables.finishes.push({ id: 9, task: 7 });
      return res.end('{"ok":true}');
    }
    if (name === 'tasks' && mode === 'unlisted') return res.end('{"rows":[]}');
    const kept = ['private', 'leak'].includes(mode) && name === 'tasks' && reader;
    if (id) {
      if (kept) { res.writeHead(404); return res.end('{"error":{"code":"not_found"}}'); }
      return res.end(JSON.stringify(tables[name].find(r => String(r.id) === id)));
    }
    res.end(JSON.stringify({ rows: kept && mode !== 'leak' ? [] : tables[name] || [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const spec = { url: 'http://127.0.0.1:' + server.address().port + '/', action, writer: 'first', reader: 'second' };
  const run = (how, more = {}) => {
    tables = { tasks: [], finishes: [] };
    mode = how;
    return exercise(browser, { ...spec, ...more });
  };
  await run(null);
  await run(null, { action: { ...action, transition: '', result: '' } });
  await run('private', { hidden: ['tasks'] });
  await Promise.all([assert.rejects(run('refused'), /Create failed/)]);
  await assert.rejects(run('leak', { hidden: ['tasks'] }), /Somebody else sees/);
  await assert.rejects(run('nothing'), Error, 'a function that changed nothing shows no result');
  await assert.rejects(run('lost'), Error, 'a function that kept nothing shows no row');
  await assert.rejects(run('unlisted'), Error, 'a row no list has is not one to check');
});

test('a finished build is only opened, as two people, and must show and load', async t => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch {
    try { ({ chromium } = require('playwright-core')); } catch { return t.skip('Playwright unavailable'); }
  }
  if (!fs.existsSync(chromium.executablePath())) return t.skip('Chromium unavailable');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const { exercise } = require('../worker/verify-first-build.cjs');
  const list = "fetch('/_homeroom/v1/t/tasks').then(r => r.json())";
  const PAGES = {
    works: `<h1>Tasks</h1><script>${list}; fetch('/_homeroom/v1/live').catch(() => {});</script>`,
    refusal: "<h1>Tasks</h1><script>fetch('/_homeroom/v1/f/taken', { method: 'POST', body: '{}' });</script>",
    recovers: `<h1>Tasks</h1><script>fetch('/_homeroom/v1/t/flaky').then(() => fetch('/_homeroom/v1/t/flaky'));</script>`,
    missing: `<h1>Tasks</h1><img src="/nothing.png"><script>fetch('/nothing'); fetch('/_homeroom/v1/t/tasks/9');</script>`,
    logged: "<h1>Tasks</h1><script>console.error('a word of its own');</script>",
    empty: '<div id="root"></div>',
    throws: '<h1>Tasks</h1><script>throw new Error("no");</script>',
    caught: '<h1>Something went wrong!</h1><script>console.error(new Error("no"));</script>',
    list: "<h1>Tasks</h1><script>fetch('/_homeroom/v1/t/broken');</script>",
    late: "<h1>Tasks</h1><script>setTimeout(() => fetch('/_homeroom/v1/t/broken'), 500);</script>",
    script: '<h1>Tasks</h1><script src="/assets/missing.js"></script>',
    fn: "<h1>Tasks</h1><script>fetch('/_homeroom/v1/f/broken', { method: 'POST', body: '{}' });</script>",
    reader: "<h1>Tasks</h1><script>fetch('/_homeroom/v1/t/mine');</script>",
  };
  // Each has a server of its own, so they are opened side by side.
  const open = async (name, stage) => {
    let flaky = 0;
    const got = { people: [], writes: 0 };
    const server = require('node:http').createServer((req, res) => {
      const who = req.headers.authorization;
      const send = (code, body = '{}') => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body); };
      if (req.url === '/') {
        got.people.push(who);
        res.setHeader('Content-Type', 'text/html');
        return res.end(PAGES[name]);
      }
      if (req.method !== 'GET' && !req.url.includes('/f/')) got.writes += 1;
      if (req.url.endsWith('/tasks')) return send(200, '{"rows":[]}');
      if (req.url.endsWith('/taken')) return send(409);
      if (req.url.endsWith('/flaky')) return send(flaky++ % 2 ? 200 : 503);
      if (req.url.endsWith('/mine')) return send(who === 'DraftProbe second' ? 403 : 200, '{"rows":[]}');
      return send(req.url.endsWith('/broken') ? 500 : 404);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      await exercise(browser, { url: 'http://127.0.0.1:' + server.address().port + '/', action: null, writer: 'first', reader: 'second' }, stage);
      return got;
    } finally { server.close(); }
  };
  const stages = [];
  const [works] = await Promise.all([open('works', stage => stages.push(stage)), open('refusal'), open('recovers'), open('logged'),
    open('missing')]);
  assert.deepEqual(stages, ['navigation', 'opening', 'navigation', 'opening']);
  assert.deepEqual(works, { people: ['DraftProbe first', 'DraftProbe second'], writes: 0 });
  await Promise.all([['empty', /empty/], ['throws', /crashed/], ['caught', /crashed/], ['list', /did not load/]]
    .map(([name, why]) => assert.rejects(open(name), why, name)));
  await Promise.all([['late', /did not load/], ['script', /did not load/], ['fn', /did not load/], ['reader', /did not load/]]
    .map(([name, why]) => assert.rejects(open(name), why, name)));
});

test('the second person of the draft check is kept from the rows only their own people see', () => {
  const { checkDeclarations } = require('../src/framework2/declarations');
  const { hiddenTables } = require('../src/framework2-creation/verify-draft');
  const columns = { title: { type: 'text' } };
  const { declarations } = checkDeclarations({ tables: {
    open: { preset: 'members', columns }, scores: { preset: 'owner', columns }, notes: { preset: 'private', columns },
    clubs: { preset: 'shared', columns }, bands: { preset: 'shared', access: { read: ['members'] }, columns },
  } });
  const people = Object.keys(declarations.tables).filter((name) => name.endsWith('_people'));
  assert.deepEqual(hiddenTables(declarations).filter((name) => !people.includes(name)).sort(), ['clubs', 'notes']);
});

// test:changed: when src/framework2-creation/recovery (the generated hook and example)
test('the recovery starter shares a stream on retry, clears failed reads and stops on unmount', () => {
  const starter = require('../src/framework2/starter');
  const files = starter.starterFiles();
  const content = path => files.find(f => f.path === path).content;
  const original = content('src/tables.ts');
  require('../src/framework2-creation/starter').addRecovery(files);
  assert.equal(content('src/routes/__root.tsx').split('accessLines.map').length, 2);
  assert.match(content('src/routes/example.tsx'), /role="status">\s*No entries/);
  assert.match(content('src/routes/example.tsx'), /retry\(\);\s+input.current\?\.focus\(\)/);
  assert.match(content('CLAUDE.md'), /single visible access notice/);
  assert.equal(starter.starterFiles().find(f => f.path === 'src/tables.ts').content, original);

  // Execute the generated TypeScript with a controlled effect lifetime. The
  // bridge ignores replies to stopped listeners and closes on the last stop.
  const ts = require('typescript');
  const js = ts.transpileModule(content('src/tables.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let state = null, cleanup, openings = 0;
  const listeners = new Set();
  const bridge = { live(query, receive, fail) {
    if (!listeners.size) openings++;
    const listener = { receive, fail };
    listeners.add(listener);
    return () => assert.ok(listeners.delete(listener));
  } };
  const react = {
    useState: () => [state, value => { state = value; }],
    useEffect: start => { if (!cleanup) cleanup = start(); },
  };
  const exports = {};
  require('node:vm').runInNewContext(js, {
    exports, require(name) { assert.equal(name, 'react'); return react; },
    window: { homeroom: { table: () => bridge } },
  });
  const read = () => exports.useLiveRows('entries');
  assert.equal(read().loading, true);
  const [first] = listeners;
  first.receive([{ id: 1 }]);
  assert.equal(read().rows[0].id, 1);
  first.fail(new Error('offline'));
  assert.equal(read().rows.length, 0);
  assert.equal(read().error.message, 'offline');
  const retry = read().retry;
  retry();
  assert.equal(read().loading, true);
  assert.equal(listeners.has(first), false);
  assert.equal(listeners.size, 1);
  assert.equal(openings, 1);
  const [second] = listeners;
  second.receive([{ id: 2 }]);
  assert.equal(read().rows[0].id, 2);
  assert.equal(read().error, null);
  cleanup();
  retry();
  assert.equal(listeners.size, 0);
});

// The bridge's types (react-toolchain.js BRIDGE_TYPES) are generated with the
// tables, so a build never looks them up in bridge.js. Checked with the
// TypeScript compiler over both starters; react is a two-hook stand-in.
test('both React starters type window.homeroom and window.usernode from the generated file, and an older project keeps its own', t => {
  const ts = require('typescript');
  const tooling = require('../src/framework2/react-toolchain');
  const starter = require('../src/framework2/starter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-types-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.copyFileSync(path.join(starter.FILES_DIR, 'dapp.json'), path.join(root, 'dapp.json'));
  tooling.writeTableTypes(root);
  // Who can see and change what, for the root layout, on every build.
  const shown = () => JSON.parse(fs.readFileSync(path.join(root, '.homeroom/access.ts'), 'utf8').split('string[] = ')[1].replace(/;\n$/, ''));
  assert.deepEqual(shown(), [require('../src/framework2/tables-only').MEMBER_NOTICE,
    'If the app is shared outside the project, visitors can see what every member can see, but not who added it.']);
  const manifest = path.join(root, 'dapp.json');
  const before = fs.readFileSync(manifest, 'utf8');
  const changed = JSON.parse(before);
  changed.tables.notes = { preset: 'private', columns: { text: { type: 'text' } } };
  fs.writeFileSync(manifest, JSON.stringify(changed));
  tooling.writeTableTypes(root);
  assert.deepEqual(shown(), ['Who can see and change what', 'Notes: only the person who added one can see, change or delete it.',
    'Every member includes people who join later.'], 'and not the starter\'s table, which no screen uses');
  fs.writeFileSync(manifest, before);
  tooling.writeTableTypes(root);
  const generated = fs.readFileSync(path.join(root, 'src/tables.gen.d.ts'), 'utf8');
  assert.doesNotMatch(generated, /declare global/, 'globals stay with the project\'s own tables.ts');

  const react = `declare module 'react' {
    export function useState<T>(value: T): [T, (next: T) => void];
    export function useEffect(start: () => void | (() => void), deps?: unknown[]): void;
  }`;
  const good = `import { table, type Me, type Row, type Theme } from './tables';
    export async function probe(row: Row<'entries'>): Promise<number> {
      const me: Me | null = await window.homeroom.me();
      const theme: Theme | null = window.usernode.theme;
      window.addEventListener('usernode:theme-changed', event => event.detail.theme satisfies Theme);
      const opened: true = (await window.usernode.reportContent({ id: String(row.id), text: row.text, author: 'ana' })).opened;
      const page = await table('entries').list({ where: { text: { ne: '' }, id: [1, 2] }, order: '-created_at', limit: 5, mine: true });
      const made: Row<'entries'>[] = await table('entries').create([{ text: 'a' }]);
      table('entries').live(rows => rows.length)();
      return page.rows.length + made.length + (me?.role === 'admin' ? 1 : 0) + (theme ? 1 : 0) + (opened ? 1 : 0);
    }`;
  const bad = `import { table } from './tables';
    export async function bad() {
      await window.usernode.reportContent({ text: 'no id' });
      await table('entries').list({ where: { nope: 1 } });
      return (await window.homeroom.me()).username;
    }`;
  const check = files => {
    const dir = path.join(root, 'check');
    const host = ts.createCompilerHost({});
    const own = name => files[path.relative(dir, path.resolve(name))];
    const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], types: [] };
    Object.assign(host, {
      fileExists: name => own(name) != null || ts.sys.fileExists(name),
      directoryExists: name => path.resolve(name) === dir || ts.sys.directoryExists(name),
      realpath: name => name,
      readFile: name => own(name) ?? ts.sys.readFile(name),
      getSourceFile: (name, version) => {
        const text = own(name) ?? ts.sys.readFile(name);
        return text == null ? undefined : ts.createSourceFile(name, text, version);
      },
    });
    const program = ts.createProgram(Object.keys(files).map(f => path.join(dir, f)), options, host);
    return ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '));
  };

  const base = starter.starterFiles();
  const recovery = starter.starterFiles();
  require('../src/framework2-creation/starter').addRecovery(recovery);
  for (const files of [base, recovery]) {
    const tables = files.find(f => f.path === 'src/tables.ts').content;
    const project = { 'tables.gen.d.ts': generated, 'tables.ts': tables, 'react.d.ts': react };
    assert.deepEqual(check({ ...project, 'probe.ts': good }), []);
    const errors = check({ ...project, 'probe.ts': bad }).join('\n');
    assert.match(errors, /Property 'id' is missing/);
    assert.match(errors, /'nope' does not exist/);
    assert.match(errors, /possibly 'null'/);
  }

  // A project made before: its tables.ts declares window.homeroom itself and
  // it wrote its own usernode declarations. The new exports change neither.
  const older = `import type { Tables } from './tables.gen';
    declare global { interface Window { homeroom: { table<N extends keyof Tables>(name: N): unknown } } }
    export {};`;
  const ownUsernode = 'export {}; declare global { interface Window { usernode?: { theme?: string | null } } }';
  assert.deepEqual(check({ 'tables.gen.d.ts': generated, 'tables.ts': older, 'usernode.d.ts': ownUsernode }), []);
});
