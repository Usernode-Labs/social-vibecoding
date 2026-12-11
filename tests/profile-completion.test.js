// "Finish your profile" on the viewer's own profile (#7367): the pure view
// it is shaped from, and the markup it draws. It counts four things the
// account can fill in today, lists the ones still missing as doors, and is
// gone when nothing is left. A visitor's page never has it.
//
// Run with: node --test tests/profile-completion.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const STORE = 'frontend/src/features/profile/profile-store.js';
const CARD = 'frontend/src/features/profile/profile-completion.tsx';
const VIEW = 'frontend/src/features/profile/profile-view.tsx';
const store = loadTsx(STORE);

const UPLOADED = `/avatars/${'ab'.repeat(16)}`;
const GENERATED = `/avatars/g/${'ab'.repeat(10)}.svg`;
const FULL = {
  username: 'ada', displayName: 'Ada', bio: 'I make maps.', avatarUrl: UPLOADED,
  links: { github: 'ada', x: null },
};

test('a new account has all four left, each with its door', () => {
  const view = store.completionView({ username: 'ada', avatarUrl: GENERATED, links: { github: null, x: null } });
  assert.equal(view.done, 0);
  assert.equal(view.total, 4);
  assert.equal(view.pct, 0);
  assert.equal(view.progress, message('profile:completion.progress', { done: 0, total: 4 }));
  assert.deepEqual(view.left.map((item) => [item.key, item.href, item.edit]), [
    ['photo', null, true],
    ['name', null, true],
    ['bio', null, true],
    ['account', '#settings/linked-accounts', false],
  ]);
  assert.equal(view.left[0].title, message('profile:completion.photo.title'));
  assert.equal(view.left[3].hint, message('profile:completion.account.hint'));
});

test('what is filled in is counted and leaves the list', () => {
  const view = store.completionView({ ...FULL, bio: '   ', links: {} });
  assert.equal(view.done, 2);
  assert.equal(view.pct, 50);
  assert.deepEqual(view.left.map((item) => item.key), ['bio', 'account']);
  assert.equal(store.completionView({ ...FULL, links: { x: 'ada' } }), null, 'X alone counts');
  assert.deepEqual(
    store.completionView({ ...FULL, avatarUrl: 'https://elsewhere.example/a.png' }).left.map((item) => item.key),
    ['photo'],
    'only an uploaded photo counts',
  );
});

test('nothing left, or no account, is no card', () => {
  assert.equal(store.completionView(FULL), null);
  assert.equal(store.completionView(null), null);
  assert.equal(store.completionView({}), null);
  const { ProfileCompletion } = loadTsx(CARD);
  assert.equal(renderToHtml(createElement(ProfileCompletion, { completion: null, place: 'phone' })), '');
});

test('the card says how far along in words and draws a door for each thing left', () => {
  const view = store.completionView({ ...FULL, bio: null, links: {} });
  const { ProfileCompletion } = loadTsx(CARD, { stubs: { './profile.js': { Profile: {} } } });
  const html = renderToHtml(createElement(ProfileCompletion, { completion: view, place: 'phone' }));
  assert.match(html, /<section id="profile-completion" class="[^"]*lg:hidden/);
  // From lg it heads the Account column, under its own id; one of the two shows.
  const wide = renderToHtml(createElement(ProfileCompletion, { completion: view, place: 'wide' }));
  assert.match(wide, /<section id="profile-completion-wide" class="[^"]*hidden lg:block/);
  assert.ok(html.includes(message('profile:completion.title')));
  assert.ok(html.includes(message('profile:completion.progress', { done: 2, total: 4 })));
  assert.match(html, /<button[^>]*data-profile-completion="bio"/);
  assert.match(html, /<a[^>]*href="#settings\/linked-accounts"[^>]*data-profile-completion="account"/);
  assert.ok(!html.includes('data-profile-completion="photo"'));
  // A ring still moving is the "where you are" ink, never a finished green.
  assert.ok(html.includes('stroke-[color:var(--lit-ink)]'));
  assert.ok(!html.includes('--state-ok'));
});

test('the own profile carries it; a visitor\'s page never does', () => {
  const own = store.buildProfileView({
    open: true, data: { summary: null }, user: { username: 'me', links: {} },
  });
  assert.equal(own.kind, 'own');
  assert.equal(own.completion.done, 0);

  const state = {
    open: true, data: { publicProfile: { username: 'ada', links: {} } }, user: { username: 'me', links: {} },
  };
  assert.ok(!('completion' in store.buildProfileView(state)));
  const mod = loadTsx(VIEW, {
    stubs: { './profile-store.js': { ...store, profileStore: { get: () => state, subscribe: () => () => {} } } },
  });
  assert.ok(!renderToHtml(createElement(mod.ProfileRoot, {})).includes('profile-completion'));
});

test('on the page the stat cards still follow the identity card directly', () => {
  // dapp.json selects `#profile-identity-card + #profile-stats`: nothing may
  // be drawn between the two, so the phone's card comes after the stats.
  const fs = require('node:fs');
  const src = fs.readFileSync(VIEW, 'utf8');
  const stats = src.indexOf('<StatCards stats={view.stats} />');
  const phone = src.indexOf('place="phone"');
  const identityEnd = src.indexOf('user={state.user}\n          />');
  assert.ok(identityEnd > 0 && stats > identityEnd && phone > stats);
  assert.match(src.slice(identityEnd, stats), /^user=\{state\.user\}\s*\/>\s*$/);
  assert.ok(fs.readFileSync('dapp.json', 'utf8').includes('#profile-identity-card:has(#profile-edit-btn) + #profile-stats'));
});
