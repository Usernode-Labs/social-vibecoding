'use strict';

// 1 Dec 2026: a change can name a request this project no longer has (its
// row was removed or never carried over). Its page drew that request's chip
// as "#3138 Issue #3138", a link that only bounced to the Workshop. Now the
// chip says "#N not found" as plain text, and the request's own address says
// "This request no longer exists" instead of redirecting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const appView = read('public/js/app-view.js');
const head = read('frontend/src/features/dev-board/topic/topic-head.tsx');
const changes = JSON.parse(read('frontend/locales/en/changes.json'));

test('a linked request is asked about once, and only a 404 makes it gone', () => {
  const probe = appView.slice(appView.indexOf('  _probeLinkedRequest(n) {'), appView.indexOf('  _renderRequestGone(host, number) {'));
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

test('a request address with no request says so instead of bouncing', () => {
  const miss = appView.slice(appView.indexOf('const onMiss = () => {'), appView.indexOf('const settle = () => {'));
  assert.match(miss, /ref\.kind === 'issue' && live\(\) \? document\.getElementById\('dev-topic-thread'\)/);
  assert.ok(miss.indexOf('_renderRequestGone(slot, ref.id)') < miss.lastIndexOf("App.switchTab('dev')"));
  assert.ok(miss.indexOf('_abandonWorkshopResume') < miss.indexOf('_renderRequestGone'),
    'the Workshop returning to the card you left still goes quietly back');
});

test('the words are in the catalog, with descriptions', () => {
  for (const id of ['request.notFound', 'requestGone.title', 'requestGone.note', 'requestGone.back']) {
    assert.ok(changes[id] && changes[id].text && changes[id].description, id);
  }
  assert.equal(changes['requestGone.title'].text, 'This request no longer exists');
});
