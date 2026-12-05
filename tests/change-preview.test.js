'use strict';
// A shared change's link preview (request 7407: src/services/change-preview.js,
// src/routes/project-preview.js). A pasted change link used to unfurl as the
// front page's card; now a change the public board shows carries its own
// title, summary, status and a 1200 x 630 picture, and nothing private does.
//
// Run with: node --test tests/change-preview.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const sharp = require('sharp');

const change = require('../src/services/change-preview');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const APP = { id: 7, slug: 'game-corner', name: 'Game Corner' };
const LIVE = {
  id: 15827, pr_number: 7404, status: 'merged', pr_title: 'One private thread, every step',
  pr_summary_md: 'A private thread with Homeroom bot now takes a change all the way from asking to live, and can hold several changes at once. The opening message and the replies are one card, with each change\'s step listed under it.',
  moved_at: '2026-12-04T17:40:00.000Z',
};

test('each status reads as its card says it, in the brand\'s colours', () => {
  assert.deepEqual(change.changeStatus({ status: 'promoted' }), { key: 'vote', label: 'Up for a vote', color: '#FFEE6F' });
  assert.equal(change.changeStatus({ status: 'merging' }).label, 'Going live');
  assert.deepEqual(change.changeStatus({ status: 'merged' }), { key: 'live', label: 'Live', color: '#A9CF97' });
  assert.equal(change.changeStatus({ status: 'archived' }).label, 'Closed');
  assert.equal(change.changeStatus({ status: 'paused' }).label, 'In progress');
  assert.equal(change.changeStatus({ status: 'something-new' }).label, 'In progress');
});

test('the summary is whole sentences that fit, else whole words and an ellipsis, never markup', () => {
  assert.equal(change.changeSummary(LIVE.pr_summary_md),
    'A private thread with Homeroom bot now takes a change all the way from asking to live, and can hold several changes at once.');
  assert.equal(change.changeSummary('**Short** and [linked](https://x.example).'), 'Short and linked.');
  const long = change.changeSummary('word '.repeat(80));
  assert.ok(long.length <= change.DESCRIPTION_MAX, long);
  assert.match(long, /word…$/, 'cut at a word, not inside one');
  assert.equal(change.changeSummary(''), '');
  assert.equal(change.changeSummary(null), '');
});

test('the tags name the change, its summary, one address by pull request number, and a 1200 x 630 picture', () => {
  const tags = change.changeTags(LIVE, APP, { origin: 'https://pics.example', canonical: 'https://app.example' });
  for (const tag of [
    '<meta property="og:site_name" content="Homeroom">',
    '<meta property="og:title" content="One private thread, every step">',
    '<meta property="og:url" content="https://app.example/app/game-corner/dev/changes/7404">',
    '<link rel="canonical" href="https://app.example/app/game-corner/dev/changes/7404">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="One private thread, every step. Live, a change to Game Corner on Homeroom.">',
  ]) assert.ok(tags.includes(tag), tag);
  assert.match(tags, /<meta property="og:description" content="A private thread with Homeroom bot now takes a change all the way from asking to live, and can hold several changes at once\.">/);
  assert.match(tags, /<meta property="og:image" content="https:\/\/pics\.example\/api\/public\/apps\/game-corner\/changes\/15827\/picture\.png\?v=live-[0-9a-z]+">/);
  // Without a pull request the change is listed by its own id.
  const draft = change.changeTags({ id: 9, status: 'active', session_title: 'Shared draft' }, APP, { origin: 'https://app.example' });
  assert.match(draft, /<meta property="og:url" content="https:\/\/app\.example\/app\/game-corner\/dev\/proposals\/9">/);
  assert.match(draft, /content="In progress: a change to Game Corner, made together on Homeroom\."/, 'no summary yet: says what it is');
  // A title cannot close an attribute or open a tag.
  const odd = change.changeTags({ ...LIVE, pr_title: '"><script>x</script>' }, APP, { origin: 'https://app.example' });
  assert.doesNotMatch(odd, /<script/);
  assert.equal(change.changeDocumentTitle(LIVE, APP), 'One private thread, every step · Game Corner · Homeroom');
});

test('the picture\'s address changes when the change moves on, so a cached card is fetched again', () => {
  const voting = change.changePicturePath('game-corner', { ...LIVE, status: 'promoted', moved_at: '2026-12-01T10:00:00.000Z' });
  const live = change.changePicturePath('game-corner', LIVE);
  assert.notEqual(voting, live);
  assert.match(voting, /\?v=vote-/);
  assert.match(live, /\?v=live-/);
  assert.equal(change.changePicturePath('game-corner', { ...LIVE, moved_at: new Date(LIVE.moved_at) }), live, 'a Date reads as its string');
});

test('the pictures are 1200 x 630 PNGs on the brand\'s cream, drawn with no system fonts', async () => {
  for (const png of [await change.changePng(LIVE, APP), await change.brandPng()]) {
    const { width, height, format } = await sharp(png).metadata();
    assert.deepEqual([format, width, height], ['png', 1200, 630]);
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const at = (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
    assert.deepEqual(at(5, 5), [255, 254, 234], 'cream in the corner');
    // Ink was drawn: the title is outlines, not text the renderer may drop.
    let dark = 0;
    for (let i = 0; i < data.length; i += 3) if (data[i] < 60 && data[i + 1] < 60 && data[i + 2] < 60) dark += 1;
    assert.ok(dark > 5000, `dark pixels: ${dark}`);
  }
  // A character the fonts leave out (an emoji) is skipped, not boxed.
  assert.ok(await change.changePng({ ...LIVE, pr_title: 'Ship it 🚀 now' }, APP));
  assert.ok(await change.changePng({ ...LIVE, pr_title: '新しい機能' }, APP), 'a title the fonts cannot draw at all');
  // A title too long for three lines still fits, with an ellipsis.
  const long = await change.changePng({ ...LIVE, pr_title: 'word '.repeat(60) }, APP);
  assert.deepEqual([(await sharp(long).metadata()).width], [1200]);
  // The words come from the fonts the repository carries, not the server's.
  const source = read('src/services/change-preview.js');
  assert.doesNotMatch(source, /<text[\s>]/);
  for (const file of ['source-serif-4-460.ttf', 'geist-500.ttf']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'assets', 'link-preview', file)), file);
  }
});

test('the front page\'s picture is the brand card, at the size its tags say, on a public path', () => {
  const preview = require('../src/services/project-preview');
  assert.equal(preview.LANDING_PICTURE.path, '/api/public/link-preview.png');
  assert.deepEqual([preview.LANDING_PICTURE.width, preview.LANDING_PICTURE.height, preview.LANDING_PICTURE.type], [1200, 630, 'image/png']);
  assert.match(read('src/routes/project-preview.js'), /router\.get\(preview\.LANDING_PICTURE\.path, publicProjectReadLimiter/);
});

test('Copy link on a change copies its clean path, which a link previewer can read', () => {
  // The change page's own menu.
  assert.match(read('public/js/app-view.js'), /`\$\{window\.location\.origin\}\/app\/\$\{slug\}\/dev\/proposals\/\$\{pr\.id\}`/);
  // A message's Copy link for a change.
  const clip = read('frontend/src/features/message-actions/clipboard.ts');
  assert.match(clip, /CHANGE_ROUTE_RE = \/\^app\\\/\[a-z0-9\]/);
  assert.match(clip, /if \(pathname === '\/' && CHANGE_ROUTE_RE\.test\(route\)\) return `\$\{origin\}\/\$\{route\}`;/);
});

// ── The routes, against a stand-in database ────────────────────────────────

const GAME = {
  id: 7, name: 'Game Corner', slug: 'game-corner', status: 'running', view_visibility: 'public', collab_visibility: 'public',
  icon_emoji: '📊', icon_image_id: null, icon_color: '#2e6660', anon_shell: 'gated', guest_shell: null,
  description: 'Classic games.', member_count: 87, active_users: 42, created_at: '2026-06-19T00:00:00.000Z',
};

function fakePool(seen) {
  return {
    async query(sql, params = []) {
      const s = String(sql);
      if (/SELECT 1 FROM apps WHERE slug = \$1/.test(s)) return { rows: params[0] === 'game-corner' ? [{}] : [] };
      if (/FROM apps a/.test(s) && /last_deploy_at DESC NULLS LAST/.test(s)) return { rows: params[1] === 'game-corner' ? [GAME] : [] };
      if (/SELECT cs\.id, cs\.pr_number/.test(s)) {
        seen.push(s);
        // The board's own rule: only what it shows anybody.
        assert.match(s, /cs\.status IN \('promoted', 'merging', 'merged'\)/);
        assert.match(s, /cs\.shared_at IS NOT NULL/);
        assert.equal(params[0], 7, 'only the project the address names');
        const byId = /cs\.id = \$2/.test(s);
        if ((byId && params[1] === 15827) || (!byId && params[1] === 7404)) return { rows: [LIVE] };
        return { rows: [] };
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

test('GET a change\'s page: a listed change carries its preview; private ones and signed-in loads are the catch-all\'s', async (t) => {
  if (!fs.existsSync(path.join(__dirname, '..', 'public', 'index.html'))) { t.skip('no built shell'); return; }
  const srv = await startServer();
  try {
    for (const address of ['/app/game-corner/dev/changes/7404', '/app/game-corner/dev/proposals/15827', '/app/game-corner/dev/changes/7404/15827']) {
      const page = await fetch(`${srv.base}${address}`, { headers: { accept: 'text/html' } });
      assert.equal(page.status, 200, address);
      const html = await page.text();
      assert.match(html, /<title>One private thread, every step · Game Corner · Homeroom<\/title>/, address);
      assert.match(html, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/app\/game-corner\/dev\/changes\/7404">/, address);
      assert.equal((html.match(/name="description"/g) || []).length, 1, address);
      assert.ok(html.indexOf('og:title') < html.indexOf('</head>'), address);
    }
    for (const address of [
      '/app/game-corner/dev/proposals/1', // not on the board (a private draft)
      '/app/secret-thing/dev/changes/7404', // a project that is not public
      '/app/game-corner/dev/changes/abc',
    ]) {
      const page = await fetch(`${srv.base}${address}`, { headers: { accept: 'text/html' } });
      assert.equal(await page.text(), 'catch-all', address);
    }
    const picture = await fetch(`${srv.base}/api/public/apps/game-corner/changes/15827/picture.png?v=live-x`);
    assert.equal(picture.headers.get('content-type'), 'image/png');
    const { width, height } = await sharp(Buffer.from(await picture.arrayBuffer())).metadata();
    assert.deepEqual([width, height], [1200, 630]);
    assert.equal((await fetch(`${srv.base}/api/public/apps/game-corner/changes/1/picture.png`)).status, 404);
    assert.equal((await fetch(`${srv.base}/api/public/apps/secret-thing/changes/15827/picture.png`)).status, 404);
    const brand = await fetch(`${srv.base}/api/public/link-preview.png`);
    assert.equal(brand.headers.get('content-type'), 'image/png');
    assert.deepEqual(Object.values((({ width, height }) => ({ width, height }))(await sharp(Buffer.from(await brand.arrayBuffer())).metadata())), [1200, 630]);
  } finally { await srv.close(); }
  const member = await startServer({ user: { id: 1 } });
  try {
    const own = await fetch(`${member.base}/app/game-corner/dev/changes/7404`, { headers: { accept: 'text/html' } });
    assert.equal(await own.text(), 'catch-all', 'a signed-in load is the plain shell');
  } finally { await member.close(); }
});
