'use strict';

// #6832: the fixed picture set a "steps" picture is drawn from. The client's
// list is the server's own, every drawing is a line drawing in currentColor
// with the one accent and nothing else (no fills, no ids, no outside image),
// and the three pictures are drawn by the one renderer under their own labels.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const diagram = require('../src/services/diagram');

test('#6832: the client keeps the server\'s picture set, and the kinds that use it', () => {
  const types = read('frontend/src/lib/diagram/types.ts');
  const m = types.match(/export const SCENES = \[([\s\S]*?)\] as const;/);
  assert.ok(m, 'the client has the picture set');
  const client = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.deepEqual(client, [...diagram.SCENES], 'the two lists are the same, in the same order');
  assert.match(types, /export const NONE_KINDS = \['seen', 'moment', 'steps'\] as const;/);
  assert.match(types, /export function isNonePicture/);
});

test('#6832: every picture in the set has one drawing, in currentColor, with no fill or id', () => {
  const scene = read('frontend/src/lib/diagram/scene.tsx');
  for (const pic of diagram.SCENES) {
    assert.ok(new RegExp(`'?${pic}'?: svg\\(`).test(scene), `${pic} has a drawing`);
  }
  // One drawing per name, and no name outside the set (a picture is chosen
  // from the list, never invented at a call site).
  const names = [...scene.matchAll(/^  '?([a-z-]+)'?: svg\(/gm)].map((x) => x[1]);
  assert.deepEqual(names.sort(), [...diagram.SCENES].sort());
  assert.match(scene, /stroke="currentColor"/);
  assert.doesNotMatch(scene, /fill="(?!none")/, 'no fill colour of its own');
  assert.doesNotMatch(scene, /id="|<image|href="/, 'no ids and nothing loaded from elsewhere');
  // The one second colour is the app's own accent token.
  assert.match(scene, /var\(--accent\)/);
});

test('#6832: the renderer draws the three pictures under their own labels, in the shell\'s tokens', () => {
  const renderer = read('frontend/src/lib/diagram/diagram.tsx');
  for (const kind of ['seen', 'moment', 'steps']) {
    assert.match(renderer, new RegExp(`d\\.kind === '${kind}' \\? <`), `${kind} is in Diagram's switch`);
  }
  assert.match(renderer, /t\('project:diagram\.moment\.now'\)/);
  assert.match(renderer, /t\('project:diagram\.steps\.retry'\)/);
  assert.match(renderer, /t\('project:diagram\.seen\.before'\)/);
  const labels = read('frontend/src/lib/diagram/types.ts');
  assert.match(labels, /seen: 'project:diagram\.kind\.seen'/);
  assert.match(labels, /moment: 'project:diagram\.kind\.moment'/);
  assert.match(labels, /steps: 'project:diagram\.kind\.steps'/);
  // The CSS adds no stock colour beside the platform's own tokens.
  const css = read('public/css/app.css');
  const at = css.indexOf('.dev-ws-diagram-seen, .dev-ws-diagram-moment');
  assert.ok(at > 0, 'the picture rules are there');
  const block = css.slice(css.indexOf('.dev-ws-diagram-seen, .dev-ws-diagram-moment'), css.indexOf('/* Mermaid:', at));
  assert.doesNotMatch(block, /gray-\d|indigo-\d|#[0-9a-fA-F]{3,6}\b/, 'no stock hue and no hex of its own');
  assert.match(block, /var\(--accent-tint\)/);
  assert.match(block, /@media \(max-width: 419px\)[\s\S]*?\.dev-ws-diagram-seen-sides \{ grid-template-columns: minmax\(0, 1fr\); \}/,
    'the two sides stack on a narrow card');
});

test('#6832: a "no visible change" with no picture counts as incomplete, and the bot picks seen, then moment, then steps', () => {
  const tools = read('src/services/mcp-tools.js');
  assert.match(tools, /incomplete = \['no_picture'\];/);
  assert.match(tools, /diagramContract\.NONE_KINDS\.includes\(kind\)/);
  // The order, in the three places that tell the bot.
  const live = read('src/services/homeroom-bot-live.js');
  const charter = read('src/services/mcp-charter.js');
  const conventions = read('src/prompts/app-conventions.md');
  for (const [name, src] of [['the build lines', live], ['the charter', charter], ['the app conventions', conventions]]) {
    const seen = src.indexOf('"seen"') >= 0 ? src.indexOf('"seen"') : src.indexOf('`seen`');
    const moment = Math.max(src.indexOf('"moment"'), src.indexOf('`moment`'));
    const steps = Math.max(src.indexOf('"steps"'), src.indexOf('`steps`'));
    assert.ok(seen > 0 && moment > seen && steps > moment, `${name} name seen, then moment, then steps`);
  }
});

test('#6832: on a 390px phone a five-step row fits the card, with no sideways scroll', () => {
  const css = read('public/css/app.css');
  const m = css.match(/@media \(max-width: 419px\) \{[\s\S]*?\.dev-ws-diagram-step-caption \{[^}]*\}[\s\S]*?\n\}/);
  assert.ok(m, 'the narrow block exists');
  const block = m[0];
  assert.match(block, /\.dev-ws-diagram-step-pic \{ width: 56px; \}/);
  assert.match(block, /\.dev-ws-diagram-steps \{ gap: 12px; \}/);
  assert.match(block, /\.dev-ws-diagram-step-pic > svg \{ width: 32px; height: 32px; \}/);
  assert.match(block, /\.dev-ws-diagram-step-caption \{[^}]*overflow-wrap: anywhere;/,
    'a caption wraps rather than pushing its column wider');
});

test('request 7164: on a phone a steps picture is one column, a step a row across the card', () => {
  const css = read('public/css/app.css');
  const m = css.match(/@media \(max-width: 767\.98px\) \{\n  \.dev-ws-diagram-steps-two[\s\S]*?\n\}/);
  assert.ok(m, 'the phone block exists');
  const block = m[0];
  // Before over After, with no hairline or inset left from the two columns.
  assert.match(block, /\.dev-ws-diagram-steps-two \{ display: flex; flex-direction: column; gap: 12px; \}/);
  assert.match(block, /\.dev-ws-diagram-steps-row \+ \.dev-ws-diagram-steps-row \{ padding-inline-start: 0; border-inline-start: 0; \}/);
  // The steps run down, never side by side.
  assert.match(block, /\.dev-ws-diagram-steps \{ flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: 10px; \}/);
  // A step is as wide as the card: its drawing on the start edge, its words beside it.
  assert.match(block, /\.dev-ws-diagram-step-pic \{[^}]*width: auto; min-width: 0; max-width: none; min-height: 32px; padding-inline-start: 44px; text-align: start;/);
  assert.match(block, /\.dev-ws-diagram-step-pic > svg \{ position: absolute; inset-inline-start: 0; top: 0; width: 32px; height: 32px; margin: 0; \}/);
  assert.doesNotMatch(block, /\b(?:left|right)\b/, 'no physical side');
  // It comes after the 419px and 420px blocks, so it wins over both.
  assert.ok(css.indexOf(m[0]) > css.indexOf('@media (min-width: 420px) {\n  .dev-ws-diagram-steps-two'));
});

test('request 7164: a change\'s More on a request\'s page is a 32px disc with a 44px tap area', () => {
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-thread-change-menu \{[^}]*width: 32px; height: 32px;/, 'the disc is drawn as it was');
  assert.match(css, /\.dev-thread-change-menu \{ position: relative; \}\n\.dev-thread-change-menu::after \{ content: ""; position: absolute; inset: -6px; \}/,
    '32 + 6 + 6 = 44');
});

test('from 420px a steps picture sets Before beside After, each step as wide as its words', () => {
  const css = read('public/css/app.css');
  const m = css.match(/@media \(min-width: 420px\) \{\n  \.dev-ws-diagram-steps-two[\s\S]*?\n\}/);
  assert.ok(m, 'the wide block exists');
  const block = m[0];
  // Two equal columns in one row; in a grid the start side is Before, and
  // right to left that is the right.
  assert.match(block, /\.dev-ws-diagram-steps-two \{ display: grid; grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\); column-gap: 24px; \}/);
  assert.match(block, /\.dev-ws-diagram-steps-row \{ min-width: 0; \}/, 'a side of five steps wraps inside its half');
  // A hairline before After, logical so it flips with the direction.
  assert.match(block, /\.dev-ws-diagram-steps-row \+ \.dev-ws-diagram-steps-row \{ padding-inline-start: 24px; border-inline-start: 1px solid var\(--app-sheet-line\); \}/);
  // A step is 88px to 15rem, on the start edge.
  assert.match(block, /\.dev-ws-diagram-step-pic \{ width: auto; min-width: 88px; max-width: 15rem; flex: 0 1 auto; text-align: start;/);
  assert.match(block, /\.dev-ws-diagram-step-pic > svg \{ margin: 0; \}/);
  assert.doesNotMatch(block, /\b(?:left|right)\b/, 'no physical side');
  // The narrow block still comes first and still stacks the rows.
  assert.ok(css.indexOf('@media (max-width: 419px) {\n  .dev-ws-diagram-steps { gap: 12px; }') < css.indexOf(m[0]));
  assert.match(css, /\.dev-ws-diagram-steps-row \{ display: flex; flex-direction: column; gap: 6px; \}/);
  assert.match(css, /\.dev-ws-diagram-step-pic \{ width: 88px; flex: none; text-align: center; \}/);
});

// A seen side's sentence, shown whole: one paragraph that wraps in its box,
// whether it was sent as `text` or stored as two lines that are one sentence.
test('the client reads a seen side\'s paragraph by the server\'s own rule', () => {
  const { loadTsx } = require('./lib/render-tsx');
  const lib = loadTsx('frontend/src/lib/diagram/types.ts');
  const { CONTINUES } = require('./fixtures/seen-sentences');
  for (const [lines, joined, why] of CONTINUES) {
    const side = { title: 'T', lines };
    assert.deepEqual({ ...lib.seenBody(side) }, { ...diagram.seenBody(side) }, `${why}: the same as the server`);
    assert.equal(lib.seenBody(side).text !== null, joined, why);
  }
  for (const parts of [['Saved.', 'Reload'], ['Wait,', 'then go'], ['Status:', 'failed'], ['A', '', 'B']]) {
    assert.equal(lib.sayInOrder(parts), diagram.sayInOrder(parts), parts.join(' | '));
  }
  const whole = 'A community cookbook with an AI cook for your time, intended effort and ingredients.';
  const base = { version: 1, kind: 'seen', where: 'The card', look: 'notice', before: { title: 'Old', lines: ['Short.'] } };
  assert.deepEqual(lib.readDiagram({ ...base, after: { title: 'New', text: whole } }).after, { title: 'New', text: whole });
  assert.equal(lib.readDiagram({ ...base, after: { title: 'New', text: 'x'.repeat(281) } }), null, 'over 280 draws nothing');
  assert.equal(lib.readDiagram({ ...base, after: { title: 'New', text: whole, lines: ['x'] } }), null, 'never both');
  assert.match(read('frontend/src/lib/diagram/types.ts'), /export type SeenSide = \{ title: string; lines\?: string\[\]; text\?: string \};/);
});

test('a seen paragraph is drawn as one block, and said with no stop in the middle', () => {
  const { renderComponent } = require('./lib/render-tsx');
  const d = {
    version: 1, kind: 'seen', where: 'The project’s card sentence', look: 'notice',
    before: { title: 'RecipeBot', lines: ['A cookbook for your kitchen.', 'Ask the cook anything.'] },
    after: { title: 'RecipeBot', lines: ['A community cookbook with an AI cook for your time,', 'intended effort and ingredients.'] },
  };
  const html = renderComponent('frontend/src/lib/diagram/diagram.tsx', 'Diagram', { d, source: 'author' });
  const after = html.slice(html.indexOf('data-side="after"'));
  const before = html.slice(html.indexOf('data-side="before"'), html.indexOf('data-side="after"'));
  assert.equal((after.match(/dev-ws-diagram-seen-line/g) || []).length, 1, 'one block, not a row a line');
  assert.match(after, /class="dev-ws-diagram-seen-line dev-ws-diagram-seen-text">A community cookbook with an AI cook for your time, intended effort and ingredients\.</);
  // Two statements keep a row each, as before.
  assert.equal((before.match(/class="dev-ws-diagram-seen-line"/g) || []).length, 2);
  const label = html.match(/aria-label="([^"]*)"/)[1];
  assert.match(label, /After: RecipeBot\. A community cookbook with an AI cook for your time, intended effort and ingredients\.$/);
  assert.doesNotMatch(label, /,\.|\.\./);
  // Sent whole, it is drawn the same.
  const sent = renderComponent('frontend/src/lib/diagram/diagram.tsx', 'Diagram', {
    d: { ...d, after: { title: 'RecipeBot', text: 'A community cookbook with an AI cook for your time, intended effort and ingredients.' } }, source: 'author',
  });
  assert.equal(sent, html);
  const css = read('public/css/app.css');
  const block = css.slice(css.indexOf('.dev-ws-diagram-seen, .dev-ws-diagram-moment'), css.indexOf('.dev-ws-diagram-moment-events'));
  assert.match(block, /\.dev-ws-diagram-seen-text \{ text-wrap: pretty; \}/);
});
