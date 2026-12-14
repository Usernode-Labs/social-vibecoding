'use strict';

// The ready-made app templates (issue #3521): the server id list, the
// generated scaffold each one produces, and the shared invariants every
// starter keeps. Run with: node --test tests/app-templates.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  TEMPLATE_IDS,
  DEFAULT_TEMPLATE,
  isTemplateId,
  templateError,
} = require('../src/services/app-templates');
const { getTemplateFiles } = require('../src/services/template');

const READY = ['social-productivity', 'multimedia-social', 'game-2d', 'game-3d'];
const root = path.join(__dirname, '..');

function filesFor(template) {
  return getTemplateFiles(
    'My App',
    'my-app-123',
    'pg://x',
    'https://github.com/bot/my-app-123',
    { template },
  );
}

function file(list, p) {
  const found = list.find((x) => x.path === p);
  assert.ok(found, `template contains ${p}`);
  return found.content;
}

function inlineScripts(html) {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
}

test('template ids, default and validation helpers', () => {
  assert.deepEqual(TEMPLATE_IDS, ['empty', ...READY]);
  assert.equal(DEFAULT_TEMPLATE, 'empty');
  for (const id of TEMPLATE_IDS) assert.equal(isTemplateId(id), true, id);
  for (const bad of ['space', '', null, undefined, 1, {}, []]) assert.equal(isTemplateId(bad), false, String(bad));
  assert.equal(templateError(undefined), null);
  assert.equal(templateError(null), null);
  for (const id of TEMPLATE_IDS) assert.equal(templateError(id), null, id);
  assert.equal(templateError('space'),
    'template must be one of empty, social-productivity, multimedia-social, game-2d, game-3d');
});

test('the create dialog lists the same four template ids, titles and captions', () => {
  const src = fs.readFileSync(path.join(root, 'frontend/src/features/dialogs/create-app.tsx'), 'utf8');
  const start = src.indexOf('export const TEMPLATES');
  const block = src.slice(start, src.indexOf('];', start));
  const entries = [...block.matchAll(/\{ id: '([^']+)', title: '([^']+)', caption: '([^']+)' \}/g)]
    .map((m) => ({ id: m[1], title: m[2], caption: m[3] }));
  assert.deepEqual(entries, [
    { id: 'social-productivity', title: 'Social productivity app', caption: 'A shared task list to add to and check off together.' },
    { id: 'multimedia-social', title: 'Multimedia social app', caption: 'A shared feed for pictures, clips and sound.' },
    { id: 'game-2d', title: '2D game', caption: 'A small canvas game with a shared high-score list.' },
    { id: 'game-3d', title: '3D game', caption: 'A small 3D WebGL game with a shared high-score list.' },
  ]);
  assert.deepEqual(entries.map((e) => e.id), TEMPLATE_IDS.filter((id) => id !== DEFAULT_TEMPLATE));
});

test('the empty template stays byte-identical when omitted or named empty', () => {
  const omitted = getTemplateFiles('My App', 'my-app-123', 'pg://x');
  const named = getTemplateFiles('My App', 'my-app-123', 'pg://x', null, { template: 'empty' });
  assert.deepEqual(omitted, named);
  const html = file(omitted, 'public/index.html');
  assert.match(html, /id="press-btn"/);
  assert.match(html, /Leaderboard/);
  const server = file(omitted, 'server.js');
  assert.match(server, /CREATE TABLE IF NOT EXISTS presses/);
  assert.match(server, /app\.post\('\/api\/press'/);
  assert.match(server, /app\.get\('\/api\/leaderboard'/);
  assert.doesNotMatch(server, /api\/tasks|api\/posts|api\/scores/);
});

test('an unknown template id throws instead of silently writing the empty starter', () => {
  assert.throws(
    () => getTemplateFiles('My App', 'my-app-123', 'pg://x', null, { template: 'space' }),
    /Unknown app template: space/,
  );
});

test('every ready-made template keeps the shared scaffold files and adds no dependency', () => {
  const base = filesFor('empty');
  const paths = base.map((f) => f.path).sort();
  for (const template of READY) {
    const list = filesFor(template);
    assert.deepEqual(list.map((f) => f.path).sort(), paths, `${template}: full file set`);
    for (const key of ['package.json', 'package-lock.json', 'Dockerfile', 'project.toml', 'dapp.json']) {
      assert.equal(file(list, key), file(base, key), `${template}: ${key} unchanged`);
    }
  }
});

test('every ready-made template keeps the starter, auth and asset invariants', () => {
  for (const template of READY) {
    const list = filesFor(template);
    const html = file(list, 'public/index.html');
    assert.match(html, /<link rel="icon" href="data:image\/svg\+xml,/, `${template}: favicon`);
    assert.match(html, /<link rel="stylesheet" href="\/tailwind\.css">/, `${template}: precompiled css`);
    assert.match(html, /<script src="\/usernode-bridge\/v1\/bridge\.js"><\/script>/, `${template}: bridge`);
    assert.match(html, /usernode-dev-console@1/, `${template}: dev console`);
    assert.match(html, /usernode-starter-notice@1/, `${template}: starter sentinel`);
    assert.match(html, /This example will be replaced/, `${template}: example label`);
    assert.doesNotMatch(html, /<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i, `${template}: no off-origin asset`);
    assert.doesNotMatch(html, /<script[^>]+cdn\.tailwindcss\.com/i, `${template}: no CDN script`);
    assert.match(html, /textContent/, `${template}: user text goes through textContent`);
    assert.doesNotMatch(html, /innerHTML/, `${template}: no innerHTML`);

    const server = file(list, 'server.js');
    assert.match(server, /algorithms: \['RS256'\]/, `${template}: pinned algorithm`);
    assert.match(server, /issuer: 'usernode'/, `${template}: issuer`);
    assert.match(server, /audience: APP_AUDIENCE/, `${template}: audience`);
    assert.match(server, /const PUBLIC_API_PATHS = new Set\(\['\/health'\]\);/, `${template}: health public`);
    assert.match(server, /app\.get\('\/favicon\.ico', \(_req, res\) => res\.status\(204\)\.end\(\)\)/, `${template}: favicon 204`);
    assert.ok(server.indexOf("app.get('/favicon.ico'") < server.indexOf("app.get('*'"), `${template}: favicon before catch-all`);
    assert.ok(server.includes('usernode-(?:bridge|native|tailwind)'), `${template}: hosted asset proxy`);
    assert.match(server, /CREATE TABLE IF NOT EXISTS/, `${template}: creates example table`);
    assert.match(server, /VALUES \(\$1/, `${template}: parameterised SQL`);

    // Both generated JavaScript bodies parse.
    assert.doesNotThrow(() => new Function('require', 'process', '__dirname', 'console', server),
      `${template}: generated server.js parses`);
    for (const script of inlineScripts(html)) {
      assert.doesNotThrow(() => new Function(script), `${template}: inline script parses`);
    }

    const claude = file(list, 'CLAUDE.md');
    assert.match(claude, /REPLACE the template/i, `${template}: CLAUDE.md tells the agent to replace the example`);
    const readme = file(list, 'README.md');
    assert.match(readme, /rewrite this README/i, `${template}: README says to rewrite it`);
  }
});

test('each template documents its example table, routes and screen', () => {
  const expectations = {
    'social-productivity': {
      routes: ['/api/tasks', '/api/tasks/:id/toggle'],
      table: 'CREATE TABLE IF NOT EXISTS tasks',
      copy: ['What needs doing?', 'Add task', 'Added by @', 'Nothing on the list yet.'],
    },
    'multimedia-social': {
      routes: ['/api/posts'],
      table: 'CREATE TABLE IF NOT EXISTS posts',
      copy: ['No posts yet. Share the first one.', 'Shared by @', 'Image', 'Video', 'Audio', 'img.src = post.media_url', 'video.src = post.media_url', 'audio.src = post.media_url', 'video.controls = true', 'audio.controls = true', 'referrerPolicy = \'no-referrer\''],
    },
    'game-2d': {
      routes: ['/api/scores'],
      table: 'CREATE TABLE IF NOT EXISTS scores',
      copy: ['Star Catch', 'No scores yet.', 'Play again', 'requestAnimationFrame', 'ArrowLeft'],
    },
    'game-3d': {
      routes: ['/api/scores'],
      table: 'CREATE TABLE IF NOT EXISTS scores',
      copy: ['Cube Collector', 'Use WASD or arrow keys to move, or drag on the scene.', 'Start again', 'This browser cannot show 3D.', 'requestAnimationFrame', 'getContext(\'webgl\')', 'uProjection'],
    },
  };
  for (const template of READY) {
    const list = filesFor(template);
    const server = file(list, 'server.js');
    const html = file(list, 'public/index.html');
    const want = expectations[template];
    assert.match(server, new RegExp(want.table), `${template}: table`);
    for (const route of want.routes) assert.ok(server.includes(`'${route}'`), `${template}: route ${route}`);
    for (const text of want.copy) assert.ok(html.includes(text), `${template}: screen says ${text}`);
  }
  // The multimedia template validates the media kind and URL.
  const media = file(filesFor('multimedia-social'), 'server.js');
  assert.match(media, /CHECK \(kind IN \('image', 'video', 'audio'\)\)/);
  assert.match(media, /new URL\(mediaUrl\)/);
  assert.match(media, /parsedUrl\.protocol !== 'http:' && parsedUrl\.protocol !== 'https:'/);
  // The games validate scores and only post at the end of a run.
  for (const template of ['game-2d', 'game-3d']) {
    const game = file(filesFor(template), 'server.js');
    assert.match(game, /Number\.isInteger\(score\) \|\| score < 0 \|\| score > 100000/);
    assert.match(game, /ORDER BY score DESC, created_at ASC, id ASC/);
    assert.match(file(filesFor(template), 'public/index.html'), /fetch\('\/api\/scores'[\s\S]*method: 'POST'[\s\S]*JSON\.stringify\(\{ score:/);
  }
});
