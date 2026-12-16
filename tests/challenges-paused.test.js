// Point challenges are paused (14 Dec 2026): one switch, and what it stops.
//
// src/workflow/rules/challenges-paused.ts holds CHALLENGES_PAUSED for the
// server and frontend/src/features/leaderboard/challenges-paused.ts holds its
// twin for the shell. While both are true:
//   * nothing is scored: the scorer's interval is 0, which turns off its
//     clock job and every on-the-spot credit (a join, a vote, a note, time in
//     an app), so no challenge pays, the weekly ones included;
//   * Home draws no Challenges section, and /api/home-panels sends no panel
//     for one (tests/home-panels-api.test.js holds the route);
//   * the Challenges tab says "Point challenges are paused for now" in place
//     of the cards, under the reader's standing, and opens no challenge's
//     page from a card tap or a plain link; only the screenshot-only address
//     (?shot=challenge-detail) opens one, for before/after shots;
//   * History and Standings are untouched: what was earned is still shown.
// Nothing is deleted. The dormant screens are still tested with the switch
// off: the pane's suites never set the store's `paused`, and the route's
// suites mount it with `{ challengesPaused: false }`.
//
// Run with: node --test tests/challenges-paused.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('the switch is on, on the server and in the shell, and the two agree', () => {
  const server = require('../src/services/challenges-paused');
  const shell = loadTsx('frontend/src/features/leaderboard/challenges-paused.ts');
  assert.equal(server.CHALLENGES_PAUSED, true, 'point challenges are paused');
  assert.equal(shell.CHALLENGES_PAUSED, server.CHALLENGES_PAUSED,
    'one answer: a shell that hid the cards while the server still paid, or the reverse, is the bug');
  // A test of the dormant feature says so; anything else reads the switch.
  assert.equal(server.challengesPaused(), true);
  assert.equal(server.challengesPaused({}), true);
  assert.equal(server.challengesPaused({ challengesPaused: false }), false);
  assert.equal(server.challengesPaused({ challengesPaused: 'no' }), true, 'only a boolean overrides it');
});

test('paused, nothing is scored: the scorer’s interval is 0, whatever the environment asks for', () => {
  const src = read('src/config.js');
  assert.match(src, /const \{ CHALLENGES_PAUSED \} = require\('\.\/services\/challenges-paused'\);/);
  assert.match(src, /intervalMinutes: CHALLENGES_PAUSED \? 0 : parseInt\(process\.env\.CHALLENGE_SCORER_INTERVAL_MINUTES \|\| '10', 10\),/);
  const scorer = require('../src/services/topochain/challenge-scorer');
  const paused = { challengeScorer: { intervalMinutes: 0 } };
  assert.equal(scorer.intervalMinutes(paused), 0);
  // The clock job reads the same figure and answers `off` at 0.
  assert.match(read('src/workflow/clock/services.ts'),
    /name: 'challenge-scorer'[\s\S]{0,200}if \(!\(scorer\.intervalMinutes\(config\) > 0\)\) return \{ off: true \};/);
});

test('paused, a join, a vote, a note or time in an app credits nothing, and reads nothing', async () => {
  const scorer = require('../src/services/topochain/challenge-scorer');
  const pool = { query: async (sql) => { throw new Error(`no query expected while paused: ${String(sql).slice(0, 60)}`); } };
  const paused = { challengeScorer: { intervalMinutes: 0 } };
  assert.equal(await scorer.scoreOn(pool, paused, ['invites_joined', 'votes_cast']), null);
  assert.equal(await scorer.scoreOnAppTime(pool, paused, { appId: 1, userId: 2, seconds: 60, daySeconds: 60 }), null);
});

test('Home draws no Challenges section while paused, and keeps the row for Get started', () => {
  const island = read('frontend/src/features/home/index.tsx');
  assert.match(island, /import \{ CHALLENGES_PAUSED \} from '\.\.\/leaderboard\/challenges-paused';/);
  assert.match(island, /<div id="home-row" className="home-row">\s*<StartedSection \/>\s*\{CHALLENGES_PAUSED \? null : <ChallengesSection \/>\}\s*<\/div>/);
  const index = read('public/index.html');
  assert.ok(index.includes('id="home-row"'), 'the row is in the document');
  assert.ok(index.includes('id="home-started-section"'), 'with Get started in it');
  assert.ok(!index.includes('home-challenges-section'), 'and no Challenges section, not even its placeholder');
  assert.ok(!index.includes('data-panel-slot="challenges"'));
});

// The pane over one store value, as tests/screen-skeletons.test.js draws it.
function paneHtml(state) {
  const api = loadTsx('tests/fixtures/challenges-pane-api.ts');
  api.topochainChallengesStore.set({ mounted: true, grid: null, history: null, detail: null, paused: false, ...state });
  return renderToHtml(createElement(api.ChallengesPane));
}

const CARDS = {
  kind: 'cards',
  progress: { done: 0, total: 1, points: null, updating: false },
  groups: [{ key: 'next', heading: 'Next challenges', cards: [] }],
};

test('the Challenges tab says point challenges are paused, in place of the cards', () => {
  assert.equal(message('leaderboard:challenges.paused'), 'Point challenges are paused for now');
  assert.equal(message('leaderboard:challenges.pausedHint'), 'The points you earned are kept. History shows what earned them.');
  for (const grid of [null, { kind: 'loading' }, CARDS]) {
    const html = paneHtml({ paused: true, grid });
    assert.match(html, /<div id="tc-se-grid">/, 'the grid host stays: the tab is still a tab');
    assert.match(html, /data-challenges-paused=""/, `the paused card is drawn (grid: ${grid && grid.kind})`);
    assert.ok(html.includes('Point challenges are paused for now'));
    assert.ok(html.includes('The points you earned are kept. History shows what earned them.'));
    assert.doesNotMatch(html, /tc-se-challenge-summary|role="progressbar"|animate-pulse|Next challenges/,
      'no card, no summary, no placeholder for cards that are not coming');
  }
  // Not paused, the same store draws what it always drew.
  assert.doesNotMatch(paneHtml({ paused: false, grid: CARDS }), /data-challenges-paused/);
  assert.match(paneHtml({ paused: false, grid: CARDS }), /Next challenges/);
});

test('the pane reads the pause from its store, which the controller writes when the tab opens', () => {
  const pane = read('frontend/src/features/leaderboard/challenges-pane.tsx');
  assert.match(pane, /<YourStanding \/>\s*<Grid view=\{state\.grid\} paused=\{state\.paused === true\} \/>/,
    'the standing card stays above the paused card');
  assert.doesNotMatch(pane, /CHALLENGES_PAUSED/, 'the pane takes no second reading of the switch');
  const mount = read('frontend/src/features/leaderboard/mount.ts');
  assert.match(mount, /import \{ CHALLENGES_PAUSED \} from '\.\/challenges-paused';/);
  assert.match(mount, /host\.TopochainChallenges\.paused = CHALLENGES_PAUSED;/,
    'planted like the store: the controller takes no import');
});

// The controller in a vm, as tests/challenge-groups.test.js loads it.
function loadController({ paused, eventId = 10, search = '', hash = '' } = {}) {
  const context = {
    eventId,
    select(id) { if (id != null) context.eventId = id; },
    onChange() { return () => {}; },
  };
  const location = { hash, search };
  const sandbox = {
    window: { TopochainEventContext: context },
    TopochainEventContext: context,
    console, setTimeout, clearTimeout, URLSearchParams,
    location,
    fetch: () => new Promise(() => {}),
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  sandbox.PlatformI18n = englishPlatformI18n();
  vm.runInContext(read('frontend/src/features/leaderboard/topochain-challenges.js'), sandbox,
    { filename: 'topochain-challenges.js' });
  const pane = sandbox.window.TopochainChallenges;
  const state = { mounted: false, grid: null, history: null, detail: null, paused: false };
  pane._store = { get: () => state, set: (patch) => Object.assign(state, patch) };
  if (paused !== undefined) pane.paused = paused;
  return { pane, state, location, context };
}

test('paused, the controller says so to the pane and opens no challenge’s page', () => {
  const challenge = { id: 7, card_preview: { goal: 'Try three apps', reward: '500' } };

  const { pane, state } = loadController({ paused: true });
  pane._renderShell();
  assert.equal(state.mounted, true);
  assert.equal(state.paused, true, 'published with `mounted`, before anything has loaded');
  pane.openChallengeDetail(challenge);
  assert.equal(pane._detailChallenge, null, 'a card’s address or a plain deep link opens nothing');
  assert.equal(state.detail, null);

  // Off, which is also what a controller nobody planted the switch on reads.
  for (const off of [false, undefined]) {
    const dormant = loadController({ paused: off });
    dormant.pane._renderShell();
    assert.equal(dormant.state.paused, false);
    dormant.pane._open = true;
    dormant.pane._challenges = [challenge];
    dormant.pane.openChallengeDetail(challenge);
    assert.equal(dormant.pane._detailChallenge, challenge, 'not paused, the page opens as it did');
  }
});

test('paused, the screenshot address opens the challenge page it names without opening another card first', () => {
  const challenge = { id: 990865, card_preview: { goal: 'Send a proposal', reward: '500' } };
  const other = { id: 7, card_preview: { goal: 'Try three apps', reward: '100' } };
  const cold = loadController({
    paused: true,
    eventId: 900501,
    hash: '#leaderboard/challenges/900501/990865?shot=challenge-detail',
  });
  // The router handles the hash while the pane is not open yet, then the
  // section switch's _syncHash replaces the cold hash with the tab address.
  cold.pane._open = false;
  cold.pane.openFromHash(900501, 990865);
  cold.location.hash = '#leaderboard/challenges';
  cold.pane._open = true;
  cold.pane._challenges = [other, challenge];
  cold.pane._challengesLoading = false;
  cold.pane._loadedEventId = 900501;
  cold.pane._renderGrid();
  assert.equal(cold.pane._detailChallenge, challenge, 'the named challenge opens, not the first unfinished card');
  assert.ok(cold.state.detail, 'the detail page is published to the pane');
  assert.equal(cold.pane._pendingDeepLink, null, 'the deep link is spent once');
});

test('paused, the page-query screenshot flag opens the first unfinished card page', () => {
  const challenge = { id: 7, card_preview: { goal: 'Try three apps', reward: '500' } };
  const { pane, state } = loadController({
    paused: true,
    eventId: 900501,
    search: '?shot=challenge-detail',
  });
  pane._open = true;
  pane._challenges = [challenge];
  pane._challengesLoading = false;
  pane._loadedEventId = 900501;
  pane._renderGrid();
  assert.equal(pane._detailChallenge, challenge);
  assert.ok(state.detail);
});

test('paused, a plain deep link and a card tap still open no challenge page', () => {
  const challenge = { id: 990865, card_preview: { goal: 'Send a proposal', reward: '500' } };
  const plain = loadController({
    paused: true,
    eventId: 900501,
    hash: '#leaderboard/challenges/900501/990865',
  });
  plain.pane._open = false;
  plain.pane.openFromHash(900501, 990865);
  plain.location.hash = '#leaderboard/challenges';
  plain.pane._open = true;
  plain.pane._challenges = [challenge];
  plain.pane._challengesLoading = false;
  plain.pane._loadedEventId = 900501;
  plain.pane._renderGrid();
  assert.equal(plain.pane._detailChallenge, null);
  assert.equal(plain.state.detail, null);

  const tap = loadController({ paused: true, eventId: 900501 });
  tap.pane._open = true;
  tap.pane._challenges = [challenge];
  tap.pane._challengesLoading = false;
  tap.pane._loadedEventId = 900501;
  tap.pane._renderGrid();
  tap.pane._pushDetailHash = () => {};
  tap.pane._openIdx(0);
  assert.equal(tap.pane._detailChallenge, null);
  assert.equal(tap.state.detail, null);
});

test('History and Standings do not ask whether challenges are paused', () => {
  for (const file of [
    'frontend/src/features/leaderboard/challenge-history.tsx',
    'frontend/src/features/leaderboard/your-standing.tsx',
    'frontend/src/features/leaderboard/topochain-leaderboard.js',
  ]) {
    assert.doesNotMatch(read(file), /CHALLENGES_PAUSED|\.paused\b/, `${file} shows what was earned either way`);
  }
});
