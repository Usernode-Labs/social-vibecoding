'use strict';

// H12 of the Round 2 home designs (approved 17 Dec 2026): the signed-out
// Home's Featured apps fills its rows, and Discover more shared apps
// (frontend/src/features/guest/shared-apps.tsx) lists every other public app
// under it, with the search, the kinds and the sort, small cards, a Build a
// new app tile and See more shared apps.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const CARD = 'frontend/src/features/communities/card.tsx';
const SHARED = 'frontend/src/features/guest/shared-apps.tsx';
const OPEN = 'frontend/src/features/home/open-apps.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const DAY = 24 * 60 * 60 * 1000;
const app = (slug, over = {}) => ({
  slug, name: slug.replace(/^./, (c) => c.toUpperCase()), member_count: 12, active_users: 3, merged_week: 0,
  created_at: new Date(Date.now() - 200 * DAY).toISOString(), contributors: [{}, {}], category: 'tools',
  url: `https://${slug}.example`, requires_login: true, ...over,
});

test('Featured fills its rows: one, two or three large rows, all large or none, whichever leaves no gap', () => {
  const { featuredBigRows } = loadTsx(CARD);
  // A laptop: three large to a row, four of the rest.
  const laptop = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((n) => [n, featuredBigRows(n, 3, 4)]));
  assert.deepEqual(laptop, {
    1: 1, 2: 1, 3: 1, 4: 0, 5: 2, 6: 2,
    7: 1, // 3 large, then a row of 4
    8: 0, // 4 and 4
    9: 3, // all large
    10: 2, // 6 large, then 4
    11: 1, // today's: 3 large, then 4 and 4
    12: 4, // all large, 4 rows of 3
    13: 3, // 9 large, then 4
    14: 2, // 6 large, then 4 and 4
    15: 1, // 3 large, then 4, 4 and 4
    16: 0, // 4, 4, 4 and 4
  });
  // Whatever the count, no other way leaves less room empty.
  const empty = (n, k) => {
    const big = Math.min(n, k * 3);
    const rest = n - big;
    return (k * 3 - big) / 3 + (rest ? (Math.ceil(rest / 4) * 4 - rest) / 4 : 0);
  };
  for (let n = 1; n <= 40; n++) {
    const k = featuredBigRows(n, 3, 4);
    const all = Math.ceil(n / 3);
    for (const other of [0, 1, 2, 3, all]) assert.ok(empty(n, k) <= empty(n, Math.min(other, all)) + 1e-9, `${n}: ${k} rows, not ${other}`);
  }
  // Nothing featured has no rows; any other row sizes are read the same way.
  assert.equal(featuredBigRows(0, 3, 4), 0);
  assert.equal(featuredBigRows(4, 2, 3), 2, 'two rows of two fill; one of two and two of three would not');
  assert.equal(featuredBigRows(6, 2, 3), 3, 'every card large, three rows of two, comes before none');
});

test('the signed-out Home uses the rule; the signed-in Home keeps one larger row', () => {
  const src = read(OPEN);
  assert.match(src, /const cols = useGridColumns\(probe\);\s+const leadCount = leadCountFor\(cols, roomy\);/);
  assert.match(src, /const bigRows = visitor \? featuredBigRows\(featured\.length, leadCount, cols\) : 1;/);
  // No larger row at all: the lead grid is not drawn, every featured card is in the grid of the rest.
  assert.match(src, /\{lead\.length \? \(\s+<ul\s+className="cm-grid home-h-grid"\s+aria-labelledby=\{featuredId\}\s+data-cm-grid="lead"/);
  // A kind or a search narrows Discover more shared apps, never Featured apps.
  assert.match(src, /visitor \? featuredApps\(pool\) : query \? \[\] : featuredApps\(pool\)\.filter/);
  const { useLeadCount, leadCountFor } = loadTsx(CARD);
  assert.equal(typeof useLeadCount, 'function', 'the other pages keep useLeadCount');
  assert.equal(leadCountFor(4, true), 3);
  assert.equal(leadCountFor(3, true), 2);
  assert.equal(leadCountFor(2, true), 2);
  assert.equal(leadCountFor(4, false), 1);
});

test('Discover more shared apps shows two rows less one and a Build tile from 768px, then two rows at a time; a phone eight at a time', () => {
  const { sharedPage } = loadTsx(SHARED);
  assert.deepEqual(sharedPage(4, false), { first: 7, step: 8 });
  assert.deepEqual(sharedPage(3, false), { first: 5, step: 6 });
  assert.deepEqual(sharedPage(4, true), { first: 8, step: 8 });
  assert.deepEqual(sharedPage(0, false), { first: 1, step: 2 });

  const apps = Array.from({ length: 12 }, (_, i) => app(`app${String(i + 1).padStart(2, '0')}`, { active_users: 100 - i }));
  const props = {
    apps, query: '', search: '', onSearch() {}, narrowed: false, kinds: ['tools', 'games'], kind: null, onKind() {},
    cols: 4, phone: false, onBuild() {},
  };
  const html = renderComponent(SHARED, 'SharedApps', props);
  assert.match(html, /^(?:<link rel="preload"[^>]*\/>)*<div id="guest-shared-apps" class="gh-shared min-w-0" data-more-list="" data-guest-shared=""><div class="gh-shared-head"><h3 class="gh-shared-title" data-home-join-rest="">Discover more shared apps<\/h3><span class="home-h-range" data-home-h-range="">12 more<\/span><\/div>/);
  // The bar: the search, the kinds (their hooks kept), the sort (the platform's pill).
  assert.match(html, /<div class="gh-shared-bar"><label class="gh-shared-search">[\s\S]*?<input type="search" data-guest-search="" placeholder="Search shared apps" aria-label="Search shared apps" value=""\/><\/label>/);
  assert.match(html, /data-home-join-kind="all"[^>]*>All<\/button>/);
  assert.match(html, /data-home-join-kind="games"/);
  assert.match(html, /<span class="wip-sort" data-home-join-sort-box=""><select[^>]*data-home-join-sort=""/);
  // Seven cards, then Build a new app, then See more shared apps.
  assert.deepEqual([...html.matchAll(/data-home-h-row="([^"]+)"/g)].map((m) => m[1]), ['app01', 'app02', 'app03', 'app04', 'app05', 'app06', 'app07']);
  assert.match(html, /<li class="home-h-gitem"><button type="button" class="cm-card gh-shared-build" data-cm-size="shared" data-guest-shared-build="">[\s\S]*?Build a new app<\/span><span class="gh-shared-line">Start it, and a community grows around it<\/span>/);
  assert.match(html, /<button type="button" class="gh-pill gh-pill-white gh-shared-more" data-home-h-more="">See more shared apps<\/button>/);
  assert.doesNotMatch(html, /data-home-h-pages/, 'no page numbers');
  // Without a way to build (an account on the waitlist), no tile.
  assert.doesNotMatch(renderComponent(SHARED, 'SharedApps', { ...props, onBuild: undefined }), /data-guest-shared-build/);
  // Everything shown: no See more.
  assert.doesNotMatch(renderComponent(SHARED, 'SharedApps', { ...props, apps: apps.slice(0, 7) }), /data-home-h-more/);
  // A kind or a search counts matches.
  assert.match(renderComponent(SHARED, 'SharedApps', { ...props, narrowed: true, kind: 'tools' }), /data-home-h-range="">12 matches<\/span>/);
  // A phone: eight, no Build tile, "Show more apps →".
  const phone = renderComponent(SHARED, 'SharedApps', { ...props, phone: true });
  assert.equal([...phone.matchAll(/data-home-h-row=/g)].length, 8);
  assert.doesNotMatch(phone, /data-guest-shared-build|gh-shared-more/);
  assert.match(phone, /<button type="button" class="home-h-more" data-home-h-more="">Show more apps <span aria-hidden="true">→<\/span><\/button>/);
  for (const id of ['home:open.shared', 'home:open.sharedSearch', 'home:open.seeMore', 'home:open.buildTile', 'home:open.buildTileSub']) {
    assert.ok(message(id), id);
  }
});

test('a shared card: its picture, the icon beside the name over its use and members, what went live as a tag, and who built it', () => {
  const pictured = app('garden', {
    name: 'Garden', icon_emoji: '🌱', illustration_url: '/brand/communities/club.webp', merged_week: 3, member_count: 1204,
    contributors: Array.from({ length: 39 }, () => ({})), description: 'Plan a shared plot',
  });
  const html = renderComponent(SHARED, 'SharedCard', { app: pictured, phone: false });
  assert.match(html, /^(?:<link rel="preload"[^>]*\/>)*<article data-guest-card="garden" data-cm-size="shared" data-cm-lift="" class="cm-card group/);
  assert.match(html, /<span class="cm-card-pic" data-guest-card-cover=""><img src="\/brand\/communities\/club\.webp/);
  assert.match(html, /<span class="cm-card-body"><span class="cm-card-head"><span class="cm-card-face"><span class="cm-card-icon" data-icon="emoji" aria-hidden="true">/);
  assert.match(html, /<a href="\/app\/garden" data-guest-card-link="" class="cm-card-name[^"]*">Garden<\/a><span class="cm-card-members gh-shared-facts" data-cm-members=""><span>1,204 members<\/span><\/span>/);
  // Its use leads the line, plays for a game and opens for anything else, as
  // every other card says it (17 Dec 2026), and a few are said too.
  const used = renderComponent(SHARED, 'SharedCard', { app: { ...pictured, plays: 175, category: 'tools' }, phone: false });
  assert.match(used, /<span class="cm-card-members gh-shared-facts" data-cm-members=""><span data-cm-plays="175">175 opens<\/span><span>1,204 members<\/span><\/span>/);
  assert.match(renderComponent(SHARED, 'SharedCard', { app: { ...pictured, plays: 9, category: 'games', member_count: 0 }, phone: false }),
    /data-cm-members=""><span data-cm-plays="9">9 plays<\/span><\/span>/);
  assert.match(html, /<span class="gh-shared-foot"><span class="gh-shared-live" data-cm-live=""><i aria-hidden="true"><\/i>3 changes live this week<\/span><span class="cm-card-crew" data-cm-crew="39">/);
  assert.match(html, /<span class="cm-crew-count">39 collaborators<\/span>/);
  assert.doesNotMatch(html, /Plan a shared plot/, 'no sentence from 768px: the card is smaller');
  // No picture: the icon is the picture, and nothing stands beside the name.
  const bare = renderComponent(SHARED, 'SharedCard', { app: app('plain', { icon_emoji: '🔧' }), phone: false });
  assert.match(bare, /<span class="cm-band-face"><span class="cm-band-icon" data-icon="emoji" aria-hidden="true">/);
  assert.doesNotMatch(bare, /cm-card-face|gh-shared-live/);
  // New lately: "New" over the picture.
  assert.match(renderComponent(SHARED, 'SharedCard', { app: app('fresh', { created_at: new Date().toISOString() }), phone: false }), />New<\/span>/);
  // A phone: the name, one line (what it is) and who built it.
  const phone = renderComponent(SHARED, 'SharedCard', { app: pictured, phone: true });
  assert.match(phone, /<span class="cm-card-id"><a [^>]*>Garden<\/a><span class="gh-shared-line" data-guest-card-about="">Plan a shared plot<\/span><\/span>/);
  assert.doesNotMatch(phone, /cm-card-face|cm-card-members|gh-shared-live|data-cm-plays/);
  assert.match(phone, /data-cm-crew="39"/);
  // Its use on a line of its own under what it is; with no sentence and no
  // plays, who was active this week, and with plays and no sentence, the plays.
  assert.match(renderComponent(SHARED, 'SharedCard', { app: { ...pictured, plays: 1500, category: 'games' }, phone: true }),
    /<span class="gh-shared-line" data-guest-card-about="">Plan a shared plot<\/span><span class="gh-shared-uses" data-cm-plays="1500">1,500 plays<\/span><\/span>/);
  const quiet = { ...pictured, description: '', active_users: 4 };
  assert.match(renderComponent(SHARED, 'SharedCard', { app: quiet, phone: true }), /data-guest-card-about="">4 active this week<\/span><\/span>/);
  const played = renderComponent(SHARED, 'SharedCard', { app: { ...quiet, plays: 12 }, phone: true });
  assert.match(played, /<span class="cm-card-id"><a [^>]*>Garden<\/a><span class="gh-shared-uses" data-cm-plays="12">12 opens<\/span><\/span>/);
  assert.doesNotMatch(played, /active this week/, 'one thing about use, not two');
});

test('the pill beside Featured apps opens sign in and says where it came from; the Browse menu\'s kinds bring Discover more shared apps up', () => {
  const landing = read('frontend/src/features/auth/landing.tsx');
  assert.match(landing, /const featuredSignIn = useCallback\(\(\) => \{ noteSignUpFrom\('featured_sign_in'\); setSheet\('signin'\); \}, \[\]\);/);
  const discover = read('frontend/src/features/guest/guest-discover.tsx');
  assert.match(discover, /onSignIn=\{signedIn \|\| !account \? undefined : account\.onFeaturedSignIn \?\? account\.onSignIn\}/);
  assert.match(discover, /onBuild=\{signedIn \? undefined : start\}/);
  const home = read('frontend/src/features/guest/guest-home.tsx');
  assert.match(home, /export const GUEST_SHARED_ID = 'guest-shared-apps';/);
  assert.match(home, /onKind\(k\);\s+scrollToPart\(GUEST_SHARED_ID\);/);
  // Words carried from a project's page land on the list they narrow.
  assert.match(landing, /const to = part \?\? \(query\?\.trim\(\) \? GUEST_SHARED_ID : undefined\);/);
  // The pill is drawn small, with a finger's box round it.
  const css = read('public/css/app.css');
  assert.match(css, /\.gh-feat-pill::after \{ content: ""; position: absolute; inset: -11px -4px; \}/);
});

test('a small card shows a long name in full, over the two lines every card gives one: templates that start with the same word read apart', () => {
  const css = read('public/css/app.css');
  assert.match(css, /\n\.cm-card-name \{[^}]*-webkit-line-clamp: 2;/);
  const shared = css.match(/\n\.cm-card\[data-cm-size="shared"\] \.cm-card-name \{([^}]*)\}/);
  assert.ok(shared, 'the small card\'s own name rule');
  assert.doesNotMatch(shared[1], /line-clamp|white-space|text-overflow/, 'it keeps the two lines');
});
