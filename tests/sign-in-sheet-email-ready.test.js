'use strict';

// The sign-in sheet's small fixes from snait's UX audit (#5678). The first,
// "Continue with email" saying whether its field held an address, left with
// that field: the first screen has nothing to type since Dec 2026, and its
// Continue with email or username goes to a step of its own.
//
//   * On the code step, the address the code went to never pushes the line
//     wider than the sheet. A long name part is shortened with an ellipsis,
//     the provider's part is never cut.
//
// Run with: node --test tests/sign-in-sheet-email-ready.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { message } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const SHEET = 'frontend/src/features/auth/sign-in-sheet.tsx';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the sent-to address shortens in its name part, and its provider is never cut', () => {
  const { SentAddress } = loadTsx(SHEET);
  const html = renderToHtml(createElement(SentAddress, { title: 'snaitmouloud+uxaudit1020@gmail.com' }, 'snaitmouloud+uxaudit1020@gmail.com'));
  assert.match(html, /^<strong[^>]*title="snaitmouloud\+uxaudit1020@gmail\.com"/, 'the whole address is still reachable');
  assert.match(html, /<span class="truncate">snaitmouloud\+uxaudit1020<\/span>/, 'the name part is the one that shortens');
  assert.match(html, /<span class="shrink-0">@gmail\.com<\/span>/, 'the provider is never cut');
  assert.doesNotMatch(html, /<span class="truncate">@gmail/, 'the ellipsis never eats the provider');
  // No @ at all: one truncating span, and still one line.
  const bare = renderToHtml(createElement(SentAddress, { title: 'nobody' }, 'nobody'));
  assert.match(bare, /<span class="truncate">nobody<\/span>/);

  const src = read(SHEET);
  assert.match(src, /<p data-sign-in-sheet-sent-to="" className="text-\[15px\] leading-snug text-zinc-500 dark:text-zinc-400">/);
  // The words are the message's, not the markup's, the address in SentAddress.
  assert.match(src, /<RichMessage id="auth:signInSheet\.code\.sentToAddress" values=\{\{ email \}\} components=\{\[\s+<SentAddress title=\{email\} \/>,\s+\]\} \/>/);
  assert.match(message('auth:signInSheet.code.sentToAddress'), /<0>\{\{email\}\}<\/0>/);
  assert.doesNotMatch(src, /EMAIL_BUTTON_READY|EMAIL_BUTTON_EMPTY|setHasAddress/, 'the first screen has no field to be empty');
});
