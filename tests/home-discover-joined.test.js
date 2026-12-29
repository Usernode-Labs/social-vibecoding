'use strict';

// Discover more apps on the signed-in Home lists the apps you have joined but
// not pinned, Featured and More apps alike, and their cards say "Joined"
// (25 Dec 2026). Before, it left out every community you were in, so an app
// you joined and did not pin was nowhere on Home.
//
//   1. Home.render() publishes what is in Pinned apps, whether or not this
//      paint draws it (a folded grid, a search);
//   2. HomeJoin leaves out those and only those, and marks what you joined.
//      Joining writes a Communities-page pin (home-pins-store.ts `pins`), so
//      a community pin alone must never take an app out of Discover;
//   3. the cards say it, quietly, and wear one tag. A template you joined
//      keeps "Template", as its card says signed out (29 Dec 2026).
//
// Run with: node --test tests/home-discover-joined.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { HOME_SRC, PANELS_SRC } = require('./helpers/home-modules');
const { installAppCard } = require('./helpers/app-card');
const { installGridStore, installPanelsStore, INITIAL_GRID } = require('./helpers/home-grid-store');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderComponent, renderToHtml } = require('./lib/render-tsx');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const DAY = 24 * 60 * 60 * 1000;
const app = (slug, over = {}) => ({
  slug, name: slug.replace(/^./, (c) => c.toUpperCase()), member_count: 12, active_users: 3, merged_week: 0,
  created_at: new Date(Date.now() - 200 * DAY).toISOString(), contributors: [{}, {}], category: 'tools',
  url: `https://${slug}.example`, requires_login: true, guest_ready: true, ...over,
});

// ── 1. what the grid says is pinned ────────────────────────────────────

function makeHome() {
  const sandbox = {
    console,
    App: { user: { id: 1 } },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    location: { search: '', origin: 'https://sv.test' },
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = englishPlatformI18n();
  vm.createContext(sandbox);
  installAppCard(sandbox);
  installGridStore(sandbox);
  installPanelsStore(sandbox);
  vm.runInContext(`${read('frontend/src/features/home/home-layout.js')}\n;globalThis.HomeLayout = HomeLayout;`, sandbox);
  vm.runInContext(`${PANELS_SRC}\n;globalThis.HomePanels = HomePanels;`, sandbox);
  vm.runInContext(`${HOME_SRC}\n;globalThis.__Home = Home;`, sandbox);
  // Round-tripped, because the store lives in the vm's realm.
  return { Home: sandbox.__Home, grid: () => JSON.parse(JSON.stringify(sandbox.gridStore.get())) };
}

const mine = (slug, over) => ({ slug, name: slug, status: 'running', created_by: 1, is_collaborator: true, ...over });

test('Home.render() publishes every pinned app, a folded one too, and none before the apps load', () => {
  const { Home, grid } = makeHome();
  Home.render();
  assert.equal(grid().pinned, null, 'not known yet is not the same as nothing pinned');

  const slugs = Array.from({ length: 13 }, (_, i) => `app-${i}`);
  Home._apps = [
    ...slugs.map((s) => mine(s)),
    mine('starred', { is_collaborator: false, is_favorited: true }),
    mine('removed', { your_apps_hidden: true }),
    mine('someone-elses', { is_collaborator: false }),
  ];
  Home._appsLoaded = true;
  Home._layout = null;
  Home.render();
  const drawn = grid().items.filter((i) => i.kind === 'app').length;
  assert.ok(drawn < slugs.length + 1, `the fixture folds the grid (${drawn} drawn)`);
  assert.deepEqual(grid().pinned.sort(), [...slugs, 'starred'].sort());
});

test('with nothing pinned the list is empty, not unknown', () => {
  const { Home, grid } = makeHome();
  Home._apps = [];
  Home._appsLoaded = true;
  Home.render();
  assert.deepEqual(grid().pinned, []);
});

// ── 2. what HomeJoin lists and marks ───────────────────────────────────

/**
 * HomeJoin, run by hand: a React whose state persists between calls and whose
 * effects run after one, so the directory is really read. Returns what it
 * hands Open apps.
 */
async function homeJoin({ directory, pins = {}, grid = {} }) {
  const slots = [];
  let at = 0;
  let effects = [];
  const react = {
    ...require(require.resolve('react', { paths: [path.join(__dirname, '..', 'frontend')] })),
    useState(init) {
      const i = at++;
      if (!(i in slots)) slots[i] = init;
      return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }];
    },
    useMemo: (make) => make(),
    useEffect(run, deps) {
      const i = at++;
      const key = JSON.stringify(deps);
      if (slots[i] !== key) { slots[i] = key; effects.push(run); }
    },
  };
  const homePinsStore = { ready: true, pins: [], joined: [], owed: {}, ...pins };
  const gridStore = { ...INITIAL_GRID, ready: true, pinned: [], ...grid };
  const { HomeJoin } = loadTsx('frontend/src/features/home/home-join.tsx', {
    stubs: {
      react,
      '../../lib/use-store-state': { useStoreState: (s) => s },
      '../../lib/visibility-store': { useVisibility: () => true },
      './communities-to-join': { readDirectory: async () => directory, directoryMonth: () => null },
      './open-apps': { OpenApps: () => null, PeopleBox: () => null },
      './grid-store': { gridStore },
      './home-pins-store': { homePinsStore },
      './use-home-query': { useSettledHomeQuery: () => '' },
    },
  });
  let props = null;
  for (let pass = 0; pass < 3; pass += 1) {
    at = 0;
    effects = [];
    props = HomeJoin().props;
    effects.forEach((run) => run());
    await new Promise((done) => setImmediate(done));
  }
  return props;
}

const slugsOf = (apps) => apps && apps.map((a) => a.slug);
const DIRECTORY = [app('pinned'), app('joined'), app('stranger')];
const PIN = (slug, member) => ({ slug, name: slug, iconUrl: null, iconEmoji: null, iconColor: null, member });

test('an app you joined but did not pin stays in Discover, marked', async () => {
  const props = await homeJoin({
    directory: DIRECTORY,
    grid: { pinned: ['pinned'] },
    // As the server leaves it after Join: in the joined list, and pinned on
    // the Communities page.
    pins: { joined: [{ slug: 'pinned' }, { slug: 'joined' }], pins: [PIN('joined', true)] },
  });
  assert.deepEqual(slugsOf(props.apps), ['joined', 'stranger'], 'only Pinned apps is left out');
  assert.equal(props.joined.has('joined'), true);
  assert.equal(props.joined.has('stranger'), false);
});

test('a community pinned without joining is listed and not called joined', async () => {
  const props = await homeJoin({ directory: DIRECTORY, pins: { pins: [PIN('stranger', false)] } });
  assert.deepEqual(slugsOf(props.apps), ['pinned', 'joined', 'stranger']);
  assert.equal(props.joined.has('stranger'), false);
});

test('the list waits for what is pinned and what is joined, but not for a grid that failed', async () => {
  const held = { directory: DIRECTORY };
  assert.equal((await homeJoin({ ...held, grid: { pinned: null } })).apps, null, 'a pinned app would flash in');
  assert.equal((await homeJoin({ ...held, pins: { ready: false } })).apps, null, 'a mark would arrive late');
  const failed = await homeJoin({ ...held, grid: { pinned: null, notice: { text: 'x' } } });
  assert.deepEqual(slugsOf(failed.apps), ['pinned', 'joined', 'stranger']);
});

// ── 3. the cards ───────────────────────────────────────────────────────

const DISCOVER = 'frontend/src/features/guest/guest-discover.tsx';
const TAG = 'data-guest-card-joined=""';
const JOINED = message('home:open.joined');

/** The markup of one app's card, up to the next. */
const cardOf = (html, slug) => html.split(/(?=<li )/).filter((li) => li.includes(`#app/${slug}`) || li.includes(`>${slug.replace(/^./, (c) => c.toUpperCase())}<`)).join('');

test('Featured and More apps both mark the joined ones, and only those', () => {
  const { OpenApps } = loadTsx('frontend/src/features/home/open-apps.tsx');
  const featured = (i) => ({ featured: true, featured_order: i });
  const apps = [
    app('starone', featured(1)), app('startwo', featured(2)), app('starthree', featured(3)), app('starfour', featured(4)),
    app('restone'), app('resttwo'),
  ];
  const html = renderToHtml(createElement(OpenApps, {
    apps, all: apps, query: '', onRetry() {}, joined: new Set(['starone', 'starfour', 'resttwo']),
  }));
  for (const slug of ['starone', 'starfour', 'resttwo']) assert.ok(cardOf(html, slug).includes(TAG), `${slug} says Joined`);
  for (const slug of ['startwo', 'starthree', 'restone']) {
    assert.ok(cardOf(html, slug), `${slug} is drawn`);
    assert.ok(!cardOf(html, slug).includes(TAG), `${slug} does not`);
  }
  // Signed out there is no such list, and no such tag.
  const guest = renderToHtml(createElement(OpenApps, { apps, all: apps, query: '', onRetry() {}, visitor: true }));
  assert.ok(!guest.includes(TAG));
});

test('a template you joined says Template in Featured, More apps and what a search finds, as signed out', () => {
  const { OpenApps } = loadTsx('frontend/src/features/home/open-apps.tsx');
  const TEMPLATE = 'data-template-tag=""';
  const apps = [
    app('starone', { featured: true, featured_order: 1, template: true }),
    app('startwo', { featured: true, featured_order: 2 }),
    app('restone', { template: true }), app('resttwo'),
  ];
  const draw = (props) => renderToHtml(createElement(OpenApps, { apps, all: apps, query: '', onRetry() {}, ...props }));
  const everyone = new Set(apps.map((a) => a.slug));
  const tags = (html, slug) => [cardOf(html, slug).split(TEMPLATE).length - 1, cardOf(html, slug).split(TAG).length - 1];
  const joined = draw({ joined: everyone });
  // The search lists Featured's too, from the same list More apps draws.
  const found = draw({ joined: everyone, query: 'one' });
  for (const [where, html] of [['the page', joined], ['a search', found]]) {
    for (const slug of ['starone', 'restone']) assert.deepEqual(tags(html, slug), [1, 0], `${where}: ${slug} says Template, once, and not Joined`);
  }
  // Joining one that is not a template still says so.
  for (const slug of ['startwo', 'resttwo']) assert.deepEqual(tags(joined, slug), [0, 1], `${slug} says Joined`);
  // The same cards for somebody who is in none of them.
  const stranger = draw({ joined: new Set() });
  for (const slug of ['starone', 'restone']) assert.equal(cardOf(joined, slug), cardOf(stranger, slug), `${slug}: the same card, joined or not`);
});

test('the tag says Joined with a check, quietly, and is the card\'s one tag', () => {
  const fresh = { created_at: new Date(Date.now() - 2 * DAY).toISOString() };
  const draw = (over, joined) => renderComponent(DISCOVER, 'Card', { app: app('gym', over), eager: false, joined });
  const both = draw(fresh, true);
  const tag = both.match(new RegExp(`<span ${TAG} class="([^"]*)">(<svg[\\s\\S]*?</svg>)([^<]*)</span>`));
  assert.ok(tag, 'a check, then the word');
  assert.equal(tag[3], JOINED);
  assert.match(tag[2], /aria-hidden="true"/);
  // Settled, so grey on the card's own white: no accent fill.
  assert.match(tag[1], /(^| )bg-white( |$)/);
  assert.match(tag[1], /(^| )text-zinc-600( |$)/);
  assert.doesNotMatch(both, /data-template-tag|>New</, 'Joined takes New\'s place');
  assert.match(draw(fresh, false), />New</);
  assert.ok(!draw(fresh, false).includes(TAG));
});
