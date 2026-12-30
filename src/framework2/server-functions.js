'use strict';

// A new-framework app's server functions, read from its files. One is
// written beside its code, in a `src/**/*.server.ts` file:
//
//   import { serverFunction } from 'homeroom/server';
//   export const borrow = serverFunction({
//     input: { tool: { type: 'ref', to: 'tools', required: true } },
//     allow: { loans: ['add'] },
//     async run({ tool }, { db, user, now, fail }) { … },
//   });
//
// `input`, `allow` and `call` are read here WITHOUT running anything: the
// file is parsed, and only plain values are taken. They become the
// `functions` of the release's declarations (declarations.js), so everything
// that reads those, from the comparison of two releases to the runner's
// checks, needs no other source. Whoever reads a project's declarations
// reads them with `readDeclarations`.
//
// A room is written the same way in a `src/**/*.room.ts` file, with `room`
// from the same module, and becomes one of the declarations' `rooms`.
//
// `run` runs only in the function's module, on a Wasm runner
// (runtime/wasm/runner/src/bundle.rs, "Functions"). The frontend gets
// `stub`: a call by the same name, and never the code.

const crypto = require('node:crypto');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const acorn = require('acorn');
const D = require('./declarations');

const FILE_RE = /^src\/.+\.(?:server|room)\.ts$/;
const ROOM_FILE_RE = /^src\/.+\.room\.ts$/;
const MODULE = 'homeroom/server';
const DECLARED = Object.freeze(['input', 'allow', 'call']);
// What each kind of file exports, and what is said of one that does not.
const KINDS = Object.freeze({
  functions: { maker: 'serverFunction', file: '.server.ts', one: 'server function', many: 'server functions', example: 'export const borrow = serverFunction({ … })' },
  rooms: { maker: 'room', file: '.room.ts', one: 'room', many: 'rooms', example: "export const match = room({ on: 'matches', … })" },
});
const kindOf = (file) => (ROOM_FILE_RE.test(file) ? 'rooms' : 'functions');
// A room's plain values, and its code, of which only whether it is there is read.
const ROOM_VALUES = Object.freeze(['on', 'ticksPerSecond', 'live', 'act', 'version']);
const ROOM_CODE = Object.freeze(['start', 'tick', 'view', 'upgrade']);
const ROOM_FLAGS = Object.freeze(['tick', 'view', 'upgrade']);

/** The project's paths that hold server functions and rooms, sorted. */
function filesOf(paths) {
  return paths.filter((p) => FILE_RE.test(p)).sort();
}

class Refused extends Error {
  constructor(node, message) {
    super(message);
    this.node = node;
  }
}

function keyOf(p, what) {
  if (p.type !== 'Property' || p.computed || p.kind !== 'init') throw new Refused(p, `${what} is written out key by key`);
  return p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
}

/** A plain value as it is written: no name, call or spread is followed. */
function literal(node, what) {
  switch (node.type) {
    case 'Literal':
      if (node.regex || node.bigint) break;
      return node.value;
    case 'TemplateLiteral':
      if (node.expressions.length) break;
      return node.quasis[0].value.cooked;
    case 'UnaryExpression':
      if (node.operator !== '-' || typeof node.argument.value !== 'number') break;
      return -node.argument.value;
    case 'ArrayExpression':
      return node.elements.map((e) => {
        if (!e) throw new Refused(node, `${what} has an empty place in a list`);
        return literal(e, what);
      });
    case 'ObjectExpression':
      return Object.fromEntries(node.properties.map((p) => [keyOf(p, what), literal(p.value, what)]));
    default:
  }
  throw new Refused(node, `${what} is written out in plain values, because Homeroom reads it without running the file`);
}

function definition(node, name) {
  const out = {};
  let run = false;
  if (node.arguments.length !== 1 || node.arguments[0].type !== 'ObjectExpression') {
    throw new Refused(node, `${name} is written as serverFunction({ input, run })`);
  }
  for (const p of node.arguments[0].properties) {
    const key = keyOf(p, `${name}'s definition`);
    if (key === 'run') run = true;
    else if (!DECLARED.includes(key)) throw new Refused(p, `${key} is not a key of a server function (${DECLARED.join(', ')}, run)`);
    else out[key] = literal(p.value, `${name}'s ${key}`);
  }
  if (!run) throw new Refused(node, `${name} has no run`);
  return out;
}

function objectOf(node, what) {
  if (node.type !== 'ObjectExpression') throw new Refused(node, `${what} is written out key by key`);
  return node.properties;
}

/** One room's definition: its plain values, and which of its code it has. */
function roomDefinition(node, name) {
  if (node.arguments.length !== 1 || node.arguments[0].type !== 'ObjectExpression') {
    throw new Refused(node, `${name} is written as room({ on, … })`);
  }
  const out = {};
  for (const p of node.arguments[0].properties) {
    const key = keyOf(p, `${name}'s definition`);
    if (ROOM_VALUES.includes(key)) out[key] = literal(p.value, `${name}'s ${key}`);
    else if (key === 'actions') {
      out.actions = {};
      for (const a of objectOf(p.value, `${name}'s actions`)) {
        const action = keyOf(a, `${name}'s actions`);
        const said = {};
        let run = false;
        for (const q of objectOf(a.value, `${name}'s action ${action}`)) {
          const k = keyOf(q, `${name}'s action ${action}`);
          if (k === 'run') run = true;
          else if (k !== 'input' && k !== 'allow') throw new Refused(q, `${k} is not a key of an action (input, allow, run)`);
          else said[k] = literal(q.value, `${action}'s ${k}`);
        }
        if (!run) throw new Refused(a, `${name}'s action ${action} has no run`);
        out.actions[action] = said;
      }
    } else if (!ROOM_CODE.includes(key)) throw new Refused(p, `${key} is not a key of a room (${[...ROOM_VALUES, ...ROOM_CODE, 'actions'].join(', ')})`);
    else if (ROOM_FLAGS.includes(key)) out[key] = true;
  }
  return out;
}

const parse = (source) => acorn.parse(stripTypeScriptTypes(source), { ecmaVersion: 'latest', sourceType: 'module', locations: true });

/** One file's functions or rooms: { made: [{ name, definition }], problems }. */
function readFile(path, source) {
  const problems = [];
  const made = [];
  const kind = KINDS[kindOf(path)];
  const read = kind === KINDS.rooms ? roomDefinition : definition;
  const refuse = (node, message) => problems.push(`${path}:${node.loc.start.line}: ${message}.`);
  let tree;
  try {
    tree = parse(source);
  } catch (err) {
    // Node says a type syntax it cannot strip (an enum) and acorn a syntax error.
    return { made, problems: [`${path}: cannot be read (${String(err.message).split('\n')[0]}).`] };
  }
  const makers = new Set();
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration' || node.source.value !== MODULE) continue;
    for (const s of node.specifiers) {
      if (s.type === 'ImportSpecifier' && s.imported.name === kind.maker) makers.add(s.local.name);
      else refuse(s, `import { ${kind.maker} } from '${MODULE}' is all there is to import from it in a ${kind.file} file, besides types. A server function goes in a .server.ts file, and a room in a .room.ts file`);
    }
  }
  for (const node of tree.body) {
    if (!node.type.startsWith('Export')) continue;
    const exported = node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration' && node.declaration.kind === 'const'
      ? node.declaration.declarations : null;
    if (node.type === 'ExportNamedDeclaration' && !node.declaration && !node.specifiers.length) continue; // Only types.
    if (!exported?.every((d) => d.id.type === 'Identifier' && d.init?.type === 'CallExpression' && makers.has(d.init.callee.name))) {
      refuse(node, `a ${kind.file} file exports only ${kind.many}, each as ${kind.example}. Keep other code unexported, or in a plain .ts file that this one imports`);
      continue;
    }
    for (const d of exported) {
      try {
        made.push({ name: d.id.name, definition: read(d.init, d.id.name) });
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        refuse(err.node, err.message);
      }
    }
  }
  if (!made.length && !problems.length) problems.push(`${path}: exports no ${kind.one} (${kind.example}).`);
  return { made, problems };
}

/**
 * Every server function and room of a project. `paths` are its files and
 * `read(path)` answers one's text. Answers { functions: { name:
 * definition }, rooms: the same, files: { name: path }, problems: [sentence] }.
 */
function readFunctions(paths, read) {
  const found = { functions: {}, rooms: {} };
  const files = {};
  const problems = [];
  for (const path of filesOf(paths)) {
    const got = readFile(path, read(path));
    problems.push(...got.problems);
    for (const { name, definition: d } of got.made) {
      if (Object.hasOwn(files, name)) problems.push(`${path}: ${files[name]} has a ${KINDS[kindOf(files[name])].one} named ${name} too. Give each its own name.`);
      else {
        files[name] = path;
        found[kindOf(path)][name] = d;
      }
    }
  }
  return { ...found, files, problems };
}

/**
 * A project's declarations: dapp.json's and its server functions' and rooms',
 * checked together. Answers { ok: true, declarations, files } (`files`: the
 * name of each to its path) or { ok: false, problems: [sentence] }.
 */
function readDeclarations(manifest, paths, read) {
  const { functions, rooms, files, problems } = readFunctions(paths, read);
  if (manifest && typeof manifest === 'object' && Object.hasOwn(manifest, 'functions')) {
    problems.push('dapp.json functions: leave this out. A server function is declared where it is written, in a .server.ts file.');
  }
  if (manifest && typeof manifest === 'object' && Object.hasOwn(manifest, 'rooms')) {
    problems.push('dapp.json rooms: leave this out. A room is declared where it is written, in a .room.ts file.');
  }
  // Nothing else is checked against functions that could not all be read.
  if (problems.length) return { ok: false, problems };
  const some = (what, named) => (Object.keys(named).length ? { [what]: named } : {});
  const got = D.checkDeclarations({ ...manifest, ...some('functions', functions), ...some('rooms', rooms) });
  if (got.ok) return { ok: true, declarations: got.declarations, files };
  return {
    ok: false,
    problems: got.errors.map(({ path, message }) => {
      // Each message names its place, as dapp.json would have it.
      const name = /^(?:functions|rooms)\.([^.:]+)/.exec(path)?.[1];
      return name && files[name] ? `${files[name]} ${message.replace(/^(?:functions|rooms)\./, '')}` : `dapp.json ${message}`;
    }),
  };
}

// A relative import, as the runner's bundler resolves it.
const IMPORT_RE = /(?:\bfrom|\bimport)\s*\(?\s*(['"])(\.{1,2}\/[^'"]+)\1/g;
const EXTENSIONS = Object.freeze(['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.json', '/index.ts', '/index.js']);

/** What code says, without its comments, its types and how it is laid out; `skip` are ranges left out. */
function wordsOf(source, skip = []) {
  const out = [];
  for (const token of acorn.tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module' })) {
    if (!skip.some(([from, to]) => token.start >= from && token.end <= to)) out.push(source.slice(token.start, token.end));
  }
  return out.join(' ');
}

/**
 * Each server function's and room's code as a short hash, by name, so two versions of a
 * project can be told apart by what a function does. It covers the function,
 * the rest of its file but the other functions there, and every project file
 * those import. Who may call it and what it may do (`call`, `allow`) are left
 * out: they are declarations, compared as such. `files` is function name to
 * its path (as readDeclarations answers it); `read(path)` answers one's text,
 * or null.
 */
function codeHashes(files, read) {
  const plain = (file) => {
    const source = String(read(file));
    if (!/\.[cm]?ts$/.test(file)) return source;
    try { return stripTypeScriptTypes(source); } catch { return source; }
  };
  const said = (source, skip) => { try { return wordsOf(source, skip); } catch { return source; } };
  return Object.fromEntries(Object.entries(files).map(([name, own]) => {
    const seen = new Set([own]);
    const parts = [];
    for (const file of seen) {
      const source = plain(file);
      const skip = file !== own ? [] : parse(source).body.filter((n) => n.type === 'ExportNamedDeclaration' && n.declaration)
        .flatMap((n) => (n.declaration.declarations.some((d) => d.id.name === name) ? n.declaration.declarations : [n]))
        .flatMap((d) => (d.id?.name !== name ? [d] : d.init.arguments[0].properties.filter((p) => ['allow', 'call'].includes(p.key.name ?? p.key.value))))
        .map((n) => [n.start, n.end + /^\s*,?/.exec(source.slice(n.end))[0].length]);
      parts.push([file, said(source, skip)]);
      for (const [, , spec] of source.matchAll(IMPORT_RE)) {
        const at = path.posix.join(path.posix.dirname(file), spec);
        const found = EXTENSIONS.map((ext) => at + ext).find((p) => read(p) != null);
        if (found) seen.add(found);
      }
    }
    return [name, crypto.createHash('sha256').update(JSON.stringify(parts.sort())).digest('hex').slice(0, 16)];
  }));
}

/** What the frontend gets in place of a .server.ts or .room.ts file. */
function stub(path, source) {
  const { made, problems } = readFile(path, source);
  if (problems.length) throw new Error(problems.join('\n'));
  if (ROOM_FILE_RE.test(path)) {
    // useRoom's (react-toolchain.js, `homeroom/client`).
    return made.map(({ name, definition: d }) => `export const ${name} = ${JSON.stringify({ room: name, actions: Object.keys(d.actions || {}) })};\n`).join('');
  }
  return made.map(({ name }) => `export const ${name} = (input) => window.homeroom.call(${JSON.stringify(name)}, input);\n`).join('');
}

module.exports = { MODULE, FILE_RE, filesOf, readFunctions, readDeclarations, codeHashes, stub };
