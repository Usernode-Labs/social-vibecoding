'use strict';

// What a function may import (build contract section 9, step 2): its own
// files (functions/**, JSON too) and `homeroom/state`. Nothing else: no
// npm package (the release build never installs one), none of Node's
// modules, none of the old server's (express, pg, …). A pure-JavaScript
// package is copied into the project as its own files, with its licence.
//
// The dev host refuses what the build refuses, worded for the person.

const Module = require('node:module');

// The runner's adapters (runtime/wasm/guest/aliases.json) that are not Node
// modules: the old server's packages, named as such.
const SERVER_MODULES = Object.freeze(new Set([
  'express', 'pg', 'jsonwebtoken', 'cors', 'body-parser', 'cookie-parser', 'compression', 'helmet', 'morgan',
  'dotenv', 'dotenv/config', 'uuid', 'node-fetch',
]));
const STATE = 'homeroom/state';

const isPath = (s) => s.startsWith('./') || s.startsWith('../') || s === '.' || s === '..' || s.startsWith('/');

/**
 * Why `rel` (a project path, functions/…) may not import `specifier`, or
 * null when it may: a path (its own files) or `homeroom/state`.
 */
function refusedImport(rel, specifier) {
  const name = String(specifier);
  if (name === STATE || isPath(name) || name.startsWith('file:')) return null;
  const bare = name.startsWith('node:') ? name.slice(5) : name;
  if (SERVER_MODULES.has(bare)) {
    return `${rel} imports ${name}: a function uses ctx.db, its own files and homeroom/state, never the old server's modules (express, pg, http, fs and the other adapters)`;
  }
  if (Module.isBuiltin(name)) {
    return `${rel} imports ${name}: a function uses ctx.db, its own files and homeroom/state, never Node's modules or the old server's adapters`;
  }
  return `${rel} imports ${name}: a function imports only its own files, JSON and homeroom/state; no npm package is installed. Copy a pure-JavaScript package into functions/_lib/, with its licence, and import it by its path`;
}

module.exports = { refusedImport, SERVER_MODULES, STATE };
