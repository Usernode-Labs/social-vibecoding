'use strict';

// #7788: a post made inside an app is reported through
// usernode.reportContent(). The app names the post; Homeroom draws the form,
// reads the project off the frame, and tells the app only that it opened.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v));

function bridge({ framed = true } = {}) {
  const live = read('public/usernode-bridge.js');
  const block = live.slice(live.indexOf('/* __USERNODE_REPORT_BEGIN__ */'), live.indexOf('/* __USERNODE_REPORT_END__ */'));
  assert.ok(block.length > 200);
  const posted = [];
  let listener;
  const parent = { postMessage: (message) => posted.push(message) };
  const window = { usernode: {}, addEventListener: (name, fn) => { listener = fn; } };
  window.parent = framed ? parent : window;
  const timers = [];
  // #7883: outside Homeroom the call also tells the bridge's notice what was
  // asked for ("This needs Homeroom"); the bridge's outer scope defines it.
  const noted = [];
  vm.runInNewContext(block, { window, Promise, Error, String, Date, Math, clearTimeout() {},
    setTimeout: (fn) => timers.push(fn), _noteNeedsHomeroom: (what) => { noted.push(what); } });
  return { report: window.usernode.reportContent, posted, parent, timers, noted,
    answer: (data, source = parent) => listener({ source, data }) };
}

test('both served copies of the bridge carry the call', () => {
  assert.equal(read('public/usernode-bridge/v1/bridge.js'), read('public/usernode-bridge.js'));
});

test('the app learns that the form opened, and nothing more', async () => {
  const b = bridge();
  const pending = b.report({ id: 42, text: 'x'.repeat(5000), author: 'fake-author' });
  const [sent] = b.posted;
  assert.equal(sent.__usernode_report, 'open');
  assert.equal(sent.postId, '42');
  assert.equal(sent.text.length, 4000);
  assert.equal(sent.author, 'fake-author');
  // Only the platform's window can answer.
  b.answer({ __usernode_report: 'response', id: sent.id, error: 'no' }, {});
  b.answer({ __usernode_report: 'response', id: sent.id, value: { reported: true, reporter: 'somebody' } });
  assert.deepEqual(plain(await pending), { opened: true });
});

test('every refusal carries a code', async () => {
  await assert.rejects(bridge().report({ text: 'no id' }), { code: 'invalid_content' });
  await assert.rejects(bridge().report(), { code: 'invalid_content' });
  await assert.rejects(bridge().report({ id: 'x'.repeat(201) }), { code: 'invalid_content' });
  const outside = bridge({ framed: false });
  await assert.rejects(outside.report({ id: 1 }), { code: 'unavailable_here' });
  assert.deepEqual(outside.noted, ['report'], 'and the person is told it needs Homeroom');
  const inside = bridge();
  await assert.rejects(inside.report({ text: 'no id' }), { code: 'invalid_content' });
  assert.deepEqual(inside.noted, [], 'a bad call, or one inside Homeroom, raises no notice');
  const b = bridge();
  const refused = b.report({ id: 1 });
  b.answer({ __usernode_report: 'response', id: b.posted[0].id, error: 'Busy', code: 'busy' });
  await assert.rejects(refused, { code: 'busy', message: 'Busy' });
  const silent = bridge();
  const unanswered = silent.report({ id: 1 });
  silent.timers[0]();
  await assert.rejects(unanswered, { code: 'unavailable_here' });
});

function shell({ frame = 'app-iframe', user = { id: 7 }, open = false } = {}) {
  const view = read('public/js/app-view.js');
  const at = view.indexOf('  handleReportBridgeMessage(e) {');
  const body = view.slice(at, view.indexOf('\n  },\n', at) + 4);
  const posted = [], opened = [];
  const AppView = {
    ownedFrameFor: () => frame,
    _bridgeRequest: () => ({ slug: 'frame-app', post: (m) => posted.push(m) }),
  };
  const context = { AppView, App: { user }, PlatformI18n: { t: (id) => id },
    document: { getElementById: () => ({}) },
    window: { UsernodeReact: { dialogs: { report: { isOpen: () => open, open: (t) => opened.push(t) } } } } };
  const handler = vm.runInNewContext(`({${body}})`, context).handleReportBridgeMessage;
  return { send: (data) => handler({ data: { __usernode_report: 'open', id: 'r1', ...data } }), posted, opened };
}

test('the form names the project of the frame that asked, whatever the message says', () => {
  const s = shell();
  s.send({ postId: ' p1 ', text: `${'word '.repeat(60)}`, author: 'fake-author', slug: 'another-app', app: 'another-app' });
  assert.equal(s.opened.length, 1);
  const [target] = plain(s.opened);
  assert.equal(target.targetType, 'app_post');
  assert.equal(target.target.app, 'frame-app');
  assert.equal(target.target.postId, 'p1');
  assert.equal(target.target.author, 'fake-author');
  assert.ok(target.label.length <= 200 && target.label.endsWith('…'));
  assert.deepEqual(plain(s.posted), [{ __usernode_report: 'response', id: 'r1', error: null, code: null }]);
});

test('no form in a preview, signed out, without an id, or over another form', () => {
  for (const [options, data, code] of [
    [{ frame: 'staging-iframe' }, { postId: 'p1' }, 'unavailable_here'],
    [{ user: null }, { postId: 'p1' }, 'sign_in_required'],
    [{}, { postId: '' }, 'invalid_content'],
    [{}, { postId: { a: 1 } }, 'invalid_content'],
    [{ open: true }, { postId: 'p1' }, 'busy'],
  ]) {
    const s = shell(options);
    s.send(data);
    assert.equal(s.opened.length, 0, code);
    assert.equal(s.posted[0].code, code);
  }
  const stranger = shell({ frame: null });
  stranger.send({ postId: 'p1' });
  assert.deepEqual([stranger.opened, stranger.posted], [[], []]);
});

test('apps are told to use it', () => {
  const doc = read('src/prompts/app-conventions.md');
  assert.match(doc, /usernode\.reportContent\(\{ id: post\.id, text: post\.text, author: post\.username \}\)/);
  assert.doesNotMatch(doc, /no\s+way to take a report/);
});
