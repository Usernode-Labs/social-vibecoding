'use strict';

// The empty tables project used by Homeroom project creation.
// The files are under files/, as they land in the project. The stylesheet's
// two inputs are not copied there: they are template.js's own, so the
// frontend build (frontend-build.js), which compiles only with the
// starter's tailwind.config.js, never refuses a project made from here.
//
//   starterFiles()          [{ path, content }] in path order

const fs = require('node:fs');
const path = require('node:path');

const FILES_DIR = path.join(__dirname, 'files');
// From template.js, byte for byte.
const FROM_TEMPLATE = Object.freeze(['tailwind.config.js', 'styles/tailwind-input.css']);
const GITIGNORE = 'public/tailwind.css\nnode_modules/\n.homeroom/\n';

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
function starterFiles(template = require('../../services/template').getTemplateFiles('App', 'app', 'postgres://unused/unused')) {
  const files = walk(FILES_DIR);
  for (const p of FROM_TEMPLATE) {
    const f = template.find((t) => t.path === p);
    if (!f) throw new Error(`template.js has no ${p}`);
    files.push({ path: p, content: f.content });
  }
  const generated = JSON.parse(template.find(f => f.path === 'dapp.json').content);
  const manifest = files.find(f => f.path === 'dapp.json');
  const declarations = JSON.parse(manifest.content);
  for (const key of ['name', 'description', 'category', 'icon', 'governance']) {
    if (generated[key] != null) declarations[key] = generated[key];
  }
  manifest.content = JSON.stringify(declarations, null, 2) + '\n';
  for (const file of template) {
    if (file.path.startsWith('design/') || file.path.startsWith('brand/') || file.path === '.claude/homeroom-canonical-repo') files.push(file);
  }
  files.push({ path: '.gitignore', content: GITIGNORE });
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

module.exports = { FILES_DIR, starterFiles };
