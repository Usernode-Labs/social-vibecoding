'use strict';

// ONE ROW, BOTH LISTS (1 Dec 2026). The Homeroom bot tab's rows
// (frontend/src/features/ai/lines.ts, model.ts) and the Workshop's List
// (frontend/src/features/dev-board/list/board-list.tsx, model.ts) draw rows
// for the same threads; these pin the rules they now share in
// frontend/src/features/dev-board/list/task-model.ts:
//   1. which number a row shows (rowNumbers): a Vote or Fix it on a change
//      names the change, then the request it is for ("PR 7315 · for #7329");
//   2. which title (the one the thread's page's head shows): the bot's
//      question row by its request's own title (routes/workshop-overview.js);
//   3. which glyph (glyphOf): what it is first, unless it asks you;
//   4. a change with a turn running on it is In progress, "Fixing";
//   5. Dismiss on an @ row is offered only where it moves the row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const r = loadTsx('frontend/src/features/dev-board/list/task-model.ts');
const say = (w) => (w ? message(w.id, w.values) : null);

// 1 Dec 2026 (one row, both lists): the three ways the two lists' rows
// differed, each now one rule in task-model.ts, read by both.

test('one row: a Vote or Fix it on a change names the change, then the request it is for; other rows their own number', () => {
  // A vote on PR 7315, built for #7329.
  assert.deepEqual(r.rowNumbers({ kind: 'change', own: 7329, change: 7315, requests: [7329], asks: 'vote' }), { number: 7315, change: true, for: [7329] });
  // Fix it on the same change.
  assert.deepEqual(r.rowNumbers({ kind: 'change', own: 7329, change: 7315, requests: [7329], asks: 'other', fix: true }), { number: 7315, change: true, for: [7329] });
  // A request's row, a decision's and a private thread's keep their own.
  assert.deepEqual(r.rowNumbers({ kind: 'request', own: 6277, change: null }), { number: 6277, change: false, for: [] });
  assert.deepEqual(r.rowNumbers({ kind: 'vote', own: 12, asks: 'vote' }), { number: 12, change: false, for: [] });
  // A change's own row (the Workshop's) is its own number, with what it is for.
  assert.deepEqual(r.rowNumbers({ kind: 'change', own: 7315, change: 7315, requests: [7329, 7329] }), { number: 7315, change: true, for: [7329] });
  // A request's thread with a change under way, nothing asked: the request's number.
  assert.deepEqual(r.rowNumbers({ kind: 'request', own: 7329, change: 7315 }), { number: 7329, change: false, for: [] });

  // The bot tab carries the pair on its vote and Fix it rows (model.ts needsYou)...
  const m = loadTsx('frontend/src/features/ai/model.ts');
  const app = { slug: 'usernode-2d5619', name: 'Homeroom', changesOnGithub: true };
  const [vote] = m.needsYou([{ kind: 'proposal', id: 1, number: 7315, title: 'A change', app, request: { number: 7329, title: 'A request' } }], null);
  assert.deepEqual(vote.change, { number: 7315, for: [7329] });
  const fixThread = {
    threadId: 4, number: 7329, kind: 'work', title: 'A request', app, change: { id: 9, number: 7315 }, fixYours: true,
    href: '#app/usernode-2d5619/dev/issues/7329', group: 'needs', at: null, work: { stage: 'checking', why: null, reason: null, line: null, since: null },
  };
  const fix = m.needsYou(null, { needs: [fixThread] }).find((row) => row.key === 'fix_yours:4');
  assert.deepEqual(fix.change, { number: 7315, for: [7329] });

  // ...and draws it as "<project> · PR 7315 · for #7329".
  const html = renderComponent('frontend/src/features/ai/lists.tsx', 'AiLists', {
    ready: true, owed: 1, rows: [vote], progress: [], waiting: [], live: [], openRow() {}, openThread() {},
  });
  const ref = message('messages:ai.row.refFor', { ref: message('messages:ai.live.numberPr', { number: 7315 }), requests: message('messages:ai.live.number', { number: 7329 }) });
  assert.equal(ref, 'PR 7315 · for #7329');
  assert.ok(html.includes(`data-ai-line-number="">${ref}<`), 'its number column');
  assert.ok(html.includes('data-ai-line-project="">Homeroom<'), 'its project on the narrow row\'s own line');
  assert.ok(html.includes(`data-ai-line-where="">${ref}<`), 'its narrow line: the number alone');
  // The Workshop's change row says the same pair: its code, then "for #…" (work-row.tsx rowWords).
  const list = read('frontend/src/features/dev-board/list/board-list.tsx');
  assert.match(list, /number: rowNumbers\(\{ kind: entryKind\(b\), own: Number\(b\.n\) \|\| null, change: b\.noun === 'change' \? Number\(b\.n\) \|\| null : null, requests: b\.linked \}\)\.number,/);
  assert.match(read('frontend/src/features/ai/lines.ts'), /const nums = rowNumbers\(\{ kind, own, change: row\.change\?\.number/);
});

test('one row: a row is called what its page\'s head calls it: the bot\'s question by its request\'s own title', () => {
  const m = loadTsx('frontend/src/features/ai/model.ts');
  const app = { slug: 'usernode-2d5619', name: 'Homeroom' };
  const [row] = m.needsYou([{
    kind: 'question', id: 232145, number: 6274, app,
    title: "What happens now when you post a public project's link on X?",
    request: { number: 6274, title: 'Test and fix embedding apps into X posts' },
  }], null);
  assert.equal(row.title, 'Test and fix embedding apps into X posts', 'the request\'s title, as its page\'s head and the Workshop\'s row say it');
  // An older server that sends no request keeps the question.
  const [old] = m.needsYou([{ kind: 'question', id: 2, number: 6274, app, title: 'A question?' }], null);
  assert.equal(old.title, 'A question?');
  // The feed hands the question its request (routes/workshop-overview.js question_for).
  const { shapeNeedsFeed, NEEDS_FEED_SQL } = require('../src/routes/workshop-overview');
  const [item] = shapeNeedsFeed([{
    kind: 'question', id: 232145, title: 'What happens now?', number: 6274, slug: 'usernode-2d5619', name: 'Homeroom',
    question_for: { number: 6274, title: 'Test and fix embedding apps into X posts' },
  }]);
  assert.deepEqual(item.request, { number: 6274, title: 'Test and fix embedding apps into X posts' });
  assert.equal(item.title, 'What happens now?', 'the feed keeps the question as its own words');
  assert.match(NEEDS_FEED_SQL, /CASE WHEN o\.kind = 'question' AND o\.number IS NOT NULL THEN \(\s*SELECT jsonb_build_object\('number', r\.number, 'title', r\.title\)\s*FROM requests r\s*WHERE r\.app_id = o\.app_id AND r\.number = o\.number\) END AS question_for/);
});

test('one row: glyphOf, what a row is first, unless it asks you; both lists draw by it', () => {
  const g = r.glyphOf;
  const KINDS = ['request', 'change', 'vote', 'solo'];
  const STAGES = ['notStarted', 'stalled', 'making', 'checking', 'approval', 'almost', 'merging'];
  const BY_KIND = { request: 'bubble', change: 'code', vote: 'ballot', solo: 'lock' };
  // Where it stands is its tag's: a stage alone never changes the glyph.
  for (const kind of KINDS) {
    for (const stage of STAGES) assert.equal(g({ stage }, kind), BY_KIND[kind], `${kind} ${stage}`);
    // Waiting on somebody else's answer is what it is too (#6277: never a clock in one list and a bubble in the other).
    assert.equal(g({ stage: 'answer', yourMove: false, waitsFor: 'question', waitsOn: 'jo' }, kind), BY_KIND[kind]);
    assert.equal(g({ stage: 'answer', yourMove: false, waitsFor: 'plan' }, kind), BY_KIND[kind]);
    // What it asks of you outranks what it is.
    assert.equal(g({ stage: 'approval', asks: 'vote' }, kind), 'ballot', `a vote, ${kind}`);
    assert.equal(g({ stage: 'making', asks: 'plan' }, kind), 'play');
    assert.equal(g({ stage: 'making', asks: 'reply' }, kind), 'reply', 'somebody named you');
    assert.equal(g({ stage: 'answer', yourMove: true, waitsFor: 'question' }, kind), 'chat');
    assert.equal(g({ stage: 'answer', yourMove: true, waitsFor: 'needs_detail' }, kind), 'chat');
    assert.equal(g({ stage: 'answer', yourMove: true, waitsFor: 'plan' }, kind), 'play');
    assert.equal(g({ stage: 'answer', yourMove: true, waitsFor: 'decide' }, kind), 'hand');
    assert.equal(g({ stage: 'answer', yourMove: true }, kind), 'hand');
    assert.equal(g({ stage: 'making', asks: 'other', waitsFor: 'question' }, kind), 'chat', 'the bot\'s question in Needs you');
    assert.equal(g({ stage: 'making', asks: 'other', waitsFor: 'decide' }, kind), 'hand', 'a hand-back in Needs you');
    // Anything else asked (Fix it, Try again, Take a look) is what it is.
    assert.equal(g({ stage: 'making', asks: 'other' }, kind), BY_KIND[kind]);
    assert.equal(g({ stage: 'stalled', yours: true }, kind), BY_KIND[kind]);
    // Done is a tick, a private thread its lock.
    assert.equal(g({ stage: 'done' }, kind), kind === 'solo' ? 'lock' : 'check');
  }
  assert.equal(g(null, 'request'), 'bubble');
  // Every glyph it names is one the tile draws.
  const tile = read('frontend/src/features/ai/glyph-tile.tsx');
  for (const name of ['ballot', 'play', 'chat', 'hand', 'reply', 'check', 'bubble', 'code', 'lock']) assert.match(tile, new RegExp(`\\b${name}\\b`), name);
  // Both lists read it: the tab's rows and the Workshop's.
  const lines = read('frontend/src/features/ai/lines.ts');
  assert.match(lines, /glyph: glyphOf\(task, kind\),/g);
  assert.doesNotMatch(lines, /function (needGlyph|nextGlyph|waitGlyph)\b/, 'no glyph rule of the tab\'s own');
  assert.match(read('frontend/src/features/dev-board/list/board-list.tsx'), /return glyphOf\(entryTask\(item, myVoteOf\(item\)\), entryKind\(item\.entry!\.row\.brief!\)\);/);
  // A Needs you row's key says what it waits for.
  const { needWaitsFor } = loadTsx('frontend/src/features/ai/lines.ts');
  assert.deepEqual(['need:question:1', 'bot_question:2', 'detail:3', 'plan:4', 'decide:5', 'close:6', 'works:7', 'fix_yours:8', 'need:proposal:9', 'named:10'].map(needWaitsFor),
    ['question', 'question', 'needs_detail', 'plan', 'decide', 'decide', 'already_works', null, null, null]);
  for (const kind of KINDS) assert.equal(g({ stage: 'making', asks: 'other', waitsFor: 'already_works' }, kind), 'check', '#6306: it may already work');
});

test('running beats failing: a change with a turn running on it is In progress, "Fixing", in both lists; only with none is a failed change of yours Needs you', () => {
  const m = loadTsx('frontend/src/features/ai/model.ts');
  const fixing = message('core:work.stage.fixing');
  assert.equal(fixing, 'Fixing');
  const t = (stage, { work = {}, ...extra } = {}) => ({ threadId: 1, number: 7353, kind: 'change', title: 'T', app: null, change: { id: 15576, number: 7353 }, href: '', group: 'next', at: null, whoYou: true, work: { stage, ...work }, ...extra });
  // The bot tab: services/work-state.js withUpdate makes a running fix of failed checks building, "fixing".
  for (const code of ['fixing', 'fixing_check']) {
    const f = m.threadTask(t('building', { work: { line: { code } } }));
    assert.equal(r.cardOf(f), 'progress', code);
    assert.equal(f.stage, 'checking');
    assert.equal(say(r.tagOf(f)), fixing);
    assert.equal(r.tagOf(f).kind, 'work', 'a working tag');
  }
  // No turn running: a failed change waits on its author's fix. Yours comes
  // from the server's own Needs you (`fixYours`, services/ai-work.js), with
  // Fix it; any other waits on someone (26 Dec 2026).
  const yours = { ...t('checking', { work: { line: { code: 'checks_failing' } } }), group: 'needs', fixYours: true };
  assert.deepEqual(m.needsYou(null, { private: [], needs: [yours], next: [], waiting: [], live: [] }).map((row) => row.pill.id), ['messages:ai.pill.fixIt']);
  assert.equal(r.cardOf(m.threadTask(t('checking', { whoYou: false, work: { line: { code: 'checks_failing' } } }))), 'others');

  // The Workshop: AppView._workshopBrief marks a promoted change a turn is running on (`turning`, AppView._sessionBusy).
  const l = loadTsx('frontend/src/features/dev-board/list/model.ts');
  const change = { kind: 'change', noun: 'change', n: 7353, by: '', mine: true, requested: false, category: '', replies: 0, linked: [], closed: [], stage: 'vote', at: 0, ago: '', tags: [], vote: null, failing: true };
  const item = (b) => ({ key: 'k', entry: { key: 'k', col: 'inreview', row: { t: 'card', key: 'k', card: {}, brief: b }, thread: 'c:1', ref: null }, line: null, end: { kind: 'row' } });
  const running = l.entryTask(item({ ...change, turning: true }));
  assert.equal(r.cardOf(running), 'progress');
  assert.equal(say(r.tagOf(running)), fixing);
  assert.equal(r.cardOf(l.entryTask(item(change))), 'needs', 'no turn running: Needs you');
  const app = read('public/js/app-view.js');
  assert.match(app, /const turning = !mergeHeld && AppView\._sessionBusy\(it\);[\s\S]{0,200}\.\.\.\(turning \? \{ turning: true \} : \{\}\),/);
});

test('Dismiss: an @ row is offered only where dismissing it moves the row; a thread Needs you already lists keeps its own row there', () => {
  const m = loadTsx('frontend/src/features/ai/model.ts');
  const app = { slug: 'usernode-2d5619', name: 'Homeroom' };
  const th = (threadId, line) => ({ threadId, number: 7353, kind: 'change', title: 'T', app, change: { id: 1, number: 7353 }, href: '', group: 'next', at: null, whoYou: true, work: { stage: line === 'fixing' ? 'building' : 'checking', line: { code: line } } });
  const named = (threadId) => ({ threadId, kind: 'change', number: 7353, title: 'T', app, href: '', at: '2026-12-01T18:00:00Z', messageId: 5 });
  // Failed, no turn running: its own row is Needs you (Fix it's place), so no @ row with Dismiss.
  const failed = { private: [], needs: [{ ...th(1, 'checks_failing'), group: 'needs', fixYours: true }], next: [], waiting: [], live: [], named: [named(1)] };
  assert.deepEqual(m.namedRows(null, failed), []);
  assert.ok(!m.needsYou(null, failed).some((row) => row.key === 'named:1'));
  // A turn running: its own row is In progress, so the @ row stands, and its Dismiss hands it to In progress.
  const fixing = { private: [], next: [th(2, 'fixing')], waiting: [], live: [], named: [named(2)] };
  assert.equal(m.namedRows(null, fixing).length, 1);
  const after = m.withoutDismissed(fixing, new Map([[2, '2026-12-01T18:00:00Z']]));
  assert.deepEqual(m.namedRows(null, after), [], 'dismissed: gone from Needs you');
  assert.equal(r.cardOf(m.threadTask(after.next[0])), 'progress', 'and its own row is where its stage puts it');
  // A newer @ after the dismissal brings it back.
  const newer = { ...fixing, named: [{ ...named(2), at: '2026-12-01T19:00:00Z' }] };
  assert.equal(m.namedRows(null, m.withoutDismissed(newer, new Map([[2, '2026-12-01T18:00:00Z']]))).length, 1);
});
