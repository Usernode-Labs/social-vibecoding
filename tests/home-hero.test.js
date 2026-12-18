// The signed-in Home's welcome hero (frontend/src/features/home/hero.tsx,
// its place in ./index.tsx, and its week: src/services/home-week.js, read
// with Home's blocks by GET /api/home-panels and shaped by
// HomePanels.weekView).
//
// What this pins:
//
//   1. The pieces: the week's pill only when something went live, the
//      greeting by the part of the day and the first name, New project only
//      where the grid offers it, the votes only above zero (long words on a
//      computer, short on a phone), and the newest change only once Get
//      started is not drawn.
//   2. The structure: the hero keeps the search row's id and Home's one
//      search field, the sky wraps the hero and Pinned apps, and the right
//      column holds Get started and the newest change.
//   3. The week: who counts as "your apps", what "went live" means, the
//      route carrying it beside the panels, and the view the client draws.
//
// Run with: node --test tests/home-hero.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { PANELS_SRC } = require('./helpers/home-modules');
const { installPanelsStore } = require('./helpers/home-grid-store');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { englishPlatformI18n } = require('./lib/platform-i18n');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const HERO = 'frontend/src/features/home/hero.tsx';
const ISLAND = read('frontend/src/features/home/index.tsx');
const CSS = read('public/css/app.css');
const hero = () => loadTsx(HERO);
const html = (name, props) => renderToHtml(createElement(hero()[name], props));

const LATEST = {
  number: 12,
  title: 'Trails can be sorted by length',
  slug: 'trail-log',
  name: 'Trail log',
  icon: { url: null, emoji: '🥾', color: '#cfe6ff' },
  picture: '/app-illustrations/abc',
  liveAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  href: '#app/trail-log/dev/changes/12',
};

// ── The pieces ────────────────────────────────────────────────────────

test('the pill: only when something went live this week, the number bold', () => {
  assert.equal(html('HeroStatView', { week: null }), '');
  assert.equal(html('HeroStatView', { week: { changes: 0, latest: null } }), '');
  assert.equal(html('HeroStatView', { week: { changes: 3, latest: null } }),
    '<span class="gh-stat" data-home-hero-stat=""><i aria-hidden="true"></i><span><strong>3</strong> changes went live in your apps this week</span></span>');
  assert.match(html('HeroStatView', { week: { changes: 1, latest: null } }), /<strong>1<\/strong> change went live in your apps this week/);
});

test('the greeting: the part of the day, and the first word of the chosen name', () => {
  const { dayPart, firstName } = hero();
  assert.deepEqual([0, 11, 12, 17, 18, 23].map(dayPart), ['morning', 'morning', 'afternoon', 'afternoon', 'evening', 'evening']);
  assert.equal(firstName('Jo Smith'), 'Jo');
  assert.equal(firstName('  Ana  '), 'Ana');
  assert.equal(firstName('[Staging demo] usernode-capture'), 'usernode-capture', 'a bracketed tag is not a name');
  assert.equal(firstName(''), '');
  assert.equal(firstName(null), '');
  // The prerender cannot know the clock or the name, and the served document
  // carries no <h1>: nothing, drawn before the first paint once somebody is signed in.
  assert.equal(html('HeroGreeting', {}), '');
  const src = read(HERO);
  assert.match(src, /useIsomorphicLayoutEffect\(\(\) => \{/);
  assert.match(src, /document\.addEventListener\('sv:session', read\)/);
  assert.match(src, /return user \? \{ name: firstName\(user\.displayName\) \} : null;/);
  assert.match(src, /<h1 className="gh-hero-title home-hero-title" data-home-hero-title="">\{words\}<\/h1>/);
  for (const id of ['morning', 'afternoon', 'evening', 'morningPlain', 'afternoonPlain', 'eveningPlain']) {
    assert.ok(src.includes(`'home:hero.greeting.${id}'`), id);
  }
});

test('the actions: New project where the grid offers it, the votes only above zero', () => {
  assert.equal(html('HeroActionsView', { canCreate: false, votes: 0 }),
    '<div class="gh-hero-actions home-hero-actions" data-home-hero-actions=""></div>');
  const both = html('HeroActionsView', { canCreate: true, votes: 2 });
  assert.match(both, /^<div [^>]*><button type="button" id="home-new-project-top" class="gh-pill gh-pill-sun"><svg [^>]*class="gh-pill-plus"[^>]*>[\s\S]*?<\/svg>New project<\/button>/);
  assert.match(both, /<a href="#needs" class="gh-pill gh-pill-white" data-home-hero-votes="" aria-label="2 votes waiting on you"><span class="home-hero-votes-long" aria-hidden="true">2 votes waiting on you<\/span><span class="home-hero-votes-short" aria-hidden="true">2 votes waiting<\/span><span aria-hidden="true">→<\/span><\/a>/);
  assert.match(html('HeroActionsView', { canCreate: false, votes: 1 }), /aria-label="1 vote waiting on you"/);
  // The votes are the Communities tab's own count.
  assert.match(read(HERO), /votes=\{Number\(scope\.badgeNeeds\) \|\| 0\}/);
  assert.match(read(HERO), /canCreate=\{!!\(grid\.ready && grid\.create\)\}/);
});

test('the newest change: only once Get started is not drawn, and it opens the change', () => {
  const week = { changes: 3, latest: LATEST };
  assert.equal(html('HeroLatestView', { painted: false, startedShown: false, week }), '');
  assert.equal(html('HeroLatestView', { painted: true, startedShown: true, week }), '');
  assert.equal(html('HeroLatestView', { painted: true, startedShown: false, week: { changes: 3, latest: null } }), '');
  assert.equal(html('HeroLatestView', { painted: true, startedShown: false, week: null }), '');
  const card = html('HeroLatestView', { painted: true, startedShown: false, week });
  assert.match(card, /^<a href="#app\/trail-log\/dev\/changes\/12" class="home-latest" data-home-hero-latest="" aria-label="Newest change in Trail log: Trails can be sorted by length">/);
  assert.match(card, /<span class="gh-wheel-bubble home-latest-note" aria-hidden="true"><span class="gh-wheel-check"><svg [\s\S]*?<\/svg><\/span><span>Went live 2h ago<\/span><\/span>/);
  assert.match(card, /<span class="home-latest-picture" aria-hidden="true"><img src="\/app-illustrations\/abc" alt="" loading="lazy" draggable="false"\/><\/span>/);
  assert.match(card, /<span class="home-latest-app"><span class="home-latest-icon" style="background:#cfe6ff" aria-hidden="true"><span>🥾<\/span><\/span><b>Trail log<\/b><\/span><span class="home-latest-title">Trails can be sorted by length<\/span>/);
  assert.match(card, /<span class="home-latest-count">Newest of 3 this week<\/span><span class="home-latest-open">See it →<\/span>/);
  // With no picture, the app's icon stands in its place.
  const plain = html('HeroLatestView', { painted: true, startedShown: false, week: { changes: 1, latest: { ...LATEST, picture: null } } });
  assert.match(plain, /<span class="home-latest-picture" aria-hidden="true"><span class="home-latest-icon"/);
  assert.match(plain, /New this week/);
});

// ── The structure ─────────────────────────────────────────────────────

test('the hero keeps the search row\'s id and Home\'s one search field, inside the sky with Pinned apps', () => {
  assert.equal((ISLAND.match(/id="home-search-input"/g) || []).length, 1);
  assert.equal((ISLAND.match(/id="home-search-bar"/g) || []).length, 1);
  const sky = ISLAND.slice(ISLAND.indexOf('<div className="home-sky" data-home-sky="">'), ISLAND.indexOf('<HomeSearchMake />'));
  assert.ok(sky.includes('<section id="home-search-bar" className="gh-hero home-hero" data-home-hero="" data-revealed="true">'));
  assert.match(sky, /<HeroStat \/>\s*<HeroGreeting \/>\s*<div className="relative home-hero-search">[\s\S]*?id="home-search-input"[\s\S]*?<\/div>\s*<HeroActions \/>/);
  assert.match(sky, /<div className="home-hero-aside" data-home-hero-aside="">\s*<StartedSection \/>\s*<HeroLatest \/>\s*<\/div>/);
  assert.ok(sky.indexOf('<section id="home-apps-section"') > sky.indexOf('data-home-hero-aside'), 'Pinned apps under the hero, in the sky');
  // The row it replaced is gone, and the sky is inside #home-body, where the checks look for Pinned apps.
  assert.doesNotMatch(ISLAND, /wip-topbar|<WipCta id="home-new-project-top"/);
  assert.ok(ISLAND.indexOf('id="home-body"') < ISLAND.indexOf('data-home-sky'));
  // The prerendered document ships it.
  const doc = read('public/index.html');
  assert.match(doc, /<div class="home-sky" data-home-sky=""><section id="home-search-bar" class="gh-hero home-hero" data-home-hero="" data-revealed="true">/);
  assert.doesNotMatch(doc, /data-home-hero-title/, 'no greeting before anybody is known');
});

test('the layout: two columns from 768px while the right column holds something; the newest change is a computer\'s', () => {
  assert.ok(CSS.includes('grid-template-columns: minmax(0, 1fr) 460px;'));
  assert.ok(CSS.includes('html:root #home-screen .home-hero-aside { display: flex; flex-direction: column; min-width: 0; padding: 30px 40px 30px 0; }'));
  assert.ok(CSS.includes('padding: 30px 28px 30px 40px;'));
  assert.ok(CSS.includes('html:root #home-screen .home-hero-aside > [data-home-hero-latest] { display: none; }'));
  assert.ok(CSS.includes('html:root #home-screen .home-sky > #home-apps-section { padding-inline: 40px; margin-top: 4px; }'));
  assert.match(CSS, /mask-image: linear-gradient\(180deg, #000 0, #000 36%, rgb\(0 0 0 \/ 0\.6\) 62%, rgb\(0 0 0 \/ 0\.18\) 84%, transparent 100%\);/);
  // Nothing fades the hero as it scrolls.
  assert.doesNotMatch(CSS, /#home-search-bar\[data-revealed="false"\]/);
});

// ── The week ──────────────────────────────────────────────────────────

const homeWeek = require('../src/services/home-week');

test('your apps are the ones you pinned or chose to join; went live is live_at in the last week', () => {
  for (const sql of [homeWeek.COUNT_SQL, homeWeek.LATEST_SQL]) {
    assert.match(sql, /m\.user_id = \$1 AND m\.source <> 'auto'/, 'the community every account is put in is not yours until you take part');
    assert.match(sql, /f\.user_id = \$1 AND NOT f\.hidden/);
    assert.match(sql, /a\.view_visibility = 'public'/, 'a pinned private app you are not in is left out');
    assert.match(sql, /cs\.status = 'merged' AND cs\.live_at IS NOT NULL\s+AND cs\.live_at >= NOW\(\) - INTERVAL '7 days'/);
    assert.match(sql, /a\.moderation_suspended_at IS NULL/);
  }
  assert.match(homeWeek.LATEST_SQL, /ORDER BY cs\.live_at DESC, cs\.id DESC\s+LIMIT 5/);
});

test('buildWeek: the count and the newest change with a real title', async () => {
  const at = new Date('2026-12-18T10:00:00Z');
  const pool = {
    query: async (sql, params) => {
      assert.deepEqual(params, [7]);
      if (sql.includes('COUNT(*)')) return { rows: [{ changes: 4 }] };
      return {
        rows: [
          { pr_number: 30, title: "jo's changes", live_at: at, slug: 'x', name: 'X' },
          { pr_number: 29, title: 'Darker header', live_at: at, slug: 'recipes', name: 'Recipes', icon_image_id: 'ic1', icon_emoji: null, icon_color: '#fff', illustration_id: 'ill1' },
        ],
      };
    },
  };
  const week = await homeWeek.buildWeek(pool, { id: 7 });
  assert.equal(week.changes, 4);
  assert.deepEqual(week.latest, {
    number: 29,
    title: 'Darker header',
    slug: 'recipes',
    name: 'Recipes',
    icon: { url: '/app-icons/ic1', emoji: null, color: '#fff' },
    picture: '/app-illustrations/ill1',
    liveAt: at.toISOString(),
  });
  const quiet = { query: async (sql) => ({ rows: sql.includes('COUNT(*)') ? [{ changes: 0 }] : [] }) };
  assert.deepEqual(await homeWeek.buildWeek(quiet, { id: 7 }), { changes: 0, latest: null });
  assert.deepEqual(await homeWeek.buildWeek(quiet, null), { changes: 0, latest: null });
  assert.equal(homeWeek.demoWeek({ week: 'none' }).changes, 0);
  assert.equal(homeWeek.demoWeek({}).latest.slug, 'demo-trail-log');
});

test('the route carries the week beside the panels, and a failed read is no week', () => {
  const route = read('src/routes/home-panels.js');
  assert.match(route, /week = demo\s*\? homeWeek\.demoWeek\(\{ week: typeof req\.query\.week === 'string' \? req\.query\.week : '' \}\)\s*: await homeWeek\.buildWeek\(pool, req\.user\);/);
  assert.match(route, /return res\.json\(\{ registry, hidden: \[\], panels, week \}\);/);
  assert.match(read('frontend/src/features/home/home-panels.js'), /const week = here\.get\('week'\);\s*if \(week\) params\.set\('week', week\);/);
});

function makeHomePanels() {
  const sandbox = {
    console,
    App: { user: { id: 1 } },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    setTimeout, clearTimeout, URLSearchParams, Date,
    location: { search: '', hash: '' },
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = englishPlatformI18n();
  vm.createContext(sandbox);
  installPanelsStore(sandbox);
  vm.runInContext(`${PANELS_SRC}\n;globalThis.__HP = HomePanels;`, sandbox);
  return { HP: sandbox.__HP, sandbox };
}

test('weekView: nothing at zero or without an answer, and the change\'s own page', () => {
  const { HP, sandbox } = makeHomePanels();
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.equal(HP.weekView(null), null);
  assert.equal(HP.weekView({ changes: 0, latest: null }), null);
  assert.deepEqual(plain(HP.weekView({ changes: 2, latest: null })), { changes: 2, latest: null });
  const { href, ...latest } = LATEST;
  assert.deepEqual(plain(HP.weekView({ changes: 3, latest: { ...latest, slug: 'trail log' } })).latest.href, '#app/trail%20log/dev/changes/12');
  assert.equal(HP.weekView({ changes: 3, latest: { ...latest, number: 0 } }).latest, null, 'no change number, no card');
  HP._data = { registry: [], hidden: [], panels: [], week: { changes: 3, latest } };
  HP._answered = true;
  HP.render();
  assert.equal(sandbox.panelsStore.get().week.changes, 3);
  assert.equal(sandbox.panelsStore.get().week.latest.href, '#app/trail-log/dev/changes/12');
});
