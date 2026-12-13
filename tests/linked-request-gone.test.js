'use strict';

// 1 Dec 2026: a change can name a request this project no longer has (its
// row was removed or never carried over). Its page drew that request's chip
// as "#3138 Issue #3138", a link that only bounced to the Workshop. Now the
// chip says "#N not found" as plain text. The request's own full page said
// "This request no longer exists" too, until that page went in stage 6 of one
// thread host (13 Dec 2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const appView = read('public/js/app-view.js');
const head = read('frontend/src/features/dev-board/topic/topic-head.tsx');
const changes = JSON.parse(read('frontend/locales/en/changes.json'));

test('a linked request is asked about once, and only a 404 makes it gone', () => {
  const probe = appView.slice(appView.indexOf('  _probeLinkedRequest(n) {'), appView.indexOf('  _titleEditBlocksRepaint('));
  assert.ok(probe.length > 0 && probe.length < 2000, 'the probe is found');
  assert.match(probe, /\/github-issues\/\$\{k\.num\}/);
  assert.match(probe, /res\.status === 404\) \{\s*AppView\._requestGone\.set\(k\.key, true\)/);
  assert.match(probe, /else \{\s*AppView\._requestGone\.delete\(k\.key\)/, 'any other failure is asked again later');
  assert.doesNotMatch(probe, /_topicIssue/, 'the probe never takes over the topic on screen');
});

test('the change page marks a gone request as missing, with no address', () => {
  assert.match(appView, /if \(!issue && !gone\) AppView\._probeLinkedRequest\(n\);/);
  assert.match(appView, /if \(gone\) return \{ n, title: PlatformI18n\.t\('changes:request\.notFound'\), href: '', missing: true \};/);
});

test('a missing chip is plain text, not a link', () => {
  const chip = head.slice(head.indexOf('const chip = (issue: IssueLink) =>'), head.indexOf('const [first, ...rest] = issues;'));
  const missing = chip.slice(0, chip.indexOf(') : ('));
  assert.match(missing, /<span[\s\S]*data-issue-missing=""/);
  assert.doesNotMatch(missing, /<a\b|href=|onClick/);
});

test('the full page\'s "no longer exists" is gone with it (stage 6)', () => {
  assert.doesNotMatch(appView, /_renderRequestGone/);
  for (const id of ['requestGone.title', 'requestGone.note', 'requestGone.back']) assert.equal(changes[id], undefined, id);
});

test('the words are in the catalog, with descriptions', () => {
  for (const id of ['request.notFound']) {
    assert.ok(changes[id] && changes[id].text && changes[id].description, id);
  }
});
