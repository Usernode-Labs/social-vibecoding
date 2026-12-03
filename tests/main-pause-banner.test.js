// The Dev board's "merges are paused" banner (services/main-watch.js).
//
// A red main pauses the app's merges. For one afternoon that fact lived only
// inside each card's collapsed requirements ledger while the cards' pills kept
// reading "Passed, merging shortly" — nothing on the board said why nothing
// was merging, and the admin who could have resumed them found the button by
// accident. The banner is one sentence above the cards, for everyone, naming
// where Homeroom bot's fix stands, a door to it, and — for an admin — the verb.
//
// Pinned here: each step's sentence, tag and door (one spelling, for the
// frame and its callers), the render (absent while merges are not paused and
// while a first red is re-run, amber with the fix's stage while they are, the
// Resume link only for an admin), and the writer (`AppView._renderMainPauseNotice`
// publishes from the promoted list's `mainCheck` block on the server's rule).
// The server's half (mainCheck.fix) is pinned in tests/main-watch.test.js.
//
// Run with: node --test tests/main-pause-banner.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const APP_VIEW_SRC = read('public', 'js', 'app-view.js');
const FRAME_SRC = read('frontend', 'src', 'features', 'dev-board', 'board-frame.tsx');
const MOUNT_SRC = read('frontend', 'src', 'features', 'dev-board', 'mount.ts');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
let api = null;
const mod = () => (api || (api = loadTsx('tests/fixtures/main-pause-api.ts')));

const FRAME_PROPS = {
  selfHosted: false, readOnly: false, canCollaborate: true, showsMembers: false,
  cardCls: 'card', cardHoverCls: 'card-hover',
};

const QUIET = {
  paused: false, confirming: false, step: 'none', since: null, votesYes: null, votesRequired: null,
  voteOwed: false, requestHref: null, voteHref: null, canResume: false, slug: null,
};
const REQ = '#app/usernode-2d5619/dev/issues/6301';
const VOTE = '#app/usernode-2d5619/dev/changes/6302/9001';
const PAUSED = {
  ...QUIET, paused: true, step: 'planning', requestHref: REQ, slug: 'usernode-2d5619',
};
const FIXING = 'Main’s tests are failing, so merges are paused. Homeroom bot is fixing it.';

function bannerHtml(state) {
  const m = mod();
  m.mainPauseStore.set({ ...state });
  const html = renderToHtml(createElement(m.DevBoardFrame, FRAME_PROPS));
  const at = html.indexOf('<div id="dev-main-pause-notice"');
  assert.ok(at >= 0, 'the frame has the banner slot');
  // The slot and nothing past it: the board body is the next sibling.
  const end = html.indexOf('<div id="dev-body"', at);
  assert.ok(end > at, 'the banner sits above the board body');
  return html.slice(at, end);
}

test('each step of the fix has its one sentence, and no test name', () => {
  const { mainPauseText } = mod();
  assert.equal(mainPauseText({ step: 'planning' }), FIXING);
  assert.equal(mainPauseText({ step: 'building' }), FIXING);
  assert.equal(mainPauseText({ step: 'checking' }), FIXING);
  assert.equal(mainPauseText({ step: 'vote' }),
    'Main’s tests are failing, so merges are paused. Homeroom bot’s fix is ready.');
  assert.equal(mainPauseText({ step: 'merged' }),
    'The fix is in. Checking main again; merges resume when it passes.');
  assert.equal(mainPauseText({ step: 'stuck' }),
    'Main’s tests are failing, so merges are paused. Homeroom bot couldn’t fix it on its own.');
  assert.equal(mainPauseText({ step: 'none' }),
    'Main’s tests are failing, so merges are paused. Homeroom bot is looking into it.');
});

test('the fix\'s stage is one StateTag: working while under way, plain while up for a vote', () => {
  const { mainPauseTag } = mod();
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.deepEqual(mainPauseTag({ step: 'planning', since: null, votesYes: null, votesRequired: null }, now),
    { state: 'working', text: 'Planning the fix' });
  assert.deepEqual(mainPauseTag({ step: 'building', since: '2026-12-01T11:53:30Z', votesYes: null, votesRequired: null }, now),
    { state: 'working', text: 'Building the fix · 6 min' });
  assert.deepEqual(mainPauseTag({ step: 'building', since: null, votesYes: null, votesRequired: null }, now),
    { state: 'working', text: 'Building the fix' });
  assert.deepEqual(mainPauseTag({ step: 'checking', since: null, votesYes: null, votesRequired: null }, now),
    { state: 'working', text: 'Checking the fix' });
  assert.deepEqual(mainPauseTag({ step: 'vote', since: null, votesYes: 1, votesRequired: 2 }, now),
    { state: 'plain', text: 'Up for a vote · 1 of 2' });
  assert.deepEqual(mainPauseTag({ step: 'merged', since: null, votesYes: null, votesRequired: null }, now),
    { state: 'working', text: 'Checking main' });
  assert.equal(mainPauseTag({ step: 'stuck', since: null, votesYes: null, votesRequired: null }, now), null);
  assert.equal(mainPauseTag({ step: 'none', since: null, votesYes: null, votesRequired: null }, now), null);
});

test('the one door: follow the fix, vote on it while you owe a vote, or take a look', () => {
  const { mainPauseAction } = mod();
  const base = { requestHref: REQ, voteHref: VOTE, voteOwed: false };
  assert.deepEqual(mainPauseAction({ ...base, step: 'building' }), { kind: 'follow', href: REQ, text: 'Follow the fix' });
  assert.deepEqual(mainPauseAction({ ...base, step: 'vote', voteOwed: true }), { kind: 'vote', href: VOTE, text: 'Vote on the fix' });
  assert.deepEqual(mainPauseAction({ ...base, step: 'vote' }), { kind: 'follow', href: REQ, text: 'Follow the fix' },
    'anyone who cannot vote, or has, follows it');
  assert.deepEqual(mainPauseAction({ ...base, step: 'stuck' }), { kind: 'look', href: REQ, text: 'Take a look' });
  assert.equal(mainPauseAction({ ...base, step: 'merged' }), null, 'nothing left to do but wait for main');
  assert.equal(mainPauseAction({ ...base, step: 'none', requestHref: null, voteHref: null }), null);
});

test('the initial render is the hidden, empty slot the shell shipped', () => {
  const { mainPauseStore } = mod();
  assert.deepEqual({ ...mainPauseStore.get() }, QUIET);
  const html = bannerHtml(QUIET);
  assert.match(html, /^<div id="dev-main-pause-notice" class="px-3 pt-2 hidden"><\/div>/,
    'absent — not hidden inside — while merges are not paused, so a board that is fine carries no extra node');
});

test('a first red being re-run shows no banner, for anyone', () => {
  const html = bannerHtml({ ...PAUSED, confirming: true, canResume: true });
  assert.match(html, /^<div id="dev-main-pause-notice" class="px-3 pt-2 hidden"><\/div>/);
});

test('being fixed: amber, the working tag, Follow the fix, no verb for a non-admin', () => {
  const html = bannerHtml({ ...PAUSED, step: 'building', since: new Date(Date.now() - 6 * 60000 - 5000).toISOString() });
  assert.match(html, /<div id="dev-main-pause-notice" class="px-3 pt-2">/, 'the slot shows');
  assert.match(html, /data-main-pause="building"/);
  // #2443 routed this box through alertVariants' `notice` variant: a
  // condition somebody may need to act on is amber.
  assert.match(html, /border-amber-500\/40 bg-amber-500\/10/);
  assert.ok(html.includes(FIXING));
  assert.match(html, /data-state-tag="working"[^>]*>(<span class="dc-status-spinner-arc"[^>]*><\/span>)Building the fix · 6 min<\/span>/);
  assert.match(html, new RegExp(`<a href="${REQ}" data-main-pause-action="follow"[^>]*>Follow the fix</a>`));
  assert.doesNotMatch(html, /<button/, 'a viewer who cannot resume is not shown a verb');
  assert.doesNotMatch(html, /\b(bg|text|border)-(gray|indigo)-/);
});

test('up for a vote: the count as a plain tag, and the vote for a viewer who owes one', () => {
  const owed = bannerHtml({ ...PAUSED, step: 'vote', votesYes: 1, votesRequired: 2, voteOwed: true, voteHref: VOTE });
  assert.match(owed, /Homeroom bot’s fix is ready\./);
  assert.match(owed, /data-state-tag="plain"[^>]*>Up for a vote · 1 of 2<\/span>/);
  assert.match(owed, new RegExp(`<a href="${VOTE}" data-main-pause-action="vote"[^>]*>Vote on the fix</a>`));
  const voted = bannerHtml({ ...PAUSED, step: 'vote', votesYes: 1, votesRequired: 2, voteOwed: false, voteHref: VOTE });
  assert.match(voted, /data-main-pause-action="follow"[^>]*>Follow the fix<\/a>/);
});

test('merged: checking main again, no door', () => {
  const html = bannerHtml({ ...PAUSED, step: 'merged' });
  assert.match(html, /The fix is in\. Checking main again; merges resume when it passes\./);
  assert.match(html, /data-state-tag="working"[^>]*>(<span[^>]*><\/span>)Checking main<\/span>/);
  assert.doesNotMatch(html, /data-main-pause-action/);
});

test('handed back, or no request at all', () => {
  const stuck = bannerHtml({ ...PAUSED, step: 'stuck' });
  assert.match(stuck, /couldn’t fix it on its own\./);
  assert.match(stuck, /data-main-pause-action="look"[^>]*>Take a look<\/a>/);
  assert.doesNotMatch(stuck, /data-state-tag/);
  const none = bannerHtml({ ...PAUSED, step: 'none', requestHref: null });
  assert.match(none, /Homeroom bot is looking into it\./);
  assert.doesNotMatch(none, /data-main-pause-action|data-state-tag/);
});

test('an admin keeps Resume merges, as a quiet link at the end', () => {
  for (const step of ['building', 'vote', 'merged', 'stuck', 'none']) {
    const html = bannerHtml({ ...PAUSED, step, canResume: true });
    assert.match(html, /<button[^>]*class="[^"]*ui-link[^"]*"[^>]*>Resume merges<\/button>/, step);
    assert.match(html, /title="Merge again while main’s tests fail\./);
  }
});

test('the button resolves to the one resume path the per-card ledger uses', () => {
  // One implementation, one toast: the banner calls AppView.resumeMainMerges,
  // which is the same function the requirements ledger's button calls.
  assert.match(FRAME_SRC, /window\.AppView\?\.resumeMainMerges\?\.\(s\.slug, btnRef\.current\)/);
  assert.match(APP_VIEW_SRC, /async resumeMainMerges\(slug, btn\)/, 'the legacy side still owns the call');
  assert.match(APP_VIEW_SRC, /\/api\/apps\/\$\{encodeURIComponent\(slug\)\}\/main-check\/resume/);
});

test('a resume Homeroom has recorded but not applied yet is a 202, and the toast says it is resuming', () => {
  // The main-check machine decides in its own process. A resume it has not
  // applied within the wait is applied once it is: the route answers 202
  // without the pause read now (still the old one), and the client says it
  // is resuming, not done, and refreshes.
  const apps = read('src', 'routes', 'apps.js');
  const route = apps.slice(apps.indexOf("router.post('/api/apps/:slug/main-check/resume'"));
  assert.match(route, /if \(resumed === 'pending'\) return res\.status\(202\)\.json\(\{ ok: true, pending: true \}\);\n\s*const mainWatch = require/);
  assert.match(route, /res\.json\(\{ ok: true, mainCheck: \(await mainWatch\.mergePause\(pool, rows\[0\]\.id\)\) \}\);/);
  assert.match(APP_VIEW_SRC, /PlatformUI\.toast\(PlatformI18n\.t\(data\.pending \? 'changes:step\.resume\.pending' : 'changes:step\.resume\.done'\)\);\n\s*AppView\.refreshDevData\('main-check-resume'\);/);
  const { message } = require('./lib/platform-i18n');
  assert.match(message('changes:step.resume.pending'), /^Resuming merges\./);
});

test('the store is published from the promoted list on the server\'s admin rule', () => {
  // mount.ts exposes the setter; AppView publishes from `mainCheck` on the
  // same load, at the same moment.
  assert.match(MOUNT_SRC, /publishMainPause\(state\) \{\s*mainPauseStore\.set\(state\);/);
  // #6826: the paint after a load is `_paintDevBoardEarly` now — the one
  // function the load's end and its first phase both go through — and it
  // renders the notice.
  assert.match(APP_VIEW_SRC, /return;\n\s*\}\n\s*AppView\._paintDevBoardEarly\(\);/,
    'published on every promoted-list load');
  const paint = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf('_paintDevBoardEarly() {'));
  assert.match(paint.slice(0, paint.indexOf('\n  },')), /AppView\._renderMainPauseNotice\(\);/,
    'and that paint is where the notice is rendered');
  const fn = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf('_renderMainPauseNotice() {'));
  const body = fn.slice(0, fn.indexOf('\n  },'));
  assert.match(body, /publishMainPause\?\.\(\{/);
  assert.match(body, /const confirming = paused && !!mc\.confirming/);
  assert.match(body, /const fix = paused && !confirming && mc\.fix && typeof mc\.fix === 'object' \? mc\.fix : null/,
    'the fix block is read only for a confirmed pause');
  assert.match(body, /requestHref: requestNumber && slug \? `#app\/\$\{slug\}\/dev\/issues\/\$\{requestNumber\}` : null/,
    'the request\'s own page, the door every card to a request uses');
  assert.match(body, /`#app\/\$\{slug\}\/dev\/changes\/\$\{prNumber\}\/\$\{changeId\}`/, 'the fix change\'s page, where its vote is');
  assert.match(body, /voteOwed: !!\(fix && fix\.voteOwed\) && !AppView\.readOnly/);
  assert.match(body, /canResume: paused && !confirming && !AppView\.readOnly/, 'read-only never carries the verb');
  assert.match(body, /App\.user\.canAdminWrite/, 'the same rule the route enforces');
  assert.doesNotMatch(body, /failingTest/, 'the test is the request\'s title, not the banner\'s');
  // The block is stored off the promoted payload, not re-fetched.
  assert.match(APP_VIEW_SRC, /mainCheck: promotedData\.mainCheck && typeof promotedData\.mainCheck === 'object'/);
});
