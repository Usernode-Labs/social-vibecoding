'use strict';

const { isDeepStrictEqual } = require('node:util');

const TABLE_POLICY = Object.freeze({ read: 'members', write: 'members' });

function sourceProblems(files, declarations) {
  const problems = [];
  if (Object.keys(declarations.functions).length || files.some(p => p.startsWith('functions/') || p === 'server.js')) {
    problems.push('The tables framework supports frontend files and declared tables. Custom functions and app servers are unsupported.');
  }
  if (files.some(p => p.startsWith('migrations/')) || declarations.drop.tables.length || Object.keys(declarations.drop.columns).length) {
    problems.push('Use additive table declarations. App migrations and drops are unsupported.');
  }
  for (const [name, table] of Object.entries(declarations.tables)) {
    if (table.read !== TABLE_POLICY.read || table.write !== TABLE_POLICY.write) problems.push('Use the members preset for ' + name + '.');
    if (table.was || Object.values(table.columns).some(c => c.was)) problems.push('Renaming tables and columns is unsupported.');
  }
  return problems;
}

function changeProblems(base, next) {
  const problems = [];
  for (const [name, before] of Object.entries(base?.tables || {})) {
    const after = next.tables[name];
    if (!after) { problems.push('Keep the existing table ' + name + '.'); continue; }
    const { columns, ...rules } = before;
    const { columns: newColumns, ...newRules } = after;
    if (!isDeepStrictEqual(rules, newRules)) problems.push('Keep the existing rules for ' + name + '.');
    for (const [key, column] of Object.entries(columns)) {
      if (!isDeepStrictEqual(column, newColumns[key])) problems.push('Keep the existing column ' + name + '.' + key + '.');
    }
    for (const [key, column] of Object.entries(newColumns)) {
      if (!columns[key] && column.required && column.default == null) problems.push('Give the new required column ' + name + '.' + key + ' a default.');
    }
  }
  return problems;
}

module.exports = { TABLE_POLICY, sourceProblems, changeProblems };
