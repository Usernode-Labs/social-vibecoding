'use strict';

// All items as one list (28 Nov 2026): the board's second view, in four
// groups, beside its columns (frontend/src/features/dev-board/list/).
//
// What this pins:
//   1. One row a thread: a request's row gives way to its change's or its
//      session's, and only when that row is on the list. A request worked
//      on in a session nobody else can see keeps its row, so nothing the
//      columns show is missing from the list.
//   2. Needs you is the Homeroom bot tab's own list for the project, each
//      drawn as its board row, then every other vote the board says the
//      viewer can cast. Where the board says no vote is asked, the board
//      wins: its rows are pushed, the tab's lists are read now and then.
//   3. A request Homeroom bot handed to somebody else is Waiting on someone;
//      the viewer's own is Needs you even before the tab's lists are read.
//   4. The row's brief carries that hand-back (AppView._workshopBrief).
//   5. Your work, ticked, is drawn from the tab's own row builder, not from
//      rules of this view's own; the list is a view the address can ask for.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');
const { loadAppView, plain } = require('./lib/app-view-vm');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const MODEL = 'frontend/src/features/dev-board/list/model.ts';
const PREFS = 'frontend/src/features/dev-board/list/prefs.ts';
const LIST = 'frontend/src/features/dev-board/list/board-list.tsx';
const WORKSHOP = 'frontend/src/features/dev-board/workshop/workshop.tsx';
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const brief = (over) => ({
  kind: 'change', noun: 'change', n: null, by: 'pat', mine: false, requested: false, category: '', replies: 0,
  linked: [], closed: [], stage: 'worked', at: 0, ago: '', tags: [], vote: null, ...over,
});
const card = (key, attrs, b) => ({ t: 'card', key, card: { key, attrs, title: { text: key } }, brief: brief(b) });
const request = (n, over = {}) => card(`issue:${n}`, { 'data-issue-row': String(n) }, { kind: 'request', noun: 'request', n, stage: 'request', ...over });
const change = (id, n, over = {}) => card(`proposal:${id}`, { 'data-proposal-row': String(id) }, { n, stage: 'vote', ...over });
const session = (id, over = {}) => card(`session:${id}`, { 'data-shared-session-row': String(id) }, { n: null, ...over });
const merged = (id, n, over = {}) => card(`merged:${id}`, { 'data-proposal-row': String(id) }, { kind: 'live', n, stage: 'live', ...over });
const cols = ({ issues = [], inprogress = [], inreview = [], done = [] }) => [
  { key: 'issues', rows: issues }, { key: 'inprogress', rows: inprogress }, { key: 'inreview', rows: inreview }, { key: 'done', rows: done },
];
const keys = (items) => items.map((item) => (item.entry ? item.entry.key : `line:${item.key}`));

test('one row a thread: a request yields to its change or session, and only then', () => {
  const m = loadTsx(MODEL);
  const entries = m.entriesOf(cols({
    issues: [request(21)],
    inprogress: [
      request(18), // its change is up for approval
      request(27), // its session is shared, so the session's row is here
      request(26), // worked on in a session only its maker sees: no other row
      session(9148, { linked: [27] }),
      { t: 'divider', key: 'others', d: { label: 'Others' } },
      { t: 'archived', key: 'archived', rows: [] },
    ],
    inreview: [change(9141, 41, { linked: [18] })],
    done: [merged(9140, 40, { closed: [18] })],
  }));
  assert.deepEqual(entries.map((e) => e.thread), ['r:21', 'r:18', 'r:27', 'r:26', 'r:27', 'r:18', 'c:9140']);
  const kept = m.onePerThread(entries).map((e) => e.key);
  assert.deepEqual(kept, ['issue:21', 'issue:26', 'session:9148', 'proposal:9141', 'merged:9140']);
  // A column's rows that are neither cards nor dividers are kept to be drawn as they are.
  assert.deepEqual(m.restOf(cols({ inprogress: [{ t: 'divider', key: 'd' }, { t: 'archived', key: 'archived', rows: [] }] }), 'inprogress').map((r) => r.t), ['archived']);
});

test('the groups: the tab\'s Needs you first, then the board\'s own votes, hand-backs, and the rest', () => {
  const m = loadTsx(MODEL);
  const entries = m.entriesOf(cols({
    issues: [
      request(21),
      request(25, { mine: true, waits: { why: 'plan', who: 'me' } }),
      request(34, { waits: { why: 'plan', who: 'pat' } }),
      request(35, { waits: { why: 'stopped', who: 'kai' } }),
    ],
    inprogress: [request(18), session(9148, { linked: [27] })],
    inreview: [
      change(9141, 41, { linked: [18], vote: { yes: 1, need: 3, ask: true } }),
      change(9143, 43, { linked: [22], mine: true, vote: { yes: 1, need: 3, ask: false } }),
      change(9144, 44, { vote: { yes: 1, need: 3, ask: true } }),
      change(9147, 47, { vote: { yes: 2, need: 3, ask: false } }),
    ],
    done: [merged(9140, 40)],
  }));
  const needs = [
    // A vote in a thread of the viewer's: the request's page, drawn as its change's row.
    { key: 'need:proposal:9141', thread: m.threadOfHref('#app/garden/dev/issues/18', 'garden', entries), vote: true, line: 'L-vote' },
    // The viewer's own request, waiting on their go-ahead.
    { key: 'plan:81025', thread: 'r:25', vote: false, line: 'L-plan' },
    // A private thread: no row on the board.
    { key: 'private:7', thread: null, vote: false, line: 'L-private' },
    // The tab still lists a vote the board says was cast a moment ago.
    { key: 'need:proposal:9147', thread: m.threadOfHref('#app/garden/dev/changes/47', 'garden', entries), vote: true, line: 'L-stale' },
  ];
  const g = m.groupAll({ entries, needs });
  assert.deepEqual(keys(g.needs), ['proposal:9141', 'issue:25', 'line:private:7', 'proposal:9144']);
  assert.deepEqual(g.needs.map((item) => item.end.kind), ['line', 'line', 'line', 'vote']);
  assert.equal(g.needs[0].line, 'L-vote');
  assert.deepEqual(keys(g.others), ['issue:34', 'issue:35']);
  assert.deepEqual(g.others.map((item) => item.end), [
    { kind: 'waits', why: 'plan', who: 'pat' }, { kind: 'waits', why: 'stopped', who: 'kai' },
  ]);
  assert.deepEqual(keys(g.making), ['session:9148']);
  assert.deepEqual(keys(g.review), ['proposal:9143', 'proposal:9147']);
  assert.deepEqual(keys(g.backlog), ['issue:21']);
  assert.deepEqual(keys(g.done), ['merged:9140']);
  assert.equal(m.progressCount(g), 4);
  // Every row the columns hold is in exactly one group, but for a request its change stands for.
  const drawn = [...g.needs, ...g.others, ...g.making, ...g.review, ...g.backlog, ...g.done].filter((item) => item.entry).map((item) => item.entry.key);
  assert.deepEqual(drawn.slice().sort(), m.onePerThread(entries).map((e) => e.key).sort());

  // With the filter bar narrowing the board, a need with no row waits for it to clear.
  assert.deepEqual(keys(m.groupAll({ entries, needs, filtering: true }).needs), ['proposal:9141', 'issue:25', 'proposal:9144']);
  // Before the tab's lists are read, the viewer's own hand-back is still Needs you's.
  const early = m.groupAll({ entries, needs: null });
  assert.deepEqual(keys(early.needs), ['issue:25', 'proposal:9141', 'proposal:9144']);
  assert.deepEqual(early.needs[0].end, { kind: 'yours', why: 'plan' });
  // Read, and the tab does not list it: the board does not decide what is the viewer's.
  assert.deepEqual(keys(m.groupAll({ entries, needs: [] }).needs), ['proposal:9141', 'proposal:9144']);
});

test('a page address names the thread the board keys its rows by', () => {
  const m = loadTsx(MODEL);
  const entries = m.entriesOf(cols({ inreview: [change(9141, 41, { linked: [18] }), change(9150, 50)] }));
  assert.equal(m.threadOfHref('#app/garden/dev/issues/18', 'garden', entries), 'r:18');
  assert.equal(m.threadOfHref('#app/garden/dev/changes/41', 'garden', entries), 'r:18');
  assert.equal(m.threadOfHref('#app/garden/dev/changes/50', 'garden', entries), 'c:9150');
  assert.equal(m.threadOfHref('#app/garden/dev/governance/7', 'garden', entries), 'g:7');
  assert.equal(m.threadOfHref('#app/other/dev/issues/18', 'garden', entries), null);
  assert.equal(m.threadOfHref('#app/garden/workshop', 'garden', entries), null);
});

test('a request row says when Homeroom bot handed it to a person', () => {
  const AppView = loadAppView();
  const issue = (over) => ({
    number: 25, title: 'Share a bed', state: 'open', user: 'pat', created_by_username: 'pat', labels: [],
    createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z', ...over,
  });
  const standing = (stage, why) => ({ stage, why, line: null, whoseMove: 'requester', since: null, mine: false });
  assert.deepEqual(plain(AppView._workshopBrief('issue', issue({ standing: standing('waiting_for_you', 'plan') }), null).waits), { why: 'plan', who: 'pat' });
  assert.deepEqual(plain(AppView._workshopBrief('issue', issue({ standing: standing('stopped', null) }), null).waits), { why: 'stopped', who: 'pat' });
  assert.equal(AppView._workshopBrief('issue', issue({ standing: standing('building', null) }), null).waits, undefined);
  assert.equal(AppView._workshopBrief('issue', issue({}), null).waits, undefined);
});

test('the list is the Workshop\'s own view; an address can ask for either, and the board\'s old addresses ask for the board (30 Nov 2026)', () => {
  const p = loadTsx(PREFS);
  assert.equal(p.viewAsked('?ws=all&board=list'), 'list', 'a named view wins');
  assert.equal(p.viewAsked('?board=board'), 'board');
  assert.equal(p.viewAsked('?board=cards'), null);
  assert.equal(p.viewAsked(''), null);
  assert.equal(p.viewAsked('?ws=workshop'), null, 'the Workshop itself names no view');
  // All items opened as the board, and so did the retired Board view's link.
  assert.equal(p.viewAsked('?ws=all'), 'board');
  assert.equal(p.viewAsked('?view=kanban'), 'board');
  // The list is the default; only the board is ever stored, as the viewer's choice.
  assert.deepEqual(p.DEFAULT_PREFS, { view: 'list' });
  assert.equal(p.storedView('board'), 'board');
  assert.equal(p.storedView('list'), 'list', 'what the list stored before still reads as the list');
  assert.equal(p.storedView(null), 'list');
  // With no choice stored, the retired Board view mode still means the columns, as it opened All items.
  assert.equal(p.storedView(null, true), 'board');
  assert.equal(p.storedView('list', true), 'list', 'a choice made since wins');
  assert.match(read(PREFS), /store\(KEYS\.view, patch\.view\);/, 'the viewer\'s choice is stored, either way');
  assert.match(read(PREFS), /store\(RETIRED_YOURS_KEY, null\);/, 'the retired setting is cleared');
  // A board route AppView hands over (#app/<slug>/board, a list of changes) asks for the board for that visit.
  const AppView = loadAppView();
  AppView._overrideWorkshopTab('all');
  assert.equal(AppView._boardViewForVisit, 'board');
  assert.equal(AppView._workshopTabUrlOverride, 'workshop', 'on the Workshop, which All items was a page of');
  assert.match(read(PREFS), /const asked = viewAsked\(window\.location\.search\) \|\| routeAsked\(\);/);
  assert.match(read(PREFS), /window\.addEventListener\('usernode:board-view', onRouteAsked\);/);
});

test('one renderer: the list\'s sections are cards around the Homeroom bot tab\'s own rows (30 Nov 2026)', () => {
  // Everyone's work is drawn with the tab's own rows, so Yours changes what
  // is listed, never how a row looks; each section is a card with a peek.
  const list = read(LIST);
  assert.match(list, /import \{ AiBands, BandRows, BotHero, HeadCard \} from '\.\.\/\.\.\/ai\/lists';/);
  assert.match(list, /import \{ ListCard \} from '\.\/list-card';/);
  const all = list.slice(list.indexOf('// ── Everyone\'s'), list.indexOf('/** The item a page address names'));
  assert.match(all, /<div className="ai-lists flex min-w-0 flex-col gap-3">/, 'in the tab\'s column, where its look applies');
  let at = -1;
  for (const key of ['needs', 'others', 'progress', 'done']) {
    const here = all.indexOf(`<ListCard\n          id="${key}"`);
    assert.ok(here > at, `${key} is a card, in its place`);
    at = here;
  }
  assert.doesNotMatch(all, /id="backlog"/, 'what nobody has started is Waiting on someone\'s, not a card of its own');
  const card = read('frontend/src/features/dev-board/list/list-card.tsx');
  assert.match(card, /<section data-ai-list=\{list\} data-board-list-group=\{id\}>/, 'each card keeps the group key the declared checks find it by');
  assert.match(all, /<BandRows lines=\{needLines\} first=\{first\(BAND_FIRST\.needs\)\} \/>/, 'Show more as the tab has it');
  // No row of this file's own, no fold, no run divider, no Show all of its own.
  for (const gone of [/foldGroup/, /function RowBody/, /const lineRow/, /board-list-run/, /data-board-list-more/, /aria-expanded/]) {
    assert.doesNotMatch(list, gone, String(gone));
  }
  // A board row is the tab's row: this project's tile, its number in the number's column, its facts under its title.
  assert.match(list, /ref: b\.n \? codeWords\(b\) : '',\n\s+sub: rowWords\(b, \{ whoFirst: true, code: false \}\),/);
  const { rowWords } = loadTsx('frontend/src/features/dev-board/workshop/work-row.tsx');
  const b = { kind: 'change', noun: 'change', n: 40, by: 'pat', ago: '2h', linked: [], closed: [], tags: [] };
  assert.doesNotMatch(rowWords(b, { whoFirst: true, code: false }), /40/, 'the number is said once, in its column');
  assert.match(rowWords(b, { whoFirst: true }), /40/, 'everywhere else the code is still there');
  assert.equal(rowWords({ ...b, by: '', ago: '' }, { whoFirst: true, code: false }), '', 'nothing left to say is nothing');

  // The old fold, its strings and its stored choices are gone: the cards keep theirs under a key of their own.
  const catalog = JSON.parse(read('frontend/locales/en/project.json'));
  for (const id of ['boardList.fold.show', 'boardList.fold.hide', 'boardList.run.backlogAll_other']) {
    assert.equal(catalog[id], undefined, id);
  }
  assert.doesNotMatch(read(PREFS), /devBoardListOpen/);
  assert.match(read('frontend/src/features/dev-board/list/open-cards.ts'), /const KEY = 'devBoardCardsOpen';/);
  assert.equal(message('project:boardList.heading.count', { count: 3, group: 'Needs you' }), 'Needs you · 3');
  // The tab's look reaches this list: no rule of the old cards is left.
  const css = read('public/css/app.css');
  assert.doesNotMatch(css, /\.board-list-(card|tile|fold|head|group|note)\b/);
});

test('Your work is the Homeroom bot tab\'s own lists, and the page offers both views', () => {
  const list = read(LIST);
  // The tab's reads, rules and row builder, not rules of this view's own.
  assert.match(list, /import \{ forgetDesk, readDesk, type DeskFailure \} from '\.\.\/\.\.\/ai\/desk';/);
  assert.match(list, /import \{ BAND_FIRST, useAiLines, verbOf, type Line, type LineEnd \} from '\.\.\/\.\.\/ai\/lines';/);
  assert.match(list, /picked: \[slug\]/);

  // 30 Nov 2026: and the tab's own drawing. Ticked, the list is the tab's
  // bands (AiBands): its rows, Show more, Done into History, its notes. No
  // row of Your work goes through this file's own row, and nothing folds.
  assert.match(list, /import \{ AiBands, [^}]*\} from '\.\.\/\.\.\/ai\/lists';/);
  assert.match(list, /<div className="ai-lists flex min-w-0 flex-col gap-3">\n\s+\{headCard\(read, lines\.needCount, lines\.progressCount\)\}\n\s+<AiBands\n\s+flush\n\s+lines=\{lines\}\n\s+ready=\{read\}\n\s+failed=\{desk\.settled \? desk\.failed : null\}\n\s+onRetry=\{desk\.retry\}/);
  for (const band of ['needLines', 'progressLines', 'doneLines']) {
    assert.doesNotMatch(list, new RegExp(`lines\\.${band}\\.map\\(lineRow\\)`), `${band} is drawn by the tab's bands`);
  }
  const yours = list.slice(list.indexOf('if (yours) {'), list.indexOf('// ── Everyone\'s'));
  assert.doesNotMatch(yours, /foldGroup\(/, 'Your work\'s bands never fold, as the tab\'s do not');
  // The tab's inputs: Mark done and Dismiss on its rows, and this project's History under Done.
  assert.match(list, /onDone: markedDone,\n\s+onDismiss: dismissNamed,/);
  assert.match(list, /projects: \[slug\],/);
  assert.match(list, /void postMentionDismiss\(named, threadId, demoQs\(\)\)/);
  assert.match(read('frontend/src/features/ai/index.tsx'), /void postMentionDismiss\(slug, threadId, demoQuery\(\)\)/, 'one request for the two pages');
  // The tab's look follows its bands here: app.css scopes them to both.
  const shared = read('public/css/app.css');
  assert.match(shared, /^:is\(#ai-screen, #dev-board-list\) \.ai-lists \{ container: ai-list \/ inline-size; \}$/m);
  assert.match(shared, /^html:root :is\(#ai-screen, #dev-board-list\) \[data-ai-band\] \{/m);
  assert.match(shared, /^html:root :is\(#ai-screen, #dev-board-list\) \.ai-lists \[data-ai-row\] \{ position: relative; \}$/m);
  for (const gone of ['boardList.empty.yourProgress', 'boardList.empty.yourDone', 'boardList.done.thisWeek_one']) {
    assert.equal(JSON.parse(read('frontend/locales/en/project.json'))[gone], undefined, `${gone} is the tab's words now`);
  }

  const workshop = read(WORKSHOP);
  assert.match(workshop, /<BoardList slug=\{slug \|\| ''\} openKey=\{sideKey\} openRef=\{openRefBeside\} openThread=\{openThreadBeside\} onNewChat=\{newChatBeside\} \/>/);
  assert.match(workshop, /data-board-view-option="board"/);
  assert.match(workshop, /data-board-view-option="list"/);
  // The columns' strip belongs to the columns.
  assert.match(workshop, /\{group === 'stage' && !listView \? <StageStrip \/> : null\}/);

  assert.equal(message('project:boardList.view.list'), 'List');
  assert.equal(message('project:boardList.group.others'), 'Waiting on someone');

  // An item opened beside the list is drawn as the Homeroom bot tab draws one: no box of its own.
  const css = read('public/css/app.css');
  assert.match(css, /body:has\(\.dev-ws\[data-ws-view="list"\]\) > \.dev-ws-side:not\(\.dev-ws-side-empty\) \{\s*inset-inline-end: 0; bottom: 0;\s*border-radius: 0; background: transparent; background-color: transparent; box-shadow: none;/);
});

test('the empty box beside the list draws the same resize handle an open item has', () => {
  // 29 Nov 2026 (#7287): the line beside the empty box is draggable too, so
  // the list's width can be set before any item is opened. One handle, one
  // saved width, one set of floors.
  const beside = read('frontend/src/features/dev-board/list/beside.tsx');
  assert.match(beside, /import \{ SideDivider \} from '\.\.\/workshop\/side-divider';/);
  assert.match(beside, /className="dev-ws-side dev-ws-side-empty" data-ws-side-empty="">\s*<SideDivider \/>/,
    'the handle is the empty box\'s first child');

  // 30 Nov 2026: portalled to <body> as the item's panel is, it goes with the
  // project page as the panel does (#6145), and is not left over the next
  // screen (it stood in the Homeroom bot tab's column with a request open).
  const workshopSrc = read(WORKSHOP);
  assert.match(workshopSrc, /\{listView && sideWide && pageShown && !\(sideOpen && sideItem\)\n\s+\? \(botId && slug \? <BesideChat botId=\{botId\} slug=\{slug\} at=\{chatAt\} \/> : signedInViewer\(\) \? null : <BesideEmpty \/>\)\n\s+: null\}/,
    'the place beside the list is drawn only while the project page is shown: the chat, or a guest\'s empty box');
  assert.match(workshopSrc, /const pageShown = useVisibility\('app-view', true\);/, 'the same flag the panel goes with');

  const panel = read('frontend/src/features/dev-board/workshop/side-panel.tsx');
  assert.match(panel, /import \{ SideDivider \} from '\.\/side-divider';/);
  assert.doesNotMatch(panel, /function SideDivider\b/, 'one definition of the handle');

  const divider = read('frontend/src/features/dev-board/workshop/side-divider.tsx');
  assert.match(divider, /const LIST_W_KEY = 'homeroom:ws-side-list-w';/, 'both panes keep one width');
  assert.match(divider, /const LIST_MIN = 360;/, 'the list keeps its floor');
  assert.match(divider, /- 520px\)/, 'the panel keeps its 440px floor');
  assert.match(divider, /onDoubleClick=\{reset\}/, 'a double-click goes back to the default');

  const css = read('public/css/app.css');
  assert.match(css, /body > \.dev-ws-side\.dev-ws-side-empty \{[^}]*overflow: visible;/,
    'the empty box does not clip the handle in the gap');
});

test('a read of the tab\'s lists that leaves one out says why, in the tab\'s words', () => {
  // 30 Nov 2026: Your work draws the tab's note for a read that failed, so
  // the Workshop's read says what the tab's does: no answer from the server
  // is 'unreachable', an error is 'failed', and both lists in is nothing.
  const { deskFailure } = loadTsx('frontend/src/features/ai/desk.ts');
  const got = { data: {}, reached: true };
  assert.equal(deskFailure([got, got]), null);
  assert.equal(deskFailure([got, { data: null, reached: true }]), 'failed');
  assert.equal(deskFailure([{ data: null, reached: true }, { data: null, reached: false }]), 'unreachable');
  // A read that left a list out is not kept, so Try again reads afresh.
  assert.match(read('frontend/src/features/ai/desk.ts'), /void read\.then\(\(\{ failed \}\) => \{ if \(failed && kept && kept\.read === read\) kept = null; \}\);/);
});

test('the list leads with the Homeroom bot tab\'s head, and New chat and a private thread open beside it (30 Nov 2026)', () => {
  const list = read(LIST);
  // The tab's own head line over either view, for somebody signed in.
  assert.match(list, /import \{ AiBands, BandRows, BotHero, HeadCard \} from '\.\.\/\.\.\/ai\/lists';/);
  assert.match(list, /<HeadCard flush>\s*<BotHero heading=\{false\} ready=\{ready\} needCount=\{needCount\} progressCount=\{progressCount\} newChat=\{<NewChatButton onOpen=\{openNewChat\} \/>\} \/>\s*<\/HeadCard>/);
  assert.match(list, /\{headCard\(read, lines\.needCount, lines\.progressCount\)\}/, 'ticked: the tab\'s own counts');
  assert.match(list, /\{headCard\(!loading && desk\.settled, needLines\.length, movingLines\.length\)\}/, 'unticked: the cards\' counts, In progress\'s being what moves');
  // New chat beside the list, else the tab's New chat set to this project.
  assert.match(list, /if \(onNewChat && onNewChat\(\)\) return;\s*if \(typeof window !== 'undefined'\) window\.location\.hash = botNewAddress\(\{ project: slug \}\);/);
  // A private thread beside the list, else on the tab; its row is lit while it is open there.
  assert.match(list, /if \(openThread && openThread\(rootId\)\) return;\s*window\.location\.hash = botTabAddress\(\{ threadRootId: rootId \}\);/);
  assert.match(list, /const chatRoot = chat\.embedded && chat\.host === WORKSHOP_CHAT_HOST \? chat\.threadRootId : null;\s*const lit = chatRoot \? `private:\$\{chatRoot\}` : litKey\(openKey, slug, entries\);/);
  // Empty, a card says 0 and why on its line (30 Nov 2026), Done in the tab's words.
  assert.match(list, /t\(filtering \? 'project:boardList\.card\.filtered' : 'project:boardList\.card\.needs\.none'\)/);
  assert.match(list, /t\(filtering \? 'project:boardList\.card\.filtered' : 'project:boardList\.card\.progress\.none'\)/);
  assert.match(list, /: !total \? tm\('messages:ai\.history\.empty'\)/);
  const catalog = JSON.parse(read('frontend/locales/en/project.json'));
  for (const id of ['boardList.empty.needs', 'boardList.empty.progress', 'boardList.empty.done']) assert.equal(catalog[id], undefined, id);

  // The chat beside the list is the tab's own, a second page that embeds it.
  const chat = read('frontend/src/features/dev-board/list/beside-chat.tsx');
  assert.match(chat, /export const WORKSHOP_CHAT_HOST = 'workshop';/);
  assert.match(chat, /<NewThreadDocked\.Provider value>\s*<EmbeddedConversation conversationId=\{botId\} active at=\{at\} threadsOnly host=\{WORKSHOP_CHAT_HOST\} \/>\s*<\/NewThreadDocked\.Provider>/);
  assert.match(chat, /<aside id="dev-ws-chat" className="dev-ws-side dev-ws-side-chat" data-ws-side-chat="">\s*<SideDivider \/>/);
  // Never empty: a new chat set to this project whenever nothing else is open in it.
  assert.match(chat, /if \(blank \|\| threadOpen \|\| asked\.current\) return;\s*startNewThread\(botId, \{ project: slug, builder: 'homeroom' \}\);/);
  // The tab's own copy is named too, so the two take turns.
  assert.match(read('frontend/src/features/ai/index.tsx'), /<EmbeddedConversation conversationId=\{botId!\} active=\{visible && columnOpen\} at=\{at\} threadsOnly host="ai" \/>/);
  // The Workshop's openers.
  const workshop = read(WORKSHOP);
  assert.match(workshop, /const chatWanted = listView && sideWide && pageShown && signedInViewer\(\);\s*const botId = useBotChatId\(chatWanted\);/);
  assert.match(workshop, /<BoardList slug=\{slug \|\| ''\} openKey=\{sideKey\} openRef=\{openRefBeside\} openThread=\{openThreadBeside\} onNewChat=\{newChatBeside\} \/>/);
  // And app.css draws what is inside it by the tab's column rules.
  const css = read('public/css/app.css');
  assert.match(css, /^#dev-ws-chat > \.ai-main-pane \{ position: relative; display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden; \}$/m);
  assert.match(css, /^html:root :is\(#ai-screen, #dev-ws-chat\) \.ai-main-pane \.messages-layout > \[data-bot-new-thread-docked\] \{$/m);
  assert.match(css, /^html:root :is\(#ai-screen, #dev-board-list\) \[data-ai-sheet="head"\] \{/m);
  assert.doesNotMatch(css, /:is\(#dev-topic-thread, #ai-screen\)(?!, #dev-ws-chat)/, 'a private thread\'s page is drawn as it is on the tab');
});

test('the list\'s switch opens Your communities in its list mode: a pick opens that community\'s list, All projects the Homeroom bot tab (30 Nov 2026)', () => {
  // The switch: at the far end of the filters' line, on the list, signed in.
  const workshop = read(WORKSHOP);
  const bar = workshop.slice(workshop.indexOf('<div className="dev-ws-allbar" data-ws-allbar="">'), workshop.indexOf('<StageStrip />'));
  assert.match(bar, /\{group === 'stage' && listView && slug && signedInViewer\(\) \? \(\s*<ListSwitch\s+slug=\{slug\}\s+name=\{projectName\}/);
  assert.ok(bar.indexOf('<ListSwitch') > bar.indexOf('<DevActionsRow'), 'after the filters');
  const sw = read('frontend/src/features/dev-board/list/list-switch.tsx');
  assert.match(sw, /onClick=\{\(e\) => toggleSwitcher\('list', e\.currentTarget\)\}/);
  assert.match(sw, /aria-expanded=\{switcher === 'list'\}/);
  assert.match(sw, /data-ws-list-switch=""/);
  assert.match(message('project:boardList.switch.label', { project: 'DRANUS' }), /^DRANUS: /);
  // Drawn as the line's chips, after them; on a phone it shares their line.
  const css = read('public/css/app.css');
  // 30 Nov 2026: on the head's first line, after the view switch, not on a line of its own.
  assert.match(css, /\.dev-ws-allbar > \.dev-ws-switch \{ order: 0; margin-inline-start: auto; \}/);
  // With the List's "Only your work" box gone (30 Nov 2026) the first line has room for its name at every width.
  assert.doesNotMatch(css, /\.dev-ws-switch \.dev-ws-switch-name \{ display: none; \}/);
  assert.match(sw, /<span className="dev-ws-switch-name min-w-0 truncate">\{name\}<\/span>/);
  assert.match(css, /@media \(max-width: 639px\) \{\s*html:root #dev-workshop \.dev-ws\[data-ws-tab="workshop"\] \.dev-ws-allbar > \.dev-ws-switch \{ order: 1; margin-inline-start: 0; \}/);

  // The switcher: the same rows, sent elsewhere, and All projects for All communities.
  const switcher = read('frontend/src/features/workshop/community-switcher.tsx');
  assert.match(switcher, /const list = st\.switcher === 'list';\s*const go = list \? goToCommunityList : goToCommunity;\s*const all = !st\.slug && !list;/);
  assert.match(switcher, /data-switcher-bot=""\s*onClick=\{\(\) => goToCommunityList\(null\)\}/);
  assert.match(switcher, /title=\{t\('communities:switcher\.allProjects\.name'\)\}/);
  assert.equal(message('communities:switcher.allProjects.name'), 'All projects');
  // Hung from the switch's right edge, inside the window.
  assert.match(switcher, /a && st\.switcher === 'list'\s*\? \{ left: `\$\{Math\.round\(Math\.max\(8, Math\.min\(a\.right - MENU_WIDTH, window\.innerWidth - MENU_WIDTH - 8\)\)\)\}px`/);

  // Where a pick goes.
  const calls = [];
  const mod = loadTsx('frontend/src/features/workshop/community-scope.ts');
  const had = { window: global.window, document: global.document };
  let hash = '#app/garden/dev';
  global.window = {
    location: { get hash() { return hash; }, set hash(next) { calls.push(['hash', next]); hash = next; } },
    App: { currentApp: 'garden', navigateToApp: (slug, tab) => { calls.push(['nav', slug, tab]); return Promise.resolve(); } },
    AppView: { _landOnTab: (slug, tab) => calls.push(['land', slug, tab]) },
  };
  global.document = { querySelector: () => null };
  try {
    mod.communityScopeStore.set({ switcher: 'list', slug: 'garden' });
    mod.goToCommunityList('swap');
    assert.deepEqual(calls, [['land', 'swap', 'workshop'], ['nav', 'swap', 'dev']], 'its Workshop, the List view being the viewer\'s own setting');
    assert.equal(mod.communityScopeStore.get().switcher, null, 'and the switcher closes');
    assert.equal(mod.communityScopeStore.get().slug, 'swap');
    calls.length = 0;
    mod.goToCommunityList(null);
    assert.deepEqual(calls, [['hash', '#homeroom-bot']], 'All projects: the bare Homeroom bot tab, every project');
  } finally {
    global.window = had.window;
    global.document = had.document;
  }
});

test('a Needs you row the tab listed keeps its Dismiss and its new-messages mark when the board draws it (30 Nov 2026)', () => {
  // Unticked, a thread the board has a row for is drawn as that row
  // (entryLine), and the tab's own line rides along as item.line: what the
  // tab's row carried that the board's data does not must come with it, or
  // the @ row loses the Dismiss the ticked view and the tab both show.
  const list = read(LIST);
  const fn = list.slice(list.indexOf('const entryLine = (item: Item<Line>): Line => {'), list.indexOf('const itemLines ='));
  assert.match(fn, /const tab = item\.line;/);
  assert.match(fn, /dismiss: tab\?\.dismiss \?\? null,/);
  assert.match(fn, /fresh: !!tab\?\.fresh,/);
  // The tab's own line sets Dismiss only for a thread somebody named you in.
  assert.match(read('frontend/src/features/ai/lines.ts'), /dismiss: row\.named && onDismiss \? \(\) => onDismiss\(row\) : null,/);
  // And the row draws it beside the row's button (../../ai/lists.tsx Row).
  assert.match(read('frontend/src/features/ai/lists.tsx'), /\{dismiss \? \(\s*<button[\s\S]{0,400}data-ai-dismiss=""/);
});

test('what nobody has started is Waiting on someone\'s last rows, tagged so, and its card\'s line says the two apart (30 Nov 2026)', () => {
  const list = read(LIST);
  const all = list.slice(list.indexOf('// ── Everyone\'s'), list.indexOf('/** The item a page address names'));
  // In progress is only what moves: being made, then waiting for approval.
  assert.match(all, /const movingLines = itemLines\(\[\.\.\.groups\.making, \.\.\.groups\.review\]\);/);
  assert.match(all, /\{movingLines\.length \? <BandRows lines=\{movingLines\} first=\{first\(BAND_FIRST\.busy\)\} \/>/);
  // Waiting on someone: what waits on an answer, then what nobody has started, one band, in that order.
  assert.match(all, /const othersLines = \[\.\.\.answerLines, \.\.\.backlogLines\];/);
  // Each not-started row says so in the row's one grey tag, and asks nothing of anybody.
  assert.match(all, /itemLines\(groups\.backlog\)\.map\(\(line\): Line => \(\{\s*\.\.\.line, right: notStarted, owe: false, end: \{ kind: 'state', text: notStarted \},/);
  // The card's number is the two together; its line says what waits on an answer, then what nobody has started.
  assert.match(all, /count=\{loading \? null : othersLines\.length\}/);
  assert.match(all, /\? t\('project:boardList\.card\.others\.on', \{ count: answerLines\.length, who \}\) : t\('project:boardList\.card\.others\.answer', \{ count: answerLines\.length \}\)/);
  assert.match(all, /backlogLines\.length \? t\('project:boardList\.waiting\.notStarted', \{ count: backlogLines\.length \}\) : ''/);
  // The card opens when either has rows, and the board's request footer goes with them.
  assert.match(all, /some=\{othersLines\.length > 0 \|\| !!issuesFoot\}/);
  const others = all.slice(all.indexOf('id="others"'), all.indexOf('id="progress"'));
  assert.match(others, /\{issuesFoot\}/);
  // The bot's head line counts what moves.
  assert.match(all, /\{headCard\(!loading && desk\.settled, needLines\.length, movingLines\.length\)\}/);
  assert.doesNotMatch(list, /LightBulbIcon/);
  // The words.
  const catalog = JSON.parse(read('frontend/locales/en/project.json'));
  assert.equal(catalog['boardList.group.backlog'], undefined, 'no Not started group any more');
  assert.equal(catalog['boardList.progress.notStarted_one'], undefined);
  assert.equal(message('project:boardList.notStarted'), 'Not started');
  assert.equal(message('project:boardList.waiting.notStarted', { count: 67 }), '67 not started');
  assert.equal(message('project:boardList.card.others.on', { count: 1, who: 'jo' }), '1 waiting on @jo');
  assert.equal(message('project:boardList.card.others.answer', { count: 2 }), '2 waiting for an answer');
  for (const gone of ['boardList.waiting.spoken_one', 'boardList.waiting.spokenNotStarted_other']) assert.equal(catalog[gone], undefined, gone);
  // Which rows are not started is still the model's one rule.
  const m = loadTsx(MODEL);
  const g = m.groupAll({ entries: m.entriesOf(cols({ issues: [request(21)], inprogress: [change(9, 20)] })), needs: [] });
  assert.deepEqual(keys(g.backlog), ['issue:21']);
});

test('Yours is the one switch for your own work on either view, and on the List it is the tab\'s bands (30 Nov 2026)', () => {
  // The List reads the board's own Yours filter, published with the strip's
  // state, rather than a checkbox of its own.
  const list = read(LIST);
  assert.match(list, /const yours = signedIn && !!filters\.yours;/);
  assert.match(list, /\n {2}if \(yours\) \{\n/);
  assert.doesNotMatch(list, /usePrefs|prefs\.yours/);
  // The head has no "Only your work" box any more.
  const workshop = read(WORKSHOP);
  assert.doesNotMatch(workshop, /data-board-yours|dev-ws-yours|boardList\.yours\.label/);
  assert.equal(JSON.parse(read('frontend/locales/en/project.json'))['boardList.yours.label'], undefined);
  assert.doesNotMatch(read('public/css/app.css'), /\.dev-ws-yours\b/);
  // The search starts the list head's second line, so the switch keeps the first line's end.
  assert.match(read('public/css/app.css'), /\.dev-ws\[data-ws-view="list"\] \.dev-ws-allbar #dev-kanban-search \{ order: 3; flex-basis: 160px; min-width: 140px; max-width: none; \}/);
  assert.match(read('public/css/app.css'), /\.dev-ws\[data-ws-view="list"\] \.dev-ws-allbar::after \{ content: ""; order: 2; flex: 0 0 100%; height: 8px; \}/);
  // The board publishes Yours wherever its toggle is drawn, and nobody's when signed out.
  const appView = read('public/js/app-view.js');
  assert.match(appView, /yours: !!\(AppView\._viewerUsername\(\) && f\.yours\),/);
  assert.match(appView, /quick: \(AppView\._viewerUsername\(\) && !AppView\._quickFiltersInDialog\)\n\s+\? \{ yours: !!f\.yours \}/);
  // The strip's one quick toggle is Yours.
  assert.match(read('frontend/src/features/dev-board/kanban-filters.tsx'), /\{ key: 'yours', label: 'project:filters\.quick\.yours', Icon: UserIcon \},\n\];/);
});

test('cards with a peek: each section rests as its number, its name over one line and its first three pictures, and opens in place (30 Nov 2026)', () => {
  // Which cards are open: Needs you first, the viewer's own after that, and an address or a door may open one.
  const o = loadTsx('frontend/src/features/dev-board/list/open-cards.ts');
  assert.deepEqual({ ...o.DEFAULT_OPEN }, { needs: true, others: false, progress: false, done: false });
  assert.deepEqual({ ...o.storedOpen('{"needs":false,"done":true,"x":1,"others":"yes"}') }, { needs: false, others: false, progress: false, done: true });
  assert.deepEqual({ ...o.storedOpen('not json') }, { ...o.DEFAULT_OPEN });
  assert.equal(o.cardsAsked(''), null);
  assert.deepEqual({ ...o.cardsAsked('?cards=progress,done,nope') }, { needs: false, others: false, progress: true, done: true });

  // The card: a heading whose button is the disclosure, and nothing to press when there is nothing in it.
  const card = read('frontend/src/features/dev-board/list/list-card.tsx');
  assert.match(card, /export const PEEK_MAX = 3;/);
  assert.match(card, /<h3 className="m-0">\s*\{toggles \? \(\s*<button\s+type="button"\s+className="board-card-head"\s+aria-expanded=\{shown\}/);
  assert.match(card, /const shown = !loading && some && \(open \|\| held\);\s*const toggles = !loading && some && !held;/);
  assert.match(card, /\{!loading && !shown && some \? <Peek lines=\{peeks\} \/> : null\}/, 'no pictures beside a number still being read');
  assert.match(card, /\{line\.pic \? <img src=\{line\.pic\} alt="" loading="lazy" decoding="async" \/> : <SmallTile app=\{line\.app\} size="band" \/>\}/);

  // Each card's line, from the model's tallies, as whole facts joined the page's way.
  const m = loadTsx(MODEL);
  const item = (key, end) => ({ key, entry: null, line: null, end });
  assert.deepEqual({ ...m.needsTally([
    item('need:proposal:4', { kind: 'line' }), item('issue:9', { kind: 'vote' }), item('plan:12', { kind: 'line' }),
    item('issue:3', { kind: 'yours', why: 'plan' }), item('named:44', { kind: 'line' }), item('decide:5', { kind: 'line' }),
  ]) }, { votes: 2, plans: 2, replies: 1, other: 1 });
  assert.equal(m.waitsOn([item('a', { kind: 'waits', why: 'plan', who: 'jo' }), item('b', { kind: 'waits', why: null, who: 'jo' })]), 'jo');
  assert.equal(m.waitsOn([item('a', { kind: 'waits', why: 'plan', who: 'jo' }), item('b', { kind: 'waits', why: null, who: 'sam' })]), null);
  assert.equal(message('project:boardList.card.needs.votes', { count: 2 }), '2 votes');
  assert.equal(message('project:facts.pair', { first: message('project:boardList.card.needs.votes', { count: 1 }), second: message('project:boardList.card.needs.plans', { count: 1 }) }), '1 vote · 1 plan');
  assert.equal(message('project:boardList.card.done.week', { count: 3 }), 'went live this week');
  assert.equal(message('project:boardList.card.done.quiet', { count: 41 }), 'None this week · 41 before');

  // Done's number is this week's merges, the Workshop's own count; its rows are everything done.
  const list = read(LIST);
  assert.match(list, /const dashboard = useStoreState\(devWorkshopStore\)\.dashboard \|\| null;/);
  assert.match(list, /const doneCount = filtering \? doneLines\.length : week \?\? total;/);
  // While the filter bar narrows the list, every card with a match is open.
  assert.equal((list.match(/held=\{filtering\}/g) || []).length, 4);

  // Every row is a picture row: the change's after still, or its project's tile framed.
  assert.match(list, /pic: b\.pic \|\| null,/);
  assert.match(list, /item\.line \? \[\{ \.\.\.item\.line, pic: item\.line\.pic \?\? null \}\]/);
  const lists = read('frontend/src/features/ai/lists.tsx');
  assert.match(lists, /if \(pic !== undefined\) \{/);
  const AppView = loadAppView();
  assert.equal(AppView._briefPicture('issue', { shots: {} }), null, 'a request has no picture of its own');
  assert.equal(AppView._briefPicture('proposal', {}), null);

  // On a phone the pictures go, and the hub's All in Workshop opens Done.
  const css = read('public/css/app.css');
  assert.match(css, /@container ai-list \(max-width: 519\.98px\) \{\s*html:root #dev-board-list \.board-card-head \{[^}]*\}\s*html:root #dev-board-list \.board-card-n \{[^}]*\}\s*html:root #dev-board-list \.board-card-peek \{ display: none; \}/);
  assert.match(css, /html:root #dev-board-list\[data-board-list="all"\] \.ai-lists \[data-ai-line\] > \.ai-row-pic \{/);
  assert.match(read(WORKSHOP), /onAll=\{\(\) => \{ openCard\('done'\); openTab\('workshop'\); \}\}/);
});
