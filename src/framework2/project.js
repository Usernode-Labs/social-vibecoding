'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_TREE_FILES = 5000;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

class ReleaseRefused extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReleaseRefused';
    this.code = code;
    this.refused = true;
  }
}

async function readTree(dir, include = null) {
  const files = [];
  let total = 0;
  const walk = async (rel) => {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (include && !include(p)) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(p);
        continue;
      }
      if (!e.isFile()) continue;
      const content = await fs.readFile(path.join(dir, p));
      total += content.length;
      if (files.length >= MAX_TREE_FILES || total > MAX_TREE_BYTES) {
        throw new ReleaseRefused('tree_too_large', `The project is larger than a new-framework release takes (${MAX_TREE_FILES} files, 64 MB)`);
      }
      files.push({ path: p, content });
    }
  };
  await walk('');
  return files;
}

/** dapp.json's `apiVersion`: an integer from 1, 1 when absent (A4). */
function apiVersionOf(manifest) {
  const v = manifest.apiVersion;
  if (v === undefined || v === null) return 1;
  if (!Number.isInteger(v) || v < 1 || v > 2147483647) throw new ReleaseRefused('bad_api_version', 'dapp.json\'s "apiVersion" is an integer from 1 to 2147483647');
  return v;
}

module.exports = { ReleaseRefused, readTree, apiVersionOf };
