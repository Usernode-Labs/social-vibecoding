// #3571 — the Messages composer stays above an iPhone keyboard.
//
// The screen reserved the keyboard inset on its column but never handed the
// transcript to the native kit, so on iOS Safari the page pan made while the
// field focuses stayed in place and the message box ended up above the part
// of the page being shown. The general chat, the topic thread and the dev chat
// already hand their scroller to `unNative.attachKeyboardAvoidance` through
// `PlatformUI.attachScreenFx`; Messages now does the same through
// `useKeyboardAvoidance`.
//
// This file executes the helper and pins the two call sites. The kit's own
// behaviour on a phone is not something Node can show; the call site is the
// part that was missing.
//
// Run with: node --test tests/messages-keyboard-avoidance.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx } = require('./lib/render-tsx');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const MODULE = 'frontend/src/lib/use-keyboard-avoidance.ts';
const SCREEN = 'frontend/src/features/messages/index.tsx';

test('attachKeyboardAvoidance hands the element to the kit and tears it down', () => {
  const { attachKeyboardAvoidance } = loadTsx(MODULE);
  const el = {};
  const calls = [];
  const kit = {
    attachKeyboardAvoidance(target, options) {
      calls.push({ target, options });
      return { detach: () => calls.push({ detached: true }) };
    },
  };
  const teardown = attachKeyboardAvoidance(el, kit);
  assert.equal(calls.length, 1, 'the kit is called once');
  assert.equal(calls[0].target, el, 'the kit receives the element');
  assert.equal(typeof teardown, 'function');
  teardown();
  assert.deepEqual(calls[1], { detached: true }, 'teardown calls detach');
});

test('a missing kit, a missing element and a throwing detach are harmless', () => {
  const { attachKeyboardAvoidance } = loadTsx(MODULE);
  const calls = [];
  const kit = {
    attachKeyboardAvoidance() {
      calls.push('attach');
      return { detach: () => { throw new Error('gone'); } };
    },
  };
  assert.doesNotThrow(() => attachKeyboardAvoidance(null, kit)());
  assert.doesNotThrow(() => attachKeyboardAvoidance({}, {})());
  assert.doesNotThrow(() => attachKeyboardAvoidance({}, { attachKeyboardAvoidance: () => null })());
  assert.doesNotThrow(() => attachKeyboardAvoidance({}, kit)());
  assert.doesNotThrow(() => {
    const teardown = attachKeyboardAvoidance({}, kit);
    teardown();
    teardown();
  });
});

test('both Messages scrollers attach through the hook, without un-kb-avoid in JSX', () => {
  const src = read(SCREEN);
  assert.match(src, /import \{ useKeyboardAvoidance \} from '\.\.\/\.\.\/lib\/use-keyboard-avoidance';/);

  // ConversationThread: the scroller ref is composed, not attached by hand.
  const thread = src.slice(src.indexOf('function ConversationThread'));
  assert.match(thread, /const scroller = useRef<HTMLDivElement>\(null\);[^]*?const setScroller = useKeyboardAvoidance\(scroller\);/);
  assert.match(thread, /<div ref=\{setScroller\} className="messages-thread-scroll platform-safe-scroll" aria-live="polite">/);

  // ReplyThreadPanel: the same, for the reply pane.
  const reply = src.slice(src.indexOf('function ReplyThreadPanel'));
  assert.match(reply, /const scroller = useRef<HTMLDivElement>\(null\);[^]*?const setScroller = useKeyboardAvoidance\(scroller\);/);
  assert.match(reply, /<div ref=\{setScroller\} className="messages-thread-scroll messages-reply-scroll platform-safe-scroll" aria-live="polite">/);

  // The kit adds `un-kb-avoid` at runtime; writing it here would reserve the
  // keyboard inset twice. Only the class strings' JSX attribute matters.
  for (const cls of src.match(/className="[^"]*messages-(?:thread|reply)-scroll[^"]*"/g) || []) {
    assert.doesNotMatch(cls, /un-kb-avoid/);
  }
  assert.equal((src.match(/messages-thread-scroll/g) || []).length > 0, true);
});
