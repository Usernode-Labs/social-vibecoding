#!/usr/bin/env node
'use strict';

// The brand palette guard's scanner (docs/agents/brand.md, "Colour: the
// palette and nothing else"). It lists every hex colour literal the shell's
// sources spell, so tests/brand-palette-guard.test.js can refuse a NEW one
// that is neither a brand colour nor already in use.
//
// It is a ratchet, not a clean-up: the shell spelled about 1,900 distinct
// literals when the guard arrived, and the baseline records them so today's
// code passes. A literal that leaves the code can leave the baseline with it
// (`--write` rewrites it from the sources); one that arrives must be a
// palette colour, or be added here on purpose, with the reason in the change.
//
// Run `node scripts/brand-palette.js --write` to record the baseline again.

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const BASELINE = path.join(root, 'tests', 'baselines', 'brand-palette-colours.json');

// docs/agents/brand.md's table, plus the two text-pair shades it names.
const PALETTE = new Set([
  'fffeea', 'ffee6f', '3090e1', 'a9cf97', // core
  'ffffff', 'fcfab3', '000000', 'b9b9b9', // secondary
  '2f8fe3', '9dc48c', // the blue and green that carry black text
]);

const SOURCE_DIRS = ['frontend/src', 'frontend/@'];
const SOURCE_FILES = ['public/css/app.css'];
const EXT = /\.(css|tsx?|jsx?|mjs)$/;

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (EXT.test(e.name)) out.push(p);
  }
  return out;
}

function sourceFiles() {
  const files = [];
  for (const d of SOURCE_DIRS) {
    const abs = path.join(root, d);
    if (fs.existsSync(abs)) walk(abs, files);
  }
  for (const f of SOURCE_FILES) {
    const abs = path.join(root, f);
    if (fs.existsSync(abs)) files.push(abs);
  }
  return files.sort();
}

// Comments cite pull requests and issues as "#7181", which reads as a hex
// colour. Drop block comments, and line comments that start a line or follow
// whitespace (so "https://" inside a string survives).
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[ \t])\/\/[^\n]*/g, '$1');
}

const HEX = /(?<![\w&#-])#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;

// "#abc" and "#abcd" are written out to six and eight digits, lower case, so
// one colour has one spelling in the baseline.
function normalise(hex) {
  const h = hex.toLowerCase();
  return h.length <= 4 ? h.split('').map((c) => c + c).join('') : h;
}

function isPalette(hex) {
  return PALETTE.has(hex.slice(0, 6));
}

// Every literal in the sources: Map of normalised hex to the files that use it.
function scan() {
  const found = new Map();
  for (const abs of sourceFiles()) {
    const text = stripComments(fs.readFileSync(abs, 'utf8'));
    for (const m of text.matchAll(HEX)) {
      const hex = normalise(m[1]);
      if (!found.has(hex)) found.set(hex, new Set());
      found.get(hex).add(path.relative(root, abs));
    }
  }
  return found;
}

function readBaseline() {
  return new Set(JSON.parse(fs.readFileSync(BASELINE, 'utf8')).colours);
}

function writeBaseline() {
  const colours = [...scan().keys()].filter((h) => !isPalette(h)).sort();
  const body = {
    about: 'Hex colours outside the brand palette that the shell already spelled. Written by `node scripts/brand-palette.js --write`; read by tests/brand-palette-guard.test.js. A new colour belongs in docs/agents/brand.md\'s palette, not here.',
    colours,
  };
  fs.writeFileSync(BASELINE, `${JSON.stringify(body, null, 0).replace(/","/g, '",\n"')}\n`);
  return colours.length;
}

module.exports = { PALETTE, BASELINE, scan, readBaseline, isPalette, normalise, stripComments };

if (require.main === module) {
  if (process.argv.includes('--write')) {
    const n = writeBaseline();
    console.log(`brand palette baseline: ${n} colours outside the palette recorded in ${path.relative(root, BASELINE)}`);
  } else {
    console.log('usage: node scripts/brand-palette.js --write');
  }
}
