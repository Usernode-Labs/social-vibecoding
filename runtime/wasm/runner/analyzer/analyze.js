'use strict';
// What the functions guard reads (main.js, ../src/analyzer.rs): two or more
// writes outside `db.tx` in one function file. A write is a `.query(...)`
// whose first argument is a string or template starting INSERT, UPDATE,
// DELETE or MERGE (or a WITH holding one), and it is outside `db.tx` when it
// is not lexically inside a function given to a `.tx(...)` call. A helper
// the file defines and calls inside `db.tx` is counted where it is written:
// the warning says what the code shows. Parsed with acorn as the platform's
// state guard parses (src/services/wasm-state-guard.js): a module, else a
// script; a file neither parses as is left to the build to name.

const acorn = require('acorn');

const OPTIONS = {
  ecmaVersion: 'latest', locations: true,
  allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
};

function parse(src) {
  try { return acorn.parse(src, Object.assign({}, OPTIONS, { sourceType: 'module' })); } catch (_) { /* a script, then */ }
  return acorn.parse(src, Object.assign({}, OPTIONS, { sourceType: 'script' }));
}

const WRITE = /^(insert|update|delete|merge)\b/i;
const WITH_WRITE = /^with\b[\s\S]*\b(insert|update|delete|merge)\b/i;

function statementText(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map((q) => q.value.cooked || q.value.raw || '').join(' $ ');
  return null;
}

function isWrite(text) {
  const s = String(text).replace(/^(\s|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  return WRITE.test(s) || WITH_WRITE.test(s);
}

function propertyName(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.computed && member.property.type === 'Literal' && typeof member.property.value === 'string') return member.property.value;
  return null;
}

const isFunction = (n) => n && (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression');

/** The lines of the writes outside `db.tx` in `ast`. */
function writesOutsideTx(ast) {
  const lines = [];
  const walk = (node, inTx) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression') {
      const name = propertyName(node.callee);
      if (name === 'tx') {
        walk(node.callee, inTx);
        for (const a of node.arguments) walk(a, inTx || isFunction(a));
        return;
      }
      if (name === 'query' && !inTx) {
        const text = statementText(node.arguments[0]);
        if (text !== null && isWrite(text)) lines.push(node.loc.start.line);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const v = node[key];
      if (Array.isArray(v)) { for (const x of v) if (x && typeof x.type === 'string') walk(x, inTx); }
      else if (v && typeof v.type === 'string') walk(v, inTx);
    }
  };
  walk(ast, false);
  return lines;
}

function analyze(job) {
  const warnings = [];
  for (const path of Object.keys(job.files || {}).sort()) {
    let ast;
    try { ast = parse(job.files[path]); } catch (_) { continue; } // the build says what does not parse
    const lines = writesOutsideTx(ast);
    if (lines.length >= 2) {
      warnings.push(`${path}: ${lines.length} writes outside db.tx (lines ${lines.join(', ')}): each commits on its own, so a failure or a race between them leaves half the change. Put writes that belong together in one db.tx.`);
    }
  }
  return { warnings };
}

module.exports = { analyze, writesOutsideTx };
