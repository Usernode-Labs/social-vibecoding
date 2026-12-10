// test:changed: always (the shell's CSS and frontend, for colours outside the brand; scripts/test-changed.js)
//
// A guard for the brand palette in `docs/agents/brand.md`.
//
// Every colour written into the shell's stylesheets or the frontend source
// must be either one of the eight brand colours or one the tree already used
// when this guard was added. The second half is a BASELINE, not an
// endorsement: today's screens are drawn from the overridden zinc and violet
// scales and carry hundreds of small tints, and this guard only exists to
// stop NEW ones appearing by accident. Removing a colour never fails; a
// colour that stops being used stays in the baseline.
//
// Add a colour on purpose by adding it to `tests/baselines/brand-palette.json`
// in the same change and saying why in the commit. That is the point: the
// decision is visible in the diff instead of buried in a class string.
//
// Named Tailwind colour classes (`bg-zinc-100`, `text-violet-500`) are not
// matched. Another guard already keeps those to the platform's scales; this
// one is about colour VALUES that are written out.
//
// Run with: node --test tests/brand-palette.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const BASELINE = path.join(root, 'tests', 'baselines', 'brand-palette.json');

// The brand, exactly as `docs/agents/brand.md` writes it.
const BRAND = [
  '#fffeea', // cream
  '#ffee6f', // yellow
  '#3090e1', // blue
  '#a9cf97', // green
  '#ffffff', // white
  '#fcfab3', // pale yellow
  '#000000', // black
  '#b9b9b9', // grey
];

// ── Sources ──────────────────────────────────────────────────────────────

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules') continue;
      walk(p, out);
    } else if (/\.(ts|tsx|js|css|html)$/.test(e.name) && !e.name.includes('.generated.')) {
      out.push(p);
    }
  }
  return out;
}

function sourceFiles() {
  const dirs = [
    path.join(root, 'frontend', 'src'),
    path.join(root, 'frontend', '@', 'components', 'ui'),
  ];
  for (const d of dirs) assert.ok(fs.existsSync(d), `the guard's source directory is missing: ${d}`);
  const singles = ['styles/tailwind-input.css', 'public/css/app.css'];
  for (const s of singles) assert.ok(fs.existsSync(path.join(root, s)), `the guard's source file is missing: ${s}`);
  return [
    ...singles.map((s) => path.join(root, s)),
    ...walk(dirs[0]),
    ...walk(dirs[1]),
  ];
}

// ── Comments ─────────────────────────────────────────────────────────────
//
// Blanked, not removed, so a match keeps the line number it has in the file.
// An issue number in prose (`#938`) is not a colour.

const blank = (s) => s.replace(/[^\n]/g, ' ');

function stripComments(text, kind) {
  let out = text;
  if (kind === 'css') {
    out = out.replace(/\/\*[\s\S]*?\*\//g, blank);
  } else if (kind === 'html') {
    out = out.replace(/<!--[\s\S]*?-->/g, blank);
  } else {
    // The same stripping `tests/theme-ink-guards.test.js` uses for scripts.
    out = out
      .replace(/\/\*[\s\S]*?\*\//g, blank)
      .replace(/(^|[^:])\/\/[^\n]*/g, (m, lead) => lead + blank(m.slice(lead.length)))
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, blank);
  }
  return out;
}

// ── Colours ──────────────────────────────────────────────────────────────

const HEX = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w])/g;
const CALL = /\b(rgba?|hsla?)\(([^)]*)\)/gi;

function expandHex(hex) {
  const body = hex.slice(1).toLowerCase();
  if (body.length === 3 || body.length === 4) {
    return '#' + body.split('').map((c) => c + c).join('');
  }
  return '#' + body;
}

function numberPart(s) {
  const m = /^\d{1,3}$/.exec(s);
  return m ? Number(s) : null;
}

function alphaPart(s) {
  if (/^100%$/.test(s)) return '1';
  if (/^\.\d+$/.test(s)) return `0${s}`;
  if (/^(?:\d+(?:\.\d+)?|\d+\.)$/.test(s)) return String(Number(s));
  return s;
}

function normaliseCall(fn, args) {
  const parts = args.replace(/[\/,]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const name = fn.toLowerCase();
  if (name === 'rgb' || name === 'rgba') {
    const [r, g, b] = [numberPart(parts[0]), numberPart(parts[1]), numberPart(parts[2])];
    if (r === null || g === null || b === null) return null;
    const alpha = parts[3];
    if (alpha === undefined || alphaPart(alpha) === '1') {
      return '#' + [r, g, b].map((n) => Math.min(255, n).toString(16).padStart(2, '0')).join('');
    }
    return `rgba(${r},${g},${b},${alphaPart(alpha)})`;
  }
  // hsl / hsla: keep the components, collapse the whitespace. A percentage or
  // an angle has to survive as written for the colour to mean the same thing.
  if (!/^-?\d/.test(parts[0])) return null;
  const short = parts.length === 4 || name === 'hsla' ? 'hsla' : 'hsl';
  return `${short}(${parts.join(',')})`;
}

function coloursIn(text) {
  const found = [];
  const hexes = [];
  for (const m of text.matchAll(HEX)) {
    hexes.push({ index: m.index, value: expandHex(m[0]) });
  }
  const calls = [];
  for (const m of text.matchAll(CALL)) {
    const value = normaliseCall(m[1], m[2]);
    if (value) calls.push({ index: m.index, value });
  }
  found.push(...hexes, ...calls);
  return found.sort((a, b) => a.index - b.index);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function isBrand(colour) {
  if (BRAND.includes(colour)) return true;
  // A brand colour at any alpha is still the brand.
  if (/^#[0-9a-f]{8}$/.test(colour)) return BRAND.includes(colour.slice(0, 7));
  const m = /^rgba?\((\d+),(\d+),(\d+)(?:,[^)]+)?\)$/.exec(colour);
  if (m) {
    const hex = '#' + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('');
    return BRAND.includes(hex);
  }
  return false;
}

function readBaseline() {
  const raw = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  return new Set(raw.colours);
}

function scan() {
  const results = [];
  for (const file of sourceFiles()) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const ext = path.extname(file).slice(1);
    const kind = ext === 'css' ? 'css' : ext === 'html' ? 'html' : 'script';
    const text = stripComments(fs.readFileSync(file, 'utf8'), kind);
    for (const { index, value } of coloursIn(text)) {
      results.push({ path: rel, line: lineOf(text, index), colour: value });
    }
  }
  return results;
}

// ── 1. The guard ─────────────────────────────────────────────────────────

test('no colour outside the brand palette and the recorded baseline', () => {
  const baseline = readBaseline();
  const offenders = scan().filter((c) => !isBrand(c.colour) && !baseline.has(c.colour));
  const lines = offenders.map((c) => `${c.path}:${c.line} ${c.colour}`);
  assert.deepEqual(
    lines,
    [],
    'These colour values are neither a brand colour nor in tests/baselines/brand-palette.json:\n'
      + lines.join('\n')
      + '\nUse a brand colour from docs/agents/brand.md, or add the value to the baseline in'
      + ' this change and say why in the commit.',
  );
});

// ── 2. The matcher ───────────────────────────────────────────────────────

test('the matcher reads written colours and ignores prose', () => {
  assert.deepEqual(coloursIn('#fff').map((c) => c.value), ['#ffffff']);
  assert.deepEqual(coloursIn('#FFF8').map((c) => c.value), ['#ffffff88']);
  assert.deepEqual(coloursIn('rgba(0, 0, 0, .5)').map((c) => c.value), ['rgba(0,0,0,0.5)']);
  assert.deepEqual(coloursIn('rgb(255 241 232 / 0.5)').map((c) => c.value), ['rgba(255,241,232,0.5)']);
  assert.deepEqual(coloursIn('rgb(255,241,232)').map((c) => c.value), ['#fff1e8']);
  assert.deepEqual(coloursIn('bg-[#3090E1]').map((c) => c.value), ['#3090e1']);

  // A comment is not a colour, so an issue number never trips the guard.
  assert.deepEqual(coloursIn(stripComments('/* fixed in #938 */', 'css')), []);
  assert.deepEqual(coloursIn(stripComments('// fixed in #938', 'script')), []);
  // An HTML entity and a channel name are not colours either.
  assert.deepEqual(coloursIn('&#123; and #general'), []);
});

// ── 3. The brand list ────────────────────────────────────────────────────

test('the brand list is exactly the eight colours the brand doc gives', () => {
  assert.equal(BRAND.length, 8);
  assert.equal(new Set(BRAND).size, 8);
  const brandDoc = fs.readFileSync(path.join(root, 'docs', 'agents', 'brand.md'), 'utf8');
  for (const colour of BRAND) {
    assert.ok(brandDoc.includes(colour), `docs/agents/brand.md no longer mentions ${colour}`);
  }
  // A brand colour at any alpha counts as brand.
  assert.ok(isBrand('#3090e1'));
  assert.ok(isBrand('#3090e180'));
  assert.ok(isBrand('rgba(48,144,225,0.2)'));
  assert.ok(!isBrand('#3090e2'));
});
