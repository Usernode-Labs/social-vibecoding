'use strict';

// #6041: link previews and the emoji button.
//
//   1. The client finds the links in a message that point at another site
//      (homeroom-links.ts `outsideLinks`): never Homeroom's own pages, once
//      per address, at most three.
//   2. The server reads such a page under a guard (services/link-previews.js)
//      and never touches a private, loopback or metadata address — including
//      after a redirect — nor an SVG picture.
//   3. The routes that serve the preview and its stored picture exist, the
//      picture carries no-sniff and a locked-down CSP, and the read is rate
//      limited.
//
// Run with: node --test tests/link-previews-server.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');
const previews = require('../src/services/link-previews');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const links = loadTsx('frontend/src/features/messages/homeroom-links.ts');

test('outsideLinks: another site’s address once, Homeroom’s never, at most three', () => {
  const text = [
    'Read https://example.com/post#part and https://example.com/post again,',
    'then https://app.onhomeroom.com/app/recipes/dev/issues/12 and',
    'https://two.example/a?x=1, https://three.example/b, https://four.example/c.',
  ].join(' ');
  const found = links.outsideLinks(text, null);
  assert.deepEqual(found.map((link) => link.url), [
    'https://example.com/post',
    'https://two.example/a?x=1',
    'https://three.example/b',
  ]);
  assert.equal(found[0].host, 'example.com');
  assert.equal(found.length, 3, 'at most three preview a message');
  assert.equal(found.some((link) => link.url.includes('onhomeroom')), false, 'a Homeroom page keeps its own card');
});

test('outsideLinks: no scheme, no link', () => {
  assert.deepEqual(links.outsideLinks('example.com/post and ftp://example.com/x', null), []);
});

test('normalizeUrl keeps only http(s) on 80/443, with no credentials and no fragment', () => {
  assert.equal(previews.normalizeUrl('https://example.com/a#x'), 'https://example.com/a');
  assert.equal(previews.normalizeUrl('http://example.com:80/a'), 'http://example.com/a');
  assert.equal(previews.normalizeUrl('https://example.com:8443/a'), null);
  assert.equal(previews.normalizeUrl('https://user:secret@example.com/a'), null);
  assert.equal(previews.normalizeUrl('file:///etc/passwd'), null);
  assert.equal(previews.normalizeUrl('https://app.onhomeroom.com/app/x'), null, 'never Homeroom itself');
  assert.equal(previews.normalizeUrl('x'.repeat(3000)), null);
});

test('private, loopback, link-local, CGNAT and mapped addresses are refused', () => {
  for (const address of [
    '127.0.0.1', '10.0.0.1', '172.16.4.2', '172.31.255.1', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1',
  ]) {
    assert.equal(previews.addressPrivate(address), true, address);
  }
  for (const address of ['8.8.8.8', '93.184.216.34', '2606:2800:220:1::1']) {
    assert.equal(previews.addressPrivate(address), false, address);
  }
});

test('a page’s fields come og first, then twitter, then the plain title and description', () => {
  const html = `<html><head>
    <title>Spatial <b>commenting</b> is here</title>
    <meta content="Example News" property="og:site_name">
    <meta property="og:title" content="Spatial commenting is here">
    <meta name="twitter:title" content="Twitter’s title">
    <meta property="og:description" content="Point at any part &amp; leave a note.">
    <meta property="og:image" content="/images/post.png">
  </head></html>`;
  const page = previews.parsePage(html, new URL('https://example.com/post'));
  assert.equal(page.title, 'Spatial commenting is here');
  assert.equal(page.siteName, 'Example News');
  assert.equal(page.description, 'Point at any part & leave a note.');
  assert.equal(page.imageUrl, 'https://example.com/images/post.png');

  const twitter = previews.parsePage('<meta name="twitter:title" content="Only Twitter"><title>No</title>', new URL('https://example.com/'));
  assert.equal(twitter.title, 'Only Twitter');
  const plain = previews.parsePage('<title>Just a title</title><meta name="description" content="Words">', new URL('https://example.com/'));
  assert.equal(plain.title, 'Just a title');
  assert.equal(plain.description, 'Words');
  assert.equal(previews.parsePage('<p>nothing</p>', new URL('https://example.com/')).title, null);
  assert.equal(previews.parsePage('<title>A <b>bold</b> title</title>', new URL('https://example.com/')).title, 'A bold title');
});

test('a picture must be PNG, JPEG, GIF or WebP by its bytes; SVG and HTML are refused', () => {
  assert.equal(previews.imageTypeOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])), 'image/png');
  assert.equal(previews.imageTypeOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(previews.imageTypeOf(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(previews.imageTypeOf(Buffer.from('RIFF0000WEBPVP8 ')), 'image/webp');
  assert.equal(previews.imageTypeOf(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(previews.imageTypeOf(Buffer.from('<html></html>')), null);
});

test('the preview and image routes exist, are guarded, and the picture cannot be sniffed', () => {
  const route = read('src/routes/conversations.js');
  assert.match(route, /router\.post\('\/api\/link-previews', linkPreviewLimiter, sameOriginBrowserOnly/);
  assert.match(route, /router\.get\('\/api\/link-previews\/image\/:hash'/);
  assert.match(route, /X-Content-Type-Options', 'nosniff'/);
  assert.match(route, /Content-Security-Policy', "default-src 'none'"/);
  const limits = read('src/middleware/rate-limits.js');
  assert.match(limits, /const linkPreviewLimiter = makeLimiter\(\{[\s\S]*name: 'link-previews'/);
  const migration = read('src/db/migrations/link-previews.sql');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS link_previews/);
  assert.match(migration, /expires_at/);
});
