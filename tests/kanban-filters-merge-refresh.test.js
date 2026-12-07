// #7481: a saved board view must survive a merge-triggered refresh.
//
// The filter set is kept per project in localStorage, but a refresh that ran
// while no project was open loaded the defaults and then saved them under the
// real slug, deleting the saved key. These tests load app-view.js into a vm
// context (same harness as board-pagination-refresh.test.js) and drive the
// persistence helpers and the merge patch directly, with a Map-backed store.
//
// Run with: node --test tests/kanban-filters-merge-refresh.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app-view.js'), 'utf8');
const FILTERS_KEY = 'devKanbanFilters:demo';

function memoryStore(seed) {
  const m = new Map(seed || []);
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); },
    _map: m,
  };
}

function fixture(stored) {
  const store = memoryStore(stored ? [[FILTERS_KEY, JSON.stringify(stored)]] : []);
  const sandbox = {
    console, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    App: { user: { id: 3, username: 'viewer' }, currentApp: 'demo', currentTab: 'dev', currentSubTab: 'forum' },
    location: { search: '', hash: '' },
    localStorage: store,
    sessionStorage: memoryStore(),
    addEventListener() {},
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // These tests never render text; the persistence helpers only need the
  // catalog to exist for the one fallback path they do not take.
  sandbox.PlatformI18n = { t: (id) => id };
  vm.createContext(sandbox);
  legacyScript(source, '\n;globalThis.subject = AppView;').runInContext(sandbox);
  const av = sandbox.subject;
  av.appData = { slug: 'demo' };
  // The Workshop surface is the one both the list and the board share; the
  // parts that draw it are irrelevant to the persistence under test.
  av._getViewMode = () => 'workshop';
  av._rerenderWorkshop = () => {};
  av._rewirePlusMenu = () => {};
  av._reanchorCardMenu = () => {};
  return { av, sandbox, store };
}

const proposal = id => ({
  id, pr_number: 900000 + id, pr_title: `Change ${id}`, username: 'sam',
  status: 'promoted', my_vote: null, first_version: false, votes_in: false, vote_open: true,
});

test('a null-project refresh keeps the saved Needs vote set, and returning to the project restores it', () => {
  const { av, sandbox, store } = fixture({ needsVote: true });
  const raw = store.getItem(FILTERS_KEY);

  // A refresh while no project is open. Memory may hold defaults, but it must
  // not write them anywhere.
  sandbox.App.currentApp = null;
  av._kanbanFilters = av._defaultKanbanFilters();
  av._kanbanFiltersSlug = null;
  av._repaintBoardSurface();
  assert.equal(store.getItem(FILTERS_KEY), raw, 'the saved set is untouched');

  // Back on the project, with the defaults still in memory from that refresh.
  sandbox.App.currentApp = 'demo';
  av._repaintBoardSurface();
  assert.equal(av._kanbanFilters.needsVote, true, 'the saved filter is restored');
  const kept = store.getItem(FILTERS_KEY);
  assert.ok(kept, 'and remains stored');
  assert.equal(JSON.parse(kept).needsVote, true, 'the stored set still says Needs vote');
});

test('the merged proposal leaves a Needs vote view and the other matching proposal stays', () => {
  const { av, sandbox } = fixture({ needsVote: true });
  sandbox.App.currentApp = 'demo';
  av._kanbanFilters = av._defaultKanbanFilters();
  av._kanbanFiltersSlug = null;
  av._repaintBoardSurface();

  const one = proposal(1);
  const two = proposal(2);
  assert.equal(av._devCardMatches('proposal', one, av._kanbanFilters), true);
  assert.equal(av._devCardMatches('proposal', two, av._kanbanFilters), true);

  av._devDataSlug = 'demo';
  av._devDataReady = false;
  av._proposals = [one, two];
  av.noteSessionMerged(1, 'demo', {});
  assert.equal(one.status, 'merged');
  assert.equal(av._devCardMatches('proposal', one, av._kanbanFilters), false,
    'the finished row drops out');
  assert.equal(av._devCardMatches('proposal', two, av._kanbanFilters), true,
    'the next one waiting on a vote still lists');
});

test('an Up for a vote stage survives the same refresh and drops only the merged row', () => {
  const { av, sandbox, store } = fixture({ stage: 'votes' });
  sandbox.App.currentApp = 'demo';
  av._kanbanFilters = av._defaultKanbanFilters();
  av._kanbanFiltersSlug = null;
  av._repaintBoardSurface();
  assert.equal(av._kanbanFilters.stage, 'votes', 'the saved stage is restored');

  const one = proposal(1);
  const two = proposal(2);
  assert.equal(av._devCardInStage('votes', 'review', 'proposal', one), true);
  assert.equal(av._devCardInStage('votes', 'review', 'proposal', two), true);

  av._devDataSlug = 'demo';
  av._devDataReady = false;
  av._proposals = [one, two];
  av.noteSessionMerged(1, 'demo', {});
  assert.equal(av._devCardInStage('votes', 'done', 'proposal', one), false);
  assert.equal(av._devCardInStage('votes', 'review', 'proposal', two), true);
  assert.equal(store.getItem(FILTERS_KEY), JSON.stringify({ ...av._defaultKanbanFilters(), stage: 'votes' }),
    'the stored set is kept');
});

test('clearing the last filter on its own project still removes the key', () => {
  const { av, sandbox, store } = fixture({ needsVote: true });
  sandbox.App.currentApp = 'demo';
  av._kanbanFilters = av._defaultKanbanFilters();
  av._kanbanFiltersSlug = 'demo';
  av._repaintBoardSurface();
  assert.equal(store.getItem(FILTERS_KEY), null);
});

test('a set held for another project is never written under this one', () => {
  const { av, sandbox, store } = fixture();
  sandbox.App.currentApp = 'demo';
  av._kanbanFilters = { ...av._defaultKanbanFilters(), needsVote: true };
  av._kanbanFiltersSlug = 'other';
  av._saveKanbanFilters('demo');
  assert.equal(store.getItem(FILTERS_KEY), null, 'nothing is written under demo');
  assert.equal(store.getItem('devKanbanFilters:other'), null, 'nothing is written or cleared for other');
});
