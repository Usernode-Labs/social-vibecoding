'use strict';

const { isDeepStrictEqual } = require('node:util');
const { isPeople } = require('./sharing');
const agreedRules = require('./agreed-rules');

// What a bot-made first version uses when its creator agreed that all its
// data is shared (framework2-creation/access.js). One whose creator agreed
// to other rules is compared with those instead (agreed-rules.js).
const TABLE_POLICY = Object.freeze({ read: 'members', write: 'members' });

// What any other new table may choose, as read/write pairs. The schema's row
// policies enforce each one (schema/model.js). `shared` says who by row
// (sharing.js), and `hidden` leaves the table to server functions. The
// remaining presets are declared in declarations.js and not offered yet.
const TABLE_POLICIES = new Map([
  ['members', TABLE_POLICY],
  ['owner', Object.freeze({ read: 'members', write: 'owner' })],
  ['private', Object.freeze({ read: 'owner', write: 'owner' })],
  ['shared', Object.freeze({ read: 'shared', write: 'shared' })],
  ['hidden', Object.freeze({ read: 'none', write: 'none' })],
]);

// The sharing notice on every screen of a bot-made project whose tables are
// all shared. Homeroom writes it on each build (access-lines.js); a project
// made before 23 December 2026 has its own copy in its root layout.
const MEMBER_NOTICE = 'All current and future community members can read, add, change and delete all entries, including older entries. Filtering changes what you see. Other members retain access.';
const SCREEN_RE = /^src\/.+\.[jt]sx?$/;

const presetOf = (table) => [...TABLE_POLICIES].find(([, p]) => p.read === table.read && p.write === table.write)?.[0] || null;

/** The app's tables not every member may read and change, by name. */
function restrictedTables(declarations) {
  return Object.entries(declarations.tables)
    .filter(([, table]) => !isPeople(table) && (presetOf(table) !== 'members' || table.viaFunctions)).map(([name]) => name);
}

/**
 * What a commit asks for that the framework does not offer. `files` are its
 * paths and `read(path)` answers one's text. `firstVersion` is true for the
 * change that builds a bot-made first version, and `agreed` then holds the
 * rules its creator agreed to, null when all of its data is shared. `base`
 * is what the project declared before.
 */
function sourceProblems(files, declarations, { read, firstVersion = false, agreed = null, base = null }) {
  const problems = [];
  if (files.some(p => p.startsWith('functions/') || p === 'server.js')) {
    problems.push('App servers and a functions folder are unsupported. Write backend code as a server function, in a .server.ts file under src.');
  }
  if (firstVersion && Object.keys(declarations.functions).length) {
    problems.push('Leave server functions out of this first version: ' + Object.keys(declarations.functions).join(', ') + '. A later change can add them.');
  }
  if (files.some(p => p.startsWith('migrations/')) || declarations.drop.tables.length || Object.keys(declarations.drop.columns).length) {
    problems.push('Use additive table declarations. App migrations and drops are unsupported.');
  }
  for (const [name, table] of Object.entries(declarations.tables)) {
    if (isPeople(table)) continue; // Homeroom's own, made for a table listed here too.
    const preset = presetOf(table);
    if (!preset) problems.push('Use the members, owner, private, shared or hidden preset for ' + name + '.');
    else if (firstVersion && !agreed && (preset !== 'members' || table.viaFunctions)) problems.push('Use the members preset for ' + name + '. The creator agreed to shared data for this first version.');
    else if (firstVersion && (preset === 'hidden' || table.viaFunctions)) problems.push('Let people use ' + name + ' directly. A first version has no server functions, so nobody could reach what is left to them.');
    if (table.was || Object.values(table.columns).some(c => c.was)) problems.push('Renaming tables and columns is unsupported.');
  }
  if (firstVersion && agreed) problems.push(...agreedRules.problems(agreed, declarations, { base }));
  const restricted = restrictedTables(declarations);
  if (restricted.length) {
    for (const file of files.filter(p => SCREEN_RE.test(p) && read(p).includes(MEMBER_NOTICE))) {
      problems.push(file + ' still says every member can read and change all entries, which is not true of ' + restricted.join(', ') + '. Show accessLines from .homeroom/access there instead, which Homeroom writes from dapp.json, or reword that notice to say who can see and change what.');
    }
  }
  return problems;
}

/**
 * What a change does to the tables of `base` that the framework does not
 * offer. A table's rules are fixed once it is in `published` (the base
 * itself, unless a preview says what its project has published): one that
 * only this change's own preview knows may still get them right.
 */
function changeProblems(base, next, { published = base } = {}) {
  const problems = [];
  for (const [name, before] of Object.entries(base?.tables || {})) {
    const after = next.tables[name];
    if (!after) { problems.push('Keep the existing table ' + name + '.'); continue; }
    const { columns, viaFunctions: closed = [], ...rules } = before;
    const { columns: newColumns, viaFunctions: nowClosed = [], ...newRules } = after;
    // Leaving more to functions only takes direct rights away, and no row
    // changes, so a published table may do it. It may not go back.
    const reopened = closed.some((right) => !nowClosed.includes(right));
    if (published?.tables[name] && (reopened || !isDeepStrictEqual(rules, newRules))) problems.push('Keep the existing rules for ' + name + '.');
    for (const [key, column] of Object.entries(columns)) {
      if (!isDeepStrictEqual(column, newColumns[key])) problems.push('Keep the existing column ' + name + '.' + key + '.');
    }
    for (const [key, column] of Object.entries(newColumns)) {
      if (!columns[key] && column.required && column.default == null) problems.push('Give the new required column ' + name + '.' + key + ' a default.');
    }
  }
  return problems;
}

/**
 * What nothing refuses and an author may have missed, a sentence each: a
 * table people add to only through a function, whose rows they may still
 * edit past whatever that function checked.
 */
function notices(declarations) {
  return Object.entries(declarations.tables)
    .filter(([, table]) => table.viaFunctions?.includes('add') && !table.viaFunctions.includes('edit'))
    .map(([name]) => name + ' is added to only through a function, but people may still edit its rows directly. If a function relies on what a row says, add "edit" to its viaFunctions.');
}

module.exports = { TABLE_POLICY, TABLE_POLICIES, MEMBER_NOTICE, restrictedTables, sourceProblems, changeProblems, notices };
