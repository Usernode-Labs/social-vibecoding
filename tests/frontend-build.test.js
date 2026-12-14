'use strict';

// The frontend build (framework2/frontend-build.js) on a starter's tree: what
// it makes is the source's public/ files byte for byte, plus exactly the
// stamps it is there to add (the name filled in, the API version, the
// hashed names the page points at), and a tailwind.css identical to the
// starter's own `npm run build:css`. Then what refuses a build.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const build = require('../src/framework2/frontend-build');
const { buildReactAssets } = require('../src/framework2-platform/react-release');
const kubernetes = require('../src/services/kubernetes');
const projectSource = require('../src/services/project-source');
const { getTemplateFiles } = require('../src/services/template');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const starter = () => getTemplateFiles('Grocery Test', 'grocery-test', 'postgres://unused/unused', null, { template: 'grocery-list' });
const NAME = 'Grocery & "Co"';
const fakeCss = async () => ({ bytes: Buffer.from('.x{color:red}'), ms: 0 });

// The starter's stylesheet as its image build makes it: its files on disk,
// then the command line its package.json's build:css runs, with the
// Tailwind the platform ships (the version the starter pins).
function starterStylesheet(tree) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-build-test-'));
  try {
    for (const f of tree) {
      if (!/^(tailwind\.config\.js|styles\/|public\/)/.test(f.path)) continue;
      fs.mkdirSync(path.join(dir, path.dirname(f.path)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.path), f.content);
    }
    const script = JSON.parse(tree.find((f) => f.path === 'package.json').content).scripts['build:css'];
    assert.equal(script, 'tailwindcss -c tailwind.config.js -i styles/tailwind-input.css -o public/tailwind.css --minify');
    execFileSync(process.execPath, [require.resolve('tailwindcss/lib/cli.js'), ...script.split(' ').slice(1)], { cwd: dir, stdio: 'ignore' });
    return fs.readFileSync(path.join(dir, 'public/tailwind.css'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a starter builds to its own files plus the stamps, and the stylesheet its image build would make', { timeout: 120000 }, async () => {
  const tree = starter();
  const source = new Map(tree.filter((f) => f.path.startsWith('public/')).map((f) => [f.path.slice(7), Buffer.from(f.content)]));
  const out = await build.buildFrontend(tree, { appName: NAME, apiVersion: 3 });
  assert.equal(out.stylesheet.made, true);
  const built = new Map(out.files.map((f) => [f.path, f]));

  // The stylesheet: byte for byte the starter's own build.
  const css = starterStylesheet(tree);
  assert.ok(css.length > 1000);
  assert.ok(built.get('tailwind.css').bytes.equals(css), 'tailwind.css is what npm run build:css makes');

  // Every other source file is served unchanged under its own name and under
  // a hashed one; only index.html changes.
  const alias = new Map();
  for (const [p, bytes] of [...source, ['tailwind.css', css]]) {
    if (p === 'index.html') continue;
    assert.ok(built.get(p).bytes.equals(bytes), `${p} is unchanged`);
    assert.equal(built.get(p).immutable, false);
    const named = p.replace(/(\.[a-z]+)$/, `.${sha(bytes).slice(0, 12)}$1`);
    assert.ok(built.get(named).bytes.equals(bytes), `${named} carries ${p}'s bytes`);
    assert.equal(built.get(named).immutable, true);
    alias.set(p, named);
  }
  assert.deepEqual([...built.keys()].sort(), [...source.keys(), 'tailwind.css', ...alias.values()].sort(),
    'nothing else is served');

  // index.html: the source with exactly the stamps.
  const page = source.get('index.html').toString('utf8');
  const stamps = [
    ['<head>', '<head>\n<meta name="usernode-api-version" content="3">'],
    ['href="/tailwind.css"', `href="/${alias.get('tailwind.css')}"`],
    ['src="/live-updates.js"', `src="/${alias.get('live-updates.js')}"`],
    ['src="/app.js"', `src="/${alias.get('app.js')}"`],
  ];
  let expected = page.replaceAll('{{APP_NAME}}', 'Grocery &amp; &quot;Co&quot;');
  for (const [from, to] of stamps) {
    assert.equal(expected.split(from).length, 2, `${from} appears once in the source page`);
    expected = expected.replace(from, to);
  }
  assert.equal(page.split('{{APP_NAME}}').length - 1, 3, 'the name is filled in three places');
  assert.equal(built.get('index.html').bytes.toString('utf8'), expected);
  assert.equal(built.get('index.html').type, 'text/html; charset=utf-8');
  assert.equal(built.get('app.js').type, 'text/javascript; charset=utf-8');
  assert.equal(built.get('tailwind.css').type, 'text/css; charset=utf-8');
});

test('words.json fills the page, and only local scripts and stylesheets get hashed names', async () => {
  const tree = [
    { path: 'public/index.html', content: [
      '<!doctype html><html><HEAD lang="x"><title>{{APP_NAME}}</title>',
      '<!-- <script src="/a.js"></script> -->',
      '<link rel="stylesheet" href="css/s.css"><link rel="icon" href="https://cdn.example/x.png">',
      "<script src='./a.js'></script><script src=\"/a.js?v=1\"></script><script src=//cdn.example/a.js></script>",
      '<script src=a.js defer></script><img src="/a.js"></head><body>{{WORD}}</body></html>'].join('\n') },
    { path: 'public/a.js', content: 'console.log(1)' },
    { path: 'public/css/s.css', content: 'b{}' },
    { path: 'words.json', content: JSON.stringify({ WORD: 'Hello <you>' }) },
    { path: 'server.js', content: 'ignored' },
  ];
  const out = await build.buildFrontend(tree, { appName: 'P', apiVersion: 1, compile: fakeCss });
  assert.equal(out.stylesheet.made, false, 'no input stylesheet, no compile');
  const page = out.files.find((f) => f.path === 'index.html').bytes.toString('utf8');
  const a = `a.${sha('console.log(1)').slice(0, 12)}.js`;
  const s = `css/s.${sha('b{}').slice(0, 12)}.css`;
  assert.match(page, /<HEAD lang="x">\n<meta name="usernode-api-version" content="1"><title>P<\/title>/);
  assert.match(page, /<!-- <script src="\/a.js"><\/script> -->/, 'a comment is left as it is');
  assert.ok(page.includes(`<link rel="stylesheet" href="/${s}">`));
  assert.ok(page.includes('href="https://cdn.example/x.png"'));
  assert.ok(page.includes(`<script src='/${a}'></script><script src="/a.js?v=1"></script><script src=//cdn.example/a.js></script>`));
  assert.ok(page.includes(`<script src="/${a}" defer></script><img src="/a.js">`));
  assert.ok(page.includes('<body>Hello &lt;you&gt;</body>'));
  assert.ok(!out.files.some((f) => f.path === 'server.js' || f.path === 'words.json'), 'only public/ is served');
});

test('a build is refused for paths it cannot serve, a config of its own, a stylesheet that reads files, or a page it cannot stamp', async () => {
  const page = { path: 'public/index.html', content: '<html><head></head></html>' };
  const refused = async (tree, code, opts = {}) => assert.rejects(
    build.buildFrontend(tree, { appName: 'P', apiVersion: 1, compile: fakeCss, ...opts }), { code });
  await refused([page, { path: 'public/../server.js', content: 'x' }], 'frontend_path');
  await refused([page, { path: 'public/a\u0000.js', content: 'x' }], 'frontend_path');
  for (const reserved of ['usernode-bridge', 'usernode-native', 'usernode-tailwind', '_homeroom']) {
    await refused([page, { path: `public/${reserved}/x.js`, content: 'x' }], 'frontend_path');
  }
  await refused([{ path: 'public/app.js', content: 'x' }], 'frontend_no_page');
  await refused([{ path: 'public/index.html', content: '<html><body></body></html>' }], 'frontend_api_version');
  await refused([{ path: 'public/index.html', content: '<head><meta name="usernode-api-version" content="9"></head>' }], 'frontend_api_version');
  const css = { path: 'styles/tailwind-input.css', content: '@tailwind base;' };
  await refused([page, css, { path: 'tailwind.config.js', content: 'module.exports = { plugins: [require("fs")] }' }], 'frontend_tailwind_config');
  for (const rule of ['@import "../../src/config.js";', '@config "../x.js";', '@plugin "x";', '@IMPORT url(x.css);']) {
    await refused([page, { path: 'styles/tailwind-input.css', content: `@tailwind base;\n${rule}` }], 'frontend_stylesheet');
  }
  await refused([page, { path: 'public/big.bin', content: Buffer.alloc(build.MAX_FILE_BYTES + 1) }], 'frontend_too_large');
  // A comment mentioning @import is not a rule; the starter's own config passes.
  const ok = await build.buildFrontend([page, { path: 'styles/tailwind-input.css', content: '/* no @import */ @tailwind base;' },
    { path: 'tailwind.config.js', content: build.starterTailwindConfig() }], { appName: 'P', apiVersion: 1, compile: fakeCss });
  assert.equal(ok.stylesheet.made, true);
  assert.ok(ok.files.some((f) => f.path === 'tailwind.css'));
});

test('a failed React release reports both the Job reason and sanitized pod output', async (t) => {
  const url = 'https://source.example.test/project.git';
  const token = 'synthetic-source-grant';
  t.mock.method(projectSource, 'workloadRead', () => ({ url, token }));
  const failure = new Error('synthetic private runner argv');
  t.mock.method(kubernetes, 'runUnitSuiteJob', async () => { throw failure; });

  const reason = 'BackoffLimitExceeded: Error';
  const diagnostic = 'Do not commit node_modules';
  const prefix = 'React frontend build failed. ';
  const run = (stderr, stdout) => {
    Object.assign(failure, { stderr, stdout });
    return buildReactAssets({ workerRuntime: 'kubernetes' },
      { id: 42, repo_url: 'https://github.com/example/project' }, 'a'.repeat(40));
  };

  await assert.rejects(run(reason, Buffer.from([url, token, 'HOMEROOM_ASSET_CHUNK YWJj', diagnostic].join('\n'))), {
    message: prefix + reason + '\n[project repository]\n[redacted]\n\n' + diagnostic,
  });
  await assert.rejects(run('x'.repeat(4000) + reason, 'y'.repeat(4000) + diagnostic), (err) => {
    assert.equal(err.message.length, prefix.length + 3000);
    assert.ok(err.message.includes(reason + '\n'));
    assert.ok(err.message.endsWith(diagnostic));
    return true;
  });
  await assert.rejects(run(' ', diagnostic), { message: prefix + diagnostic });
  await assert.rejects(run(reason, ''), { message: prefix + reason });
  await assert.rejects(run('', 'HOMEROOM_ASSET_CHUNK YWJj'), { message: prefix + 'The build worker did not complete.' });
});

test('Vite evidence measures actual invocations, ignores generated output and preserves failures', async t => {
  const evidence = require('../src/framework2/vite-evidence');
  const vite = require('../src/framework2-creation/vite-builds');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-inputs-'));
  let sink;
  const log = '/tmp/hr-vite-' + crypto.randomBytes(5).toString('hex');
  fs.writeFileSync(log, '', { flag: 'wx' });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(log, { force: true });
  });
  const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
  write('package-lock.json', 'locked');
  fs.mkdirSync(path.join(root, 'src'));
  write('src/main.tsx', 'private source');
  const build = fn => evidence.build(root, NAME, fn, sink);
  assert.equal(await build(() => 1), 1);
  assert.equal(fs.readFileSync(log, 'utf8'), '');
  sink = log;
  await build(() => 2);
  fs.mkdirSync(path.join(root, '.homeroom'));
  write('.homeroom/log', 'private');
  write('src/routeTree.gen.ts', 'generated');
  await assert.rejects(build(() => { throw new Error('secret failure'); }), /secret failure/);
  write('src/main.tsx', 'different');
  await build(() => 3);
  write('package-lock.json', 'changed');
  await build(() => 4);
  const raw = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(raw, /private|secret|main.tsx/);
  const builds = raw.trim().split('\n').map(line => vite.parse(line, 'build_test'));
  assert.equal(new Set(builds.map(b => b.id)).size, 4);
  assert.deepEqual(builds.map(b => b.outcome), ['passed', 'failed', 'passed', 'passed']);
  assert.equal(builds[0].inputs, builds[1].inputs);
  assert.equal(new Set(builds.map(b => b.inputs)).size, 3);
  assert.notEqual(builds[3].inputs, await evidence.fingerprint(root, 'Other'));
  assert.equal(vite.parse(raw.trim(), 'preview'), null);
  assert.equal(vite.parse(raw.split('\n')[0], 'private'), null);
  fs.unlinkSync(log);
  assert.equal(await build(() => 5), 5, 'a missing sink cannot fail a build');
});

test('release packaging keeps the asset protocol and failure diagnostics separate from timing evidence', async t => {
  const app = { id: 42, repo_url: 'https://github.com/example/project' };
  const packed = require('node:zlib').gzipSync(JSON.stringify([{ path: 'index.html', data: 'YQ==' }])).toString('base64');
  const line = '__HR_VITE__ ' + crypto.randomUUID() + ' passed 10 -';
  const output = [line, 'HOMEROOM_ASSET_CHUNK ' + packed, 'HOMEROOM_ASSET_END 1'].join('\n');
  const seen = [];
  t.mock.method(projectSource, 'workloadRead', () => ({ url: app.repo_url, token: 'synthetic-token' }));
  let failed = false;
  t.mock.method(kubernetes, 'runUnitSuiteJob', async (_, job) => {
    assert.equal(job.env.HOMEROOM_VITE_OBSERVER, 'job');
    if (failed) throw Object.assign(new Error('argv'), { stdout: line, stderr: 'type check failed' });
    return { stdout: output };
  });
  const run = () => buildReactAssets({ workerRuntime: 'kubernetes' }, app, 'a'.repeat(40), null, s => seen.push(s));
  assert.deepEqual(await run(), [{ path: 'public/index.html', content: Buffer.from('a') }]);
  failed = true;
  await assert.rejects(run(), { message: 'React frontend build failed. type check failed' });
  assert.deepEqual(seen, [output, line]);
});
