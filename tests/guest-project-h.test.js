'use strict';
// The signed-out project page in version H (9 Dec 2026;
// docs/superpowers/specs/2026-12-09-signed-out-project-page-h-design.md):
// a visitor's `#app/<slug>…` wears the signed-out Home's bar, Browse menu,
// ground and footer, and its own cards in H.
//
// Run with: node --test tests/guest-project-h.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { renderComponent } = require('./lib/render-tsx');

const LANDING = 'frontend/src/features/auth/landing.tsx';
const HOME = 'frontend/src/features/guest/guest-home.tsx';
const DISCOVER = 'frontend/src/features/guest/guest-discover.tsx';
const PAGE = 'frontend/src/features/guest/guest-project-page.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const APP = {
  slug: 'game-corner', name: 'Game Corner', description: 'Classic games, fresh every day.', category: 'games',
  featured: true, featured_order: 2, active_users: 43, open_votes: 7, created_at: '2026-06-19T00:00:00.000Z',
  member_count: 87, merged_count: 40, latest_change: 'Weekly leaderboard',
  contributors: [{}, {}, {}], guest_ready: true, requires_login: true, url: 'https://game-corner.example',
};
const pageProps = (extra = {}) => ({
  app: APP, apps: [APP], month: null, onIntent() {}, onOpenInside() {}, onShare() {},
  onKind() {}, onHow() {}, onStart() {}, ...extra,
});

test('landing turns H on for a project page: the screen, its bar and a full-width column', () => {
  const src = read(LANDING);
  assert.match(src, /const guestProjectPage = guestPages && !!guestProject && !openApp && !gate && !linkPending;/);
  assert.match(src, /const guestHPage = guestHomePage \|\| guestProjectPage;/);
  assert.match(src, /const guestBarH = guestTop && guestHPage;/);
  assert.match(src, /data-guest-h=\{mounted && guestHPage \? '' : undefined\}/);
  assert.match(src, /\{guestBarH \? \(\s*<GuestBarSearch /);
  assert.match(src, /\{guestBarH && !session \? \(\s*<button[^>]*\n\s*type="button"\n\s*data-guest-h-bar-how=""/);
  assert.match(src, /data-guest-search-open=\{guestBarH && /);
  assert.match(src, /\$\{guestHPage \? 'w-full'/);
  assert.match(src, /<GuestProjectPage\b/);
});

test('the project page stands in Home\'s frame: the Browse menu, the page in the column, and Home\'s footer', () => {
  const html = renderComponent(PAGE, 'GuestProjectPage', pageProps());
  assert.match(html, /^<div data-guest-h="" data-guest-project-page="" class="gh-page"><div class="gh-lay"><aside class="gh-menu" data-guest-h-menu="">/);
  const col = html.indexOf('class="gh-col"');
  assert.ok(col > 0, 'the column');
  assert.ok(html.indexOf('data-guest-project="game-corner"') > col, 'the page in the column');
  assert.match(html, /id="guest-project-footer"/);
  assert.match(html, /data-guest-h-foot-join/);
  const waiting = renderComponent(PAGE, 'GuestProjectPage', pageProps({ signedIn: true }));
  assert.doesNotMatch(waiting, /data-guest-h-foot-join/);
});

test('the menu\'s How it works and kinds go where the page sends them', () => {
  const home = read(HOME);
  assert.match(home, /export function GuestMenu\(\{ apps, kind, onKind, month, onHow \}/);
  assert.match(home, /data-guest-h-how="" onClick=\{onHow \?\? \(\(\) => scrollToPart\(GUEST_HOW_ID\)\)\}/);
  const page = read(PAGE);
  assert.match(page, /<GuestMenu apps=\{apps \|\| \[\]\} kind=\{null\} onKind=\{onKind\} month=\{month\} onHow=\{onHow\} \/>/);
  // Home's kind can be the landing's, so a kind picked on a project page arrives there.
  const discover = read(DISCOVER);
  assert.match(discover, /const kind = onKindProp \? kindProp \?\? null : ownKind;/);
});

test('the search and How it works on a project page go Home, carrying what was asked', () => {
  const src = read(LANDING);
  assert.match(src, /const toHome = useCallback\(\(ask: \{ query\?: string; kind\?: string \| null; part\?: string \}\) =>/);
  assert.match(src, /if \(guestProject && value\.trim\(\)\) \{ toHome\(\{ query: value \}\); return; \}/);
  // popstate's restore keeps the words the page carried Home.
  assert.match(src, /const pending = homeAsk\.current\.query;/);
  assert.match(src, /onHow=\{\(\) => toHome\(\{ part: GUEST_HOW_ID \}\)\}/);
  assert.match(src, /onKind=\{\(k\) => toHome\(\{ kind: k, part: GUEST_APPS_ID \}\)\}/);
});
