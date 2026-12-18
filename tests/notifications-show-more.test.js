// Frontend tests for how the notification drawer reaches OLDER notifications.
//
// History, and why this file has now changed sides twice (#279, #1385):
//
//   1. The drawer had a global bottom-of-list control — first a passive
//      "Scroll for older…" hint, then a "Show older notifications" button,
//      then a reveal-all-collapsed-groups handler. All three confused people,
//      and #279 removed the global control entirely.
//   2. Older notifications were then reached ONLY by expanding an app group
//      and clicking that group's own "Show more →", which revealed
//      already-loaded leaves and fell through to loadMore() for older pages.
//   3. #1385 flattened the list. There are no groups to expand, so step 2's
//      control had nowhere to live — and it was the only caller of loadMore()
//      in the codebase, so removing it without a replacement would have
//      stranded server pagination on page one.
//
// So a foot-of-list pager is back. That is not step 1 repeating itself: what
// #279 actually killed was a SCROLL-DRIVEN reveal of rows that were loaded but
// deliberately hidden, on a collapsed layout where "older" was ambiguous
// (hidden inside a fold? or not yet fetched?). This one is an explicit button,
// it hides nothing, and on a flat list "older" has exactly one meaning. The
// assertions below still pin every piece of the scroll machinery as gone.
//
//   4. Request 7164 (the phone audit of 25 Nov 2026): on a phone the pager's
//      own request is also made when the person reaches the end of the list,
//      as a native list does. That is not step 1 either. It reveals nothing
//      that was loaded and hidden: it presses the button below for you, once
//      for each length of the list, and the button stays. The Unread tab's
//      "See older notifications" is a reveal and stays a press.
//
// We extract the REAL functions/methods from the shipped source (so the
// tests can't drift from what runs) and exercise them against stubs.
//
// Run with: node --test tests/notifications-show-more.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(
  // #1079 chunk B: same module, now inside the React bundle.
  path.join(__dirname, '..', 'frontend', 'src', 'features', 'notifications', 'notifications.js'),
  'utf8'
);
// #1191 slice 6 moved the drawer's markup out of the controller; the
// Streamlined Concept then made the list its own SCREEN, so the "what does
// the list render" assertions read notifications-sheet.tsx now.
const LIST_SRC = fs.readFileSync(
  path.join(
    __dirname, '..', 'frontend', 'src', 'features', 'notifications', 'notifications-sheet.tsx'
  ),
  'utf8'
);
const MIGRATE_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'db', 'migrate.js'),
  'utf8'
);
const { message } = require('./lib/platform-i18n');

// The "X is gone" assertions below are about CODE, not prose: several comments
// in these files deliberately NAME the thing they replaced, and that history is
// the most useful part of them. So strip comments before asserting absence —
// the same distinction AGENTS.md draws for the AdminUI registry, where prose in
// comments is explicitly fine and only code mentions are policed.
//
// Only whole-line `//` comments are stripped, so a `https://` inside a string
// survives; block comments include JSX's `{/* … */}`, which collapses to `{}`.
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const CODE = codeOnly(SRC);
const LIST_CODE = codeOnly(LIST_SRC);

/** The screen's row-rendering half (tabs bar to end), comments stripped. */
function listBlock() {
  const m = LIST_CODE.match(/id="notifications-screen-tabs"[\s\S]*$/);
  assert.ok(m, 'the screen body found');
  return m[0];
}

// Pull a 2-space-indented object method's body out of the source so we can
// rebuild it as a standalone callable closing over injected stubs.
function methodBody(name) {
  const re = new RegExp(name + '\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n  \\},');
  const m = SRC.match(re);
  assert.ok(m, name + '() definition found in notifications.js');
  return m[1];
}

// ── the SCROLL-driven machinery stays gone ──────────────────────────────

test('no scroll-driven reveal machinery remains in source', () => {
  // #279's actual target. #1385's button is an explicit click, so none of
  // this comes back with it.
  assert.doesNotMatch(CODE, /renderLoadMore/, 'renderLoadMore() removed');
  assert.doesNotMatch(CODE, /data-loadmore/, 'old footer button hook removed');
  assert.doesNotMatch(CODE, /id="notifications-loadmore"/, 'old footer markup removed');
  assert.doesNotMatch(CODE, /Show older notifications/, 'old global button label removed');
  assert.doesNotMatch(CODE, /Scroll for older/, 'no passive scroll hint remains');
  assert.doesNotMatch(SRC, /\bshowOlder\s*\([^)]*\)\s*\{/, 'showOlder() removed');
  assert.doesNotMatch(CODE, /_hasHiddenOlder/, '_hasHiddenOlder() removed');
  assert.doesNotMatch(CODE, /_revealLoadedHidden/, '_revealLoadedHidden() removed');
  assert.doesNotMatch(CODE, /_wireScroll/, '_wireScroll() removed');
  assert.doesNotMatch(CODE, /_renderLoadingState/, '_renderLoadingState() removed');
  assert.doesNotMatch(SRC, /addEventListener\('scroll'/, 'no scroll listener bound');
  assert.doesNotMatch(CODE, /LOAD_MORE_THRESHOLD/, 'unused scroll constant removed');
});

// ── the list is FLAT (#1385) ────────────────────────────────────────────

test('every trace of the grouped layout is gone from both files', () => {
  for (const [name, src] of [['notifications.js', CODE], ['notifications-list.tsx', LIST_CODE]]) {
    assert.doesNotMatch(src, /_groupByApp/, `${name}: the grouping transform is gone`);
    assert.doesNotMatch(src, /groupView/, `${name}: the group descriptor is gone`);
    assert.doesNotMatch(src, /_toggleGroup/, `${name}: expand/collapse is gone`);
    assert.doesNotMatch(src, /_markGroupRead/, `${name}: per-group mark-read is gone`);
    assert.doesNotMatch(src, /_showMoreGroup/, `${name}: the per-group pager is gone`);
    assert.doesNotMatch(src, /data-group-(toggle|markread|showmore)/, `${name}: group hooks gone`);
    assert.doesNotMatch(src, /GROUP_LEAF_CAP/, `${name}: the per-group reveal cap is gone`);
  }
  // The persisted expansion set goes with it — including the storage key, so a
  // returning viewer's old localStorage entry is simply never read again.
  assert.doesNotMatch(CODE, /notif_expanded_groups_v1/, 'the expansion storage key is gone');
  assert.doesNotMatch(CODE, /_loadExpanded|_saveExpanded|_pruneExpanded|_foldAllGroups/,
    'the expansion lifecycle is gone');
});

test('_renderList publishes one row descriptor per notification, in feed order', () => {
  const body = methodBody('_renderList');
  // Straight `map(rowView)` over the filtered feed: no partition, no re-sort,
  // no entry wrapper. That IS the flat list.
  assert.match(body, /list:\s*Notifications\._bellItems\(\)\.map\(rowView\)/,
    'maps the feed straight to row descriptors');
  assert.doesNotMatch(body, /\{\s*type:\s*'(row|group)'/, 'no tagged entry wrapper survives');
  assert.doesNotMatch(body, /\.sort\(/, 'and does not reorder the feed');
});

test('the renderer maps rows directly, with no between-apps divider', () => {
  // Through renderEntry, one <ScreenRow> per entry. (#2815 had it draw a
  // Messages-tab session as <SessionRow> too; #5289 took that tab out.)
  assert.match(listBlock(), /\.map\(renderEntry\)/, 'renders one child per row');
  // #3538: the row also takes `touch` and `removes` now, which decide how it
  // is cleared (a swipe or a ×, and whether a full swipe takes it away), so
  // the element spans lines; it is still one <ScreenRow> per entry.
  assert.match(LIST_CODE, /const renderEntry = \(entry: Entry\): ReactNode => \(\s*<ScreenRow\s+key=\{entry\.key\}\s+view=\{entry\.view\}\s/);
  assert.doesNotMatch(LIST_CODE, /<SessionRow/, 'no session rows in the bell since #5289');
  assert.doesNotMatch(LIST_CODE, /DIVIDER/,
    'the heavier between-apps divider is gone — rows carry their own border');
});

// ── the foot pager reaches loadMore() (#1385) ───────────────────────────

// Rebuild loadOlder() as a standalone callable over injected stubs.
function buildLoadOlder() {
  return new Function('Notifications', methodBody('loadOlder'));
}

test('loadOlder fetches the next page when the server has one', () => {
  const calls = [];
  const stub = { hasMore: true, loading: false, loadMore: () => calls.push('loadMore') };
  buildLoadOlder()(stub);
  assert.deepEqual(calls, ['loadMore'], 'pulls the next page');
});

test('loadOlder does nothing once the cursor is exhausted', () => {
  const calls = [];
  const stub = { hasMore: false, loading: false, loadMore: () => calls.push('loadMore') };
  buildLoadOlder()(stub);
  assert.deepEqual(calls, [], 'no fetch with nothing left to fetch');
});

test('loadOlder does not stack requests while a page is in flight', () => {
  const calls = [];
  const stub = { hasMore: true, loading: true, loadMore: () => calls.push('loadMore') };
  buildLoadOlder()(stub);
  assert.deepEqual(calls, [], 'a double-tap cannot queue a second page');
});

test('the pager renders after the rows and is wired to loadOlder', () => {
  const block = listBlock();
  // The end of the list, exactly as the drawer's pager was. The drawer-era
  // older-TOGGLE (a reveal of read rows already in hand) has no successor:
  // the screen's All tab always shows read rows, so the only "older" left is
  // the server cursor this pager pulls.
  // #7884: `list()` is the feed's controller, or one project's list while
  // the sheet is showing one; each walks its own cursor.
  assert.match(block, /list\(\)\?\.loadOlder\(\)/, 'wired to the list on screen');
  assert.match(LIST_SRC, /const list = \(\): any => \(filtered \? controller\(\)\?\._project : controller\(\)\);/,
    'which is the controller unless one project is showing');
  assert.match(block, /disabled=\{snap\.loadingMore\}/, 'refuses clicks mid-flight');
  assert.match(block, /snap\.screenCanLoadMore/, 'offered only when a page exists');
  assert.doesNotMatch(LIST_CODE, /notifications-older-toggle/,
    'the drawer-era reveal toggle stays gone');
});

// ── Request 7164: on a phone the end of the list loads the next page ────

test('reaching the end of the list makes the pager\'s own request, on a phone, once for each length', () => {
  const m = LIST_CODE.match(/function LoadAtEnd\([\s\S]*?\n\}\n/);
  assert.ok(m, 'the end-of-list mark found');
  const mark = m[0];
  assert.match(mark, /new IntersectionObserver\(/);
  assert.match(mark, /typeof IntersectionObserver !== 'function'\) return undefined/, 'without it the button is the way');
  assert.match(mark, /window\.matchMedia\(PHONE_QUERY\)\.matches\) return undefined/, 'a phone only');
  assert.match(mark, /if \(!active \|\|/, 'never while the sheet is closed');
  assert.match(mark, /root: node\.closest\('\[data-notif-scroller\]'\)/, "measured against the sheet's own scroller");
  assert.match(mark, /tried\.current === rows\) return;\s*\n\s*tried\.current = rows;\s*\n\s*reach\.current\(\);/,
    'one length of list is tried once: a failed or empty page is not asked for again on its own');
  assert.match(mark, /return \(\) => watcher\.disconnect\(\);/);
  assert.match(mark, /\}, \[active, rows\]\);/, 'watched afresh when a page lands, so a list still short of the screen goes on');
  assert.match(mark, /aria-hidden="true"/);
  assert.match(LIST_CODE, /overflow-y-auto overscroll-contain platform-safe-scroll" data-notif-scroller=""/);

  const block = listBlock();
  const marks = [...block.matchAll(/<LoadAtEnd\b[\s\S]*?\/>\s*<button\s+id="([a-z-]+)"/g)];
  assert.deepEqual(marks.map((hit) => hit[1]),
    ['notifications-load-older', 'notifications-load-older', 'notifications-load-more-threads'],
    'beside each pager that fetches, and its button stays');
  assert.equal((block.match(/<LoadAtEnd active=\{!!open\} rows=\{shown\.length\} onReach=\{\(\) => list\(\)\?\.loadOlder\(\)\} \/>/g) || []).length, 2,
    'the same loadOlder the button calls, counted by the rows this filter draws');
  // A reveal is a choice, not a page: Unread shows its older, mostly read
  // rows only when asked (#4700), and its unread pager fills itself (#5527).
  const collapsed = block.match(/\(tab === 'unread' && !olderShown \? \([\s\S]*?id="notifications-see-older"[\s\S]*?<\/button>/);
  assert.ok(collapsed);
  assert.doesNotMatch(collapsed[0], /LoadAtEnd/, 'See older notifications stays a press');
});

// ── #4700: the Unread footer reveals older rows IN PLACE ────────────────
//
// The footer used to jump a filtered tab to All. Unread reveals the older
// rows under the unread ones and collapses again, which is what the four
// tests below pin. (The Messages filter kept the jump until #5289 took the
// filter out.)

test('the Unread footer reveals older notifications on the tab instead of jumping to All', () => {
  const block = listBlock();
  // The collapsed Unread footer, found by its guard. #5527 put a
  // load-unread button above it, so the span reaches past that to the
  // see-older button this test pins.
  const m = block.match(/\(tab === 'unread' && !olderShown \? \([\s\S]*?id="notifications-see-older"[\s\S]*?<\/button>/);
  assert.ok(m, 'the collapsed Unread footer branch found');
  assert.match(m[0], /id="notifications-see-older"/, 'same id the footer always used');
  assert.match(m[0], /setOlderShown\(true\);\s*\n\s*list\(\)\?\.loadOlder\(\)/,
    'expands in place and walks the existing loadOlder cursor');
  assert.doesNotMatch(m[0], /setTab\('all'\)/, 'stays on Unread — no jump to All');
  // No footer jumps to All any more: the Messages filter's did, and #5289
  // took that filter out. The one way left is the All tab itself, which is
  // a trigger of the shared tab strip now (@/components/ui/tabs.tsx): it
  // reports its value to the strip's one onValueChange, so no setTab('all')
  // is spelled in the list at all.
  assert.equal((block.match(/setTab\('all'\)/g) || []).length, 0,
    'nothing in the list spells setTab(\'all\')');
  assert.match(block, /<TabsTrigger id="notifications-tab-all" value="all">/, 'the All tab is the way to All');
});

test('Hide older notifications collapses the expanded Unread list', () => {
  const block = listBlock();
  assert.match(block, /id="notifications-hide-older"/, 'the collapse button exists');
  assert.match(block, /onClick=\{\(\) => setOlderShown\(false\)\}/, 'wired to collapse');
  // The list drawn on Unread expands to `all` only through this one
  // expression, and only while the reveal is showing.
  assert.match(LIST_CODE, /const shown = tab === 'unread' && olderShown \? all : rows/);
  assert.match(LIST_CODE, /const entries: Entry\[\] = shown\.map\(\(view\) => \(\s*\{ type: 'notif'/,
    'the entries render from `shown`');
});

test('the expanded Unread view is a per-visit state, forgotten on close or tab change', () => {
  // Starts collapsed, so the prerendered markup is unchanged.
  assert.match(LIST_CODE, /\[olderShown, setOlderShown\] = useState\(false\)/);
  // #5460: the close branch no longer clears the search query — the query is
  // remembered for the tab session now — but it still collapses the reveal.
  assert.match(LIST_CODE, /if \(!open\) setOlderShown\(false\)/,
    'an effect collapses it when the sheet closes, without touching the query');
  assert.match(LIST_CODE, /else if \(tab !== 'unread'\) setOlderShown\(false\)/,
    'and collapses it when the tab changes, without touching the query');
});

test('the Unread footer reads its words from the catalog', () => {
  assert.equal(message('notifications:sheet.older.reveal'), 'See older notifications');
  assert.equal(message('notifications:sheet.older.hide'), 'Hide older notifications');
  // #5289: the Messages footer's jump to All, and its label, went with the
  // Messages filter.
  assert.throws(() => message('notifications:sheet.older.showAll'), /No English catalog entry/);
});

// ── staging seed (unchanged) ────────────────────────────────────────────

// The pager is pinned HERE and not by a dapp.json check, and that is deliberate.
//
// One was tried (#1385) and failed against staging: `hasMore` is
// `rows.length === limit` over `listForUser(pool, req.user.id)`, so the pager
// only renders for a viewer with a full 100-row FIRST PAGE. The backlog below
// seeds 110 rows to ONE user — the first admin — so whether the control exists
// depends on who opens the preview, not on whether the code is right. A
// declared check there asserts on data, not on this change.
//
// The two things that ARE about the change — the list is flat, and no group
// headers survive — are declared checks and pass. Everything about the pager
// lives in the loadOlder tests above, which do not care how many notifications
// anybody has. Do not "fix" a failing pager check by forcing `hasMore` from a
// query param: that fabricates the exact signal the code reads, which is what
// the platform's staging-seed rule warns against.
test('staging seed keeps the >100-row backlog so the foot pager is exercisable', () => {
  const fn = MIGRATE_SRC.match(
    /async function seedStagingNotifications\([\s\S]*?\n\}/
  );
  assert.ok(fn, 'seedStagingNotifications() found in migrate.js');
  const body = fn[0];

  // Strictly staging-gated (no-op in production).
  assert.match(body, /USERNODE_ENV !== 'staging'/, 'seed is staging-gated');

  // A backlog deeper than the 100-row first page is what makes `hasMore` true,
  // which is the only thing that renders the pager at all — for the seed's
  // target user, which is what makes it hand-testable in a staging preview.
  const countMatch = body.match(/BACKLOG_COUNT\s*=\s*(\d+)/);
  assert.ok(countMatch, 'BACKLOG_COUNT is defined');
  assert.ok(
    Number(countMatch[1]) > 100,
    `backlog (${countMatch[1]}) exceeds the 100-row first page`
  );

  // Idempotent: reboots must not duplicate the backlog.
  assert.match(body, /NOT EXISTS/, 'backlog inserts skip rows that already exist');
  // Obviously-fake, consistently-prefixed fixture content.
  assert.match(body, /\[staging fixture\] backlog notification/, 'rows are clearly labelled fixtures');
});
