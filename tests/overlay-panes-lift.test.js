'use strict';

// Shared frosted material, bounded shadows and delayed closed-pane visibility.
// Executable animation, stacking and hit-testing coverage is in
// browser/overlay-scrim.mjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const APP_CSS = read('public/css/app.css');

const NOTIFICATIONS = read('frontend/src/features/notifications/notifications-sheet.tsx');
const SWITCHER = read('frontend/src/features/app-context/app-context-sheet.tsx');

/**
 * The panes, by the id each one's root carries.
 *
 * TWO, where there were three: #improve-panel retired (#2718 review) and its
 * two actions are rows of the switcher below. The rules this file pins are
 * about the LADDER these surfaces share, so a retired pane simply leaves the
 * list — what it must not do is leave its CSS behind, which the sweep at the
 * end of this file checks.
 */
const PANES = [
  { id: 'notifications-sheet', src: NOTIFICATIONS, overlay: 'notifications-sheet-overlay' },
  { id: 'apps-switcher-sheet', src: SWITCHER, overlay: 'apps-switcher-overlay' },
];

const rule = (sel) => {
  const at = APP_CSS.indexOf(`\n${sel} {`);
  assert.ok(at > 0, `${sel} must exist`);
  return APP_CSS.slice(at, APP_CSS.indexOf('\n}', at + 1));
};

/**
 * The `max-width: 639.98px` rule for a pane — the one nested block declaring
 * `#<id>` whose body slides the panel up from the floor. Selected by content
 * rather than by counting occurrences: every one of these ids is declared in
 * three or four places (a base rule, a dropdown or rail rule, a kit-adopted
 * rule), and an index-based pick silently follows the wrong one the next time
 * a block is added above it.
 */
const bottomSheetRule = (id) => {
  // The selector may be grouped — the bell's block still carries the retired
  // #messages-sheet alongside it — so the head runs to the brace.
  const re = new RegExp(`\\n  #${id}[,\\s][^{]*\\{`, 'g');
  const hits = [];
  for (let m = re.exec(APP_CSS); m; m = re.exec(APP_CSS)) {
    const body = APP_CSS.slice(m.index, APP_CSS.indexOf('\n  }', m.index));
    if (body.includes('translateY(100%)')) hits.push(body);
  }
  assert.equal(hits.length, 1, `#${id} must have exactly one bottom-sheet rule`);
  return hits[0];
};

/** The class string on the root element carrying `id`. */
const rootClass = (src, id) => {
  const m = new RegExp(`id="${id}"[\\s\\S]{0,800}?className=\\{?'?"?([^"']*)`).exec(src);
  assert.ok(m, `located the class string on #${id}`);
  return m[1];
};

// ── The surface ────────────────────────────────────────────────────────

test('all three panes wear the lift and the one shared pane surface', () => {
  for (const { id, src } of PANES) {
    const cls = rootClass(src, id);
    assert.match(cls, /\bdc-lift\b/, `#${id} takes the lift's geometry`);
    assert.match(cls, /\bdc-lift-panel\b/, `#${id} takes the shared pane surface`);
    assert.doesNotMatch(cls, /\bdc-lift-session\b/,
      `#${id} reads .dc-lift-panel, which is that glass PLUS the cast dim`);
  }
});

test('the pane surface is GLASS, the same the dev screen wears', () => {
  const panel = rule('.dc-lift-panel');
  assert.match(panel, /background-color: var\(--dc-sheet-fill\)/,
    'the translucent fill, not the opaque --dc-sheet');
  assert.match(panel, /backdrop-filter: var\(--dc-frost\)/, 'and it frosts');
  // Safari has shipped this prefixed for years; dropping it turns the glass
  // into an unblurred wash there, which is worse than either end state.
  assert.match(panel, /-webkit-backdrop-filter: var\(--dc-frost\)/);
});

test('panes keep bounded lift shadows and an owned cutout decoration', () => {
  assert.match(rule('.dc-lift-panel'), /box-shadow: var\(--dc-lift-shadow\);/);
  assert.doesNotMatch(APP_CSS, /100vmax/);
  assert.match(rule('.overlay-scrim'), /pointer-events: none/);
  for (const { id, overlay, src } of PANES) {
    assert.ok(src.includes(`<OverlayScrim panelId="${id}" backdropId="${overlay}" />`));
  }
});

test('closed panes hide only after exit and kit adoption owns its own lifetime', () => {
  const shut = rule('.dc-lift-panel:not([data-open]):not(.platform-sheet-adopted)');
  assert.match(shut, /visibility: hidden/);
  assert.match(shut, /visibility 0s linear 200ms/);
  assert.match(shut, /opacity 0s linear 200ms/);
  assert.match(shut, /transform 200ms/);
  assert.match(rule('.dc-lift-panel'), /visibility: visible/);
});

test('the declared feedback text checks open their pane before reading it', () => {
  const manifest = JSON.parse(read('dapp.json'));
  // WHICH PANE IT IS HAS CHANGED THREE TIMES; the rule has not. #2718 moved
  // Give feedback out of the Improve panel into the app's menu, so the pane
  // to open was the MENU's; its review moved the control back to a button in
  // a well; and that well is in the menu, because the review then retired the
  // panel outright. Either way a text check that reads a LIFTED pane must ask
  // for that pane to be presented, or it reads an empty root — which is the
  // whole point of this test and the reason it is written against the
  // manifest rather than against one check's name.
  //
  // `?shot=improve` and `?shot=app-context` both open that one pane now (see
  // App._openImproveShot), so either name is a pane that is actually up.
  // The button says "Suggest an improvement" since the UI overhaul (it was "Give
  // feedback"); the hub's ⋯ has a row of the same words, which is not this
  // pane, so the checks are the ones that read the button itself.
  const checks = manifest.tests.filter((t) => t.expectText === 'Suggest an improvement'
    && /#improve-row-feedback/.test(t.expectSelector || ''));
  assert.equal(checks.length, 3, 'the menu button\'s text checks must exist');
  for (const check of checks) {
    assert.match(check.path, /shot=(improve|app-context)/,
      `${check.name} opens the pane it reads`);
    assert.match(check.expectSelector, /#apps-switcher-sheet\[data-open\]/);
  }
});

test('the backdrops stay, transparent — they are the click target', () => {
  // They own pointer-events and dismiss-on-click, which the shadow does not
  // take over. What they no longer do is paint, because painting is what put
  // the dim inside the pane's backdrop.
  for (const { id, src: file, overlay } of PANES) {
    const m = new RegExp(`id="${overlay}"[\\s\\S]{0,400}?className="([^"]*)"`).exec(file);
    assert.ok(m, `#${overlay} must still be rendered`);
    assert.match(m[1], /fixed inset-0 z-40/, `#${overlay} still covers the page`);
    assert.doesNotMatch(m[1], /bg-black/,
      `#${overlay} must not paint the dim — #${id} casts it instead`);
    // The Homeroom menu's and Notifications' taps are the Sheet's scrim rule
    // now (lib/sheet.ts), spread onto the overlay.
    assert.match(file, new RegExp(`id="${overlay}"[\\s\\S]{0,400}?onClick=\\{close\\}|`
      + `id="${overlay}"[\\s\\S]{0,400}?onClick=|`
      + `id="${overlay}"[\\s\\S]{0,400}?\\{\\.\\.\\.sheet\\?\\.scrimProps\\}`), 'and still dismisses on click');
  }
});

test('the pane is solid on every platform and the dim survives', () => {
  // It floats over the page and nothing blurs any more (app.css "No glass,
  // on any platform"), so it is the plane colour made solid, after the rule
  // it overrides. The scrim is a shadow, not a filter, so only the fill moves.
  const at = APP_CSS.indexOf('.dc-lift-panel { background-color: var(--dc-sheet-solid); }');
  assert.ok(at > APP_CSS.indexOf('.dc-lift-panel {'), 'the solid fill follows the panel rule');
  assert.match(rule('.dc-lift-panel'), /box-shadow: var\(--dc-lift-shadow\)/, 'the lift shadow stays');
});

test('the dev screen keeps its glass — this change does not reach it', () => {
  // .dc-lift-session and .dc-lift-strip sit over the page wallpaper, which is
  // something worth seeing through. Flattening them was never the ask.
  for (const sel of ['.dc-lift-strip', '.dc-lift-session']) {
    const r = rule(sel);
    assert.match(r, /background-color: var\(--dc-(strip|sheet)-fill\)/,
      `${sel} keeps its translucent fill`);
    assert.match(r, /backdrop-filter: var\(--dc-frost\)/, `${sel} keeps its blur`);
  }
});

test('no pane keeps the pre-lift panel look', () => {
  for (const { id, src } of PANES) {
    const cls = rootClass(src, id);
    for (const dead of [/\bbg-white\b/, /\bdark:bg-zinc-900\b/, /\bshadow-2xl\b/,
      /\bborder-zinc-200\b/, /\bdark:border-zinc-700\b/]) {
      assert.doesNotMatch(cls, dead,
        `#${id} still carries ${dead} — the lift supplies fill, hairline and shadow`);
    }
  }
});

// ── The shape, which differs by how each pane docks ────────────────────

test('the rail rounds the one corner that is a corner of anything', () => {
  // An edge rail runs floor to ceiling against the display's inline end, so
  // three of its four corners sit on an edge. `.dc-lift` ships the floor-docked
  // shape (1.75rem 1.75rem 0 0) and each rail restates its own, logically, so
  // the one rounded corner sits at the inline start in either reading
  // direction.
  //
  // THERE WERE TWO. #improve-panel was the other, and it retired (#2718
  // review) with every rule that drew it; the bell's sheet is the idiom's
  // remaining tenant, and the app menu below is deliberately not one.
  for (const id of ['notifications-sheet']) {
    const r = rule(`#${id}`);
    assert.match(r,
      /border-start-start-radius: 1\.75rem; border-start-end-radius: 0; border-end-end-radius: 0; border-end-start-radius: 0;/,
      `#${id}'s desktop shape is the inline-start corner only`);
    assert.match(r, /border-inline-start/, `#${id} draws its inline-start hairline`);
  }
});

test('the app menu keeps the menu shape it earned, and only takes the surface', () => {
  // It hangs off the chip that opens it rather than docking to an edge, so
  // all four of its corners are real and none of them is the lift's 28px.
  // --un-radius-card and --brand-line tie it to the chip's own ring; the
  // pane style is the fill and the shadow here, not the outline.
  const at = APP_CSS.indexOf('#apps-switcher-sheet {', APP_CSS.indexOf('@media (min-width: 640px)'));
  assert.ok(at > 0, 'located the dropdown rule');
  const dropdown = APP_CSS.slice(at, APP_CSS.indexOf('\n  }', at));
  assert.match(dropdown, /border-radius: 0\.75rem/, 'the kit menu radius stays');
  assert.match(dropdown, /border-color: var\(--brand-line\)/, 'the brand hairline stays');
  assert.doesNotMatch(dropdown, /1\.75rem/, 'it must not adopt the docked radius');
});

test('both bottom sheets round to the same 1.75rem, by reading it', () => {
  // Below sm every one of these is a bottom sheet docked to the floor, which
  // is the shape `.dc-lift` itself ships — so they agree on the number.
  // The bell used to restate it with `!important` to beat a stale `1rem` in
  // its own geometry block; that block says 1.75rem now, so the override is
  // gone and there is one declaration per pane rather than two.
  //
  // THREE, until #improve-panel retired with its panel (#2718 review).
  for (const id of ['apps-switcher-sheet', 'notifications-sheet']) {
    const sheet = bottomSheetRule(id);
    assert.match(sheet, /border-start-start-radius: 1\.75rem/, `#${id}'s inline-start corner`);
    assert.match(sheet, /border-start-end-radius: 1\.75rem/, `#${id}'s inline-end corner`);
    assert.match(sheet, /transform: translateY\(100%\)/,
      `#${id} is the bottom-sheet rule, not some other block that mentions it`);
  }
  assert.doesNotMatch(APP_CSS, /border-(?:start-start|top-left)-radius: [^;]*!important/,
    'no pane needs an !important to win its own top corner any more');
});

// ── The kit path ───────────────────────────────────────────────────────

test('an adopted pane lets the kit own the surface', () => {
  // On touch the native kit presents these elements inside its own sheet and
  // `.platform-sheet-adopted` flattens the fixed chrome. That rule carries
  // `!important`, so nothing here may out-rank it with an `!important` of its
  // own — which the bell's desktop radius used to do.
  const adopted = rule('.platform-sheet-adopted');
  for (const prop of ['border', 'border-radius', 'box-shadow', 'background']) {
    assert.match(adopted, new RegExp(`${prop}: [^;]*!important`),
      `the kit sheet owns ${prop}`);
  }
  const desktop = APP_CSS.slice(APP_CSS.indexOf('#notifications-sheet { border-color'));
  const block = desktop.slice(0, desktop.indexOf('.notifications-row'));
  assert.doesNotMatch(block, /!important/,
    'the bell no longer overrides the kit with !important');
});
