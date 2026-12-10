'use strict';

// The members-only checklist shared by project creation and the CLI.
// The files are under files/, as they land in the project. The stylesheet's
// two inputs are not copied there: they are template.js's own, so the
// frontend build (frontend-build.js), which compiles only with the
// starter's tailwind.config.js, never refuses a project made from here.
//
//   starterFiles()          [{ path, content }] in path order
//   writeStarter(dir)       writes them into a new or empty directory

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
  const checklist = JSON.parse(manifest.content);
  for (const key of ['name', 'description', 'category', 'icon', 'governance']) {
    if (generated[key] != null) checklist[key] = generated[key];
  }
  manifest.content = JSON.stringify(checklist, null, 2) + '\n';
  for (const file of template) {
    if (file.path.startsWith('design/') || file.path.startsWith('brand/') || file.path === '.claude/homeroom-canonical-repo') files.push(file);
  }
  files.push({ path: '.gitignore', content: GITIGNORE });
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Writes the starter into `dir`, which must not exist or be empty. Answers
 * the paths written.
 */
function writeStarter(dir) {
  const at = path.resolve(dir);
  if (fs.existsSync(at)) {
    if (!fs.statSync(at).isDirectory()) throw new Error(`${dir} is a file, not a directory`);
    if (fs.readdirSync(at).length) throw new Error(`${dir} is not empty: make the project in a new directory`);
  }
  const files = starterFiles();
  for (const f of files) {
    const target = path.join(at, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, { flag: 'wx' });
  }
  return files.map((f) => f.path);
}

module.exports = { FILES_DIR, starterFiles, writeStarter };
