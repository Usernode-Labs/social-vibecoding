'use strict';

// #16: the line under a preview's bar. Since the preview's redesign (Nov
// 2026) it is the first-visit line under its header, put away for good on
// the device with Got it; the wording below is what it says until then.
//
// It used to read "Private preview. Only you can see this until the app's
// users vote your change in." Two things in it were wrong. Other members DO
// open a proposal's preview (to try a change before they vote), so "only
// you" was untrue; and the preview runs on its own copy of the app's
// database (services/staging.js clones it, staging-reap drops it), so
// anything added while trying it never reaches the live app, which the line
// never said. A first-time tester lost the data they entered in a preview
// with no warning.
//
// The line is worded by who the app is for: on a project that is just yours
// it goes live when you vote it in; anywhere else members try it before they
// vote. `solo` rides the staging store (false until a preview says
// otherwise, so the prerendered page carries the group wording), fed by
// stagingBridge.setAudience from AppView.swapToStaging, which
// tests/staging-iframe-identity.test.js drives.
//
// 10 Dec 2026: a thread's live draft (the editor, or "Edit a live preview")
// has nothing up for a vote yet, so its preview has a third line of its own:
// the changes so far, on a test version, to try before proposing them. The
// draft is the one live-draft-bar.tsx knows for the change the preview shows
// (useDraftForSession); once it is proposed, the two lines above are right
// again. Got it puts away whichever line it was: one flag on the device.
//
// The island is EXECUTED here (tests/lib/render-tsx.js) against the real
// store, handed to it as its './staging-store.js' import so the test and the
// component share one instance.
//
// Run with: node --test tests/staging-preview-banner.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const storeMod = loadTsx('frontend/src/features/staging/staging-store.js');
const overlay = loadTsx('frontend/src/features/staging/staging-overlay.tsx', {
  stubs: { './staging-store.js': storeMod },
});
const bridgeMod = loadTsx('frontend/src/features/staging/staging-bridge.js', {
  stubs: { './staging-store.js': storeMod },
});

const SOLO = "This is your change, not live yet: it goes live when you vote it in. Anything you add here stays in the preview.";
const GROUP = "Members try a change here before they vote. Anything you add here stays in the preview.";
const DRAFT = "This is a live preview of your changes so far, on a test version of the app. Try them here before you propose them.";

// What renderToStaticMarkup writes for the text: the apostrophe as an entity.
const html = (s) => s.replace(/'/g, '&#x27;');

function render() {
  return renderToHtml(createElement(overlay.StagingOverlay, {}));
}

test('the banner is worded for a group until a preview says the project is just yours', () => {
  bridgeMod.stagingBridge.setAudience(null);
  assert.equal(storeMod.stagingStore.get().solo, false);
  const out = render();
  assert.ok(out.includes(html(GROUP)), 'members can try it before they vote');
  assert.ok(!out.includes(html(SOLO)));
});

test('on a project that is just yours it goes live when you vote it in', () => {
  bridgeMod.stagingBridge.setAudience('solo');
  assert.equal(storeMod.stagingStore.get().solo, true);
  const out = render();
  assert.ok(out.includes(html(SOLO)), 'your change, your vote');
  assert.ok(!out.includes(html(GROUP)));
  bridgeMod.stagingBridge.setAudience('invited');
  assert.ok(render().includes(html(GROUP)), 'a private group is a group');
  bridgeMod.stagingBridge.setAudience('open');
  assert.ok(render().includes(html(GROUP)), 'and so is a public community');
});

test('neither wording claims only you can see it, and both say the data stays behind', () => {
  for (const audience of ['solo', 'invited', 'open', null]) {
    bridgeMod.stagingBridge.setAudience(audience);
    const out = render();
    assert.ok(!/Only you can see this/.test(out), `${audience}: other members open previews too`);
    assert.ok(!/Private preview/.test(out), `${audience}: nor is it private to you`);
    assert.ok(out.includes(html('Anything you add here stays in the preview.')),
      `${audience}: what you add in the preview is the preview's`);
  }
  assert.equal(overlay.previewBannerText(true), SOLO);
  assert.equal(overlay.previewBannerText(false), GROUP);
  bridgeMod.stagingBridge.setAudience(null);
});

test('a live draft\'s preview says it is the changes so far, to try before proposing them', () => {
  assert.equal(overlay.previewBannerText(true, true), DRAFT);
  assert.equal(overlay.previewBannerText(false, true), DRAFT);
  assert.equal(overlay.previewBannerText(true, false), SOLO, 'a change up for a vote keeps its line');
  const drafts = (globalThis.__usernodeLiveDrafts ||= { drafts: new Map(), listeners: new Set(), version: 0 });
  const draft = { id: 3, rootId: 9, sessionId: 55, state: 'open', live: 'live', edits: 0, app: { slug: 'sample', name: 'Sample' } };
  try {
    drafts.drafts.set(55, draft);
    storeMod.stagingStore.set({ open: true, sessionId: 55 });
    for (const audience of ['solo', 'open']) {
      bridgeMod.stagingBridge.setAudience(audience);
      const out = render();
      assert.ok(out.includes(html(DRAFT)), `${audience}: an open draft has nothing up for a vote yet`);
      assert.ok(!out.includes(html(SOLO)) && !out.includes(html(GROUP)), `${audience}: and says nothing about voting it in`);
    }
    // Proposed, the draft is a change up for a vote: its line is the change's.
    drafts.drafts.set(55, { ...draft, state: 'proposed', editable: true });
    bridgeMod.stagingBridge.setAudience('solo');
    assert.ok(render().includes(html(SOLO)));
    // Another change's preview is not the draft's.
    drafts.drafts.set(55, draft);
    storeMod.stagingStore.set({ sessionId: 56 });
    assert.ok(render().includes(html(SOLO)));
  } finally {
    drafts.drafts.delete(55);
    storeMod.stagingStore.set({ open: false, sessionId: null });
    bridgeMod.stagingBridge.setAudience(null);
  }
});

test('Got it puts away the draft\'s line with the others: one flag on the device', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'frontend/src/features/staging/staging-overlay.tsx'), 'utf8');
  assert.match(src, /<span id="staging-note" ref=\{noteRef\} className="staging-context-item">\s*<span>\{previewBannerText\(state\.solo, liveDraft\?\.state === 'open'\)\}<\/span>/);
  assert.match(src, /useHiddenClass\(noteRef, !noteShown\);/);
});
