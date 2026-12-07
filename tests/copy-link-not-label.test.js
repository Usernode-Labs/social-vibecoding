'use strict';

// Request #7324: "Copy link" pasted the button's own words, not the invite
// address. The fallback copy (a hidden field and execCommand('copy')) copies
// whatever the page has selected, and the field's select() does not always
// take: iOS ignores it on a readonly field, so a press that left "Copy link"
// selected put "Copy link" on the clipboard. The fallbacks now answer the
// copy event with the text itself, and only count a selection that IS the
// text when no event fires. The invite pane copies through the same chain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// A page whose selection sits on a button's label and whose field ignores
// select(), as iOS does. execCommand('copy') fires the copy event, then puts
// the selection on the clipboard unless a listener supplied the data.
function fakePage({ fireEvent = true, selectTakes = false } = {}) {
  const listeners = [];
  const clip = { value: null };
  const body = { appendChild() {}, removeChild() {} };
  const button = { focused: 0, focus() { this.focused += 1; } };
  const document = {
    body,
    activeElement: button,
    selection: 'Copy link',
    createElement() {
      const el = {
        value: '', style: {}, attrs: {}, parentNode: body,
        selectionStart: 0, selectionEnd: 0,
        setAttribute(k, v) { this.attrs[k] = v; },
        focus() {},
        select() { if (selectTakes) { this.selectionStart = 0; this.selectionEnd = this.value.length; document.selection = this.value; } },
        setSelectionRange(a, b) { if (selectTakes) { this.selectionStart = a; this.selectionEnd = b; } },
        remove() {},
      };
      return el;
    },
    addEventListener(type, fn) { if (type === 'copy') listeners.push(fn); },
    removeEventListener(type, fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    execCommand(cmd) {
      if (cmd !== 'copy') return false;
      let supplied = null;
      if (fireEvent) {
        const event = { clipboardData: { setData(_t, v) { supplied = v; } }, preventDefault() {} };
        for (const fn of [...listeners]) fn(event);
      }
      clip.value = supplied ?? document.selection;
      return true;
    },
  };
  return { document, clip, button, listeners };
}

function withDocument(document, fn) {
  const saved = globalThis.document;
  globalThis.document = document;
  try { return fn(); } finally {
    if (saved === undefined) delete globalThis.document; else globalThis.document = saved;
  }
}

const URL_ = 'https://my.onhomeroom.com/invite/abc123?via=copied';

test('legacyCopy puts the link on the clipboard, not the selected button label', () => {
  const { legacyCopy } = loadTsx('frontend/src/features/message-actions/clipboard.ts');
  const page = fakePage();
  const ok = withDocument(page.document, () => legacyCopy(URL_));
  assert.equal(ok, true);
  assert.equal(page.clip.value, URL_);
  assert.equal(page.listeners.length, 0, 'the copy listener is removed');
  assert.equal(page.button.focused, 1, 'focus goes back to the button');
});

test('legacyCopy reports failure rather than copying the wrong text', () => {
  const { legacyCopy } = loadTsx('frontend/src/features/message-actions/clipboard.ts');
  const page = fakePage({ fireEvent: false, selectTakes: false });
  const ok = withDocument(page.document, () => legacyCopy(URL_));
  assert.equal(ok, false, 'a copy of some other selection is not a copy');
  const good = fakePage({ fireEvent: false, selectTakes: true });
  assert.equal(withDocument(good.document, () => legacyCopy(URL_)), true);
  assert.equal(good.clip.value, URL_);
});

test('PlatformUI.copyText falls back to the link itself, not the selection', async () => {
  const src = read('public/js/platform-ui.js');
  const start = src.indexOf('    async copyText(text) {');
  assert.ok(start > 0);
  // Lift the method out as a standalone function and run it on the fake page.
  const body = src.slice(start + '    async '.length, src.indexOf('\n    },', start) + 6);
  for (const [fireEvent, selectTakes, want, clip] of [[true, false, true, URL_], [false, false, false, 'Copy link'], [false, true, true, URL_]]) {
    const page = fakePage({ fireEvent, selectTakes });
    const ctx = vm.createContext({ document: page.document, navigator: {} });
    const copyText = vm.runInContext(`(async function ${body.replace(/,\s*$/, '')})`, ctx);
    assert.equal(await copyText(URL_), want);
    assert.equal(page.clip.value, clip);
    assert.equal(page.listeners.length, 0);
  }
});

test('the invite pane copies through the fallback chain and selects the link when nothing copied', () => {
  const src = read('frontend/src/features/app-context/invite-pane.tsx');
  assert.match(src, /import \{ copyText, withVia \} from '\.\.\/first-session\/copy-invite';/);
  assert.match(src, /const outcome = await copyText\(withVia\(url, 'copied'\)\);/);
  assert.doesNotMatch(src, /navigator\.clipboard\.writeText/);
  assert.match(src, /getElementById\('app-invite-url'\) as HTMLInputElement \| null\)\?\.select\(\);/);
});
