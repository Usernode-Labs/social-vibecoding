'use strict';

// #7421: a change's "Checks failing · N" tag opens the change's checks.
//
// The board row does not grow a list of test names and reasons: the tag is a
// button that opens the checks dialog the ⋯ menu's View checks already
// opens (AppView.openSessionChecks), so the board stays a board and the
// failures are one press away.
//
// This file renders the Workshop row and steps the tag's press against a
// stub AppView, and reads app-view.js for the two places the classic script
// supplies the change's id and leaves the press to the button.
//
// Run with: node --test tests/failed-checks-tag.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, createElement, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const ROW = 'frontend/src/features/dev-board/workshop/work-row.tsx';
const VIEW = 'public/js/app-view.js';

const spy = () => {
  const f = (...args) => { f.mock.calls.push(args); };
  f.mock = { calls: [] };
  return f;
};

const CARD = {
  key: 'session:40', cls: '', attrs: { 'data-proposal-row': '40' }, icon: null,
  title: { text: 'Terjemahkan seluruh UI ke Bahasa Indonesia', title: 'Terjemahkan seluruh UI ke Bahasa Indonesia' },
  meta: [], pill: null, linked: [], badges: [], chatCount: null, actions: [],
  rail: { chevron: false }, extra: [], dense: false, uncapped: true,
};

const BRIEF = {
  kind: 'change', noun: 'change', n: 9172, by: 'tabascorudi4_72815', mine: true, requested: false,
  category: '', replies: 0, linked: [], closed: [], stage: 'vote', at: 0,
  tags: [{ label: 'Checks failing · 24', tone: 'bad', checks: { sessionId: 40 } }],
  vote: null, ago: '2d ago',
};

test('the Checks failing tag is a button that opens the checks dialog', () => {
  const { WorkRow } = loadTsx(ROW);
  const html = renderToHtml(createElement(WorkRow, {
    row: { t: 'card', key: 'session:40', card: CARD, brief: BRIEF },
    slug: 'colmek-555311',
    variant: 'board',
  }));
  assert.match(html, /<button[^>]*data-checks-open=""/, 'the tag is a button');
  assert.match(html, /data-state-tag="plain"/, 'the tag keeps its one look');
  assert.match(html, /Checks failing · 24/);
  assert.match(html, new RegExp(`aria-label="Checks failing · 24, ${message('changes:session.menu.viewChecks')}"`));
  assert.doesNotMatch(html, /aria-expanded=/, 'it opens a dialog; it does not expand in place');
  assert.match(html, /class="ms-1 inline-block h-3 w-3 align-middle rtl:-scale-x-100"/,
    'an arrow says it opens something');
});

test('pressing the tag opens the change\'s checks and nothing else', () => {
  const { openFailedChecks } = loadTsx(ROW);
  const window = { AppView: { openSessionChecks: spy(), openTopic: spy() } };
  global.window = window;
  let stopped = false;
  openFailedChecks({ stopPropagation: () => { stopped = true; } }, 40);
  assert.ok(stopped, 'the press does not also open the row');
  assert.deepEqual(window.AppView.openSessionChecks.mock.calls[0], [40]);
  assert.equal(window.AppView.openTopic.mock.calls.length, 0, 'it does not leave the board');
  delete global.window;
});

test('app-view.js gives the failing tag its change id and leaves the press to the button', () => {
  const src = fs.readFileSync(path.join(ROOT, VIEW), 'utf8');
  const start = src.indexOf('  statusTagSpecs(item, opts) {');
  const spec = src.slice(start, src.indexOf('\n  },\n', start));
  assert.match(spec, /r\.key === 'checks_failing' && r\.count && p\.id != null/);
  assert.match(spec, /checks: \{ sessionId: Number\(p\.id\) \}/);
  assert.match(src, /const withChecks = s\.checks \? \{ \.\.\.tag, checks: s\.checks \} : tag;/);
  // The tag is a button, so the delegated row handler skips it; no extra
  // guard for a list drawn in place is needed.
  assert.match(src, /if \(e\.target\.closest\('a, button, input, form'\)\) return;/);
  assert.match(src, /openSessionChecks\s*\(sessionId\)\s*\{/);
});
