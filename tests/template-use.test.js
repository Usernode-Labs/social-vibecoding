'use strict';

// "USE AS TEMPLATE": ONE ACT, AND THE BAR THAT OFFERS IT.
//
// A template's page and the bar under a template while it is open both end
// in frontend/src/features/templates/start.ts:
//
//   signed in    App.showCreateModal({ template: { slug, name } }), the make
//                screen opened on the template;
//   signed out   the template is noted in the tab (sessionStorage
//                `usernode:template-use`) and the sign-in sheet opens; once
//                signed in, an existing account is taken to the make screen
//                from here, and a new account's own make screen takes the
//                note (takeTemplateUse).
//
// The bar ("Ready when you are", "Your picks come with you", Use as template) is the
// next child of the column after the app's frame, signed out
// (auth/landing.tsx) and signed in for somebody who is not a member
// (templates/app-frame-bar.tsx), so it never covers the app's own controls.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const START = 'frontend/src/features/templates/start.ts';
const UI = 'frontend/src/features/templates/template-ui.tsx';
const FRAME_BAR = 'frontend/src/features/templates/app-frame-bar.tsx';
const MOUNT = 'frontend/src/features/templates/mount.ts';
const LANDING = 'frontend/src/features/auth/landing.tsx';
const ISLAND = 'frontend/src/features/app-frame/app-view-island.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function memory() {
  const kept = new Map();
  return {
    kept,
    getItem: (k) => (kept.has(k) ? kept.get(k) : null),
    setItem: (k, v) => { kept.set(k, String(v)); },
    removeItem: (k) => { kept.delete(k); },
  };
}
function host(user, opens = true) {
  const opened = [];
  return { opened, App: { user, showCreateModal: (opts) => { opened.push(opts); return opens; } } };
}
const ORGANIZER = { slug: 'organizer', name: 'Community Organizer' };
const MEMBER = { id: 7, hasPlatformAccess: true };

// start.ts reads the tab's storage where it is not handed one.
function withTab(run) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const tab = memory();
  Object.defineProperty(globalThis, 'sessionStorage', { value: tab, configurable: true, writable: true });
  try { return run(tab); } finally {
    if (saved) Object.defineProperty(globalThis, 'sessionStorage', saved);
    else delete globalThis.sessionStorage;
  }
}

test('signed in: the make screen opens on the template, and nothing is noted', () => {
  const { startFromTemplate, TEMPLATE_USE_KEY } = loadTsx(START);
  withTab((tab) => {
    const h = host(MEMBER);
    let asked = 0;
    assert.equal(startFromTemplate(ORGANIZER, () => { asked += 1; }, h), 'make');
    assert.deepEqual(h.opened, [{ template: { slug: 'organizer', name: 'Community Organizer' } }]);
    assert.equal(asked, 0, 'no sign-in sheet');
    assert.equal(tab.kept.has(TEMPLATE_USE_KEY), false);
  });
  // The whole row of the directory can be handed over: only its slug and name go on.
  const h = host(MEMBER);
  loadTsx(START).startFromTemplate({ ...ORGANIZER, template: true, communities: 38, url: 'https://x.example' }, undefined, h);
  assert.deepEqual(h.opened, [{ template: { slug: 'organizer', name: 'Community Organizer' } }]);
  // A template with no name to show is called by its slug.
  const bare = host(MEMBER);
  loadTsx(START).startFromTemplate({ slug: 'organizer' }, undefined, bare);
  assert.deepEqual(bare.opened, [{ template: { slug: 'organizer', name: 'organizer' } }]);
});

test('signed out: the template is noted for the make screen, then the sign-in sheet opens', () => {
  const { startFromTemplate, peekTemplateUse, TEMPLATE_USE_KEY } = loadTsx(START);
  assert.equal(TEMPLATE_USE_KEY, 'usernode:template-use');
  withTab((tab) => {
    const order = [];
    const h = host(null);
    assert.equal(startFromTemplate(ORGANIZER, () => { order.push(tab.kept.has(TEMPLATE_USE_KEY) ? 'asked after the note' : 'asked first'); }, h), 'sign-in');
    assert.deepEqual(order, ['asked after the note']);
    assert.deepEqual(h.opened, [], 'nothing is made before there is an account');
    const note = JSON.parse(tab.kept.get(TEMPLATE_USE_KEY));
    assert.deepEqual([note.slug, note.name], ['organizer', 'Community Organizer']);
    assert.equal(typeof note.at, 'number');
    assert.deepEqual(peekTemplateUse(tab), ORGANIZER);
  });
  // An account still waiting to be let in cannot make a project: the same path.
  withTab((tab) => {
    let asked = 0;
    assert.equal(startFromTemplate(ORGANIZER, () => { asked += 1; }, host({ id: 3, hasPlatformAccess: false })), 'sign-in');
    assert.equal(asked, 1);
    assert.ok(tab.kept.has(TEMPLATE_USE_KEY));
  });
  // Nothing to start from: nothing happens.
  withTab((tab) => {
    let asked = 0;
    for (const none of [null, undefined, {}, { slug: '' }, { slug: '   ' }, { slug: 7 }]) {
      assert.equal(startFromTemplate(none, () => { asked += 1; }, host(null)), 'none');
    }
    assert.equal(asked, 0);
    assert.equal(tab.kept.size, 0);
  });
});

test('the note is for one use and goes stale after half an hour', () => {
  const { rememberTemplateUse, peekTemplateUse, takeTemplateUse, TEMPLATE_USE_KEY, TEMPLATE_USE_FOR_MS } = loadTsx(START);
  assert.equal(TEMPLATE_USE_FOR_MS, 30 * 60 * 1000);
  const tab = memory();
  const T0 = 1_800_000_000_000;
  assert.equal(rememberTemplateUse(ORGANIZER, tab, T0), true);
  assert.deepEqual(peekTemplateUse(tab, T0 + 60_000), ORGANIZER);
  assert.ok(tab.kept.has(TEMPLATE_USE_KEY), 'a look leaves it');
  assert.deepEqual(takeTemplateUse(tab, T0 + 120_000), ORGANIZER);
  assert.equal(tab.kept.has(TEMPLATE_USE_KEY), false, 'taken once');
  assert.equal(takeTemplateUse(tab, T0 + 120_000), null);
  // Stale: not opened on a later sign-in to something else, and cleared.
  rememberTemplateUse(ORGANIZER, tab, T0);
  assert.equal(peekTemplateUse(tab, T0 + TEMPLATE_USE_FOR_MS + 1), null);
  assert.equal(tab.kept.has(TEMPLATE_USE_KEY), false);
  // A note that is not one: null, never a throw.
  for (const raw of ['not json', '7', 'null', '{"slug":"","at":1}', '{"slug":"organizer"}', `{"slug":"organizer","at":${T0 + 3_600_000}}`]) {
    tab.setItem(TEMPLATE_USE_KEY, raw);
    assert.equal(peekTemplateUse(tab, T0), null, raw);
  }
  // A browser that keeps nothing.
  assert.equal(rememberTemplateUse(ORGANIZER, null, T0), false);
  assert.equal(peekTemplateUse(null, T0), null);
  assert.equal(takeTemplateUse(null, T0), null);
  assert.equal(rememberTemplateUse(ORGANIZER, { setItem() { throw new Error('full'); } }, T0), false);
});

test('after the sign-in: an existing account is taken to the make screen; a new account\'s own make screen takes the note', () => {
  const { rememberTemplateUse, resumeTemplateUse, takeTemplateUse, TEMPLATE_USE_KEY } = loadTsx(START);
  // An existing account, let in.
  const tab = memory();
  rememberTemplateUse(ORGANIZER, tab);
  const h = host(MEMBER);
  assert.equal(resumeTemplateUse(h, tab), true);
  assert.deepEqual(h.opened, [{ template: ORGANIZER }]);
  assert.equal(tab.kept.has(TEMPLATE_USE_KEY), false, 'opened once');
  assert.equal(resumeTemplateUse(h, tab), false);
  assert.equal(h.opened.length, 1);
  // Nothing noted: an ordinary sign-in opens nothing.
  const plain = host(MEMBER);
  assert.equal(resumeTemplateUse(plain, memory()), false);
  assert.deepEqual(plain.opened, []);
  // A new account is asked "What do you want to make?" first: that screen
  // is the make screen, so nothing is opened over it and the note waits.
  const fresh = memory();
  rememberTemplateUse(ORGANIZER, fresh);
  const newcomer = host({ id: 9, hasPlatformAccess: true, needsCommunitiesChoice: true });
  assert.equal(resumeTemplateUse(newcomer, fresh), false);
  assert.deepEqual(newcomer.opened, []);
  assert.deepEqual(takeTemplateUse(fresh), ORGANIZER, 'what the first session\'s make screen reads');
  // Nobody signed in, or an account still waiting: the note waits too.
  for (const user of [null, { id: 3, hasPlatformAccess: false }]) {
    const waiting = memory();
    rememberTemplateUse(ORGANIZER, waiting);
    assert.equal(resumeTemplateUse(host(user), waiting), false);
    assert.ok(waiting.kept.has(TEMPLATE_USE_KEY));
  }
  // Another first-run screen holds the view: the door says no, and the note is kept for the next try.
  const held = memory();
  rememberTemplateUse(ORGANIZER, held);
  assert.equal(resumeTemplateUse(host(MEMBER, false), held), false);
  assert.ok(held.kept.has(TEMPLATE_USE_KEY));
});

test('the entry listens for the sign-in, and tries again while the make screen\'s door is not there yet', () => {
  const mount = read(MOUNT);
  assert.match(mount, /document\.addEventListener\('sv:authed', \(\) => \{ window\.setTimeout\(\(\) => resumeSoon\(\), 0\); \}\);/);
  assert.match(mount, /if \(resumeTemplateUse\(\)\) return;/);
  assert.match(mount, /if \(!peekTemplateUse\(\) \|\| left <= 0\) return;/);
  assert.match(mount, /if \(!user \|\| user\.needsCommunitiesChoice === true\) return;/);
  assert.match(mount, /if \(typeof window !== 'undefined' && typeof document !== 'undefined'\) \{/, 'the prerender evaluates this module in Node');
  assert.match(read('frontend/src/main.tsx'), /import '\.\/features\/templates\/mount';/);
});

test('the bar: Ready when you are, Your picks come with you, and Use as template', () => {
  const html = renderComponent(UI, 'TemplateUseBar', { slug: 'organizer', onUse() {} });
  assert.match(html, /^<div data-template-bar="organizer" role="region" aria-label="Make your own from this template" class="relative z-10 flex shrink-0 items-center gap-3 bg-white /);
  assert.match(html, /<div class="min-w-0 flex-1"><div class="[^"]*">Ready when you are<\/div><div class="[^"]*">Your picks come with you<\/div><\/div><button type="button" data-template-bar-use="" class="[^"]*">Use as template<\/button><\/div>$/);
  // 15 over 13, as a row is; the button is the accent's pill, a finger high.
  assert.match(html, /class="text-\[15px\] font-\[650\] leading-5 [^"]*">Ready when you are/);
  assert.match(html, /class="text-\[13px\] leading-\[18px\] text-zinc-500 [^"]*">Your picks come with you/);
  assert.match(html, /data-template-bar-use="" class="rounded-full bg-violet-600 hover:bg-violet-500 text-white transition-colors h-\[50px\] shrink-0 px-5 text-\[15px\] font-bold"/);
  // It takes its own height in the column (shrink-0) and clears the home indicator.
  assert.match(html, /style="padding-bottom:calc\(0\.75rem \+ var\(--platform-safe-bottom, env\(safe-area-inset-bottom, 0px\)\)\)"/);
  // The frame above it has a new box: its insets are said again, on the way in and out.
  const ui = read(UI);
  assert.match(ui, /useEffect\(\(\) => \{\s+frameResized\(\);\s+return frameResized;\s+\}, \[\]\);/);
  assert.match(ui, /view\?\.scheduleSafeAreaBroadcast\?\.\(\)/);
  for (const [id, words] of [['home:template.bar.title', 'Ready when you are'], ['home:template.bar.sub', 'Your picks come with you'], ['home:template.use', 'Use as template']]) {
    assert.equal(message(id), words);
  }
});

test('signed out: the bar is the column\'s next child after the viewer, for a template only', () => {
  const src = read(LANDING);
  const at = src.indexOf('      <ViewerRegion />\n');
  assert.ok(at > 0);
  const after = src.slice(at, at + 1400);
  assert.match(after, /<ViewerRegion \/>\n\s+\{\/\*[\s\S]*?\*\/\}\n\s+\{openApp && !session && openAppRow && isTemplate\(openAppRow\) \? \(\n\s+<TemplateUseBar slug=\{openApp\.slug\} onUse=\{\(\) => askForProject\(\{ kind: 'template', app: openAppRow \}\)\} \/>\n\s+\) : null\}/);
  // The page's button and the bar are the same act, and it is start.ts's.
  assert.match(src, /const askForProject = useCallback\(\(i: GuestIntent\) => \{\n\s+if \(i\.kind === 'template' && isTemplate\(i\.app\)\) startFromTemplate\(i\.app, \(\) => askFor\(i\)\);\n\s+else askFor\(i\);\n\s+\}, \[askFor\]\);/);
  assert.match(src, /onIntent=\{askForProject\}/);
  assert.doesNotMatch(src, /onIntent=\{askFor\}/);
});

test('signed in: under the frame, for a template the viewer is not a member of', () => {
  const { offersTemplateBar } = loadTsx(FRAME_BAR);
  const block = { enabled: true, options: [] };
  assert.equal(offersTemplateBar({ template: block, is_member: false }), true);
  assert.equal(offersTemplateBar({ template: block, is_member: true }), false, 'a member has the original to help build');
  assert.equal(offersTemplateBar({ template: null, is_member: false }), false, 'not a template');
  assert.equal(offersTemplateBar({ is_member: false }), false, 'a record that does not say is not a template');
  assert.equal(offersTemplateBar({ template: block }), false, 'membership not said: no bar');
  assert.equal(offersTemplateBar({ template: true, is_member: false }), false);
  assert.equal(offersTemplateBar({ template: [], is_member: false }), false);
  assert.equal(offersTemplateBar(null), false);
  const bar = read(FRAME_BAR);
  // The open app's own record says whether it is a template, and nothing is
  // asked about one that is not: a made-up app (`?shot=app-tone-dark`) has no
  // project, so that read answered 404 and logged an error on every such load.
  const { noteOpenRecord, openTemplateStore } = loadTsx('frontend/src/features/templates/open-record.js');
  assert.equal(openTemplateStore.get().slug, '');
  noteOpenRecord({ slug: 'organizer', template: block });
  assert.equal(openTemplateStore.get().slug, 'organizer');
  for (const other of [{ slug: 'chess', template: null }, { slug: 'chess', template: 'static' }, { slug: 'chess' }, null]) {
    noteOpenRecord({ slug: 'organizer', template: block });
    noteOpenRecord(other);
    assert.equal(openTemplateStore.get().slug, '', JSON.stringify(other));
  }
  assert.match(bar, /if \(open\.slug !== frame\.slug\) return null;\n\s+return <FrameBar key=/);
  assert.match(read('public/js/app-view.js'), /AppView\.appData = appData;\n(?:\s+\/\/.*\n)+\s+window\.UsernodeReact\?\.templates\?\.noteOpenRecord\?\.\(appData\);/);
  // Nothing before the frame is on screen, which is also what the prerender draws.
  assert.match(bar, /if \(!frame\.active \|\| !frame\.slug \|\| frame\.cover\?\.failed\) return null;/);
  assert.match(bar, /const record = useCachedCommunity\(slug\);\n\s+if \(!offersTemplateBar\(record\) \|\| !canMakeHere\(\)\) return null;/);
  assert.match(bar, /<TemplateUseBar slug=\{slug\} onUse=\{\(\) => \{ startFromTemplate\(\{ slug, name \}\); \}\} \/>/);
  // After the frame's host, so the frame is never re-keyed or moved, and ends above the bar.
  const island = read(ISLAND);
  assert.match(island, /<AppFrameHost \/>\n\s+\{\/\*[\s\S]*?\*\/\}\n\s+<TemplateFrameBar \/>\n\s+<\/div>/);
  assert.match(island, /className="hidden flex flex-col"/);
  // The prerender: the island draws its two halves and no bar.
  const html = renderComponent(ISLAND, 'AppViewIsland', {});
  assert.doesNotMatch(html, /data-template-bar/);
  assert.match(html, /^<div id="app-view" role="main" class="hidden flex flex-col" data-app-surface="platform"/);
});
