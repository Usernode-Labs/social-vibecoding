'use strict';

// A PREVIEW BESIDE THE WORKSHOP'S COLUMN (1 Dec 2026). The Homeroom bot tab
// opens a design, a plan or a change's before and after in a column beside
// the thread: list | thread | preview where the three fit, thread and preview
// in halves with the list stepped aside where they do not, the whole screen
// on a phone. The Workshop does the same now, from the same rule
// (frontend/src/features/detail/arrangement.ts), its room measured from where
// its List starts. This pins the rule, the Workshop's wiring, and the List
// coming back when the preview closes.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadTsx, ROOT, fs } = require('./lib/render-tsx');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('previewFit: three where the page\'s room holds its floors, halves where it does not, full on a phone', () => {
  const a = loadTsx('frontend/src/features/detail/arrangement.ts');
  // The bot tab's floors add to the 1500px it has always made three columns from.
  assert.equal(a.threeNeeds(a.BOT_FLOORS), 1500);
  assert.equal(a.previewFit({ phone: false, room: 1500, floors: a.BOT_FLOORS }), 'three');
  assert.equal(a.previewFit({ phone: false, room: 1499, floors: a.BOT_FLOORS }), 'halves');
  // The Workshop, measured from its List's start: a 1440px window beside the
  // 212px sidebar (the List 16px in) holds the three; 1280px does not.
  const ws = (win) => a.previewFit({ phone: false, room: win - 212 - 16, floors: a.WORKSHOP_FLOORS });
  assert.equal(ws(1440), 'three');
  assert.equal(ws(1280), 'halves');
  assert.equal(ws(1180), 'halves');
  // A phone is the whole screen whatever the room; unmeasured (0) is halves, the prerender's.
  assert.equal(a.previewFit({ phone: true, room: 3000, floors: a.WORKSHOP_FLOORS }), 'full');
  assert.equal(a.previewFit({ phone: false, room: 0, floors: a.WORKSHOP_FLOORS }), 'halves');
  // The List's floor is the divider's own.
  assert.match(read('frontend/src/features/dev-board/workshop/side-divider.tsx'), new RegExp(`const LIST_MIN = ${a.WORKSHOP_FLOORS.list};`));
});

test('previewArrangement: the list steps aside for a preview in halves, and for the choice to put it away', () => {
  const { previewArrangement } = loadTsx('frontend/src/features/detail/arrangement.ts');
  const at = (o) => previewArrangement({ closed: false, open: true, preview: true, fits: 'three', phone: false, ...o });
  assert.deepEqual(at({}), { snaps: true, oneUp: false, layout: 'three', listAside: false });
  assert.deepEqual(at({ fits: 'halves' }), { snaps: false, oneUp: false, layout: 'halves', listAside: true });
  assert.deepEqual(at({ closed: true }), { snaps: true, oneUp: true, layout: 'halves', listAside: true });
  assert.deepEqual(at({ preview: false, fits: 'halves' }), { snaps: true, oneUp: false, layout: 'halves', listAside: false });
  assert.equal(at({ fits: 'full', phone: true }).listAside, false, 'a phone has no list beside a column');
});

test('both pages ask the one rule: the bot tab through detailLayout and listLayout, the Workshop through useDetailLayout', () => {
  const detail = read('frontend/src/features/ai/detail.ts');
  assert.match(detail, /import \{ BOT_FLOORS, WORKSHOP_FLOORS, previewFit, threeNeeds, useRoom, workshopRoom, type DetailLayout \} from '\.\.\/detail\/arrangement';/);
  assert.match(detail, /if \(surface === 'workshop'\) return previewFit\(\{ phone: flags\.phone, room, floors: WORKSHOP_FLOORS \}\);/);
  assert.match(detail, /return previewFit\(\{ phone, room: wide \? threeNeeds\(floors\) : 0, floors \}\);/);
  assert.match(read('frontend/src/features/ai/list-closed.ts'), /const \{ snaps, oneUp, layout \} = previewArrangement\(at\);/);
  // The bot tab's own call is unchanged, and its listLayout keeps its answers.
  const { listLayout } = loadTsx('frontend/src/features/ai/list-closed.ts');
  assert.deepEqual(listLayout({ closed: true, open: true, preview: true, fits: 'three', phone: false }), { snaps: true, oneUp: true, layout: 'halves' });
});

function fakeRoot() {
  const attrs = new Map();
  return {
    attrs,
    toggleAttribute(name, on) { if (on) attrs.set(name, ''); else attrs.delete(name); },
    setAttribute(name, v) { attrs.set(name, String(v)); },
    removeAttribute(name) { attrs.delete(name); },
  };
}

test('the Workshop: a preview in halves steps the List aside, three narrows it, and closing the preview brings it back', () => {
  const store = new Map();
  const root = fakeRoot();
  global.window = { setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {}, addEventListener() {}, removeEventListener() {}, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } };
  global.document = { documentElement: root, addEventListener() {}, removeEventListener() {} };
  try {
    const ws = loadTsx('frontend/src/features/dev-board/workshop/list-closed.ts');
    const detail = loadTsx('frontend/src/features/ai/detail.ts');
    ws.resetWsListClosed();
    const leave = ws.drawWsDivider();
    assert.equal(ws.wsListHidden(), false);

    // Halves: the List is stepped aside, drawn as put away; the choice is not kept.
    assert.equal(ws.placeWsPreview('halves'), 'halves');
    assert.equal(ws.wsListHidden(), true);
    assert.equal(root.attrs.has('data-ws-list-closed'), true);
    assert.equal(root.attrs.get('data-ws-preview'), 'halves');
    assert.equal(store.has('homeroom:ws-side-list-closed'), false, 'never written as the person\'s choice');

    // The preview goes: the List comes back by itself.
    ws.placeWsPreview(null);
    assert.equal(ws.wsListHidden(), false);
    assert.equal(root.attrs.has('data-ws-list-closed'), false);
    assert.equal(root.attrs.has('data-ws-preview'), false);

    // Three: the List stays, at its floor (app.css reads data-ws-preview="three").
    ws.placeWsPreview('three');
    assert.equal(ws.wsListHidden(), false);
    assert.equal(root.attrs.get('data-ws-preview'), 'three');
    ws.placeWsPreview(null);

    // The way back while stepped aside is the preview's closing, as on the bot tab.
    detail.openDetail({ kind: 'plan', ref: { sessionId: 9 }, payload: { markdown: 'x' } });
    ws.placeWsPreview('halves');
    assert.equal(ws.WS_LIST.shows(), true, 'the heads offer the list button');
    ws.WS_LIST.restore();
    assert.equal(detail.detailEntry(), null, 'the preview closed');
    ws.placeWsPreview(null);
    assert.equal(ws.wsListHidden(), false);

    // The List put away by choice stays away when a preview closes.
    ws.setWsListClosed(true);
    ws.placeWsPreview('three');
    ws.placeWsPreview(null);
    assert.equal(ws.wsListHidden(), true);
    ws.setWsListClosed(false);
    leave();
  } finally {
    delete global.window;
    delete global.document;
  }
});

test('the Workshop wiring: the item\'s panel and the chat beside the List both place their preview', () => {
  const panel = read('frontend/src/features/dev-board/workshop/side-panel.tsx');
  assert.match(panel, /const detailLayout = useDetailLayout\('workshop'\);\s+const detailOpen = slotOpens\(useDetailState\(\)\.entry\);\s+useWsPreview\(detailOpen \? detailLayout : null\);/);
  const chat = read('frontend/src/features/dev-board/list/beside-chat.tsx');
  assert.match(chat, /const layout = useDetailLayout\('workshop'\);[\s\S]*?useWsPreview\(previewHere \? layout : null\);/);
  // The same detail column, never a copy.
  assert.match(chat, /<section\s+className="dev-ws-chat-preview"\s+data-ws-chat-preview=\{layout\}[\s\S]*?<DetailPane layout=\{layout\} card \/>/);
  assert.match(chat, /import \{ DetailPane \} from '\.\.\/\.\.\/detail\/detail-pane';/);
  const divider = read('frontend/src/features/dev-board/workshop/side-divider.tsx');
  assert.match(divider, /onClick=\{restoreWsList\}/, 'the list button brings the List back, closing a preview it stepped aside for');

  const { chatPreviewHere } = loadTsx('frontend/src/features/dev-board/list/beside-chat.tsx');
  const design = { kind: 'design', ref: { conversationId: 7, rootId: 9 } };
  assert.equal(chatPreviewHere(design, 7, 9), true);
  assert.equal(chatPreviewHere(design, 7, 10), false, 'another thread\'s design is not drawn here');
  assert.equal(chatPreviewHere(design, 8, 9), false);
  assert.equal(chatPreviewHere({ kind: 'plan', ref: { sessionId: 3 } }, 7, 9), false);
  assert.equal(chatPreviewHere(design, 7, null), false, 'a new chat has no preview');
  // A live draft's running preview opens the column too, instead of the whole window.
  assert.equal(chatPreviewHere({ kind: 'preview', ref: { sessionId: 4 } }, 7, 9), true);
  assert.equal(chatPreviewHere({ kind: 'preview', ref: { sessionId: 4 } }, 7, null), false);
  assert.match(read('frontend/src/features/staging/placement.ts'), /return slots\.find\(\(el\) => typeof el\.getClientRects === 'function' && el\.getClientRects\(\)\.length > 0\) \|\| slots\[0\] \|\| null;/,
    'the slot on screen, not the hidden bot tab\'s');

  // Drawn here, Open preview stays on the Workshop instead of going to the bot tab's thread (#6315).
  assert.match(read('frontend/src/features/ai/detail.ts'), /doc\.querySelectorAll\('\[data-ai-preview-pane\], \[data-ws-chat-preview\]'\)/);

  const css = read('public/css/app.css');
  assert.match(css, /html\[data-ws-preview="three"\] body \{ --dev-ws-side-list-w: 360px !important; \}/);
  assert.match(css, /#dev-ws-chat:has\(> \.dev-ws-chat-preview\) \{ flex-direction: row; \}/);
});

// 6 Dec 2026: the line between the private thread and its preview is a drag
// bar, as the Homeroom bot tab's is: it sets the preview's width, the thread
// takes the rest, and this device remembers the choice under the Workshop's
// own key (the tab's room is a different one).
test('the Workshop: the line between the thread and its preview is a drag bar', () => {
  const chat = read('frontend/src/features/dev-board/list/beside-chat.tsx');
  assert.match(chat, /import \{ SidePanelDivider \} from '\.\.\/\.\.\/side-panel\/side-panel';/);
  assert.match(chat, /const previewRef = useRef<HTMLElement \| null>\(null\);/);
  // Its probe reads the preview's own box, with the floors of what stands
  // beside it: the thread's alone, or the List's, the thread's and the page's
  // chrome when the three columns are side by side.
  assert.match(chat, /const neighbourMin = layout === 'three'\s+\? WORKSHOP_FLOORS\.list \+ WORKSHOP_FLOORS\.thread \+ WORKSHOP_FLOORS\.chrome\s+: WORKSHOP_FLOORS\.thread;/);
  assert.match(chat, /return \{ \.\.\.probe, neighbourMin, selfMin: MIN_PANEL_W, endAt: inlineStartOf\(box\) \+ box\.width \};/);
  // Drawn inside the section before what it holds, and never when the preview
  // has the whole screen.
  const section = chat.slice(chat.indexOf('<section'), chat.indexOf('</section>'));
  assert.match(section, /ref=\{previewRef\}\s+id="dev-ws-chat-preview"/);
  assert.match(section, /\{layout === 'full' \? null : \(\s+<SidePanelDivider[\s\S]*?id="ws-preview-divider"[\s\S]*?controls="dev-ws-chat-preview"[\s\S]*?widthKey=\{WS_PREVIEW_WIDTH_KEY\}[\s\S]*?probe=\{wsPreviewProbe\}/);
  assert.ok(section.indexOf('<SidePanelDivider') < section.indexOf('<DetailPane'), 'the bar is before what the preview holds');

  const resize = read('frontend/src/features/side-panel/resize.ts');
  assert.match(resize, /export const WS_PREVIEW_WIDTH_KEY = 'usernode_ws_preview_w_v1';/);
  assert.match(resize, /\[WS_PREVIEW_WIDTH_KEY\]: '--ws-preview-chosen-w',/);

  // The preview takes the remembered width, its default still the even half,
  // and the thread keeps its 360px; the bar stands on the section's edge.
  const css = read('public/css/app.css');
  assert.match(css, /#dev-ws-chat \{[^}]*--ws-preview-w: clamp\(320px, var\(--ws-preview-chosen-w, 50%\), calc\(100% - 360px\)\);/);
  assert.match(css, /#dev-ws-chat > \.dev-ws-chat-preview \{\s+position: relative; flex: 0 0 var\(--ws-preview-w\);/);
  assert.doesNotMatch(css, /#dev-ws-chat > \.dev-ws-chat-preview \{[^}]*flex: 1 1 50%/);
  assert.match(css, /#dev-ws-chat > \.dev-ws-chat-preview > #ws-preview-divider \{\s+position: absolute; inset-inline-start: calc\(var\(--divider-w\) \/ -2\); inset-inline-end: auto;\s+top: 28px; bottom: 12px;/);
  assert.match(css, /#dev-ws-chat > \.dev-ws-chat-preview\[data-ws-chat-preview="full"\] > #ws-preview-divider \{ display: none; \}/);
});

// 4 Dec 2026: NEW CHAT NEVER LEAVES THE PROJECT. Under 1180px (and on a
// phone) there is no room beside the Workshop for the chat, and New chat, or
// a private thread's row, went to the All workshop threads page instead,
// under the Communities tab. They open the same chat over the Workshop now.
test('the Workshop: with no room beside it, New chat opens over the Workshop, and its list button goes back', () => {
  const store = new Map();
  const root = fakeRoot();
  global.window = { setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {}, addEventListener() {}, removeEventListener() {}, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } };
  global.document = { documentElement: root, addEventListener() {}, removeEventListener() {} };
  try {
    const ws = loadTsx('frontend/src/features/dev-board/workshop/list-closed.ts');
    ws.resetWsListClosed();
    assert.deepEqual([ws.wsChatOver(), ws.wsListHidden()], [false, false]);
    let left = 0;
    const gone = ws.showWsChatOver(() => { left += 1; });
    // No divider is drawn there (nothing stands beside the column), and the Workshop is still put away.
    assert.deepEqual([ws.wsChatOver(), ws.wsListHidden()], [true, true]);
    assert.deepEqual([root.attrs.has('data-ws-chat-over'), root.attrs.has('data-ws-list-closed')], [true, true]);
    assert.equal(ws.WS_LIST.shows(), true, 'the column\'s heads offer the list button');
    // The list button leaves the chat; the device's own choice for a wide window is not written.
    ws.WS_LIST.restore();
    assert.equal(left, 1);
    assert.equal(store.has('homeroom:ws-side-list-closed'), false);
    gone();
    assert.deepEqual([ws.wsChatOver(), ws.wsListHidden()], [false, false]);
    assert.deepEqual([root.attrs.has('data-ws-chat-over'), root.attrs.has('data-ws-list-closed')], [false, false]);
    // A later visit's going does not end the one that replaced it.
    const first = ws.showWsChatOver(() => {});
    const second = ws.showWsChatOver(() => {});
    first();
    assert.equal(ws.wsChatOver(), true);
    second();
    assert.equal(ws.wsChatOver(), false);
  } finally {
    delete global.window;
    delete global.document;
  }
  const workshop = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  // The chat is wanted beside the List on a wide window, or over the Workshop once it was asked for.
  assert.match(workshop, /const chatBeside = listView && sideWide;\s+const \[chatOver, setChatOver\] = useState\(false\);\s+const chatShown = \(chatBeside \|\| chatOver\) && pageShown;\s+const chatWanted = chatShown && signedIn;/);
  const newChat = workshop.slice(workshop.indexOf('const newChatBeside = (): boolean => {'), workshop.indexOf('const openNewChatFromHead = () => {'));
  assert.doesNotMatch(newChat, /sideWide/, 'a narrower window is no reason to leave the project');
  assert.match(newChat, /if \(!signedIn \|\| !v\.slug\) return false;/, 'only a guest, who has no chat, is sent to the bot page\'s door');
  assert.match(newChat, /if \(!chatBeside\) setChatOver\(true\);\s+return true;/);
  const row = workshop.slice(workshop.indexOf('const openThreadBeside = (rootId: number): boolean => {'), workshop.indexOf('const newChatBeside = (): boolean => {'));
  assert.match(row, /setChatAt\(\{ threadRootId: rootId, focusMessageId: null \}\);\s+if \(!chatBeside\) setChatOver\(true\);\s+return true;/, 'a private thread\'s row opens the same way');
  // While it is up it owns the list button and the next Back; room beside the List again ends it.
  assert.match(workshop, /const hide = showWsChatOver\(leave\);\s+let backed = false;\s+const release = pushDismissible\(\(\) => \{ backed = true; leave\(\); return true; \}\);/);
  assert.match(workshop, /useEffect\(\(\) => \{ if \(chatBeside \|\| !pageShown\) setChatOver\(false\); \}, \[chatBeside, pageShown\]\);/);
  // 7 Dec 2026: the column also takes the thread an address named
  // (`/app/<slug>/workshop/thread/<id>`), and hears when it has settled.
  assert.match(workshop, /<BesideChat botId=\{botId\} slug=\{slug\} at=\{chatAt\} over=\{!chatBeside\} arrived=\{arrivedRoot\} onArrivedSettled=\{\(\) => setArrivedRoot\(null\)\} \/>/);
  const chat = read('frontend/src/features/dev-board/list/beside-chat.tsx');
  assert.match(chat, /data-ws-chat-over=\{over \? '' : undefined\}>\s+\{over \? null : <SideDivider \/>\}/, 'no line to drag over the Workshop');
  assert.match(chat, /if \(over && closed\) \{ restoreWsList\(\); return; \}/, 'a thread closed there goes back to the Workshop');
  const css = read('public/css/app.css');
  assert.match(css, /html\[data-ws-chat-over\] body #dev-forum-scroll \{ visibility: hidden; \}/);
  assert.match(css, /html:root\[data-ws-chat-over\] body > \.dev-ws-side \{\s+inset-inline-end: 0; bottom: 0;\s+border-radius: 0; background: transparent; background-color: transparent; box-shadow: none;\s+overflow: visible;\s+\}/);
});

// 4 Dec 2026: in a private thread's column the reply box is the discussion
// card's foot (1 Dec), but 12px of the page showed between the two, and the
// box lost New chat's edge and its ring the moment the first message was sent.
test('a private thread\'s reply box joins its discussion card, and keeps New chat\'s edge and focus ring', () => {
  const css = read('public/css/app.css');
  // The spacer under the card goes: the rule names the scroller as THE FOOT IS A SPACER does, so it outranks it.
  const spacer = 'html:root :is(#dev-topic-thread, #ai-screen, #dev-ws-chat) .dev-request:has(.dev-thread-card) :is(#gc-thread-scroll, .dev-request-scroll)::after';
  const none = 'html:root :is(#ai-screen, #dev-ws-chat) .dev-request.dev-private-thread:has(.dev-thread-card) :is(#gc-thread-scroll, .dev-request-scroll)::after';
  assert.ok(css.includes(`${spacer} {`), 'the spacer\'s rule');
  assert.ok(css.includes(`${none} { height: 0; }`), 'the private thread\'s rule that takes it away');
  assert.ok(css.indexOf(`${none} { height: 0; }`) > css.indexOf(`${spacer} {`), 'declared after it');
  // Ids, then classes and pseudo-classes, then elements: `:is()` and `:has()` count their heaviest argument.
  const weight = (selector) => {
    const flat = selector.replace(/:is\(([^()]*)\)/g, (_m, list) => (list.includes('#') ? '#x' : '.x')).replace(/:has\(([^()]*)\)/g, '.x');
    return [(flat.match(/#/g) || []).length, (flat.match(/\.|:(?!:)/g) || []).length, (flat.match(/(^|[\s>])[a-z]|::/g) || []).length];
  };
  const [a, b] = [weight(none), weight(spacer)];
  assert.ok(a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]), `outranks the spacer: ${a} over ${b}`);
  // The box: New chat's own hairline, lift and accent ring, in the same words.
  const newChat = css.match(/html:root \[data-bot-new-thread-pane\] \.messages-composer-card \{[^}]*box-shadow: ([^;]+);/)[1];
  const newChatFocus = css.match(/html:root \[data-bot-new-thread-pane\] \.messages-composer-card:focus-within \{\s+box-shadow: ([^;]+);/)[1];
  const box = 'html:root :is(#ai-screen, #dev-ws-chat) .dev-request.dev-private-thread .dev-request-sheet > .messages-composer .messages-composer-card';
  const rest = css.slice(css.indexOf(`${box} {`), css.indexOf('}', css.indexOf(`${box} {`)));
  const focus = css.slice(css.indexOf(`${box}:focus-within {`), css.indexOf('}', css.indexOf(`${box}:focus-within {`)));
  assert.ok(rest.includes(`box-shadow: ${newChat};`), 'the thread\'s box has New chat\'s edge');
  assert.ok(focus.includes(`box-shadow: ${newChatFocus};`), 'and its ring while it is typed in');
  assert.match(newChatFocus, /inset 0 0 0 2px var\(--accent\)/);
});

// 6 Dec 2026: Open editor carries a live start to the Workshop, whose column
// opens at once and starts the preview even over a resting new chat.
test('a live start waiting opens the Workshop\'s chat column at once (Open editor)', () => {
  const workshop = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  assert.match(workshop, /import \{ liveStartWaiting \} from '\.\.\/\.\.\/messages\/new-chat-carry';/);
  assert.match(workshop,
    /if \(!signedIn \|\| !v\.slug \|\| \(tab !== 'all' && tab !== 'workshop'\)\) return;\s*if \(!liveStartWaiting\(\)\) return;\s*newChatBeside\(\);/,
    'the arrival opens the column, over the Workshop where there is no room beside its list');
  const chat = read('frontend/src/features/dev-board/list/beside-chat.tsx');
  assert.match(chat, /import \{ liveStartWaiting \} from '\.\.\/\.\.\/messages\/new-chat-carry';/);
  assert.match(chat,
    /if \(!threadOpen && !asked\.current && liveStartWaiting\(\)\) \{\s*startNewThread\(botId, \{ project: slug, builder: 'homeroom' \}\);\s*return;\s*\}/,
    'the resting new chat is started again so it takes the carry');
});
