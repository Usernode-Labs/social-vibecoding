'use strict';
// The people box ("312 people have been building here" over "992 changes voted in
// this month") draws four illustrated portraits from public/brand/groups
// (screen review, 9 Dec 2026). Each one it names must be a file Homeroom
// serves, or the box shows a broken image. It counts people over all time and
// changes over the month, and the signed-in Home's footer draws it above the
// logotype.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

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

test('the people box leads with everyone who has built here, then the month\'s changes', () => {
  const OPEN = 'frontend/src/features/home/open-apps.tsx';
  const box = (month) => renderComponent(OPEN, 'PeopleBox', { month });
  const html = box({ changes: 992, contributors: 15, allTimeContributors: 287 });
  assert.ok(html.includes(`<b class="home-h-people-big">${message('home:open.people', { count: 287, n: '287' })}</b>`));
  assert.ok(html.includes(`<span class="home-h-row-sub">${message('home:open.changes', { count: 992, n: '992' })}</span>`));
  assert.equal(message('home:open.people', { count: 287, n: '287' }), '287 people have been building here');
  assert.equal(message('home:open.changes', { count: 992, n: '992' }), '992 changes voted in this month');
  assert.doesNotMatch(html, /\b15\b/, 'the month\'s people are not the headline');
  // Thousands are grouped.
  assert.ok(box({ changes: 1099, contributors: 15, allTimeContributors: 1284 }).includes('1,284 people have been building here'));
  // Nothing until more than one person has been building here, or from a server that does not count them.
  assert.equal(box({ changes: 992, contributors: 15, allTimeContributors: 1 }), '');
  assert.equal(box({ changes: 992, contributors: 15, allTimeContributors: 0 }), '');
  assert.equal(box(null), '');
  // A month with no change in it says nothing about the month.
  const quiet = box({ changes: 0, contributors: 0, allTimeContributors: 40 });
  assert.ok(quiet.includes('40 people have been building here'));
  assert.doesNotMatch(quiet, /home-h-row-sub/);
});

test('the signed-in Home\'s footer draws the people box above the logotype', () => {
  const FOOT = 'frontend/src/features/home/home-footer.tsx';
  const { PeopleBox } = loadTsx('frontend/src/features/home/open-apps.tsx');
  const React = require(require.resolve('react', { paths: [path.join(root, 'frontend')] }));
  const people = React.createElement(PeopleBox, { month: { changes: 992, contributors: 15, allTimeContributors: 287 } });
  const html = renderComponent(FOOT, 'HomeFooter', { people });
  const at = (needle) => {
    const i = html.indexOf(needle);
    assert.ok(i >= 0, needle);
    return i;
  };
  // The box, then the logotype and the line it stands for, then the hill.
  assert.ok(at('class="home-h-foot-people"') < at('class="home-h-foot-logo"'), 'the box is above the logotype');
  assert.ok(at('class="home-h-foot-logo"') < at('class="home-h-foot-motto"'));
  assert.ok(at('class="home-h-foot-motto"') < at('class="home-h-hill"'));
  assert.match(html, /<footer id="home-footer" class="home-h-foot"><div class="home-h-foot-top"><div class="home-h-foot-people"><div class="home-h-people" data-home-h-people="">/);
  // No figures, no box.
  assert.doesNotMatch(renderComponent(FOOT, 'HomeFooter', {}), /home-h-foot-people/);
  // Centred above the logotype, clear of it; the big line breaks evenly.
  const css = fs.readFileSync(path.join(root, 'public/css/app.css'), 'utf8');
  assert.match(css, /\.home-h-foot-people \{ width: 258px; max-width: 100%; margin-bottom: 14px; text-align: start; \}/);
  assert.match(css, /\.home-h-people-big \{[^}]*text-wrap: balance; \}/);
});
