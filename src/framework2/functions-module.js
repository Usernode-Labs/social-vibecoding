'use strict';

// A new-framework app's server functions as one Wasm module: what is sent to
// a runner's `POST /_wasm/build` (runtime/wasm/runner/src/bundle.rs,
// "Functions"), from the platform's release and from the CLI's dev host.
//
// The archive holds the project's code under src/, with FUNCTIONS_MAP: each
// function's file by its name (server-functions.js). The runner bundles only
// what those files import.

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sourceArchive } = require('../shared/source-archive');

const FUNCTIONS_MAP = 'homeroom.functions.json';
const HEADERS = Object.freeze({ 'x-wasm-framework': '2' });
const CODE_RE = /^src\/.+\.(?:[cm]?[jt]sx?|json)$/;

/** The gzip tar of a project's `files` ([{ path, content }]) and its functions' `map`. */
async function archive(files, map) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'homeroom-functions-'));
  try {
    for (const { path: name, content } of [...files.filter((f) => CODE_RE.test(f.path)), { path: FUNCTIONS_MAP, content: JSON.stringify(map) }]) {
      const file = path.join(dir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    return await sourceArchive(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { HEADERS, CODE_RE, archive };
