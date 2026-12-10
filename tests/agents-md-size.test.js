'use strict';

// Codex reads AGENTS.md only up to 32 KiB by default and drops the rest
// without a word (its config source: "Larger files are silently truncated to
// this size"). Homeroom's hosted workers run Codex, and so do people's own
// sessions, so a rule past that point never reaches them. The always-on rules
// stay under it; guidance for one area goes in that area's document, which
// AGENTS.md names section by section.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const LIMIT = 32 * 1024;

test('AGENTS.md stays under the 32 KiB Codex reads', () => {
  const bytes = Buffer.byteLength(read('AGENTS.md'), 'utf8');
  assert.ok(bytes <= LIMIT,
    `AGENTS.md is ${bytes} bytes, over ${LIMIT}: move guidance for one area into `
    + 'its document under docs/agents/ and name that section in AGENTS.md');
});

test('the documents AGENTS.md sends interface work to exist and hold the sections it names', () => {
  const agents = read('AGENTS.md');
  const docs = [...new Set(agents.match(/docs\/agents\/[a-z-]+\.md/g) || [])];
  assert.deepEqual(docs.sort(), ['docs/agents/brand.md', 'docs/agents/interface-design.md', 'docs/agents/product-map.md']);
  for (const doc of docs) assert.ok(fs.existsSync(path.join(root, doc)), `${doc} exists`);

  // A comment in the code that cites AGENTS.md by one of these names is sent
  // on by AGENTS.md's own list, so the list and the headings move together.
  const design = read('docs/agents/interface-design.md');
  for (const heading of [
    'One language, two surfaces — keep the boundary',
    'Type and colour on the platform shell — one scale, one accent',
    "The shell's dialogs",
    'The console is React — add a section the same way',
  ]) {
    assert.match(design, new RegExp(`^#+ ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), heading);
    const words = heading.split(' — ')[0].split(' ').join('\\s+');
    assert.match(agents, new RegExp(words), `AGENTS.md names "${heading}"`);
  }
  assert.match(read('docs/agents/product-map.md'), /^# Where things are on screen$/m);
  assert.match(read('docs/agents/brand.md'), /^## Colour: the palette and nothing else$/m);
});
