'use strict';

// All items is one list now: the board by stage, its columns, stage strip,
// switch and column drag went (issue #7798). This file pins that the
// Workshop draws the list alone, with no board control left.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadAppView, plain } = require('./lib/app-view-vm');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('All items is the list alone: no Board/List switch, stage strip or kanban columns', () => {
  const ws = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  for (const gone of ['data-ws-viewbar', 'data-board-view', 'BoardList', 'DevKanban', 'StageStrip', 'syncStrip', 'boardList.view']) {
    if (gone === 'BoardList') {
      assert.ok(ws.includes('<BoardList'), 'the list is drawn');
      continue;
    }
    assert.ok(!ws.includes(gone), `workshop.tsx has no ${gone}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'frontend/src/features/dev-board/card/dev-kanban.tsx')) === false,
    'the board component is deleted');
  assert.ok(fs.existsSync(path.join(ROOT, 'frontend/src/features/dev-board/list/prefs.ts')) === false,
    'the board/list preference is deleted');
  const html = read('frontend/src/features/dev-board/list/board-list.tsx');
  assert.match(html, /id="dev-board-list" className="board-list" data-board-list="all" data-board-list-look="cards"/,
    'the list keeps its markup');
  assert.match(html, /<TaskCards/, 'and draws the task cards');
});

test('the board route addresses resolve to the All items list', () => {
  const AppView = loadAppView();
  assert.equal(AppView._canonicalPlace('workshop'), 'all');
  AppView._overrideWorkshopTab('all');
  assert.equal(AppView._workshopTabParam(), 'all');
  assert.equal(AppView._boardViewForVisit, undefined);
  const view = AppView._kanbanFilterView();
  assert.equal(view.listView, true);
  assert.equal(view.count, 0);
  assert.deepEqual(plain(view.chips), []);
  assert.equal(AppView._kanbanFiltersActive(), false);
});
