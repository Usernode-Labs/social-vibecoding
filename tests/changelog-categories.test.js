'use strict';
// Which of the public changelog's four lists a change goes in
// (src/services/changelog-categories.js): the rules and their order.

const test = require('node:test');
const assert = require('node:assert/strict');

const { sortChange, LISTS } = require('../src/services/changelog-categories');

test('a mention of MCP or the connector comes before everything', () => {
  assert.equal(sortChange({ title: 'Add the MCP server tools' }), 'mcp');
  assert.equal(sortChange({ title: 'Fix a crash in the connector' }), 'mcp');
  assert.equal(sortChange({ title: 'A card', summary: 'Works with an MCP client now.' }), 'mcp');
});

test('a mention of the API comes next, and before a fix', () => {
  assert.equal(sortChange({ title: 'New API for votes' }), 'api');
  assert.equal(sortChange({ title: 'Fix the /api/workshop read' }), 'api');
  assert.equal(sortChange({ title: 'A card', summary: 'Reads the API once.' }), 'api');
});

test('a bug vote or a fix-worded title is a fix, and a bug vote beats plain wording', () => {
  assert.equal(sortChange({ title: 'Fix the crash on load' }), 'fixes');
  assert.equal(sortChange({ title: 'The bell no longer counts twice' }), 'fixes');
  assert.equal(sortChange({ title: 'A broken row' }), 'fixes');
  assert.equal(sortChange({ title: 'Something new', category: 'bug' }), 'fixes');
  // The category wins even where the title says nothing about a fix.
  assert.equal(sortChange({ title: 'Tidy the cards', category: 'BUG' }), 'fixes');
});

test('everything else is an improvement, and the four lists are the page\'s', () => {
  assert.equal(sortChange({ title: 'A faster board', category: 'feature' }), 'improvements');
  assert.equal(sortChange({ title: 'Better spacing' }), 'improvements');
  assert.equal(sortChange({}), 'improvements');
  assert.deepEqual(LISTS, ['fixes', 'improvements', 'api', 'mcp']);
});
