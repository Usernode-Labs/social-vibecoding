// test:changed: when frontend/src/ public/js/ public/css/app.css (it walks every module's width queries, and app.css's)
//
// THE SHELL'S LAYOUT WIDTHS, IN ONE PLACE (frontend/src/lib/layout.ts).
//
// Every window width at which the shell lays itself out differently used to be
// written out wherever it was asked, and the phone's was written two ways:
// `(max-width: 767px)` in some places and `(max-width: 767.98px)` in others,
// so a window at a fractional width between them (a zoomed page, a pane of the
// iPhone Duo) was a phone to one part and not to the next. This holds:
//
//   - the module's queries are its widths, each range ending 0.02px below the
//     next one starts;
//   - no module under frontend/src writes a width query of its own;
//   - the classic scripts' copies (read from `window.PlatformLayout`, with the
//     value written beside the read for a page without the bundle) are the
//     module's values;
//   - app.css ends its ranges the same way.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const layout = loadTsx('frontend/src/lib/layout.ts');

test('each query is its width, and a range ends just below the next one starts', () => {
  const { WIDTH, fromWidth, belowWidth } = layout;
  assert.equal(belowWidth(768), '(max-width: 767.98px)');
  assert.equal(belowWidth(640), '(max-width: 639.98px)');
  assert.equal(belowWidth(1024), '(max-width: 1023.98px)');
  assert.equal(layout.PHONE_QUERY, belowWidth(WIDTH.desktop));
  assert.equal(layout.DESKTOP_QUERY, fromWidth(WIDTH.desktop));
  assert.equal(layout.PHONE_TOUCH_QUERY, `${belowWidth(WIDTH.desktop)} and (pointer: coarse)`);
  assert.equal(layout.NARROW_QUERY, belowWidth(WIDTH.narrow));
  assert.equal(layout.FROM_NARROW_QUERY, fromWidth(WIDTH.narrow));
  assert.equal(layout.WORKSHOP_WIDE_QUERY, fromWidth(WIDTH.workshopWide));
  assert.equal(layout.LARGE_QUERY, fromWidth(WIDTH.large));
  assert.equal(layout.RAIL_MEDIUM_QUERY, `${fromWidth(WIDTH.desktop)} and ${belowWidth(WIDTH.large)}`);
  assert.equal(layout.WORKSHOP_SIDE_QUERY, fromWidth(WIDTH.workshopSide));
  assert.equal(layout.WIDE_QUERY, fromWidth(WIDTH.wide));
});

test('the classic scripts read the module as window.PlatformLayout', () => {
  const published = layout.PlatformLayout;
  for (const key of ['PHONE_QUERY', 'DESKTOP_QUERY', 'FROM_NARROW_QUERY', 'LARGE_QUERY', 'WORKSHOP_SIDE_QUERY']) {
    assert.equal(published[key], layout[key], `${key} is published`);
  }
  assert.match(read('frontend/src/main.tsx'), /import '\.\/lib\/layout';/, 'the entry imports it, so it is published before anything asks');
});

// A width query written out in a module of the bundle, outside lib/layout.ts.
// Comments are stripped first; the two legacy-style modules a test runs as a
// classic script read PlatformLayout and keep a copy, checked below.
const WIDTH_QUERY = /\((?:max|min)-width:\s*[\d.]+px\)/g;
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(rel);
  }
  return out;
}

// `layout && layout.X) || '(…)'`: a classic script's read, and its copy.
const COPY = /\(layout && layout\.([A-Z_]+)\) \|\| '([^']+)'/g;

test('no module under frontend/src writes a width query of its own', () => {
  const offenders = [];
  for (const file of walk('frontend/src')) {
    if (file.endsWith(path.join('lib', 'layout.ts'))) continue;
    const code = stripComments(read(file)).replace(COPY, '');
    const found = code.match(WIDTH_QUERY);
    if (found) offenders.push(`${file}: ${found.join(', ')}`);
  }
  assert.deepEqual(offenders, [], 'read the width from frontend/src/lib/layout.ts');
});

test('each classic script\'s copy of a width is the module\'s', () => {
  const files = [
    'public/js/app.js',
    'public/js/app-view.js',
    'public/js/native-chrome.js',
    'public/js/platform-ui.js',
    'frontend/src/features/settings/settings.js',
    'frontend/src/lib/overlay-scrim.js',
  ];
  let copies = 0;
  for (const file of files) {
    const src = read(file);
    for (const [, key, value] of src.matchAll(COPY)) {
      assert.ok(key in layout.PlatformLayout, `${file} reads ${key}, which PlatformLayout publishes`);
      assert.equal(value, layout.PlatformLayout[key], `${file}'s copy of ${key}`);
      copies += 1;
    }
  }
  assert.ok(copies >= 7, `every classic read keeps its copy (${copies})`);
  // And nothing in public/js writes a width query of its own beside them.
  for (const file of walk('public/js')) {
    const code = stripComments(read(file)).replace(COPY, '');
    assert.equal((code.match(WIDTH_QUERY) || []).length, 0, `${file} writes a width query of its own`);
  }
});

test('app.css ends its ranges the same way', () => {
  const css = read('public/css/app.css');
  for (const old of ['767px', '639px', '1023px']) {
    assert.doesNotMatch(css, new RegExp(`max-width: ?${old.replace('.', '\\.')}\\)`), `max-width: ${old} leaves a gap below the next range`);
  }
});

test('the panes\' floors are the module\'s', () => {
  assert.equal(layout.FLOOR.replyPane, 320);
  assert.equal(layout.FLOOR.replyChat, 360);
  assert.match(read('frontend/src/features/messages/index.tsx'), /const REPLY_MIN_WIDTH = FLOOR\.replyPane;\nconst REPLY_CHAT_MIN_WIDTH = FLOOR\.replyChat;/);
  assert.match(read('frontend/src/features/dev-board/workshop/side-room.ts'), /WORKSHOP_SIDE_COMPACT_MIN = FLOOR\.workshopSideCompact;/);
});
