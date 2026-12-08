'use strict';

// State kept in memory between requests, read off an app's server code
// (app-reviews/wasm-bench/STATE-PLAN.md, "Guards"). On Wasm an app runs as
// several warm instances, each with its own module variables, so a value
// one request leaves in a module variable for the next is one copy's: the
// next request may meet another copy, which never saw it. On Node the same
// code goes wrong as soon as two containers run. What an app keeps between
// requests goes through `homeroom/state` (or the database), which every
// instance shares.
//
// What it reads: the files the module's bundle is made of, as wasm-compat.js
// lists them (the server entry and every project file it requires or
// imports, never node_modules or public/), parsed with acorn: a parser, not
// a text search, because notes-9206f8's cache, the bug that started this, is
// a `let` object no search for `new Map` would find.
//
// What it lists: a variable that outlives a request, written by code that
// runs in a request. A variable outlives a request when it is declared at
// the top of a file, or in code that runs once at start-up. Start-up code is
// the top level, an IIFE there, a function that is only ever called from
// start-up code in its own file, and a callback start-up code runs once or
// at once: an array method's (forEach, map, …), a `.then`, `.catch` or
// `.finally`, `listen`'s, a `new Promise`'s. Anything else is code that runs
// later: a route's handler, a timer's callback, a function exported or
// handed to something else. A signal handler (`process.on('SIGTERM', …)`)
// runs only when the process ends, and is not read.
//
// A write is an assignment to the variable or to anything under it
// (`cache = …`, `cache[k] = v`, `state.count++`, `delete seen[k]`), a call of
// a method that changes it (set, add, delete, clear, push, pop, shift,
// unshift, splice, sort, reverse, fill, copyWithin), `Object.assign` or
// `Object.defineProperty` on it, and the same on `global` or `globalThis`
// or a name never declared (which is a global).
//
// What passes:
//   - Writes in start-up code, which every instance makes the same way.
//   - A client made on first use: an assignment of `new X(…)` (not a Map,
//     a Set, an array or an object, which hold values), of `require(…)` or
//     of `import(…)` (`if (!pool) pool = new Pool()`). It holds no value a
//     request left.
//   - A variable whose declaration has a comment on its own line or the
//     line above saying why it belongs to this copy:
//       // homeroom: per instance, the streams this process holds open
//       const listeners = new Set();
//   - The app template's live-updates.js, whose set of open streams is this
//     process's by nature, in every copy an app was made with.
//
// What no reading sees: a value kept through another name (`const c = cache;
// c.x = 1`), through `this` in a class, or by a package. The side-by-side
// checker's two-instance setting is for those (runtime/wasm/README.md).
//
// Used by wasm-production.js before an app is switched to Wasm or moves to a
// new release there, and by wasm-state-check.js on every proposal of an app
// on that list.

const path = require('path');
const acorn = require('acorn');
const compat = require('./wasm-compat');

// Methods that change the Map, Set, array or object they are called on.
const MUTATORS = new Set(['set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice',
  'sort', 'reverse', 'fill', 'copyWithin']);
// Object.<writer>(target, …) and Reflect.<writer>(target, …) change target.
const OBJECT_WRITERS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf', 'set', 'deleteProperty']);
// Callbacks run at once, in the caller's context (an array method's, Array.from's).
const AT_ONCE = new Set(['forEach', 'map', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex',
  'findLast', 'findLastIndex', 'flatMap', 'sort', 'from']);
// Callbacks run once, after the call: start-up when the call is.
const ONCE = new Set(['then', 'catch', 'finally', 'listen']);
// What a lazily made client may be: a constructed object that is no container.
const CONTAINERS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Array', 'Object']);
const GLOBALS = new Set(['global', 'globalThis']);
// Files whose module state is this copy's by nature, in every copy of them.
const ALLOWED_FILES = Object.freeze(['live-updates.js']);
const PER_INSTANCE_RE = /\bhomeroom:\s*per[- ]instance\b[\s,:;(–—-]*(\S.{2,})/i;
// What one reading parses at most; past it the rest is not read (and says so).
const MAX_TOTAL_BYTES = 4 << 20;
const MAX_FIXPOINT = 20;
const MAX_REASON = 590;
const PER_REASON = 4;

// ── Parsing ─────────────────────────────────────────────────────────────

function parse(src) {
  const comments = [];
  const options = {
    ecmaVersion: 'latest', locations: true, onComment: comments,
    allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
  };
  // An ES module first; CommonJS may use what a module may not (a `with`, an octal).
  try {
    return { ast: acorn.parse(src, { ...options, sourceType: 'module' }), comments };
  } catch {
    comments.length = 0;
    return { ast: acorn.parse(src, { ...options, sourceType: 'script' }), comments };
  }
}

function isFunction(node) {
  return !!node && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
}

function unwrap(node) {
  let n = node;
  while (n && (n.type === 'ChainExpression' || n.type === 'ParenthesizedExpression')) n = n.expression;
  return n;
}

// A node's children, in source order.
function children(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
    const v = node[key];
    if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') out.push(c); } else if (v && typeof v.type === 'string') out.push(v);
  }
  return out;
}

function propertyName(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.computed && member.property.type === 'Literal' && typeof member.property.value === 'string') return member.property.value;
  return null;
}

// The name a member chain starts from: `a` for a.b[c].d, else null.
function rootOf(node) {
  let n = unwrap(node);
  while (n && n.type === 'MemberExpression') n = unwrap(n.object);
  return n && n.type === 'Identifier' ? n : null;
}

// ── Scopes ──────────────────────────────────────────────────────────────

class Scope {
  constructor(parent, fn) {
    this.parent = parent;
    // The function (or program) whose frame this scope is part of.
    this.fn = fn;
    this.names = new Map();
  }

  declare(name, binding) { if (!this.names.has(name)) this.names.set(name, binding); }

  lookup(name) {
    for (let s = this; s; s = s.parent) if (s.names.has(name)) return s.names.get(name);
    return null;
  }
}

function patternNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern); break;
    case 'ObjectPattern': for (const p of pattern.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, out); break;
    case 'ArrayPattern': for (const e of pattern.elements) patternNames(e, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    default: break;
  }
  return out;
}

/**
 * Every scope and binding of one file: `scopeOf` maps each node that opens a
 * scope to it; a binding is { name, line, scope, fn (the function it is
 * bound to, if any), exported }.
 */
function buildScopes(ast) {
  const scopeOf = new Map();
  const bindings = [];
  const program = new Scope(null, ast);
  scopeOf.set(ast, program);
  const frameOf = (scope) => { let s = scope; while (s.parent && s.fn === s.parent.fn) s = s.parent; return s; };
  const declare = (scope, id, extra = {}) => {
    const b = { name: id.name, line: id.loc.start.line, scope, fn: null, exported: false, ...extra };
    scope.declare(id.name, b);
    bindings.push(b);
    return b;
  };

  const visit = (node, scope, parent) => {
    switch (node.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const exported = parent && (parent.type === 'ExportNamedDeclaration' || parent.type === 'ExportDefaultDeclaration');
        if (node.type === 'FunctionDeclaration' && node.id) declare(scope, node.id, { fn: node, exported });
        const inner = new Scope(scope, node);
        scopeOf.set(node, inner);
        if (node.type === 'FunctionExpression' && node.id) declare(inner, node.id);
        for (const p of node.params) {
          for (const id of patternNames(p)) declare(inner, id);
          visit(p, inner, node);
        }
        if (node.body.type === 'BlockStatement') for (const s of node.body.body) visit(s, inner, node.body);
        else visit(node.body, inner, node);
        return;
      }
      case 'ClassDeclaration':
        if (node.id) declare(scope, node.id);
        break;
      case 'VariableDeclaration': {
        const exported = parent && parent.type === 'ExportNamedDeclaration';
        const target = node.kind === 'var' ? frameOf(scope) : scope;
        for (const d of node.declarations) {
          const ids = patternNames(d.id);
          const init = unwrap(d.init);
          for (const id of ids) {
            declare(target, id, {
              exported,
              fn: ids.length === 1 && d.id.type === 'Identifier' && isFunction(init) ? init : null,
            });
          }
        }
        break;
      }
      case 'ImportDeclaration':
        for (const s of node.specifiers) declare(program, s.local);
        return;
      case 'BlockStatement':
      case 'StaticBlock':
      case 'SwitchStatement':
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const inner = new Scope(scope, scope.fn);
        scopeOf.set(node, inner);
        for (const c of children(node)) visit(c, inner, node);
        return;
      }
      case 'CatchClause': {
        const inner = new Scope(scope, scope.fn);
        scopeOf.set(node, inner);
        for (const id of patternNames(node.param)) declare(inner, id);
        if (node.body) for (const s of node.body.body) visit(s, inner, node.body);
        return;
      }
      default:
        break;
    }
    for (const c of children(node)) visit(c, scope, node);
  };
  for (const s of ast.body) visit(s, program, ast);
  return { scopeOf, bindings, program };
}

// ── Contexts and writes ─────────────────────────────────────────────────

// The value an assignment writes that is a client made on first use, not a value.
function isMadeOnce(value) {
  const v = unwrap(value);
  if (!v) return false;
  if (v.type === 'AwaitExpression') return isMadeOnce(v.argument);
  if (v.type === 'NewExpression') return !(v.callee.type === 'Identifier' && CONTAINERS.has(v.callee.name));
  if (v.type === 'ImportExpression') return true;
  if (v.type === 'CallExpression' && v.callee.type === 'Identifier' && v.callee.name === 'require') return true;
  if (v.type === 'LogicalExpression') return isMadeOnce(v.right) && (isMadeOnce(v.left) || unwrap(v.left).type === 'Identifier' || unwrap(v.left).type === 'MemberExpression');
  if (v.type === 'ConditionalExpression') return isMadeOnce(v.consequent) || isMadeOnce(v.alternate);
  return false;
}

/**
 * One walk of a file, with `startup` the functions taken to run only at
 * start-up and `shutdown` those that run only when the process ends. Answers what each candidate function's references were and
 * every write in later code to a variable that outlives a request.
 */
function walk(ast, scopes, { startup, shutdown }) {
  const { scopeOf } = scopes;
  // Names handed to a signal handler (`process.on('SIGTERM', shutdown)`).
  const signalArgs = new Set();
  // A function's context, decided by its parent before the walk enters it.
  const given = new Map();
  // The context each function (and the program) ran in.
  const frameCtx = new Map([[ast, 'startup']]);
  const refs = new Map(); // binding -> [{ callee, ctx }]
  const writes = [];
  const lives = (binding) => frameCtx.get(binding.scope.fn) === 'startup';

  // What each function reads, for the values worked out once (below).
  const reads = new Map(); // function node -> Set of bindings
  // The names a plain `x = …` sets, which it does not read.
  const setOnly = new Set();
  const record = (id, scope, ctx, how, line, value, memo = null) => {
    if (ctx !== 'later' || !id) return;
    if (value && isMadeOnce(value)) return;
    const binding = scope.lookup(id.name);
    if (binding) {
      if (lives(binding)) writes.push({ binding, how, line, memo });
    } else if (GLOBALS.has(id.name) || how === 'assigned') {
      // Never declared: a global, which every request of this copy shares.
      writes.push({ binding: { name: id.name, line: null, global: true }, how, line });
    }
  };

  const targets = (pattern, scope, ctx, line, value) => {
    const n = unwrap(pattern);
    if (!n) return;
    if (n.type === 'Identifier') record(n, scope, ctx, 'assigned', line, value);
    else if (n.type === 'MemberExpression') {
      const root = rootOf(n);
      if (root) record(root, scope, ctx, GLOBALS.has(root.name) && !scope.lookup(root.name) ? 'assigned' : 'changed', line, value);
    } else if (n.type === 'ObjectPattern') for (const p of n.properties) targets(p.type === 'RestElement' ? p.argument : p.value, scope, ctx, line);
    else if (n.type === 'ArrayPattern') for (const e of n.elements) targets(e, scope, ctx, line);
    else if (n.type === 'RestElement') targets(n.argument, scope, ctx, line);
    else if (n.type === 'AssignmentPattern') targets(n.left, scope, ctx, line);
  };

  const later = (ctx) => (ctx === 'shutdown' ? 'shutdown' : 'later');

  const visit = (node, scope, ctx, parent, fn) => {
    let here = scope;
    let c = ctx;
    if (isFunction(node)) {
      const bound = node.type === 'FunctionDeclaration' && node.id ? scope.names.get(node.id.name)
        : parent && parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier' && unwrap(parent.init) === node
          ? scope.lookup(parent.id.name) : null;
      if (given.has(node)) c = given.get(node);
      else if (bound && startup.has(bound)) c = 'startup';
      else if (bound && shutdown.has(bound)) c = 'shutdown';
      else c = later(ctx);
      frameCtx.set(node, c);
    }
    const inFn = isFunction(node) ? node : fn;
    if (scopeOf.has(node)) here = scopeOf.get(node);

    switch (node.type) {
      case 'Identifier': {
        // A reference (declarations, keys and labels never reach here, below).
        const b = scope.lookup(node.name);
        if (b && fn && !setOnly.has(node)) {
          if (!reads.has(fn)) reads.set(fn, new Set());
          reads.get(fn).add(b);
        }
        if (b && b.fn) {
          if (!refs.has(b)) refs.set(b, []);
          const callee = parent && (parent.type === 'CallExpression' || parent.type === 'NewExpression') && unwrap(parent.callee) === node;
          refs.get(b).push({ callee, ctx, signal: signalArgs.has(node) });
        }
        return;
      }
      case 'AssignmentExpression': {
        const left = unwrap(node.left);
        // A value worked out once: `x = …` in a synchronous function with no
        // parameters that reads x too (`if (x) return x; … x = …`).
        if (node.operator === '=' && left.type === 'Identifier' && fn && !fn.async && !fn.generator && fn.params.length === 0) {
          setOnly.add(left);
          record(left, scope, ctx, 'assigned', node.loc.start.line, node.right, fn);
          break;
        }
        targets(node.left, scope, ctx, node.loc.start.line, node.operator === '=' || node.operator === '||=' || node.operator === '??=' ? node.right : null);
        break;
      }
      case 'UpdateExpression':
        targets(node.argument, scope, ctx, node.loc.start.line);
        break;
      case 'UnaryExpression':
        if (node.operator === 'delete') targets(node.argument, scope, ctx, node.loc.start.line);
        break;
      case 'ForInStatement':
      case 'ForOfStatement':
        if (node.left.type !== 'VariableDeclaration') targets(node.left, here, ctx, node.loc.start.line);
        break;
      case 'CallExpression':
      case 'NewExpression': {
        const callee = unwrap(node.callee);
        const name = propertyName(callee);
        const fnArgs = node.arguments.filter((a) => isFunction(unwrap(a))).map(unwrap);
        if (isFunction(callee)) given.set(callee, ctx);
        if (node.type === 'NewExpression' && callee.type === 'Identifier' && callee.name === 'Promise' && !scope.lookup('Promise')) {
          for (const f of fnArgs) given.set(f, ctx);
        } else if (name && AT_ONCE.has(name)) {
          for (const f of fnArgs) given.set(f, ctx);
        } else if (name && ONCE.has(name) && ctx === 'startup') {
          for (const f of fnArgs) given.set(f, 'startup');
        } else if (name && ['on', 'once', 'addListener', 'prependListener'].includes(name)
          && callee.object.type === 'Identifier' && callee.object.name === 'process' && !scope.lookup('process')
          && node.arguments[0] && node.arguments[0].type === 'Literal' && /^(SIG[A-Z0-9]+|exit|beforeExit)$/.test(String(node.arguments[0].value))) {
          for (const f of fnArgs) given.set(f, 'shutdown');
          for (const a of node.arguments) if (a.type === 'Identifier') signalArgs.add(a);
        }
        if (node.type === 'CallExpression' && name) {
          const line = node.loc.start.line;
          if (MUTATORS.has(name) && !(name === 'delete' && node.arguments.length > 1)) {
            const root = rootOf(callee.object);
            if (root) record(root, scope, ctx, `${name}()`, line);
          }
          const obj = unwrap(callee.object);
          if (OBJECT_WRITERS.has(name) && obj.type === 'Identifier' && (obj.name === 'Object' || obj.name === 'Reflect')
            && !scope.lookup(obj.name) && node.arguments[0]) {
            if (obj.name === 'Object' && (name === 'set' || name === 'deleteProperty')) break;
            const root = rootOf(node.arguments[0]);
            if (root) record(root, scope, ctx, `${obj.name}.${name}()`, line);
          }
        }
        break;
      }
      default:
        break;
    }

    // Children, skipping what is no reference: declared names, keys, labels.
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
      const v = node[k];
      const list = Array.isArray(v) ? v : [v];
      for (const child of list) {
        if (!child || typeof child.type !== 'string') continue;
        if (child.type === 'Identifier' && !isReference(node, k, child)) continue;
        visit(child, here, c, node, inFn);
      }
    }
  };
  for (const s of ast.body) visit(s, scopeOf.get(ast), 'startup', ast, null);
  const kept = writes.filter((w) => !(w.memo && reads.get(w.memo)?.has(w.binding)));
  return { refs, writes: kept, frameCtx };
}

// Whether `child`, the Identifier under `parent[key]`, is a reference.
function isReference(parent, key, child) {
  switch (parent.type) {
    case 'MemberExpression': return key === 'object' || parent.computed;
    case 'Property':
    case 'MethodDefinition':
    case 'PropertyDefinition':
      if (key === 'key') return parent.computed || (parent.shorthand && parent.value === child);
      return true;
    case 'VariableDeclarator': return key === 'init';
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
      return key !== 'id' && key !== 'params';
    case 'CatchClause': return key !== 'param';
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false;
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
      return false;
    case 'ExportSpecifier': return key === 'local';
    case 'MetaProperty': return false;
    case 'AssignmentPattern': return key === 'right';
    case 'ObjectPattern':
    case 'ArrayPattern':
    case 'RestElement':
      return false;
    default: return true;
  }
}

/**
 * One file read: the variables that outlive a request and that code in a
 * request writes, as [{ name, line, global, writes: [{ line, how }] }],
 * minus those marked per instance.
 */
function readFile(src) {
  const { ast, comments } = parse(src);
  const scopes = buildScopes(ast);
  const candidates = scopes.bindings.filter((b) => b.fn && !b.exported);
  // The functions only ever called from start-up code: assume all, then
  // drop those with a reference that is not such a call, until none drops.
  // Those only called from shutdown code, or handed to a signal handler,
  // are shutdown code, whose writes do not count.
  let sets = { startup: new Set(candidates), shutdown: new Set() };
  let result = walk(ast, scopes, sets);
  const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  for (let i = 0; i < MAX_FIXPOINT; i++) {
    const startup = new Set();
    const shutdown = new Set();
    for (const b of candidates) {
      const r = result.refs.get(b) || [];
      if (!r.length) continue;
      if (r.every((x) => x.callee && x.ctx === 'startup') && result.frameCtx.get(b.scope.fn) === 'startup') startup.add(b);
      else if (r.every((x) => x.signal || (x.callee && x.ctx !== 'later'))) shutdown.add(b);
    }
    if (same(startup, sets.startup) && same(shutdown, sets.shutdown)) break;
    sets = { startup, shutdown };
    result = walk(ast, scopes, sets);
  }

  const marked = (line) => comments.some((c) => (c.loc.end.line === line || c.loc.end.line === line - 1) && c.loc.start.line <= line && PER_INSTANCE_RE.test(c.value));
  const byBinding = new Map();
  for (const w of result.writes) {
    const key = w.binding.global ? `global:${w.binding.name}` : w.binding;
    if (!byBinding.has(key)) byBinding.set(key, { name: w.binding.name, line: w.binding.line, global: !!w.binding.global, writes: [] });
    byBinding.get(key).writes.push({ line: w.line, how: w.how });
  }
  return [...byBinding.values()].filter((v) => v.global || !marked(v.line));
}

/**
 * What the server code at `root` keeps in memory between requests:
 * { found: [{ file, name, line, global, writes }], unread: [{ file, why }] }.
 */
function scan(root) {
  const found = [];
  const unread = [];
  let bytes = 0;
  for (const file of compat.serverFiles(root)) {
    if (ALLOWED_FILES.includes(path.posix.basename(file.rel))) continue;
    bytes += file.src.length;
    if (bytes > MAX_TOTAL_BYTES) { unread.push({ file: file.rel, why: 'past what one reading parses' }); continue; }
    try {
      for (const v of readFile(file.src)) found.push({ file: file.rel, ...v });
    } catch (err) {
      unread.push({ file: file.rel, why: String(err && err.message || err).slice(0, 120) });
    }
  }
  return { found, unread };
}

function place(file, line) { return line ? `${file}:${line}` : file; }

/** One variable, as a person reads it: `cache` (api.js:63, changed by set() at api.js:84). */
function describeOne(v) {
  const w = v.writes[0];
  const what = v.global ? `the global \`${v.name}\`` : `\`${v.name}\` (${place(v.file, v.line)})`;
  const more = v.writes.length > 1 ? ` and ${v.writes.length - 1} more` : '';
  return `${what}, ${w.how === 'assigned' ? 'assigned' : w.how === 'changed' ? 'changed' : `changed by ${w.how}`} at ${place(v.file, w.line)}${more}`;
}

/** The words for what `scan` found, or null. */
function describe({ found }) {
  if (!found.length) return null;
  const list = found.slice(0, PER_REASON).map(describeOne).join('; ');
  const more = found.length > PER_REASON ? `; and ${found.length - PER_REASON} more` : '';
  const text = `Its server code keeps values in memory between requests, which on Wasm each warm copy keeps apart: ${list}${more}. `
    + 'Keep them in homeroom/state or the database; a value that truly belongs to one copy (an open connection) '
    + 'is marked with a comment above it, "// homeroom: per instance, <why>".';
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
}

/** null when the source at `root` keeps nothing between requests, else why. */
function verdict(root) {
  return describe(scan(root));
}

module.exports = {
  MUTATORS, ALLOWED_FILES, PER_INSTANCE_RE,
  readFile, scan, describe, verdict,
};
