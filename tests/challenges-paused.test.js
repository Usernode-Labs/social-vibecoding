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
//     page: not from a card tap, not from a plain deep link. The one
//     exception is the screenshot-only address (?shot=challenge-detail), so
//     before/after shots can still show the existing challenge page;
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
function loadController({ paused, search = '', hash = '' } = {}) {
  const context = { eventId: 10, select() {}, onChange() { return () => {}; } };
  const location = { hash, search };
  const sandbox = {
    window: { TopochainEventContext: context, location },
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
  return { pane, state, location };
}

test('paused, the controller says so to the pane and opens no challenge’s page', () => {
  const challenge = { id: 7, card_preview: { goal: 'Try three apps', reward: '500' } };

  const { pane, state } = loadController({ paused: true });
  pane._renderShell();
  assert.equal(state.mounted, true);
  assert.equal(state.paused, true, 'published with `mounted`, before anything has loaded');
  pane.openChallengeDetail(challenge);
  assert.equal(pane._detailChallenge, null, 'a card’s address, a deep link or the shot link opens nothing');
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

test('paused, only the screenshot-only challenge address opens the challenge page', () => {
  const challenge = { id: 7, card_preview: { goal: 'Try three apps', reward: '500' } };

  // The demo's own cold address: the screenshot flag rides in the hash query,
  // which openFromHash reads before the router rewrites the hash.
  const hashShot = loadController({ paused: true });
  hashShot.pane._open = true;
  hashShot.pane._challenges = [challenge];
  hashShot.location.hash = '#leaderboard/challenges/10/7?shot=challenge-detail';
  hashShot.pane.openFromHash(10, 7);
  assert.equal(hashShot.pane._detailChallenge, challenge, 'hash-query shot address opens the page while paused');
  assert.notEqual(hashShot.state.detail, null, 'and publishes the detail page to the pane');

  // The older document-query form still opens through _maybeShot.
  const searchShot = loadController({ paused: true });
  searchShot.pane._open = true;
  searchShot.pane._challenges = [challenge];
  searchShot.location.search = '?shot=challenge-detail';
  searchShot.pane._maybeShot([challenge]);
  assert.equal(searchShot.pane._detailChallenge, challenge, 'document-query shot address opens the page while paused');
  assert.notEqual(searchShot.state.detail, null);

  // A plain deep link, another shot value and a card tap all stay shut.
  const plain = loadController({ paused: true, hash: '#leaderboard/challenges/10/7' });
  plain.pane._open = true;
  plain.pane._challenges = [challenge];
  plain.pane.openFromHash(10, 7);
  assert.equal(plain.pane._detailChallenge, null, 'a plain deep link stays blocked while paused');

  const other = loadController({ paused: true, hash: '#leaderboard/challenges/10/7?shot=other' });
  other.pane._open = true;
  other.pane._challenges = [challenge];
  other.pane.openFromHash(10, 7);
  assert.equal(other.pane._detailChallenge, null, 'only the exact shot value bypasses the pause');

  const tapped = loadController({ paused: true });
  tapped.pane._open = true;
  tapped.pane._challenges = [challenge];
  tapped.pane._openIdx(0);
  assert.equal(tapped.pane._detailChallenge, null, 'a card tap stays blocked while paused');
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
