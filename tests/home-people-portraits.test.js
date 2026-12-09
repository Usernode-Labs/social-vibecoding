'use strict';
// The month's box ("36 people built here this month") draws four illustrated
// portraits from public/brand/groups (screen review, 9 Dec 2026). Each one it
// names must be a file Homeroom serves, or the box shows a broken image.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'frontend/src/features/home/open-apps.tsx'), 'utf8');

test('the month\'s box names four portraits, each a file under public/brand/groups', () => {
  const m = src.match(/const FACES = \[([^\]]*)\];/);
  assert.ok(m, 'FACES is a list of portrait names');
  const names = [...m[1].matchAll(/'([a-z0-9-]+)'/g)].map((x) => x[1]);
  assert.equal(names.length, 4);
  assert.equal(new Set(names).size, 4, 'four different people');
  for (const n of names) {
    assert.ok(fs.existsSync(path.join(root, 'public/brand/groups', `avatar-${n}.webp`)), `avatar-${n}.webp is served`);
  }
  assert.match(src, /src=\{`\/brand\/groups\/avatar-\$\{f\}\.webp`\}/, 'each face is that file');
});
