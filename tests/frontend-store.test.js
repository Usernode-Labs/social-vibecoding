'use strict';

// The frontend store's rules that need no database (framework2/frontend-store.js):
// which paths a frontend file may have, how a request's path is read, and the
// canonical list a release names by its hash. The database half is
// tests/frontend-store-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/framework2/frontend-store');

const hash = (c) => c.repeat(64);

test('a frontend path is relative, plain and outside the reserved prefixes', () => {
  for (const ok of ['index.html', 'js/app.js', 'img/a b.png', 'usernode-bridgeish/x.js', '_homeroomish', '.well-known/x', 'a..b.js']) {
    assert.equal(store.pathProblem(ok), null, ok);
  }
  const refused = new Map([
    ['', 'empty path'],
    ['/index.html', 'absolute path'],
    ['../secret', 'dot segment in path'],
    ['a/../../b', 'dot segment in path'],
    ['./a', 'dot segment in path'],
    ['a//b', 'empty segment in path'],
    ['a/', 'empty segment in path'],
    ['a\\b', 'backslash in path'],
    ['a\u0000b', 'control character in path'],
    ['a\nb', 'control character in path'],
    ['usernode-bridge/v1/bridge.js', 'reserved path /usernode-bridge/'],
    ['usernode-native/kit.css', 'reserved path /usernode-native/'],
    ['usernode-tailwind/x.js', 'reserved path /usernode-tailwind/'],
    ['_homeroom/v1/q', 'reserved path /_homeroom/'],
    ['x'.repeat(513), 'path too long'],
  ]);
  for (const [path, why] of refused) {
    assert.equal(store.pathProblem(path), why, JSON.stringify(path));
    assert.throws(() => store.checkPath(path), { code: 'frontend_path' });
  }
  assert.equal(store.pathProblem(42), 'empty path');
});

test('a request path is decoded once and never reaches a lookup with a dot segment or NUL', () => {
  assert.equal(store.requestPath('/'), 'index.html');
  assert.equal(store.requestPath('/js/app.js'), 'js/app.js');
  assert.equal(store.requestPath('/img/a%20b.png'), 'img/a b.png');
  for (const bad of ['/../x', '/a/../b', '/%2e%2e/x', '/a/%2E%2E/b', '/%00', '/a%00.js', '/a%2fb%2f..%2f..%2fc',
    '//etc/passwd', '/a\\b', '/%5c..', '/%E0%A4%A', 'index.html', '/js/', '/usernode-bridge/v1/bridge.js', '/_homeroom/v1/x']) {
    assert.equal(store.requestPath(bad), null, bad);
  }
  // Decoded once: a doubly encoded dot is a file name, not a segment.
  assert.equal(store.requestPath('/%252e%252e/x'), '%2e%2e/x');
});

test('a list is sorted by path, named by the hash of its canonical text, and refuses what it cannot serve', () => {
  const a = { path: 'b.js', sha256: hash('a'), size: 3, type: 'text/javascript; charset=utf-8', immutable: true };
  const b = { path: 'a/index.html', sha256: hash('b'), size: 5, type: 'text/html; charset=utf-8' };
  const one = store.canonicalList([a, b]);
  const two = store.canonicalList([b, a]);
  assert.equal(one.sha256, two.sha256, 'the order entries come in does not change the list');
  assert.deepEqual(one.list.files.map((f) => f.path), ['a/index.html', 'b.js']);
  assert.equal(one.list.v, 1);
  assert.equal(one.list.files[0].immutable, false);
  assert.equal(store.sha256(one.json), one.sha256);
  assert.notEqual(store.canonicalList([a, { ...b, type: 'text/plain' }]).sha256, one.sha256, 'a type is part of the list');
  assert.throws(() => store.canonicalList([a, { ...a }]), /Two files at one path/);
  assert.throws(() => store.canonicalList([{ ...a, path: '../x' }]), { code: 'frontend_path' });
  assert.throws(() => store.canonicalList([{ ...a, sha256: 'nope' }]), /SHA-256/);
  assert.throws(() => store.canonicalList([{ ...a, size: -1 }]), /size/);
  assert.throws(() => store.canonicalList([{ ...a, type: '' }]), /type/);
  assert.equal(store.entryAt(one.list, 'b.js').sha256, hash('a'));
  assert.equal(store.entryAt(one.list, '../b.js'), null);
  assert.equal(store.entryAt(null, 'b.js'), null);
});
