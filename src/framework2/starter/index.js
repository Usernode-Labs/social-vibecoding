'use strict';

// Files installed by the existing project creator for an opted-in React tables project.

const fs = require('node:fs');
const path = require('node:path');
const designKit = require('../design-kit');

const FILES_DIR = path.join(__dirname, 'files');
// The worker links node_modules to its prepared toolchain. A trailing slash
// would ignore a local npm installation but let Git stage the worker's link.
const GITIGNORE = 'node_modules\n.homeroom/\n.tanstack/\nsrc/routeTree.gen.ts\nsrc/tables.gen.d.ts\n';

function walk(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push({ path: rel, content: fs.readFileSync(path.join(dir, entry.name), 'utf8') });
  }
  return out;
}

/** The starter's files, [{ path, content }] sorted by path. */
function starterFiles(template = [], projectName = null) {
  const files = walk(FILES_DIR);
  // Only the standalone smoke fixture omits the platform template. Its
  // default manifest matches the empty project created by app-creator.
  const generated = template.length ? JSON.parse(template.find(f => f.path === 'dapp.json').content) : { category: 'other' };
  const manifest = files.find(f => f.path === 'dapp.json');
  const declarations = JSON.parse(manifest.content);
  for (const key of ['name', 'description', 'category', 'icon', 'governance']) {
    if (generated[key] != null) declarations[key] = generated[key];
  }
  if (projectName) declarations.name = projectName;
  manifest.content = JSON.stringify(declarations, null, 2) + '\n';
  for (const file of template) {
    if (file.path.startsWith('design/') || file.path.startsWith('brand/') || file.path === '.claude/homeroom-canonical-repo') files.push(file);
  }
  // The look a project starts with, from the kit v1's starter has (design-kit.js):
  // its colour values, its "## Design" notes and the frontend-design skill.
  const file = (name) => files.find((f) => f.path === name);
  file('src/styles.css').content = file('src/styles.css').content.replace('/* DESIGN_TOKENS */\n', () => designKit.tokenBlocks());
  file('CLAUDE.md').content = file('CLAUDE.md').content.trimEnd() + '\n\n' + designKit.CLAUDE_SECTION + '\n';
  files.push(...designKit.skillFiles(), { path: '.gitignore', content: GITIGNORE });
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

module.exports = { FILES_DIR, starterFiles };
