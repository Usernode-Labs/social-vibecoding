// The board is gone; All items is the list.
//
// Run with: node --test tests/dev-board-fold.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const APP_VIEW_SRC = read('public/js/app-view.js');
const WORKSHOP = read('frontend/src/features/dev-board/workshop/workshop.tsx');
const DAPP = JSON.parse(read('dapp.json'));

test('All items is the list only, with no board component or card face left', () => {
  assert.match(WORKSHOP, /<BoardList\b/);
  assert.ok(!/DevKanban|StageStrip|data-board-view-option|dev-ws-viewbar/.test(WORKSHOP));
  assert.ok(!/dev-kanban-board|_repaintKanbanBoard|mountKanban\(/.test(APP_VIEW_SRC));
  assert.ok(!fs.existsSync(path.join(root, 'frontend/src/features/dev-board/card/dev-kanban.tsx')));
  assert.ok(!fs.existsSync(path.join(root, 'frontend/src/features/dev-board/list/prefs.ts')));
});

test('the retired board route and retired board links resolve onto the list', () => {
  const rows = DAPP.tests.find((t) => /#app\/<slug>\/board resolves onto the list/.test(t.name || ''));
  assert.ok(rows, 'the board route check pins the list');
  assert.equal(rows.path, '/?demo=1#app/usernode-2d5619/board');
  assert.match(rows.expectSelector, /#dev-board-list/);
  const old = DAPP.tests.find((t) => /[?&]group=category/.test(t.path || ''));
  assert.ok(old && /\[data-ws-stage\] > #dev-board-list/.test(old.expectSelector));
});

test('no declared check asks for a board column, stage strip, switch or folded card', () => {
  assert.deepEqual(DAPP.tests.filter((t) => /[?&]cards=open(&|#|$)/.test(t.path || '')).map((t) => t.name), []);
  assert.deepEqual(DAPP.tests.filter((t) => /dev-ws-rowwrap|dev-ws-sheet(?![-\w])|dev-feed-comments|dev-feed-entry/.test(t.expectSelector || '')).map((t) => t.name), []);
  assert.deepEqual(DAPP.tests.filter((t) => / #dev-kanban(?![A-Za-z-])|#dev-kanban-(tabs|col|board)|dev-ws-viewbar|data-ws-ear/.test(`${t.expectSelector || ''} ${t.expectText || ''}`))
    .map((t) => t.name), [], 'no selector reads a board-only part');
  assert.deepEqual(DAPP.tests.filter((t) => /(?<!:not\():has\(\[data-board-view|data-board-view=/.test(t.expectSelector || ''))
    .map((t) => t.name), [], 'no selector expects a Board/List switch');
  const board = /#app\/usernode-2d5619\/board|view=kanban|col=(issues|inprogress|inreview|done)/;
  const card = /gc-vote-item|dev-card-(head|meta|badges|status|facts|title)|gc-card-actions|gc-merging-badge|gc-checks-running-badge|dev-status-pill/;
  assert.deepEqual(DAPP.tests.filter((t) => board.test(t.path || '') && !/\/(governance|issues|proposals)\//.test(t.path || '')
    && card.test(t.expectSelector || '')).map((t) => t.name), [], 'no board check reaches for a card face the board no longer draws');
});

test('the manifest count is pinned and every selector fits', () => {
  assert.equal(DAPP.tests.length, 626);
  assert.deepEqual(DAPP.tests.filter((t) => (t.expectSelector || '').length > 512).map((t) => t.name), []);
});
