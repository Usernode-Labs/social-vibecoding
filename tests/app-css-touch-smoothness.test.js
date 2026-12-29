'use strict';

// Shell stylesheet rules that cost a phone smoothness (public/css/app.css):
//
//   - Home's app tiles flashed the kit's :active scale + dim on every flick
//     that started on one; they take the #1928 hold-back.
//   - A Messages row kept its hover tint after a tap on a touch screen (WebKit
//     keeps :hover on the last element tapped).
//   - The dev chat pane smooth-scrolled every programmatic follow-to-bottom,
//     so each streamed write restarted an animation.
//   - Rules that look at the page with :has() and then style "any element",
//     "a span" or "a div" made the browser restyle the whole page at every
//     change to it: about 17 ms for one added element on a fast computer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const CSS = read('public/css/app.css');
const RULES = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

// Every top-level `@media <query> { ... }` block, brace-balanced.
function mediaBlocks(css, query) {
  const out = [];
  const re = new RegExp(`@media ${query.replace(/[()]/g, '\\$&')}\\s*\\{`, 'g');
  let m;
  while ((m = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < css.length && depth; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    out.push(css.slice(re.lastIndex, i - 1));
  }
  return out;
}

// Rules outside every @media block.
const TOP_LEVEL = RULES.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');

test('Home\'s app tiles hold their press back on touch, like the Workshop rows (#1928)', () => {
  const grid = read('frontend/src/features/home/app-grid.tsx');
  assert.match(grid, /className=\{`app-card app-card-draggable/, 'the tile is .app-card');
  assert.match(grid, /\n\s*role="button"\n/, 'and role="button", which the kit presses');
  const block = mediaBlocks(RULES, '(hover: none)').find((b) => /\.app-card\[role="button"\]:active/.test(b));
  assert.ok(block, 'a touch-only block names the tile\'s press');
  assert.match(block, /\.app-card\[role="button"\]:active \{\s*transition: transform 0s linear 120ms, filter 0s linear 120ms;\s*\}/,
    'the kit\'s scale and dim engage after 120ms, with no easing');
  assert.doesNotMatch(TOP_LEVEL, /\.app-card\[role="button"\]:active/, 'a mouse keeps the instant press');
});

test('a Messages row is the shared row, so no hover tint of its own can stick after a tap', () => {
  // The inbox drew its own row with a hover tint, kept to (hover: hover) so
  // WebKit did not leave it on the last row tapped. It is ListRow now, which
  // has no hover tint at all: its press is `active:` and the open
  // conversation is lit by its aria-current.
  assert.doesNotMatch(RULES, /\.messages-conversation-row[^{,]*\{/, 'app.css draws nothing of the row');
  const row = read('frontend/@/components/ui/grouped-list.tsx');
  assert.doesNotMatch(row, /hover:bg-/, 'the shared row tints on press, never on hover');
  assert.match(row, /'aria-\[current=page\]:bg-\[color:var\(--lit-tint\)\]'/, 'the open conversation is marked everywhere');
});

test('the dev chat pane does not smooth-scroll its own follow-to-bottom', () => {
  assert.doesNotMatch(RULES, /\.dc-messages-container\s*\{[^}]*scroll-behavior/,
    'every programmatic scrollTop write would restart a smooth scroll');
});

// ── What a :has() rule may end in ────────────────────────────────────────
//
// `body:has(X) … > span`: when anything on the page changes, the browser may
// have to ask X again, and then restyles every element such a rule could mean.
// It finds them by the NAME the rule ends in. The names of all :has() rules
// share one list, so a single rule that ends in `*`, or in a tag or a utility
// class half the page wears, makes every change restyle the page.
//
// So such a rule ends in an id, a class or an attribute of its own. To keep a
// rule exactly as strong as it was, write `:where(.its-name)` for `*` and
// `:where(.its-name):is(span)` for `span`: `:where()` adds no weight, and the
// name has to come first (`span:where(.its-name)` is looked up by `span`).

const parser = require('postcss-selector-parser');

// Every selector list in the sheet. By hand, not with a CSS parser: a browser
// forgives a stray closing brace, and so does this.
function selectorLists(css) {
  const out = [];
  let from = 0;
  let quote = '';
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === ';' || c === '}') from = i + 1;
    else if (c === '{') {
      const head = css.slice(from, i).trim();
      if (head && !head.startsWith('@')) out.push(head.replace(/\s+/g, ' '));
      from = i + 1;
    }
  }
  return out;
}

const MATCHES = new Set([':is', ':where']);
const subjectOf = (selector) => selector.nodes.slice(selector.nodes.findLastIndex((n) => n.type === 'combinator') + 1);
const looks = (nodes) => nodes.some((n) => n.type === 'pseudo'
  && (n.value === ':has' || (n.nodes || []).some((s) => looks(s.nodes))));
// Utility classes worn all over the page are no name.
const EVERYWHERE = new Set(['relative', 'absolute', 'flex', 'hidden', 'truncate', 'min-w-0', 'w-full', 'shrink-0']);
// The first name in the element's own part, as the browser reads it.
function named(nodes) {
  for (const n of nodes) {
    if (n.type === 'id' || n.type === 'attribute') return true;
    if (n.type === 'class') { if (!EVERYWHERE.has(n.value)) return true; continue; }
    if (n.type === 'pseudo' && MATCHES.has(n.value) && n.nodes.every((s) => named(subjectOf(s)))) return true;
    if (n.type === 'tag' && !nodes.some((o) => o.type === 'id' || (o.type === 'class' && !EVERYWHERE.has(o.value)))) return false;
  }
  return false;
}
// Tags so few elements wear that restyling them all costs nothing.
const RARE = new Set(['li', 'h3']);

function namelessAfterHas(css) {
  const found = [];
  for (const list of selectorLists(css)) {
    if (!list.includes(':has(')) continue;
    for (const selector of parser().astSync(list).nodes) {
      const subject = subjectOf(selector);
      const before = selector.nodes.slice(0, selector.nodes.length - subject.length);
      if (!looks(before) || named(subject)) continue;
      if (subject.some((n) => n.type === 'tag' && RARE.has(n.value))) continue;
      found.push(String(selector).trim());
    }
  }
  return found;
}

test('a rule that looks at the page with :has() names the element it styles', () => {
  assert.deepEqual(namelessAfterHas(RULES), [],
    'end these in a class of their own, `:where(.name)` or `:where(.name):is(tag)`: each makes every change restyle the whole page');
});

test('the :has() guard tells a name from none', () => {
  const bad = ['body:has(.x) .a > *', 'body:has(.x) .a > div', 'body:has(.x) .a > span:has(> b)', '.a:has(.x) + :has(.y)',
    '.a:has(.x) > :first-child', 'body:not(:has(.x)) .a > .relative', 'body:has(.x) .a > div:where(.b)'];
  assert.deepEqual(namelessAfterHas(bad.map((s) => `${s}{color:red}`).join('')), bad);
  const good = ['body:has(.x) .a > .b', '.a > div:has(.x)', 'body:has(.x) :where(.b):is(div)', 'body:has(.x) :is(#a, .b)',
    'body:has(.x) .a > li', 'body:has(.x) div.b', '.a > *', 'body:has(.x) [data-b]'];
  assert.deepEqual(namelessAfterHas(good.map((s) => `${s}{color:red}`).join('')), []);
});

test('the names those rules use are on the elements they mean', () => {
  const at = {
    'admin-console-bar-row': 'features/admin/index.tsx',
    'app-card-icon': 'features/home/app-grid.tsx',
    'app-card-words': 'features/home/app-grid.tsx',
    'app-icon-emoji': 'features/apps/app-card-view.tsx',
    'dev-title-edit': 'features/dev-board/card/dev-card.tsx',
    'dev-topic-back-words': 'features/dev-board/workshop/page-back.tsx',
    'dev-ws-foryou-head': 'features/dev-board/workshop/hub-cards.tsx',
    'dev-ws-side-glyph': 'features/dev-board/workshop/side-panel.tsx',
    'header-title-line': 'features/header/header-title.tsx',
    'header-wordmark': 'features/header/header-title.tsx',
    'messages-reply-count-words': 'features/messages/index.tsx',
    'settings-frame-cols': 'features/settings/index.tsx',
  };
  for (const [name, file] of Object.entries(at)) {
    assert.ok(RULES.includes(`.${name}`), `app.css uses .${name}`);
    assert.match(read(`frontend/src/${file}`), new RegExp(`\\b${name}\\b`), `${file} draws .${name}`);
  }
  const heads = ['change', 'request', 'governance'].map((k) => read(`frontend/src/features/dev-board/topic/${k}-head.tsx`));
  for (const head of heads) assert.match(head, /className="dev-thread-bar-line [^"]*">\s*<div className="messages-thread-kicker/);
  // Every "N replies" line, wherever it is drawn.
  for (const file of ['features/group-chat/transcript.tsx', 'features/messages/index.tsx']) {
    assert.doesNotMatch(read(`frontend/src/${file}`), /<div className="messages-reply-count[^>]*>\s*<span>/, file);
  }
  // The logotype in the bar, each time it is drawn.
  assert.doesNotMatch(read('frontend/src/features/header/header-title.tsx'), /<Wordmark className="h-5/);
});
