'use strict';

// Creation-time starter templates (#3521): the frozen list, the unchanged
// empty scaffold and the four themed generated repositories. The browser
// behaviour of the generated starters is exercised against a real database in
// tests/app-templates-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { getTemplateFiles } = require('../src/services/template');
const templates = require('../src/services/app-templates');

const THEMED = ['social-productivity', 'multimedia-social', '2d-game', '3d-game'];
const EMPTY_PATHS = [
  'CLAUDE.md', 'README.md', 'package.json', 'package-lock.json', 'Dockerfile',
  'tailwind.config.js', 'styles/tailwind-input.css', '.dockerignore', '.gitignore',
  'project.toml', 'dapp.json', '.claude/settings.json',
  '.claude/hooks/homeroom-freshness.sh', '.claude/README.md', 'server.js', 'public/index.html',
];

function filesOf(id = 'empty') {
  return getTemplateFiles('My App', 'my-app-123', 'pg://x', 'secret', { template: id });
}

function file(list, p) {
  const f = list.find((x) => x.path === p);
  assert.ok(f, `template contains ${p}`);
  return f.content;
}

test('the frozen template list is the single source for titles and captions', () => {
  assert.ok(Object.isFrozen(templates.TEMPLATES));
  assert.deepEqual([...templates.TEMPLATE_IDS], ['empty', ...THEMED]);
  assert.equal(templates.DEFAULT_TEMPLATE, 'empty');
  const byId = new Map(templates.TEMPLATES.map((t) => [t.id, t]));
  assert.deepEqual(
    THEMED.map((id) => [byId.get(id).title, byId.get(id).caption]),
    [
      ['Social productivity', 'Shared goals with progress check-ins.'],
      ['Multimedia social', 'A feed of photos, audio and video links.'],
      ['2D game', 'A playable arcade game with a shared high-score board.'],
      ['3D game', 'A playable 3D game with a shared high-score board.'],
    ]
  );
  assert.equal(templates.isTemplateId('2d-game'), true);
  assert.equal(templates.isTemplateId('2D-game'), false, 'case sensitive');
  assert.equal(templates.isTemplateId(2), false);
  assert.equal(templates.templateOf('missing').id, 'empty');
});

test('the empty template is byte-for-byte today\'s scaffold', () => {
  const list = filesOf('empty');
  assert.deepEqual(list.map((f) => f.path), EMPTY_PATHS);
  const server = file(list, 'server.js');
  assert.doesNotMatch(server, /usernode-starter-mount|require\('\.\/starter'\)/);
  assert.ok(!list.some((f) => f.path === 'starter.js' || f.path === 'public/app.js'));
  assert.equal(getTemplateFiles('My App', 'my-app-123', 'pg://x', 'secret', { template: 'not-a-template' })[0].path, 'CLAUDE.md');
  assert.deepEqual(filesOf('not-a-template').map((f) => f.path), EMPTY_PATHS);
});

for (const id of THEMED) {
  test(`${id}: generated files share auth, mount starter routes and parse as JavaScript`, () => {
    const list = filesOf(id);
    for (const p of ['public/index.html', 'public/app.js', 'starter.js', 'server.js', 'README.md', 'CLAUDE.md']) {
      assert.ok(list.some((f) => f.path === p), `${id} contains ${p}`);
    }
    const server = file(list, 'server.js');
    const starter = file(list, 'starter.js');
    assert.match(server, /jwt\.verify\(token, JWT_PUBLIC_KEY, \{/);
    assert.match(server, /algorithms: \['RS256'\]/);
    assert.match(server, /issuer: 'usernode'/);
    assert.match(server, /audience: APP_AUDIENCE/);
    assert.match(server, /if \(!req\.user\) return res\.status\(401\)/);
    assert.ok(server.includes("require('./starter').mount(app, pool);"));
    assert.ok(server.indexOf("require('./starter').mount(app, pool);") < server.indexOf("app.use(express.static(path.join(__dirname, 'public')));"),
      'starter mounts before static and the HTML handlers');
    assert.ok(server.indexOf('if (!req.user) return res.status(401)') < server.indexOf("require('./starter').mount(app, pool);"),
      'the starter mounts after the auth middleware');
    assert.match(starter, /CREATE TABLE IF NOT EXISTS [a-z_]+/);
    assert.match(starter, /module\.exports = \{ mount \};/);

    const html = file(list, 'public/index.html');
    assert.match(html, /usernode-dev-console@1/);
    assert.match(html, /window\.__usernodeDevConsole/);
    assert.match(html, /<title>My App<\/title>/);
    assert.match(html, /<link rel="stylesheet" href="\/tailwind\.css">/);
    assert.match(html, /<script src="\/usernode-bridge\/v1\/bridge\.js"><\/script>/);
    assert.doesNotMatch(html, /<(?:script|link|img)\b[^>]*\b(?:src|href)="https?:\/\//,
      `${id} loads no off-origin script or asset`);
    assert.doesNotMatch(html, /usernode-starter-notice@1/);
    assert.doesNotMatch(html, /Press!/);

    // Every generated JavaScript file is valid source: CommonJS with the
    // syntax of a script, and the 3D app as an ES module.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starter-${id}-`));
    try {
      const checks = [
        ['starter.js', starter],
        ['server.js', server],
        [id === '3d-game' ? 'app.mjs' : 'app.js', file(list, 'public/app.js')],
      ];
      for (const [name, source] of checks) {
        const filePath = path.join(dir, name);
        fs.writeFileSync(filePath, source);
        const result = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
        assert.equal(result.status, 0, `${id} ${name} must parse: ${result.stderr}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // Every starter API route sits behind the existing auth gate.
    for (const m of starter.matchAll(/app\.(get|post|put|delete|patch)\('([^']+)'/g)) {
      if (id === '3d-game' && m[2].startsWith('/vendor/three.')) continue;
      assert.ok(m[2].startsWith('/api/'), `${id} route ${m[2]} is under /api/ and therefore authenticated`);
    }

    const readme = file(list, 'README.md');
    assert.match(readme, new RegExp(`^# My App`, 'm'));
    assert.match(readme, new RegExp(templates.templateDisplayName(id)));
    assert.match(readme, /Start a new change/);
    const claude = file(list, 'CLAUDE.md');
    assert.match(claude, new RegExp(`## Starter template: ${templates.templateDisplayName(id)}`));
    assert.match(claude, /usernode-dev-console@1/);
    assert.doesNotMatch(claude, /placeholder\s+content/i);
  });
}

test('social productivity starter has its Goals screen, routes and tables', () => {
  const list = filesOf('social-productivity');
  const html = file(list, 'public/index.html');
  const app = file(list, 'public/app.js');
  const starter = file(list, 'starter.js');
  for (const text of ['Goals', 'Add goal', 'No goals yet.']) assert.ok(html.includes(text), text);
  for (const text of ['Claim', 'Check in', 'Done']) assert.ok(app.includes(text), text);
  for (const table of ['goals', 'goal_checkins']) {
    assert.match(starter, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  }
  for (const route of ["'/api/goals'", "'/api/goals/:id/claim'", "'/api/goals/:id/checkins'"]) {
    assert.ok(starter.includes(route), route);
  }
  assert.match(starter, /Someone already claimed this goal\./);
  assert.match(starter, /req\.user\.id/);
  assert.match(starter, /req\.user\.username/);
});

test('multimedia social starter has its Feed screen, media element error copy and like toggle', () => {
  const list = filesOf('multimedia-social');
  const html = file(list, 'public/index.html');
  const app = file(list, 'public/app.js');
  const starter = file(list, 'starter.js');
  for (const text of ['Feed', 'Photo', 'Audio', 'Video', 'Post', 'No posts yet.']) {
    assert.ok(html.includes(text), text);
  }
  for (const text of ['Like', 'This media could not load.']) assert.ok(app.includes(text), text);
  for (const table of ['media_posts', 'media_likes']) {
    assert.match(starter, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  }
  assert.match(starter, /PRIMARY KEY \(post_id, user_id\)/);
  assert.match(starter, /parsed\.protocol === 'http:' \|\| parsed\.protocol === 'https:'/);
  assert.match(starter, /req\.body\.url/);
  // The browser sets the media source property, never markup.
  assert.match(app, /media\.src = post\.url/);
  assert.doesNotMatch(app, /innerHTML/);
});

test('2D game starter is Star Catch with a 30 second round and shared score routes', () => {
  const list = filesOf('2d-game');
  const html = file(list, 'public/index.html');
  const app = file(list, 'public/app.js');
  const starter = file(list, 'starter.js');
  for (const text of ['Star Catch', 'Score', 'Top 10', 'Play', 'Play again', 'Left', 'Right']) {
    assert.ok(html.includes(text) || app.includes(text), text);
  }
  assert.ok(html.includes('Left') && html.includes('Right'));
  assert.match(html, /<canvas id="game-canvas"/);
  assert.match(app, /ROUND_MS = 30000/);
  assert.match(app, /Math\.max\(0, score \+ amount\)/);
  assert.match(app, /item\.kind === 'star' \? 1 : -2/);
  assert.match(starter, /CREATE TABLE IF NOT EXISTS game_scores/);
  assert.match(starter, /MAX_SCORE = 100000/);
  assert.match(starter, /GREATEST\(game_scores\.best, EXCLUDED\.best\)/);
  assert.match(starter, /LIMIT 10/);
  const pkg = JSON.parse(file(list, 'package.json'));
  assert.equal(pkg.dependencies.three, undefined, '2D game does not need three');
});

test('3D game starter is Gem Run with three.js served locally, 60 second rounds and a 10000 cap', () => {
  const list = filesOf('3d-game');
  const html = file(list, 'public/index.html');
  const app = file(list, 'public/app.js');
  const starter = file(list, 'starter.js');
  for (const text of ['Gem Run', 'Score', 'Top 10', 'Play', 'Play again']) {
    assert.ok(html.includes(text) || app.includes(text), text);
  }
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(app, /import \* as THREE from '\.\/vendor\/three\.module\.js';/);
  assert.match(app, /ROUND_MS = 60000/);
  assert.match(app, /addScore\(10\)/);
  assert.match(app, /OctahedronGeometry/);
  assert.match(app, /PerspectiveCamera/);
  assert.match(starter, /CREATE TABLE IF NOT EXISTS game_scores/);
  assert.match(starter, /MAX_SCORE = 10000/);
  assert.match(starter, /app\.get\('\/vendor\/three\.module\.js'/);
  assert.match(starter, /app\.get\('\/vendor\/three\.core\.js'/);
  assert.match(starter, /require\.resolve\('three'\)/);
  assert.doesNotMatch(html, /<script[^>]+src="https?:\/\//, 'no CDN script in the HTML');
  const pkg = JSON.parse(file(list, 'package.json'));
  const lock = JSON.parse(file(list, 'package-lock.json'));
  assert.equal(pkg.dependencies.three, '^0.187.0');
  assert.equal(lock.packages[''].dependencies.three, '^0.187.0');
  assert.equal(lock.packages['node_modules/three'].version, '0.187.0');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[''].name, pkg.name);
});

test('app-creator reads the stored template with an empty fallback on retry', () => {
  const { templateOf } = require('../src/services/app-creator');
  assert.equal(templateOf({ template: '3d-game' }), '3d-game');
  assert.equal(templateOf({}), 'empty');
  assert.equal(templateOf(null), 'empty');
  assert.equal(templateOf({ template: 'bogus' }), 'empty');
});
