'use strict';
// A request's link preview (src/services/request-preview.js,
// src/services/link-picture.js requestJpeg, src/routes/project-preview.js).
// A chat app fetches a link signed out, and signed out a request page opens
// the front page or the project's page, so a pasted request link used to
// unfurl as that page's card. Now a request on a public project, or on
// Homeroom's own, carries its title and a 1200 x 630 picture of it, and
// nothing else of it: its text, who asked and its thread stay behind
// sign-in. No picture or tag says whether it is open or closed.
//
// Run with: node --test tests/request-preview.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const sharp = require('sharp');

const request = require('../src/services/request-preview');
const { loadTsx } = require('./lib/render-tsx');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const APP = { id: 7, slug: 'game-corner', name: 'Game Corner' };
const OPEN = { number: 48, title: 'Remove or restrict "create your own version" cloning feature', state: 'open' };

async function pixels(jpeg) {
  const { data, info } = await sharp(jpeg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, info, at: (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)] };
}
const near = ([r, g, b], [er, eg, eb], by = 40) => Math.abs(r - er) < by && Math.abs(g - eg) < by && Math.abs(b - eb) < by;
const sky = ([r, , b]) => b > r + 20;

test('the tags name the request by its title, say where it was asked, and point at its own address and picture', () => {
  const tags = request.requestTags(OPEN, APP, { origin: 'https://pics.example', canonical: 'https://app.example' });
  for (const tag of [
    '<meta property="og:site_name" content="Homeroom">',
    '<meta property="og:title" content="Remove or restrict &quot;create your own version&quot; cloning feature">',
    '<meta property="og:description" content="A request on Game Corner. Sign in to read it and vote on it.">',
    '<meta property="og:url" content="https://app.example/app/game-corner/dev/issues/48">',
    '<link rel="canonical" href="https://app.example/app/game-corner/dev/issues/48">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta property="og:image:type" content="image/jpeg">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Remove or restrict &quot;create your own version&quot; cloning feature, a request on Game Corner on Homeroom.">',
  ]) assert.ok(tags.includes(tag), tag);
  assert.match(tags, /<meta property="og:image" content="https:\/\/pics\.example\/api\/public\/apps\/game-corner\/requests\/48\/picture\.jpg\?v=[0-9a-f]{8}">/);
  assert.equal((tags.match(/name="description"/g) || []).length, 1);

  // A closed request is not offered a vote, and neither says where it stands.
  const closed = request.requestTags({ ...OPEN, state: 'closed' }, APP, { origin: 'https://app.example' });
  assert.match(closed, /<meta property="og:description" content="A request on Game Corner\. Sign in to read it\.">/);
  for (const said of [tags, closed]) assert.doesNotMatch(said, /\b(Open|Closed|Done|Up for a vote)\b/);

  // Homeroom's own: named once.
  const own = request.requestTags({ number: 7908, title: 'Meta pixel is not firing', state: 'open' },
    { slug: 'usernode-self', name: 'Homeroom' }, { origin: 'https://app.example' });
  assert.match(own, /<meta property="og:description" content="A request on Homeroom\. Sign in to read it and vote on it\.">/);
  assert.match(own, /<meta property="og:image:alt" content="Meta pixel is not firing, a request on Homeroom\.">/);
  assert.equal(request.requestDocumentTitle(OPEN, APP), 'Remove or restrict "create your own version" cloning feature · Game Corner · Homeroom');
  assert.equal(request.requestDocumentTitle({ number: 1, title: 'X' }, { slug: 'usernode-self', name: 'Homeroom' }), 'X · Homeroom');

  // A title cannot close an attribute or open a tag.
  const odd = request.requestTags({ ...OPEN, title: '"><script>x</script>' }, APP, { origin: 'https://app.example' });
  assert.doesNotMatch(odd, /<script/);
  // No title: its number. A long one is cut with an ellipsis.
  assert.equal(request.requestTitle({ number: 9, title: '  ' }), 'Request #9');
  const long = request.requestTitle({ number: 9, title: 'word '.repeat(80) });
  assert.ok(long.length <= 200 && long.endsWith('…'), long);
});

test('the picture\'s address follows the title, so a renamed request\'s card is fetched again', () => {
  const a = request.requestPicturePath('game-corner', OPEN);
  assert.equal(a, request.requestPicturePath('game-corner', { ...OPEN, state: 'closed' }), 'closing it keeps the same picture');
  assert.notEqual(a, request.requestPicturePath('game-corner', { ...OPEN, title: 'Something else' }));
  assert.match(a, /^\/api\/public\/apps\/game-corner\/requests\/48\/picture\.jpg\?v=[0-9a-f]{8}$/);
});

test('a request\'s picture: 1200 x 630 JPEG on the sky, its title, and its project\'s icon at the foot', async () => {
  const icon = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#c03030' } }).png().toBuffer();
  const jpeg = await request.requestJpeg(OPEN, APP, { icon, address: 'app.example' });
  const { format, width, height } = await sharp(jpeg).metadata();
  assert.deepEqual([format, width, height], ['jpeg', 1200, 630]);
  const plain = await pixels(jpeg);
  assert.ok(sky(plain.at(5, 5)), `the sky in the corner: ${plain.at(5, 5)}`);
  // Ink was drawn: the title, the wordmark and the foot are outlines.
  let dark = 0;
  for (let i = 0; i < plain.data.length; i += 3) if (plain.data[i] < 60 && plain.data[i + 1] < 60 && plain.data[i + 2] < 60) dark += 1;
  assert.ok(dark > 5000, `dark pixels: ${dark}`);
  assert.ok(near(plain.at(80 + 26, 520 + 26), [0xc0, 0x30, 0x30]), `the icon: ${plain.at(106, 546)}`);
  // Open or closed, the same picture.
  const closed = await request.requestJpeg({ ...OPEN, state: 'closed' }, APP, { icon, address: 'app.example' });
  assert.ok(closed.equals(jpeg), 'nothing on it says where the request stands');
  // A title the fonts cannot draw at all, and one too long for three lines.
  assert.ok(await request.requestJpeg({ ...OPEN, title: '新しい機能' }, APP));
  assert.equal((await sharp(await request.requestJpeg({ ...OPEN, title: 'word '.repeat(60) }, APP)).metadata()).width, 1200);
  // The foot says what it is, drawn by the change card's own code.
  const src = read('src/services/link-picture.js');
  assert.match(src, /async function requestJpeg\(/);
  assert.match(src, /footRow\(parts, layers, icon, `A request on \$\{oneLine\(project\)\}`\)/);
  assert.match(src, /footRow\(parts, layers, icon, `A change to \$\{oneLine\(project\)\}`\)/);
  assert.doesNotMatch(read('src/services/request-preview.js'), /<text[\s>]/);
});

test('Copy link on a request copies its clean path, which a link previewer can read', () => {
  // The request page's own menu (tests/issue-inprogress-render.test.js presses it).
  assert.match(read('public/js/app-view.js'), /const url = `\$\{window\.location\.origin\}\/app\/\$\{slug\}\/dev\/issues\/\$\{n\}`;/);
  // A message's Copy link for a request's page, as for a change's.
  const { absoluteLink } = loadTsx('frontend/src/features/message-actions/clipboard.ts');
  const saved = globalThis.window;
  globalThis.window = { location: { origin: 'https://homeroom.test', pathname: '/' } };
  try {
    assert.equal(absoluteLink('#app/demo/dev/issues/3'), 'https://homeroom.test/app/demo/dev/issues/3');
    assert.equal(absoluteLink('#app/demo/dev/changes/7'), 'https://homeroom.test/app/demo/dev/changes/7');
    assert.equal(absoluteLink('#app/demo/dev/hub'), 'https://homeroom.test/#app/demo/dev/hub', 'other places keep their hash');
  } finally {
    if (saved === undefined) delete globalThis.window; else globalThis.window = saved;
  }
});

// ── The routes, against a stand-in database ────────────────────────────────

const GAME = {
  id: 7, name: 'Game Corner', slug: 'game-corner', status: 'running', view_visibility: 'public', collab_visibility: 'public',
  icon_emoji: '📊', icon_image_id: null, icon_color: '#2e6660', anon_shell: 'gated', guest_shell: null,
  description: 'Classic games.', member_count: 87, active_users: 42, created_at: '2026-06-19T00:00:00.000Z',
};
const PLATFORM = { id: 1, slug: 'usernode-self' };
const ROWS = new Map([
  ['7|48', OPEN],
  ['7|49', { number: 49, title: 'Dark mode', state: 'closed' }],
  ['1|7908', { number: 7908, title: 'Meta pixel is not firing', state: 'open' }],
]);

function fakePool(seen) {
  return {
    async query(sql, params = []) {
      const s = String(sql);
      if (/SELECT 1 FROM apps WHERE slug = \$1/.test(s)) return { rows: params[0] === 'game-corner' ? [{}] : [] };
      if (/FROM apps a/.test(s) && /last_deploy_at DESC NULLS LAST/.test(s)) return { rows: params[1] === 'game-corner' ? [GAME] : [] };
      if (/FROM apps WHERE self_hosted = TRUE ORDER BY id LIMIT 1/.test(s)) return { rows: [PLATFORM] };
      if (/FROM requests/.test(s)) {
        seen.push(params.slice());
        // Its title and where it stands; never its text or who asked.
        assert.equal(s, 'SELECT number, title, state FROM requests WHERE app_id = $1 AND number = $2');
        return { rows: ROWS.has(`${params[0]}|${params[1]}`) ? [ROWS.get(`${params[0]}|${params[1]}`)] : [] };
      }
      return { rows: [] };
    },
  };
}

async function startServer({ user = null, seen = [] } = {}) {
  const poolPath = require.resolve('../src/db/pool');
  const routePath = require.resolve('../src/routes/project-preview');
  const original = require.cache[poolPath];
  require.cache[poolPath] = { exports: { getPool: () => fakePool(seen) }, loaded: true, id: poolPath, filename: poolPath, paths: [] };
  delete require.cache[routePath];
  try {
    const routes = require('../src/routes/project-preview');
    const app = express();
    app.use((req, res, next) => { req.user = user; next(); });
    app.use(routes({}));
    app.use((req, res) => res.status(404).send('catch-all'));
    return await new Promise((resolve) => {
      const server = app.listen(0, () => resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      }));
    });
  } finally {
    if (original) require.cache[poolPath] = original; else delete require.cache[poolPath];
    delete require.cache[routePath];
  }
}

const html = (srv, address, accept = 'text/html') => fetch(`${srv.base}${address}`, { headers: { accept } });
const jpegOf = async (res) => {
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  const bytes = Buffer.from(await res.arrayBuffer());
  const { format, width, height } = await sharp(bytes).metadata();
  assert.deepEqual([format, width, height], ['jpeg', 1200, 630]);
  return bytes;
};

test('GET a request\'s page: on a public project or Homeroom\'s own it carries the request\'s card, unlisted; anything else keeps the card it had', async (t) => {
  if (!fs.existsSync(path.join(__dirname, '..', 'public', 'index.html'))) { t.skip('no built shell'); return; }
  const seen = [];
  const srv = await startServer({ seen });
  try {
    const page = await html(srv, '/app/game-corner/dev/issues/48');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-robots-tag'), 'noindex', 'shared, never listed');
    const body = await page.text();
    assert.match(body, /<title>Remove or restrict &quot;create your own version&quot; cloning feature · Game Corner · Homeroom<\/title>/);
    assert.match(body, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/app\/game-corner\/dev\/issues\/48">/);
    assert.match(body, /<meta property="og:description" content="A request on Game Corner\. Sign in to read it and vote on it\.">/);
    const image = body.match(/<meta property="og:image" content="http:\/\/127\.0\.0\.1:\d+(\/api\/public\/apps\/game-corner\/requests\/48\/picture\.jpg\?v=[0-9a-f]{8})">/);
    assert.ok(image, 'its own picture');
    assert.equal((body.match(/name="description"/g) || []).length, 1);
    assert.ok(body.indexOf('og:title') < body.indexOf('</head>'));
    assert.doesNotMatch(body, /cover\.jpg|link-preview\.jpg/, 'not the project\'s card, nor the front page\'s');
    const pic = await pixels(await jpegOf(await fetch(`${srv.base}${image[1]}`)));
    assert.ok(sky(pic.at(5, 5)));

    // A closed one: the same card, with no vote offered.
    const closed = await (await html(srv, '/app/game-corner/dev/issues/49')).text();
    assert.match(closed, /<meta property="og:description" content="A request on Game Corner\. Sign in to read it\.">/);

    // Homeroom's own project, which has no project card: its requests do.
    const own = await (await html(srv, '/app/usernode-self/dev/issues/7908')).text();
    assert.match(own, /<title>Meta pixel is not firing · Homeroom<\/title>/);
    assert.match(own, /\/api\/public\/apps\/usernode-self\/requests\/7908\/picture\.jpg\?v=/);
    await jpegOf(await fetch(`${srv.base}/api/public/apps/usernode-self/requests/7908/picture.jpg`));

    // No such request (the number may be a change's): the project's card on a
    // public project, the front page's on Homeroom's own.
    const none = await (await html(srv, '/app/game-corner/dev/issues/50')).text();
    assert.match(none, /<title>Game Corner · Homeroom<\/title>/);
    assert.doesNotMatch(none, /\/requests\/\d+\/picture\.jpg/);
    for (const address of ['/app/usernode-self/dev/issues/50', '/app/secret-thing/dev/issues/48', '/app/secret-thing/dev/issues/7908']) {
      assert.equal(await (await html(srv, address)).text(), 'catch-all', address);
    }
    // A number no request can have is not looked up.
    const before = seen.length;
    for (const address of ['/app/game-corner/dev/issues/abc', '/app/game-corner/dev/issues/0',
      '/app/game-corner/dev/issues/9999999999', '/app/game-corner/dev/issues/99999999999']) {
      assert.doesNotMatch(await (await html(srv, address)).text(), /\/requests\/\d+\/picture\.jpg/, address);
    }
    assert.equal(seen.length, before, 'no query for a number that is no request');
    // A request for data, not the page.
    assert.equal(await (await html(srv, '/app/game-corner/dev/issues/48', 'application/json')).text(), 'catch-all');

    // The picture: only for a request that has a card.
    for (const address of ['/api/public/apps/game-corner/requests/50/picture.jpg', '/api/public/apps/secret-thing/requests/48/picture.jpg',
      '/api/public/apps/game-corner/requests/abc/picture.jpg', '/api/public/apps/game-corner/requests/9999999999/picture.jpg']) {
      assert.equal((await fetch(`${srv.base}${address}`)).status, 404, address);
    }
  } finally { await srv.close(); }

  const member = await startServer({ user: { id: 1 } });
  try {
    assert.equal(await (await html(member, '/app/game-corner/dev/issues/48')).text(), 'catch-all', 'a signed-in load is the plain shell');
  } finally { await member.close(); }
});

test('the request route comes before the catch-all for addresses inside a project, and reads nothing else of a request', () => {
  const src = read('src/routes/project-preview.js');
  const route = src.indexOf("router.get('/app/:slug/dev/issues/:n'");
  assert.ok(route > 0 && route < src.indexOf("router.get('/app/:slug/*'"), 'mounted before /app/:slug/*');
  // Its title and where it stands, from the board's own table: a private
  // request (full admins only) lives elsewhere and never has a card.
  assert.match(src, /const REQUEST_SQL = 'SELECT number, title, state FROM requests WHERE app_id = \$1 AND number = \$2';/);
  assert.equal((src.match(/FROM private_requests|FROM requests/g) || []).join('|'), 'FROM requests');
});
