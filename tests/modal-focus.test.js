'use strict';

// Part of #6510 (keyboard): the overlays that are neither a Sheet nor a
// dialog take focus when they open, keep Tab inside and give focus back
// when they close (frontend/src/lib/modal-focus.ts).
//
// Effects do not run in this suite, so the Tab rule is a pure function and
// is run here; the callers are pinned by source.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('Tab wraps at the overlay\'s two ends and is left alone in between', () => {
  const { wrapTabStop } = loadTsx('frontend/src/lib/modal-focus.ts');
  const stops = ['close', 'phone', 'desktop'];
  const inside = { inside: true, lost: false };
  assert.equal(wrapTabStop(stops, 'desktop', inside, false), 'close', 'Tab on the last stop goes to the first');
  assert.equal(wrapTabStop(stops, 'close', inside, true), 'desktop', 'Shift+Tab on the first stop goes to the last');
  assert.equal(wrapTabStop(stops, 'phone', inside, false), null, 'the browser moves focus between stops');
  assert.equal(wrapTabStop(stops, 'phone', inside, true), null);
});

test('Tab comes in from nowhere, and leaves focus that is elsewhere on purpose', () => {
  const { wrapTabStop } = loadTsx('frontend/src/lib/modal-focus.ts');
  const stops = ['close', 'phone'];
  assert.equal(wrapTabStop(stops, null, { inside: false, lost: true }, false), 'close', 'a press on the scrim dropped focus on the body');
  assert.equal(wrapTabStop(stops, null, { inside: false, lost: true }, true), 'phone');
  assert.equal(wrapTabStop(stops, 'viewer', { inside: false, lost: false }, false), null, 'a full-size picture above the overlay keeps its own Tab');
  assert.equal(wrapTabStop(stops, 'panel', { inside: true, lost: false }, false), 'close', 'focus on the overlay itself goes to its first stop');
  assert.equal(wrapTabStop([], null, { inside: false, lost: true }, false), null, 'nothing to focus, nothing claimed');
});

test('the hook remembers focus, moves it in without scrolling, and gives it back', () => {
  const src = read('frontend/src/lib/modal-focus.ts');
  assert.match(src, /import \{ focusablesIn \} from '\.\/sheet';/, 'the Sheet\'s own list of tab stops');
  assert.match(src, /const before = document\.activeElement instanceof HTMLElement \? document\.activeElement : null;/);
  assert.match(src, /if \(start && !el\.contains\(document\.activeElement\)\) start\.focus\(\{ preventScroll: true \}\);/);
  assert.match(src, /if \(focusLost\(active\) \|\| el\.contains\(active\)\) before\.focus\(\{ preventScroll: true \}\);/, 'never taken from something that took focus since');
  assert.match(src, /e\.key !== 'Tab' \|\| e\.defaultPrevented/, 'a key something else handled is left alone');
});

test('a change\'s Details, the email viewer and Make this project use it', () => {
  const details = read('frontend/src/features/dev-board/topic/topic-head.tsx');
  assert.match(details, /const card = useRef<HTMLDivElement>\(null\);\n(?:\s*\/\/.*\n)*\s*useModalFocus\(open, card\);/);
  const viewer = read('frontend/src/features/messages/bot-cards/gallery.tsx');
  assert.match(viewer, /useModalFocus\(true, box\);/);
  assert.match(viewer, /<div ref=\{box\} className="w-full max-w-\[720px\]/);
  const make = read('frontend/src/features/messages/bot-make.tsx');
  assert.match(make, /useModalFocus\(true, panel\);/);
  assert.match(make, /<div\n\s+ref=\{panel\}\n\s+role="dialog"\n\s+aria-modal="true"/);
});

test('Make it public: Escape and Not now give focus back to the button', () => {
  const src = read('frontend/src/features/dev-board/workshop/community-card.tsx');
  assert.match(src, /const back = focusInOrLost\(popRef\.current\);\n\s+setOpen\(false\);\n\s+if \(back\) btnRef\.current\?\.focus\(\{ preventScroll: true \}\);/);
  assert.match(src, /data-ws-audience-answer="later"\n\s+onClick=\{\(\) => \{ setOpen\(false\); btnRef\.current\?\.focus\(\{ preventScroll: true \}\); \}\}/);
});

test('the connector address shows keyboard focus', () => {
  const src = read('frontend/src/features/settings/connector-url.tsx');
  assert.match(src, /outline-none focus-visible:shadow-\[inset_0_0_0_2px_var\(--accent\)\]"/, 'the search fields\' own inset line');
});
