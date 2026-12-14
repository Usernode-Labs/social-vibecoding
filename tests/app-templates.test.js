// The five app templates (request #3521). The dialog's list and the server's
// list are one list: an id, a title and a caption cannot exist on one side
// only. Each non-empty starter's generated repository carries the shared
// sign-in, its own table and routes, and a screen with no outside script.
//
// Run with: node --test tests/app-templates.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const templates = require('../src/services/app-templates');
const { getTemplateFiles } = require('../src/services/template');
const { loadTsx } = require('./lib/render-tsx');

const IDS = ['empty', 'social-productivity', 'multimedia-social', 'game-2d', 'game-3d'];

function file(list, p) {
  const found = list.find((f) => f.path === p);
  assert.ok(found, `template contains ${p}`);
  return found.content;
}

test('exactly the five templates, in the order the dialog draws them', () => {
  assert.deepEqual(templates.TEMPLATES.map((t) => t.id), IDS);
  assert.equal(templates.DEFAULT_TEMPLATE, 'empty');
  for (const id of IDS) assert.equal(templates.isTemplate(id), true, id);
  assert.equal(templates.isTemplate('game-4d'), false);
  // The dialog's list is the server's list, words included.
  const { TEMPLATES } = loadTsx('frontend/src/features/dialogs/create-app.tsx');
  assert.deepEqual(
    TEMPLATES.map((t) => ({ id: t.id, title: t.title, caption: t.caption })),
    templates.TEMPLATES.map((t) => ({ id: t.id, title: t.title, caption: t.caption })),
    'frontend and server titles/captions stay equal',
  );
});

test('an Empty project (or no template at all) is today\'s scaffold, unchanged', () => {
  const base = getTemplateFiles('My App', 'my-app-123', 'pg://x');
  const explicit = getTemplateFiles('My App', 'my-app-123', 'pg://x', null, { template: 'empty' });
  assert.deepEqual(explicit, base, 'Empty and absent build the same files');
  const html = file(base, 'public/index.html');
  const server = file(base, 'server.js');
  assert.match(html, /id="press-btn"/, 'the Press! demo survives');
  assert.match(server, /app\.post\('\/api\/press'/, 'the demo route survives');
  assert.match(server, /CREATE TABLE IF NOT EXISTS presses/);
  assert.equal(templates.starterFiles('empty', { appName: 'x' }), null,
    'Empty has no starter of its own');
  assert.equal(templates.starterFiles('nope', { appName: 'x' }), null);
});

test('every starter keeps the shared sign-in and carries its table and routes', () => {
  const expected = {
    'social-productivity': {
      table: 'tasks',
      routes: ["app.get('/api/tasks'", "app.post('/api/tasks'", "app.post('/api/tasks/:id/done'"],
    },
    'multimedia-social': {
      table: 'posts',
      routes: ["app.get('/api/posts'", "app.post('/api/posts'", "app.delete('/api/posts/:id'"],
    },
    'game-2d': {
      table: 'scores',
      routes: ["app.get('/api/scores'", "app.post('/api/scores'"],
    },
    'game-3d': {
      table: 'scores',
      routes: ["app.get('/api/scores'", "app.post('/api/scores'"],
    },
  };
  for (const [id, want] of Object.entries(expected)) {
    const files = getTemplateFiles('My App', 'my-app-123', 'pg://x', null, { template: id });
    const server = file(files, 'server.js');
    // The shared auth: only the starter's own code sits between it and the
    // static handler, so these checks cannot be dropped by a template.
    assert.match(server, /process\.env\.USERNODE_JWT_PUBLIC_KEY/);
    assert.match(server, /algorithms: \['RS256'\]/);
    assert.match(server, /issuer: 'usernode'/);
    assert.match(server, /audience: APP_AUDIENCE/);
    assert.match(server, /claims\.pur === 'iframe'/);
    assert.match(server, new RegExp(`CREATE TABLE IF NOT EXISTS ${want.table}`), `${id} table`);
    for (const route of want.routes) assert.ok(server.includes(route), `${id}: ${route}`);
    // Identity is the verified token's, never a body field.
    assert.match(server, /req\.user\.id/);
    assert.match(server, /req\.user\.username/);
    assert.doesNotMatch(server, /INSERT INTO .*\(user_id, username, title\) VALUES \(\$1, \$2, \$3\)[\s\S]{0,200}req\.body\.(id|username)/,
      'no request body can claim a user');
    // The default Press! demo does not ride along.
    assert.doesNotMatch(server, /\/api\/press/);
  }
});

test('every starter page is a working screen with the platform bridge and no outside script', () => {
  for (const t of templates.TEMPLATES.slice(1)) {
    const files = getTemplateFiles('My App', 'my-app-123', 'pg://x', null, { template: t.id });
    const html = file(files, 'public/index.html');
    assert.match(html, /usernode-starter-notice@1/, `${t.id} says it is a starter`);
    assert.match(html, /src="\/usernode-bridge\/v1\/bridge.js"/, `${t.id} loads the bridge relatively`);
    assert.match(html, /href="\/tailwind.css"/, `${t.id} loads the precompiled stylesheet`);
    assert.match(html, /usernode-dev-console@1/, `${t.id} keeps the dev-console forwarder`);
    assert.doesNotMatch(html, /<script[^>]+src="(?:https?:)?\/\//, `${t.id} loads no script from another site`);
    assert.doesNotMatch(html, /id="press-btn"/, `${t.id} replaces the Press! demo`);
    const readme = file(files, 'README.md');
    assert.match(readme, new RegExp(`# My App`));
    assert.match(readme, new RegExp(t.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${t.id} README names it`);
    const claude = file(files, 'CLAUDE.md');
    assert.match(claude, new RegExp(t.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${t.id} CLAUDE.md names it`);
    assert.match(claude, /REPLACE this demo/i, `${t.id} says to replace the demo`);
  }
  // The one screen that needs a file upload asks the platform's storage bridge.
  const media = file(getTemplateFiles('M', 'm', 'pg://x', null, { template: 'multimedia-social' }), 'public/index.html');
  assert.match(media, /usernode\.uploadFile\(/);
  assert.match(media, /No photos yet\. Share the first one\./);
  // The games post one whole-number score.
  for (const id of ['game-2d', 'game-3d']) {
    const html = file(getTemplateFiles('G', 'g', 'pg://x', null, { template: id }), 'public/index.html');
    assert.match(html, /No runs yet\. Be the first\./);
    assert.match(html, /Play again/);
  }
  const arena = file(getTemplateFiles('G', 'g', 'pg://x', null, { template: 'game-3d' }), 'public/index.html');
  assert.match(arena, /This browser cannot show 3D\. Try another browser\./);
});
