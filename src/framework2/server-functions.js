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
// `run` runs only in the function's module, on a Wasm runner
// (runtime/wasm/runner/src/bundle.rs, "Functions"). The frontend gets
// `stub`: a call by the same name, and never the code.

const { stripTypeScriptTypes } = require('node:module');
const acorn = require('acorn');
const D = require('./declarations');

const FILE_RE = /^src\/.+\.server\.ts$/;
const MODULE = 'homeroom/server';
const DECLARED = Object.freeze(['input', 'allow', 'call']);
const EXAMPLE = "export const borrow = serverFunction({ … })";

/** The project's paths that hold server functions, sorted. */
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

const parse = (source) => acorn.parse(stripTypeScriptTypes(source), { ecmaVersion: 'latest', sourceType: 'module', locations: true });

/** One file's functions: { functions: [{ name, definition }], problems }. */
function readFile(path, source) {
  const problems = [];
  const functions = [];
  const refuse = (node, message) => problems.push(`${path}:${node.loc.start.line}: ${message}.`);
  let tree;
  try {
    tree = parse(source);
  } catch (err) {
    // Node says a type syntax it cannot strip (an enum) and acorn a syntax error.
    return { functions, problems: [`${path}: cannot be read (${String(err.message).split('\n')[0]}).`] };
  }
  const makers = new Set();
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration' || node.source.value !== MODULE) continue;
    for (const s of node.specifiers) {
      if (s.type === 'ImportSpecifier' && s.imported.name === 'serverFunction') makers.add(s.local.name);
      else refuse(s, `import { serverFunction } from '${MODULE}' is all there is to import from it, besides types`);
    }
  }
  for (const node of tree.body) {
    if (!node.type.startsWith('Export')) continue;
    const made = node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration' && node.declaration.kind === 'const'
      ? node.declaration.declarations : null;
    if (node.type === 'ExportNamedDeclaration' && !node.declaration && !node.specifiers.length) continue; // Only types.
    if (!made?.every((d) => d.id.type === 'Identifier' && d.init?.type === 'CallExpression' && makers.has(d.init.callee.name))) {
      refuse(node, `a .server.ts file exports only server functions, each as ${EXAMPLE}. Keep other code unexported, or in a plain .ts file that this one imports`);
      continue;
    }
    for (const d of made) {
      try {
        functions.push({ name: d.id.name, definition: definition(d.init, d.id.name) });
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        refuse(err.node, err.message);
      }
    }
  }
  if (!functions.length && !problems.length) problems.push(`${path}: exports no server function (${EXAMPLE}).`);
  return { functions, problems };
}

/**
 * Every server function of a project. `paths` are its files and
 * `read(path)` answers one's text. Answers { functions: { name:
 * definition }, files: { name: path }, problems: [sentence] }.
 */
function readFunctions(paths, read) {
  const functions = {};
  const files = {};
  const problems = [];
  for (const path of filesOf(paths)) {
    const got = readFile(path, read(path));
    problems.push(...got.problems);
    for (const { name, definition: d } of got.functions) {
      if (Object.hasOwn(files, name)) problems.push(`${path}: ${files[name]} has a server function named ${name} too. Give each its own name.`);
      else {
        files[name] = path;
        functions[name] = d;
      }
    }
  }
  return { functions, files, problems };
}

/**
 * A project's declarations: dapp.json's and its server functions', checked
 * together. Answers { ok: true, declarations, files } (`files`: function
 * name to its path) or { ok: false, problems: [sentence] }.
 */
function readDeclarations(manifest, paths, read) {
  const { functions, files, problems } = readFunctions(paths, read);
  if (manifest && typeof manifest === 'object' && Object.hasOwn(manifest, 'functions')) {
    problems.push('dapp.json functions: leave this out. A server function is declared where it is written, in a .server.ts file.');
  }
  // Nothing else is checked against functions that could not all be read.
  if (problems.length) return { ok: false, problems };
  const got = D.checkDeclarations(Object.keys(functions).length ? { ...manifest, functions } : manifest);
  if (got.ok) return { ok: true, declarations: got.declarations, files };
  return {
    ok: false,
    problems: got.errors.map(({ path, message }) => {
      // Each message names its place, as dapp.json would have it.
      const name = /^functions\.([^.]+)/.exec(path)?.[1];
      return name && files[name] ? `${files[name]} ${message.replace(/^functions\./, '')}` : `dapp.json ${message}`;
    }),
  };
}

/** What the frontend gets in place of a .server.ts file. */
function stub(path, source) {
  const { functions, problems } = readFile(path, source);
  if (problems.length) throw new Error(problems.join('\n'));
  return functions.map(({ name }) => `export const ${name} = (input) => window.homeroom.call(${JSON.stringify(name)}, input);\n`).join('');
}

module.exports = { MODULE, FILE_RE, filesOf, readFunctions, readDeclarations, stub };
