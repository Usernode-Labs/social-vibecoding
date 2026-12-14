// The five starters a new project can be seeded from (#3521): the default
// empty one and the four ready-made demos. Every starter renders through the
// same page and server shells in services/template.js, so what this pins is
// that each one composes cleanly, keeps the platform contracts, and ships
// only its own tables and routes — and that an absent or unknown id still
// produces exactly today's Press! starter.
//
// Run with: node --test tests/template-starters.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { getTemplateFiles } = require('../src/services/template');
const { STARTERS } = require('../src/templates/starters');

const IDS = ['empty', 'social', 'multimedia', 'game2d', 'game3d'];
const PATHS = [
  'CLAUDE.md', 'README.md', 'package.json', 'package-lock.json', 'Dockerfile', 'tailwind.config.js',
  'styles/tailwind-input.css', '.dockerignore', '.gitignore', 'project.toml', 'dapp.json',
  '.claude/settings.json', '.claude/hooks/homeroom-freshness.sh', '.claude/README.md', 'server.js',
  'public/index.html',
];

function files(template) {
  return getTemplateFiles('Seed swap', 'seed-swap-abc123', 'pg://x', null, { template });
}

function file(list, p) {
  const f = list.find((x) => x.path === p);
  assert.ok(f, `template contains ${p}`);
  return f.content;
}

function tableNames(server) {
  return [...server.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]).sort();
}

test('every template id returns the same standard file set, and each module has the same shape', () => {
  for (const id of IDS) {
    assert.deepEqual(files(id).map((f) => f.path), PATHS, id);
    const starter = STARTERS[id];
    assert.equal(starter.id, id);
    for (const key of ['label', 'summary', 'hero', 'page', 'script', 'routes', 'ensureSql', 'tables']) {
      assert.ok(starter[key], `${id} exports ${key}`);
    }
    assert.ok(Array.isArray(starter.tables) && starter.tables.length > 0, `${id} names its tables`);
  }
});

test('absent, unknown and empty all produce exactly today’s Press! starter', () => {
  const empty = files('empty');
  for (const list of [
    getTemplateFiles('Seed swap', 'seed-swap-abc123', 'pg://x', null, {}),
    getTemplateFiles('Seed swap', 'seed-swap-abc123', 'pg://x', null, { template: 'chess' }),
    getTemplateFiles('Seed swap', 'seed-swap-abc123', 'pg://x', null, { template: null }),
  ]) {
    assert.deepEqual(list, empty, 'falls back to the empty starter');
  }
  const html = file(empty, 'public/index.html');
  assert.match(html, /id="press-btn"/);
  assert.match(html, /Leaderboard/);
  assert.match(file(empty, 'server.js'), /app\.post\('\/api\/press'/);
  assert.match(file(empty, 'server.js'), /app\.get\('\/api\/leaderboard'/);
});

test('each genre page carries its own heading words, and none of the others’ demos', () => {
  const words = {
    social: ['Shared to-do', 'What needs doing?', "I'll do it", 'Nothing on the list yet.', 'Added by @', 'Doing: @'],
    multimedia: ['Feed', 'Say something about it', 'Photo link or YouTube link', 'Like', 'No posts yet. Share the first one.'],
    game2d: ['Star catcher', 'Catch the falling stars. Miss three and it is over.', 'Lives', 'Game over', 'Play again', 'High scores', 'No scores yet. Be the first.'],
    game3d: ['Gate runner', 'Steer through the gates with the arrow keys or the buttons.', 'Game over', 'Play again', 'High scores', 'No scores yet. Be the first.'],
  };
  for (const [id, phrases] of Object.entries(words)) {
    const html = file(files(id), 'public/index.html');
    for (const phrase of phrases) assert.ok(html.includes(phrase), `${id} page says "${phrase}"`);
    // The two games share their end-of-run words; what tells them apart is
    // the game itself, so every other template's title must be absent.
    for (const other of Object.keys(words).filter((other) => other !== id)) {
      assert.ok(!html.includes(words[other][0]), `${id} page must not carry ${other}'s "${words[other][0]}"`);
    }
    assert.ok(!html.includes('id="press-btn"'), `${id} page is not the Press! demo`);
  }
});

test('every generated page keeps the dev console, favicon, stylesheet and bridge, and loads nothing off-origin', () => {
  for (const id of IDS) {
    const html = file(files(id), 'public/index.html');
    assert.equal((html.match(/usernode-starter-notice@1/g) || []).length, 2, `${id}: one sentinel pair`);
    assert.match(html, /usernode-dev-console@1/, `${id}: dev-console forwarder`);
    assert.match(html, /<link rel="icon" href="data:image\/svg\+xml,/, `${id}: inline favicon`);
    assert.match(html, /<link rel="stylesheet" href="\/tailwind.css">/, `${id}: compiled stylesheet`);
    assert.match(html, /<script src="\/usernode-bridge\/v1\/bridge.js"><\/script>/, `${id}: bridge`);
    const live = html.replace(/<!--[\s\S]*?-->/g, '');
    for (const m of live.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"/g)) {
      assert.ok(!/^https?:\/\//.test(m[1]), `${id}: off-origin asset ${m[1]}`);
    }
  }
});

test('every generated server keeps the auth contract, parameterized queries and only its own tables', () => {
  for (const id of IDS) {
    const server = file(files(id), 'server.js');
    assert.match(server, /jwt\.verify\(token, JWT_PUBLIC_KEY, \{[\s\S]*?algorithms: \['RS256'\]/, `${id}: RS256 check`);
    assert.match(server, /app\.get\('\/health'/, `${id}: health route`);
    assert.ok(server.indexOf("app.get('/favicon.ico'") < server.indexOf("app.get('*'"), `${id}: favicon before catch-all`);
    assert.deepEqual(tableNames(server), [...STARTERS[id].tables].sort(), `${id}: exactly its own tables`);
    assert.match(server, /\$\d/, `${id}: parameterized queries`);
    // The generated code is JavaScript the image will run: it must parse.
    assert.doesNotThrow(() => new vm.Script(server, { filename: `${id}/server.js` }), `${id}: server.js parses`);
    assert.doesNotThrow(() => new vm.Script(file(files(id), 'public/index.html').match(/<script>\n([\s\S]*?)\n  <\/script>/)[1]),
      { filename: `${id}/index.html` }, `${id}: the page script parses`);
  }
});

test('README and CLAUDE.md name the chosen starter and its tables and routes', () => {
  for (const id of IDS) {
    const starter = STARTERS[id];
    const readme = file(files(id), 'README.md');
    const claude = file(files(id), 'CLAUDE.md');
    for (const table of starter.tables) {
      assert.ok(readme.includes(table), `${id}: README names the ${table} table`);
    }
    for (const route of starter.routeNames) {
      assert.ok(readme.includes(route), `${id}: README names ${route}`);
    }
    assert.ok(claude.includes(starter.routeNames[0]), `${id}: CLAUDE.md names ${starter.routeNames[0]}`);
    assert.match(readme, /Starter template/, `${id}: README keeps the starter notice`);
    assert.match(claude, /REPLACE the template/i, `${id}: the agent is told to replace it`);
    if (id !== 'empty') {
      assert.ok(readme.toLowerCase().includes(starter.label.toLowerCase()), `${id}: README names the starter`);
      assert.ok(claude.includes(starter.label), `${id}: CLAUDE.md names the starter`);
    }
  }
});

test('each starter ships only the routes it lists, and all behind the JWT middleware', () => {
  for (const id of IDS) {
    const server = file(files(id), 'server.js');
    const routes = [...new Set([...server.matchAll(/app\.(?:get|post)\('(\/api\/[^']*)'/g)].map((m) => m[1]))].sort();
    const expected = [...new Set(STARTERS[id].routeNames)].sort();
    assert.deepEqual(routes, expected, `${id}: declared routes`);
    const auth = server.indexOf('app.use((req, res, next) => {');
    for (const name of expected) {
      assert.ok(server.indexOf(`'${name}'`) > auth, `${id}: ${name} is registered after the auth middleware`);
      assert.ok(server.indexOf(`'${name}'`) < server.indexOf("app.use(express.static"), `${id}: ${name} is registered before the page`);
    }
  }
});
