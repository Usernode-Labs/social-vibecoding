'use strict';

const { isDeepStrictEqual } = require('node:util');

// What a bot-made first version uses: its creator agreed to shared data
// (framework2-creation/access.js), so its tables stay readable and
// writable by every member.
const TABLE_POLICY = Object.freeze({ read: 'members', write: 'members' });

// What any other new table may choose, as read/write pairs. The schema's row
// policies enforce each one (schema/model.js). The remaining presets are
// declared in declarations.js and not offered yet.
const TABLE_POLICIES = new Map([
  ['members', TABLE_POLICY],
  ['owner', Object.freeze({ read: 'members', write: 'owner' })],
  ['private', Object.freeze({ read: 'owner', write: 'owner' })],
]);

// The sharing notice Homeroom puts on every screen of a bot-made project
// (framework2-creation/starter.js). True only while every table is shared.
const MEMBER_NOTICE = 'All current and future community members can read, add, change and delete all entries, including older entries. Filtering changes what you see. Other members retain access.';
const SCREEN_RE = /^src\/.+\.[jt]sx?$/;

const presetOf = (table) => [...TABLE_POLICIES].find(([, p]) => p.read === table.read && p.write === table.write)?.[0] || null;

/** The tables not every member may read and change, by name. */
function restrictedTables(declarations) {
  return Object.keys(declarations.tables).filter((name) => presetOf(declarations.tables[name]) !== 'members');
}

/**
 * What a commit asks for that the framework does not offer. `files` are its
 * paths and `read(path)` answers one's text. `firstVersion` is true for the
 * change that builds a first version its creator agreed is shared.
 */
function sourceProblems(files, declarations, { read, firstVersion = false }) {
  const problems = [];
  if (Object.keys(declarations.functions).length || files.some(p => p.startsWith('functions/') || p === 'server.js')) {
    problems.push('The tables framework supports frontend files and declared tables. Custom functions and app servers are unsupported.');
  }
  if (files.some(p => p.startsWith('migrations/')) || declarations.drop.tables.length || Object.keys(declarations.drop.columns).length) {
    problems.push('Use additive table declarations. App migrations and drops are unsupported.');
  }
  for (const [name, table] of Object.entries(declarations.tables)) {
    const preset = presetOf(table);
    if (!preset) problems.push('Use the members, owner or private preset for ' + name + '.');
    else if (firstVersion && preset !== 'members') problems.push('Use the members preset for ' + name + '. The creator agreed to shared data for this first version.');
    if (table.was || Object.values(table.columns).some(c => c.was)) problems.push('Renaming tables and columns is unsupported.');
  }
  const restricted = restrictedTables(declarations);
  if (restricted.length) {
    for (const file of files.filter(p => SCREEN_RE.test(p) && read(p).includes(MEMBER_NOTICE))) {
      problems.push(file + ' still says every member can read and change all entries, which is not true of ' + restricted.join(', ') + '. Reword that notice to say who can see and change what.');
    }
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

module.exports = { TABLE_POLICY, TABLE_POLICIES, MEMBER_NOTICE, restrictedTables, sourceProblems, changeProblems };
