'use strict';

// H12 of the Round 2 home designs (approved 17 Dec 2026): the signed-out
// Home's Featured apps fills its rows, as the signed-in Home's Featured and
// the Communities page's do since 25 Dec 2026 (one component,
// frontend/src/features/home/featured-rows.tsx), and Discover more shared apps
// (frontend/src/features/guest/shared-apps.tsx) lists every other public app
// under it, with the search, the kinds and the sort, small cards, a Build a
// new app tile and See more shared apps.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderComponent, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const CARD = 'frontend/src/features/communities/card.tsx';
const SHARED = 'frontend/src/features/guest/shared-apps.tsx';
const OPEN = 'frontend/src/features/home/open-apps.tsx';
const JOIN = 'frontend/src/features/home/communities-to-join.tsx';
const ROWS = 'frontend/src/features/home/featured-rows.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const DAY = 24 * 60 * 60 * 1000;
const app = (slug, over = {}) => ({
  slug, name: slug.replace(/^./, (c) => c.toUpperCase()), member_count: 12, active_users: 3, merged_week: 0,
  created_at: new Date(Date.now() - 200 * DAY).toISOString(), contributors: [{}, {}], category: 'tools',
  url: `https://${slug}.example`, requires_login: true, ...over,
});

/** featuredGrids as one string: "L3 4 4" is a row of three larger cards, then two rows of four. */
const rowsOf = (grids) => grids
  .flatMap((g) => Array.from({ length: g.cards / g.per }, () => `${g.large ? 'L' : ''}${g.per}`))
  .join(' ');

test('Featured fills its rows: the first of one, two, three, all or no larger rows that comes out even', () => {
  const { featuredGrids } = loadTsx(CARD);
  // A laptop: three large to a row, four of the rest.
  const laptop = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((n) => [n, rowsOf(featuredGrids(n, 3, 4))]));
  assert.deepEqual(laptop, {
    1: 'L1', // the whole row
    2: 'L2', // two wide ones
    3: 'L3',
    4: '4',
    5: 'L2 L3', // no row of three or four fits it: two wider ones first
    6: 'L3 L3',
    7: 'L3 4',
    8: '4 4',
    9: 'L3 L3 L3',
    10: 'L3 L3 4',
    11: 'L3 4 4',
    12: 'L3 L3 L3 L3',
    13: 'L3 L3 L3 4',
    14: 'L3 L3 4 4',
    15: 'L3 4 4 4',
    16: '4 4 4 4',
  });
  // Nothing featured has no rows; any other row sizes are read the same way.
  assert.deepEqual(featuredGrids(0, 3, 4), []);
  assert.equal(rowsOf(featuredGrids(4, 2, 3)), 'L2 L2', 'two rows of two fill; one of two and two of three would not');
  assert.equal(rowsOf(featuredGrids(6, 2, 3)), 'L2 L2 L2', 'every card large, three rows of two, comes before none');
  assert.equal(rowsOf(featuredGrids(5, 2, 2)), 'L1 L2 2', 'an odd count on two columns: one across the whole row, then twos');
  assert.equal(rowsOf(featuredGrids(7, 3, 5)), 'L2 5');
});

test('every count of featured apps fills its rows, at every number of columns', () => {
  const { featuredGrids, leadCountFor } = loadTsx(CARD);
  for (let cols = 2; cols <= 6; cols++) {
    const lead = leadCountFor(cols, true);
    for (let n = 1; n <= 60; n++) {
      const grids = featuredGrids(n, lead, cols);
      const at = `${n} apps, ${cols} columns: ${rowsOf(grids)}`;
      assert.equal(grids.reduce((sum, g) => sum + g.cards, 0), n, `${at}: none dropped or repeated`);
      for (const g of grids) {
        assert.ok(g.cards > 0 && g.cards % g.per === 0, `${at}: every row is full`);
        assert.ok(g.large ? g.per <= lead : g.per === cols, `${at}: a larger row is never narrower than the rows under it`);
      }
    }
  }
});

test('on both Homes and the Communities page, 1 to 14 featured apps are drawn in full rows, in the admin\'s order', () => {
  const wide = { '../../lib/use-min-width': { useMinWidth: () => true } };
  const card = loadTsx(CARD, { stubs: wide });
  for (const cols of [2, 3, 4]) {
    const stubs = { ...wide, '../communities/card': { ...card, useGridColumns: () => cols } };
    const { OpenApps } = loadTsx(OPEN, { stubs });
    const { CommunitiesToJoin } = loadTsx(JOIN, { stubs });
    const pages = {
      'Home, signed in': (apps) => createElement(OpenApps, { apps, all: apps, query: '', aside: false }),
      'Home, signed out': (apps) => createElement(OpenApps, { apps, all: apps, query: '', aside: false, visitor: true }),
      'the Communities page': (apps) => createElement(CommunitiesToJoin, { apps, exclude: new Set(), signedIn: true, query: '' }),
    };
    for (const [page, draw] of Object.entries(pages)) {
      for (let n = 1; n <= 14; n++) {
        const slugs = Array.from({ length: n }, (_, i) => `pick-${i}`);
        const apps = [app('other'), ...slugs.map((slug, i) => app(slug, { featured: true, featured_order: i })).reverse()];
        const html = renderToHtml(draw(apps));
        const at = `${page}, ${n} apps, ${cols} columns`;
        const featured = html.slice(html.search(/data-home-h-featured=""|data-home-join-featured=""/), html.indexOf('data-home-join-rest=""'));
        const lists = [...featured.matchAll(/<ul (?![^>]*data-cm-probe)([^>]*)>(.*?)<\/ul>/g)];
        const drawn = [];
        for (const [, attrs, inside] of lists) {
          const lead = attrs.match(/--cm-lead-cols:(\d+)/);
          assert.equal(!!lead, /data-cm-grid="lead"/.test(attrs), at);
          const per = lead ? Number(lead[1]) : cols;
          const cards = [...inside.matchAll(/<article data-guest-featured="([^"]+)"/g)].map((m) => m[1]);
          assert.ok(cards.length > 0 && cards.length % per === 0, `${at}: ${cards.length} cards, ${per} to a row`);
          assert.equal(/data-cm-lone=""/.test(attrs), per === 1, `${at}: one across the whole row has a band for its picture`);
          drawn.push(...cards);
        }
        assert.deepEqual(drawn, slugs, at);
      }
    }
  }
});

test('Featured is laid out in one place, by the one rule', () => {
  const rows = read(ROWS);
  assert.match(rows, /return featuredGrids\(cards\.length, leadCount, cols\)\.map/);
  for (const page of [OPEN, JOIN]) {
    const src = read(page);
    assert.match(src, /const cols = useGridColumns\(probe\);/, page);
    assert.match(src, /<FeaturedRows apps=\{featured\} labelledBy=\{featuredId\}[^>]* cols=\{cols\} probeRef=\{setProbe\} \/>/, page);
    assert.doesNotMatch(src, /featuredGrids|leadCountFor|<Card\b/, `${page}: no layout of its own`);
  }
  // A kind or a search narrows Discover more shared apps, never Featured apps.
  assert.match(read(OPEN), /visitor \? featuredApps\(pool\) : query \? \[\] : featuredApps\(pool\)\.filter/);
  const { leadCountFor } = loadTsx(CARD);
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
