// THE THREAD'S OWN PROJECT (11 Dec 2026; stage 1 of one thread host).
//
// A request's, a change's or a decision's page belongs to one project. It
// read AppView's one loaded project wherever it needed it (AppView.appData,
// App.currentApp, AppView.readOnly), which is why All workshop threads
// frames a whole second platform document for an item instead of drawing
// it beside its own list. Its opening and drawing now ask one seam,
// AppView._topicApp() (and, in React, ./thread-app.ts threadApp()), so a
// later stage can open a thread for a project AppView has not loaded by
// answering there. This file keeps them there: the methods and files listed
// below must not read the globals again, and the seam answers what the
// reads did.
//
// Run with: node --test tests/thread-project.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const APP_VIEW = read('public/js/app-view.js');

// What the page reads to know its project, wherever it reads it.
const GLOBALS = /\bAppView\s*\??\.\s*appData\b|\bApp\s*\??\.\s*currentApp\b|\bAppView\s*\??\.\s*readOnly\b/;

// The page's opening and drawing (stage 1), and its own data and live
// updates (stage 2). The work-state pushes (_applyWorkStatePush,
// _applyChangeWorkState) read AppView's project for the board's rows beside
// the thread's own, and tests/thread-project-live.test.js holds them.
// The full page's own (`_renderTopicSubView`, `_canonicalizeChangeAddress`,
// `_openChangeWhenOnline`, `_openGovRosterPath`) went with it in stage 6.
const THREAD_METHODS = [
  '_clearTopicHeadBody',
  '_applyVoteContext', '_fetchProposalById', '_fetchGovProposalById', '_fetchIssueByNumber',
  '_probeLinkedRequest', '_renderTopicHead', '_requestOwnRead', '_requestView', '_changeThreadView',
  '_readTopicRow', '_mountTopicThread', 'openTopicInPanel', '_loadGovRequest',
  '_loadGovVoteRoster',
  // Stage 2: the thread's own data and live updates.
  'refreshShownTopic', 'refreshOpenChangeForRelease', '_refreshOpenRequestRow', '_findTopicItem',
  '_putCachedRow', '_recordTopicProject', '_topicViewFor',
  // Stage 4a: a request's GitHub comments, read back under the thread's
  // project (the column beside All workshop threads draws it natively).
  '_requestThreadRows',
];

/** A method of the AppView object literal, from its line to the next one's, comments dropped. */
function method(name) {
  const lines = APP_VIEW.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^  (?:async )?${name}\\(.*\\) \\{\\s*$`).test(l));
  assert.ok(start >= 0, `app-view.js defines ${name}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  (?:async )?[_a-zA-Z0-9]+\(.*\) \{\s*$/.test(lines[i]) || /^  [_a-zA-Z0-9]+: /.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .map((l) => l.replace(/\s\/\/.*$/, ''))
    .join('\n');
}

test('the thread page\'s methods ask AppView._topicApp() for its project, never the globals', () => {
  for (const name of THREAD_METHODS) {
    const body = method(name);
    const hit = body.split('\n').find((l) => GLOBALS.test(l));
    assert.equal(hit, undefined, `${name} reads the loaded project directly: ${hit && hit.trim()}`);
  }
});

// The React side of the same page: its heads, cards and status, and the
// vote card its thread draws.
const THREAD_FILES = [
  'frontend/src/features/dev-board/topic/topic-head.tsx',
  'frontend/src/features/dev-board/topic/thread-changes.tsx',
  'frontend/src/features/dev-board/topic/thread-card.tsx',
  'frontend/src/features/dev-board/topic/request-head.tsx',
  'frontend/src/features/dev-board/topic/status-parts.tsx',
  'frontend/src/features/dev-board/topic/change-head.tsx',
  'frontend/src/features/dev-board/topic/status-card.tsx',
  'frontend/src/features/dev-board/topic/work-with-bot.tsx',
  'frontend/src/features/dev-board/topic/thread-items.tsx',
  'frontend/src/features/dev-board/topic/governance-head.tsx',
  'frontend/src/features/dev-board/topic/failed-checks.ts',
  'frontend/src/features/group-chat/vote-card.tsx',
];
const REACT_GLOBALS = /\bappData\b|\bcurrentApp\b|AppView\??\.readOnly|\bav\??\.readOnly|\bw\??\.AppView\??\.readOnly/;

test('the thread page\'s React files ask threadApp() for its project, never AppView\'s globals', () => {
  for (const file of THREAD_FILES) {
    const src = read(file).split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(l))
      .map((l) => l.replace(/\s\/\/.*$/, ''));
    const hit = src.find((l) => REACT_GLOBALS.test(l));
    assert.equal(hit, undefined, `${file} reads the loaded project directly: ${hit && hit.trim()}`);
  }
  const seam = read('frontend/src/features/dev-board/topic/thread-app.ts');
  assert.match(seam, /_topicApp/, 'threadApp() asks AppView._topicApp()');
});

function seam(appData, currentApp, readOnly) {
  const src = method('_topicApp');
  const sandbox = { App: { currentApp }, AppView: { appData, readOnly } };
  vm.createContext(sandbox);
  vm.runInContext(`AppView._topicApp = function ${src.trim().replace(/^_topicApp/, '').replace(/,$/, '')};`, sandbox);
  // Out of the sandbox's realm, so deepEqual compares values, not prototypes.
  return JSON.parse(JSON.stringify(sandbox.AppView._topicApp()));
}

test('AppView._topicApp() answers what the reads it replaced answered', () => {
  const garden = { slug: 'garden', name: 'Garden', icon_emoji: '🌱' };
  assert.deepEqual(seam(garden, 'garden', false), { slug: 'garden', loadedSlug: 'garden', loaded: true, name: 'Garden', readOnly: false, data: garden });
  // The route's project while its record is not here yet: `appData.slug || App.currentApp`.
  assert.deepEqual(seam(null, 'garden', false), { slug: 'garden', loadedSlug: null, loaded: false, name: null, readOnly: false, data: null });
  // The #2879 case: the record still describes the previous project.
  const games = { slug: 'games', name: 'Games' };
  const stale = seam(games, 'garden', true);
  assert.equal(stale.slug, 'games', '`appData.slug || App.currentApp`, as before');
  assert.equal(stale.loadedSlug, 'games');
  assert.equal(stale.readOnly, true, 'live, not a copy taken when the page opened');
  assert.deepEqual(seam(null, null, undefined), { slug: null, loadedSlug: null, loaded: false, name: null, readOnly: false, data: null });
});
