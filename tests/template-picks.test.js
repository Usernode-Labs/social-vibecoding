'use strict';

// WHAT WAS PICKED IN A TEMPLATE'S DEMO. A template's original runs as a
// demo: a visitor picks its tools and its look and tries it. The demo says
// what was picked through the bridge,
//
//   usernode.template.setPicks({ tools: ['polls', 'rides'], look: 'porch' })
//
// which posts `{ __usernode_template: true, type: 'picks', picks }` to the
// shell. The shell hears it only from the app frame or the signed-out
// viewer, checks its shape, and keeps it in localStorage under
// `hr:template-picks:<slug>` for the make screen: "Your picks come with you".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadTsx } = require('./lib/render-tsx');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v));
const PICKS = 'frontend/src/features/templates/picks.js';

function memory() {
  const kept = new Map();
  return {
    kept,
    getItem: (k) => (kept.has(k) ? kept.get(k) : null),
    setItem: (k, v) => { kept.set(k, String(v)); },
    removeItem: (k) => { kept.delete(k); },
  };
}

function bridge({ framed = true } = {}) {
  const live = read('public/usernode-bridge/v1/bridge.js');
  const block = live.slice(live.indexOf('/* __USERNODE_TEMPLATE_BEGIN__ */'), live.indexOf('/* __USERNODE_TEMPLATE_END__ */'));
  assert.ok(block.length > 200);
  const posted = [];
  const window = { usernode: {} };
  window.parent = framed ? { postMessage: (message, target) => posted.push({ message, target }) } : window;
  vm.runInNewContext(block, { window, Array });
  return { usernode: window.usernode, posted };
}

test('the bridge: usernode.template.setPicks posts the picks to the shell, and expects no reply', () => {
  const b = bridge();
  assert.equal(typeof b.usernode.template.setPicks, 'function');
  const result = b.usernode.template.setPicks({ tools: ['polls', 'rides'], look: 'porch' });
  assert.equal(result, undefined, 'nothing to wait for');
  assert.deepEqual(plain(b.posted), [{ message: { __usernode_template: true, type: 'picks', picks: { tools: ['polls', 'rides'], look: 'porch' } }, target: '*' }]);
  // Called again when the picks change: each call says them all, the last one wins.
  b.usernode.template.setPicks({ tools: [], look: 'noticeboard' });
  assert.equal(b.posted.length, 2);
  // Nothing that is not a plain object of picks is sent.
  for (const bad of [null, undefined, 'porch', 3, ['polls']]) b.usernode.template.setPicks(bad);
  assert.equal(b.posted.length, 2);
  // Outside a Homeroom frame it does nothing.
  const alone = bridge({ framed: false });
  alone.usernode.template.setPicks({ look: 'porch' });
  assert.deepEqual(alone.posted, []);
});

test('an app can ask whether the call is there, as the contract writes it', () => {
  const { usernode } = bridge();
  assert.ok(usernode && usernode.template && usernode.template.setPicks);
  // The block adds to `usernode.template`, and takes nothing else from it.
  const live = read('public/usernode-bridge/v1/bridge.js');
  assert.match(live, /window\.usernode\.template = window\.usernode\.template \|\| \{\};/);
});

test('both served copies of the bridge carry the call', () => {
  assert.equal(read('public/usernode-bridge.js'), read('public/usernode-bridge/v1/bridge.js'));
});

test('the shape that is kept: at most four groups, each one id or at most twelve, ids of at most 32 characters', () => {
  const { cleanPicks, MAX_GROUPS, MAX_CHOICES, MAX_ID } = loadTsx(PICKS);
  assert.deepEqual([MAX_GROUPS, MAX_CHOICES, MAX_ID], [4, 12, 32]);
  const good = { tools: ['polls', 'rides'], look: 'porch' };
  assert.deepEqual(cleanPicks(good), good);
  assert.notEqual(cleanPicks(good), good, 'a fresh object');
  assert.notEqual(cleanPicks(good).tools, good.tools);
  assert.deepEqual(cleanPicks({}), {});
  assert.deepEqual(cleanPicks({ tools: [] }), { tools: [] }, 'every tool switched off is a pick too');
  const id = 'x'.repeat(32);
  assert.deepEqual(cleanPicks({ [id]: id, b: Array(12).fill(id), c: '', d: [] }), { [id]: id, b: Array(12).fill(id), c: '', d: [] });
  for (const [why, bad] of [
    ['not an object', 'porch'], ['null', null], ['a list', ['polls']], ['a number', 4],
    ['five groups', { a: 'x', b: 'x', c: 'x', d: 'x', e: 'x' }],
    ['a long group id', { ['g'.repeat(33)]: 'x' }],
    ['a long choice', { look: 'x'.repeat(33) }],
    ['a long choice in a list', { tools: ['ok', 'x'.repeat(33)] }],
    ['thirteen choices', { tools: Array(13).fill('x') }],
    ['a number for a choice', { look: 3 }],
    ['a number in a list', { tools: ['polls', 3] }],
    ['a nested object', { look: { id: 'porch' } }],
    ['a nested list', { tools: [['polls']] }],
    ['true', { look: true }],
    ['null for a choice', { look: null }],
    ['an instance of something', new Date()],
  ]) {
    assert.equal(cleanPicks(bad), null, why);
  }
  // One bad group and nothing is kept: half a set of picks is not what was picked.
  assert.equal(cleanPicks({ look: 'porch', tools: 7 }), null);
});

test('kept under hr:template-picks:<slug>, and read back through the same check', () => {
  const { savePicks, readPicks, picksKey, PICKS_PREFIX, keepPicksMessage } = loadTsx(PICKS);
  assert.equal(PICKS_PREFIX, 'hr:template-picks:');
  assert.equal(picksKey('organizer'), 'hr:template-picks:organizer');
  const store = memory();
  assert.equal(savePicks('organizer', { tools: ['polls'], look: 'porch' }, store), true);
  assert.deepEqual([...store.kept], [['hr:template-picks:organizer', '{"tools":["polls"],"look":"porch"}']]);
  assert.deepEqual(readPicks('organizer', store), { tools: ['polls'], look: 'porch' });
  assert.equal(readPicks('another', store), null);
  // The wrong shape is not kept at all, and what was there stays.
  assert.equal(savePicks('organizer', { look: 7 }, store), false);
  assert.deepEqual(readPicks('organizer', store), { tools: ['polls'], look: 'porch' });
  // No app, no storage, a full or private store: false, never a throw.
  assert.equal(savePicks('', { look: 'porch' }, store), false);
  assert.equal(savePicks(null, { look: 'porch' }, store), false);
  assert.equal(savePicks('organizer', { look: 'porch' }, null), false);
  assert.equal(savePicks('organizer', { look: 'porch' }, { setItem() { throw new Error('full'); } }), false);
  // Whatever else wrote the key, only the shape comes back out.
  store.setItem('hr:template-picks:organizer', '{"look":{"x":1}}');
  assert.equal(readPicks('organizer', store), null);
  store.setItem('hr:template-picks:organizer', 'not json');
  assert.equal(readPicks('organizer', store), null);

  // The message: only the template's own, of type picks, under the slug the shell names.
  const fresh = memory();
  assert.equal(keepPicksMessage({ __usernode_template: true, type: 'picks', picks: { look: 'porch' } }, 'organizer', fresh), true);
  assert.deepEqual(readPicks('organizer', fresh), { look: 'porch' });
  for (const data of [
    null, 'picks', { type: 'picks', picks: { look: 'x' } }, { __usernode_template: 'true', type: 'picks', picks: { look: 'x' } },
    { __usernode_template: true, type: 'other', picks: { look: 'x' } }, { __usernode_template: true, type: 'picks' },
    { __usernode_template: true, type: 'picks', picks: ['x'] },
  ]) {
    assert.equal(keepPicksMessage(data, 'second', fresh), false);
  }
  assert.equal(readPicks('second', fresh), null);
  // A slug in the message is not read: the shell says which app it is.
  keepPicksMessage({ __usernode_template: true, type: 'picks', slug: 'somebody-else', picks: { look: 'porch' } }, 'organizer', fresh);
  assert.equal(fresh.kept.has('hr:template-picks:somebody-else'), false);
});

function shell({ frame = 'app-iframe', slug = 'organizer', bridgeOk = true } = {}) {
  const view = read('public/js/app-view.js');
  const at = view.indexOf('  handleTemplateBridgeMessage(e) {');
  assert.ok(at > 0);
  const body = view.slice(at, view.indexOf('\n  },\n', at) + 4);
  const frames = view.match(/TEMPLATE_PICKS_FRAMES: (\[[^\]]*\]),/);
  assert.ok(frames);
  const kept = [], asked = [];
  const AppView = {
    ownedFrameFor: () => frame,
    _bridgeRequest: (e, frameId) => { asked.push(frameId); return bridgeOk ? { slug, post() { throw new Error('no reply is sent'); } } : null; },
  };
  const window = { UsernodeReact: { templates: { keepPicksMessage: (data, s) => { kept.push([s, data.picks]); return true; } } } };
  vm.runInNewContext(`AppView.TEMPLATE_PICKS_FRAMES = ${frames[1]}; Object.assign(AppView, {${body}});`, { AppView, window });
  return { AppView, kept, asked, window };
}

test('the shell keeps picks only from the app frame or the signed-out viewer, under the app that frame shows', () => {
  const message = { __usernode_template: true, type: 'picks', picks: { look: 'porch' }, slug: 'somebody-else' };
  for (const frame of ['app-iframe', 'app-viewer-frame']) {
    const s = shell({ frame });
    s.AppView.handleTemplateBridgeMessage({ source: {}, data: message });
    assert.deepEqual(plain(s.kept), [['organizer', { look: 'porch' }]], frame);
    assert.deepEqual(s.asked, [frame], 'bound to the frame and the origin it was pointed at');
  }
  // A staging preview, a frame the shell does not own, a frame navigated elsewhere, an app it cannot name.
  for (const over of [{ frame: 'staging-iframe' }, { frame: null }, { bridgeOk: false }, { slug: null }]) {
    const s = shell(over);
    s.AppView.handleTemplateBridgeMessage({ source: {}, data: message });
    assert.deepEqual(s.kept, [], JSON.stringify(over));
  }
  // Any other message is not this handler's, and costs no frame lookup.
  const s = shell();
  for (const data of [null, 'x', { __usernode_ready: 'drawn' }, { __usernode_template: true, type: 'other' }, { __usernode_template: 1, type: 'picks', picks: {} }]) {
    s.AppView.handleTemplateBridgeMessage({ source: {}, data });
  }
  assert.deepEqual(s.kept, []);
  assert.deepEqual(s.asked, []);
  // Before the React side has published its seam, a message is dropped quietly.
  s.window.UsernodeReact = undefined;
  assert.doesNotThrow(() => s.AppView.handleTemplateBridgeMessage({ source: {}, data: message }));
});

test('the handler is on the shell\'s message listener, and the React side publishes what it calls', () => {
  const view = read('public/js/app-view.js');
  assert.match(view, /try \{ AppView\.handleTemplateBridgeMessage\(e\); \} catch \{\}/);
  assert.match(view, /TEMPLATE_PICKS_FRAMES: \['app-iframe', 'app-viewer-frame'\],/);
  assert.match(view, /window\.UsernodeReact\?\.templates\?\.keepPicksMessage\?\.\(data, bridge\.slug\);/);
  const mount = read('frontend/src/features/templates/mount.ts');
  assert.match(mount, /w\.UsernodeReact\.templates = \{ keepPicksMessage, savePicks, readPicks, noteOpenRecord \};/);
  assert.match(read('frontend/src/main.tsx'), /import '\.\/features\/templates\/mount';/);
});
