// Bug f of the navigation audit: the Leaderboard screen's bar title did not
// follow its tabs.
//
// App._routeLeaderboard titled the screen on the way IN, but a tab press
// never comes back through the router — Leaderboard._syncHash rewrites the
// address with history.replaceState, which fires no hashchange — so the bar
// said "Challenges" over Kudos or the standings, and a cold
// #leaderboard/topochain said "Topochain", a word the strip did not use. The
// page ALSO kept its own <h2>Leaderboard</h2>, a second name for a screen the
// platform names once, in the bar.
//
// Now: one table of titles (App.LEADERBOARD_TITLES, each the label of the tab
// its address shows), read on entry AND on every in-screen change
// (Leaderboard._syncTitle), and no in-page heading.
//
// Run with: node --test tests/leaderboard-title-sync.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const appJs = read('public/js/app.js');
const lbSrc = read('frontend/src/features/leaderboard/leaderboard.js');
const island = read('frontend/src/features/leaderboard/index.tsx');

/** App's real title table and title function, lifted out of app.js. */
function realTitles() {
  const start = appJs.indexOf('  LEADERBOARD_TITLES: {');
  const end = appJs.indexOf('  _routeLeaderboard(', start);
  assert.ok(start > 0 && end > start, 'LEADERBOARD_TITLES and _leaderboardTitle located');
  return vm.runInNewContext(`(function(){ const App = { ${appJs.slice(start, end)} }; return App; })()`,
    { PlatformI18n: englishPlatformI18n() });
}

/** The real Leaderboard module, run as a script against a small DOM. */
// `kudos`: whether kudos is on (#5249). The module hears the switch as the
// presence of `window.Kudos`; without it, kudos is parked.
function loadLeaderboard(App, { hash = '#leaderboard/challenges', detail = null, kudos = false } = {}) {
  const classes = new Map();
  const el = (id) => {
    if (!classes.has(id)) classes.set(id, new Set());
    const set = classes.get(id);
    return { classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) } };
  };
  const location = { hash };
  // One global object, as in a browser: the module reaches its guests both
  // as `window.X` and as bare `X`.
  const ctx = {
    App,
    TopochainChallenges: { open() {}, close() {}, _detailChallenge: detail },
    TopochainLeaderboard: { open() {}, close() {} },
    TopochainEventContext: { open() {}, close() {} },
    location,
    history: { replaceState: (_s, _t, url) => { location.hash = url; } },
    document: { getElementById: el },
    console,
    fetch: async () => ({ ok: true, json: async () => ({ items: [] }) }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  if (kudos) ctx.Kudos = {};
  ctx.window = ctx;
  vm.createContext(ctx);
  ctx.PlatformI18n = englishPlatformI18n();
  // The module is a plain object literal; only its trailing publish needs a
  // tweak to run as a script, and its store accessor reads `window`.
  const code = lbSrc.replace(/^export .*$/gm, '');
  vm.runInContext(`${code}\n;globalThis.__lb = Leaderboard;`, ctx);
  return { Leaderboard: ctx.__lb, location };
}

function recordingApp() {
  const App = realTitles();
  App.titles = [];
  App.setHeaderTitle = (text) => App.titles.push(text);
  return App;
}

test('every address titles the bar with the label of the tab it shows', () => {
  const App = realTitles();
  const labels = Object.fromEntries([...island.matchAll(/\{ key: '([a-z]+)', label: '([^']+)' \}/g)]
    .map((m) => [m[1], m[2]]));
  // The strip's labels are catalog entries; the table holds their ids.
  assert.deepEqual(labels, {
    challenges: 'leaderboard:tabs.challenges', topochain: 'leaderboard:tabs.standings',
    kudos: 'leaderboard:tabs.kudos',
  });
  assert.deepEqual(Object.values(labels).map((id) => message(id)), ['Challenges', 'Standings', 'Kudos']);
  for (const [key, id] of Object.entries(labels)) {
    assert.equal(App._leaderboardTitle(key), message(id), `#leaderboard/${key} says "${message(id)}"`);
  }
  // The Kudos pane's own sub-views are the Kudos tab.
  for (const sub of ['prs', 'users', 'history']) assert.equal(App._leaderboardTitle(sub), 'Kudos');
  assert.equal(App._leaderboardTitle(undefined), 'Challenges', 'a bare #leaderboard is Challenges (#2374)');
  assert.equal(App._leaderboardTitle('users', 'dana'), '@dana', 'a person outranks the section');
  assert.ok(!/topochain: 'Topochain'/.test(appJs), 'no word the strip does not use');
  // The History tab retired (the Semi design, 2026-10-16): its address lands
  // on Challenges, so nothing titles a page "History" any more.
  assert.equal(App._leaderboardTitle('seasons'), 'Challenges', 'the retired History address says Challenges');
  assert.doesNotMatch(appJs, /seasons: 'shell:title\.leaderboard\.history'/);
});

test('a tab press re-titles the bar, although it never reaches the router', async () => {
  const App = recordingApp();
  // With kudos on, so the Kudos tab is one of the presses.
  const { Leaderboard, location } = loadLeaderboard(App, { kudos: true });
  await Leaderboard.open();
  assert.equal(App.titles.at(-1), 'Challenges');
  for (const [section, title, hash] of [
    ['kudos', 'Kudos', '#leaderboard/prs'],
    ['topochain', 'Standings', '#leaderboard/topochain'],
    ['challenges', 'Challenges', '#leaderboard/challenges'],
  ]) {
    Leaderboard._setSection(section);
    assert.equal(App.titles.at(-1), title, `${section}: the bar follows the tab`);
    assert.equal(location.hash, hash, 'and the address is rewritten in place, as before');
  }
  const before = App.titles.length;
  Leaderboard._setSection('seasons');
  assert.equal(App.titles.length, before, 'the retired History section is not a section: nothing changes');
  assert.equal(Leaderboard.section, 'challenges');
  Leaderboard._setSub('users');
  assert.equal(App.titles.at(-1), 'Kudos');
  Leaderboard.openProfile('dana');
  assert.equal(App.titles.at(-1), '@dana');
});

test('parked (#5249), a Kudos press is Challenges, and a person\u2019s page keeps its name', async () => {
  const App = recordingApp();
  const { Leaderboard, location } = loadLeaderboard(App);
  await Leaderboard.open();
  Leaderboard._setSection('topochain');
  assert.equal(App.titles.at(-1), 'Standings');
  Leaderboard._setSection('kudos');
  assert.equal(App.titles.at(-1), 'Challenges', 'the Kudos section lands on Challenges');
  assert.equal(location.hash, '#leaderboard/challenges');
  Leaderboard._setSection('topochain');
  Leaderboard._setSub('users');
  assert.equal(App.titles.at(-1), 'Challenges', 'and so does a Kudos sub-view');
  assert.equal(location.hash, '#leaderboard/challenges');
  Leaderboard.openProfile('dana');
  assert.equal(App.titles.at(-1), '@dana');
  assert.equal(location.hash, '#leaderboard/users/dana');
});

test('a closed screen and an open challenge page keep their own titles', () => {
  const App = recordingApp();
  const closed = loadLeaderboard(App).Leaderboard;
  closed._setSection('kudos');
  assert.equal(App.titles.length, 0, 'deep-link restore before open() titles nothing: the router did');
  const App2 = recordingApp();
  const onDetail = loadLeaderboard(App2, { detail: { id: 5 } }).Leaderboard;
  onDetail._open = true;
  onDetail._syncTitle();
  assert.equal(App2.titles.length, 0, 'a challenge page keeps "Challenge" (TopochainChallenges._syncChrome)');
});

test('the screen says its name once: no in-page heading over the strip', () => {
  const main = island.slice(island.indexOf('    <main\n'), island.indexOf('id="standings-tabs"'));
  assert.ok(main.length > 0);
  assert.doesNotMatch(main.replace(/\{\/\*[\s\S]*?\*\/\}/g, ''), /<h2/,
    'the bar is the screen\'s only title');
});
