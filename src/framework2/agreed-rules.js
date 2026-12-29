'use strict';

// Who may see and change each kind of data in a first version, as its
// creator agreed to it before the build (framework2-creation/planning.js
// writes the card). Four answers a table can hold, or one the app's server
// functions keep: `app_changes` for data every member sees and only functions
// change, `app_shows` for data the request holds back from somebody, and
// `app_rules` where nobody said which. The last two are a hidden table, which
// only functions reach. The sentences are fixed: nothing a model wrote says
// what somebody may see. Pure.
//
// The agreement is a list of { what, who, table }: the kind of data in the
// creator's words, the answer, and the table Homeroom named for it. A build
// is compared with it (problems), so a table may never be more open than
// its line.

const { isDeepStrictEqual } = require('node:util');
const { isShared, isPeople, openToVisitors } = require('./sharing');

// What a model may answer (rules-question.js), and what is kept of it: its
// `other` is stored as `app_rules`, until the second question says whether
// every member sees it (withSeen). An agreement made before first versions
// had server functions may hold `other` itself, which was built as shared data.
const WHO = Object.freeze(['everyone', 'author_changes', 'author_only', 'group_only', 'other']);
const KEPT = Object.freeze([...WHO, 'app_changes', 'app_shows', 'app_rules']);
const MAX_KINDS = 4;
const MAX_WHAT = 48;
const HEADING = 'Who can see and change what';
const LATER = 'Every member includes people who join later.';

const EVERYONE = 'every member can see, add, change and delete them.';
const SENTENCES = Object.freeze({
  everyone: EVERYONE,
  author_changes: 'every member can see them. Only the person who added one can change it. They or a project admin can delete it.',
  author_only: 'only the person who added one can see, change or delete it.',
  group_only: 'only the people in the same group can see, change or delete them.',
  other: `Homeroom cannot limit this the way you described in a first version yet, so ${EVERYONE}`,
  app_changes: 'every member can see them. The app changes them only by the rules in the request.',
  app_shows: 'not every member can see all of them. The app shows and changes them only by the rules in the request.',
  app_rules: 'no member can open these directly. The app shows and changes them by the rules in the request.',
});

// How closed a table is. A higher number shows and lets change less.
const OPEN = 0;
const AUTHOR = 1;
const GROUP = 2;
const PRIVATE = 3;
const HIDDEN = 4;
const NEEDED = Object.freeze({ everyone: OPEN, other: OPEN, author_changes: AUTHOR, group_only: GROUP, author_only: PRIVATE, app_changes: AUTHOR, app_shows: HIDDEN, app_rules: HIDDEN });
const PRESETS = Object.freeze({ everyone: 'members', other: 'members', author_changes: 'owner', group_only: 'shared', author_only: 'private', app_changes: 'members', app_shows: 'hidden', app_rules: 'hidden' });

// Every right people would otherwise use on a table directly.
const RIGHTS = Object.freeze(['add', 'edit', 'remove']);
const onlyFunctionsChange = (table) => RIGHTS.every((right) => table.viaFunctions?.includes(right));
/** The rules of a kind's table, as dapp.json declares them, and in words. */
const ruleOf = (who) => ({ preset: PRESETS[who], ...(who === 'app_changes' ? { viaFunctions: RIGHTS } : {}) });
const ruleText = (who) => `${PRESETS[who]} preset${who === 'app_changes' ? ' with "viaFunctions": ["add", "edit", "remove"]' : ''}`;
/** The kinds the request's own rules decide, which server functions keep. */
const byFunctions = (data) => data.filter((d) => ['app_changes', 'app_shows', 'app_rules'].includes(d.who));

// The starter's example table, whose rules are fixed, and names that would
// need quoting in a server function's SQL later.
const TAKEN = Object.freeze(['entries', 'all', 'case', 'check', 'column', 'data', 'end', 'group', 'limit', 'order', 'select', 'table', 'user', 'when']);
const TABLE_RE = /^[a-z][a-z0-9_]{0,47}$/;

/** A kind's name as it can stand in a card, a spec and a description: one line, with no markup in it. */
function cleanWhat(value) {
  return typeof value !== 'string' ? '' : value.normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M} '’,()/+-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_WHAT).trim();
}

function tableName(what, taken) {
  const base = what.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^[0-9_]+/, '').slice(0, 40).replace(/_+$/, '') || 'items';
  const free = (name) => !taken.has(name) && !name.endsWith('_people');
  if (free(base)) return base;
  for (let n = 2; ; n += 1) if (free(`${base}_${n}`)) return `${base}_${n}`;
}

/** A model's answer as an agreement, or null when it is not one. */
function fromAnswer(answer) {
  const given = answer?.data;
  if (!Array.isArray(given) || !given.length || given.length > MAX_KINDS) return null;
  const taken = new Set(TAKEN);
  const out = [];
  for (const entry of given) {
    const what = cleanWhat(entry?.what);
    if (!what || !WHO.includes(entry?.who)) return null;
    const who = entry.who === 'other' ? 'app_rules' : entry.who;
    if (out.some((d) => d.who === who && d.what.toLowerCase() === what.toLowerCase())) continue;
    const table = tableName(what, taken);
    taken.add(table);
    out.push({ what, who, table });
  }
  return out;
}

/** The kinds that need the second question: whether every member may see all of them. */
const unsettled = (data) => data.filter((d) => d.who === 'app_rules').map((d) => d.what);

/** The agreement with that answered: `seen` is a Map of a kind's name to true or false. */
function withSeen(data, seen) {
  return data.map((d) => (d.who === 'app_rules' && seen.has(d.what) ? { ...d, who: seen.get(d.what) ? 'app_changes' : 'app_shows' } : d));
}

/** Whether every kind is everyone's, which is the plain shared app. */
const allShared = (data) => data.every((d) => d.who === 'everyone');

/** Whether stored data is an agreement Homeroom wrote. */
function valid(data) {
  return Array.isArray(data) && data.length > 0 && data.length <= MAX_KINDS && !allShared(data)
    && data.every((d) => d && Object.keys(d).length === 3 && cleanWhat(d.what) === d.what && d.what
      && KEPT.includes(d.who) && typeof d.table === 'string' && TABLE_RE.test(d.table) && !TAKEN.includes(d.table))
    && new Set(data.map((d) => d.table)).size === data.length;
}

/** The agreement in one paragraph of plain words, as the card, the spec and the proposal say it. */
function statement(data) {
  return [`${HEADING} in this version.`, ...data.map((d) => `${d.what}: ${SENTENCES[d.who]}`), LATER].join(' ');
}

/** Whether a line is a paragraph `statement` wrote, for this agreement or an earlier one. */
const isStatement = (line) => line.startsWith(`${HEADING} in this version. `) && line.endsWith(` ${LATER}`);

/** Whether the build will have a table not every member may read and change. */
const restricts = (data) => data.some((d) => NEEDED[d.who] > OPEN);

/** What the spec writer and the builder are told to declare. */
function instructions(data) {
  const groups = data.some((d) => d.who === 'group_only');
  return [
    'Homeroom compares dapp.json with this and refuses a table that is more open. Use exactly these table names and presets, and add the columns:',
    JSON.stringify({ tables: Object.fromEntries(data.map((d) => [d.table, ruleOf(d.who)])) }),
    ...data.map((d) => `- \`${d.table}\` holds "${d.what}": ${SENTENCES[d.who]}`),
    'Keep each kind in its own table. Never put it in a column of a table that more people can see or change.',
    'A table you add beside these is at least as closed as the table it points at through a ref. If it points at none, it is as closed as the tables that point at it. If it is linked to none and some data here is not for every member, make it private.'
      + ' A `members` table that leaves "edit" and "remove" to functions counts as closed as an `owner` one.',
    'Leave the starter\'s `entries` table as it is, and unused.',
    ...(data.some((d) => d.who === 'app_changes') ? [
      'Where a `members` table above leaves "add", "edit" and "remove" to functions, screens read it live like any other table, and need no server function for that. Every change goes through one, which checks the request\'s rules for whoever calls: whose row it is, how many there may be, until when.',
    ] : []),
    ...(data.some((d) => PRESETS[d.who] === 'hidden') ? [
      'Only server functions reach a `hidden` table. The request says who sees and changes what in it: each function checks that for whoever calls, and returns nothing more.',
      'What every member may see of it live, such as a total, goes in a table of its own that only functions write: `members` with "viaFunctions": ["add", "edit", "remove"] and "anonymous": true. Without "anonymous", each row tells every member whose call added it.',
    ] : []),
    'A server function never gives anybody more than is agreed here. Put "edit" or "remove" in its `allow` only where the table\'s "viaFunctions" closes that right, and check in the code that this person may do it.'
      + ' Where it reads rows its caller may not see, it returns only a result such as a count, never the rows or whose they are.',
    ...(restricts(data) ? [
      'Nobody may delete somebody else\'s entry by deleting the row it points at. When a ref points at a row that people other than its owner may delete, make it optional with "onDelete": "setNull", and show the entry without that row.'
        + ' In a table every member reads you may use "restrict" instead: the row then cannot be deleted while an entry points at it, and the screen says why. Never use "cascade" there.',
    ] : []),
    ...(groups ? [
      '`shared` means only the people on a row see it. The group itself is a table with "preset": "shared" (add it if it is not listed), and what belongs to it uses "preset": "shared" with "through" naming its ref column to that table. Whoever adds the group adds its people on a screen you build. Read "shared" in the platform conventions first.',
      'If the group\'s own table is listed above as `members` or `owner`, make it `shared` too, with "access" that lets members read it and lets nobody change more than its line says.',
      'Add "join" only if the request says that members may let themselves in.',
    ] : []),
  ];
}

const refsOf = (table) => Object.values(table.columns).filter((c) => c.type === 'ref').map((c) => c.to);

/** How closed a built table is; null for a rule a first version does not offer. */
function levelOf(table) {
  if (!isShared(table)) return { 'members/members': OPEN, 'members/owner': AUTHOR, 'owner/owner': PRIVATE, 'none/none': HIDDEN }[`${table.read}/${table.write}`] ?? null;
  const { read, edit, remove } = table.access;
  if (![read, edit, remove].some((right) => right.any.includes('members'))) return GROUP;
  return [edit, remove].every((right) => right.any.every((who) => who === 'owner')) ? AUTHOR : OPEN;
}

/** The same for a table Homeroom did not name: one whose rows people leave to functions is no list everybody keeps. */
function closedness(table) {
  const level = levelOf(table);
  return level === OPEN && ['edit', 'remove'].every((right) => table.viaFunctions?.includes(right)) ? AUTHOR : level;
}

// Who besides a row's owner (and a project admin) may delete it.
const NOBODY = 0;
const PEOPLE = 1;
const MEMBERS = 2;
function othersDelete(table) {
  if (!isShared(table)) return table.write === 'members' ? MEMBERS : NOBODY;
  const { any } = table.access.remove;
  if (any.includes('members')) return MEMBERS;
  return any.some((who) => who !== 'owner') ? PEOPLE : NOBODY;
}

/**
 * The refs through which somebody could delete an entry that is not theirs
 * to delete: its rows go with a row that more people may delete. Deleting
 * one's own row with what others hung on it stays allowed, and so does a
 * group's row with what is kept in the group (`through`).
 */
function lostWithOthers(tables, listed) {
  // The creator agreed that only the app deletes these, by its rules.
  const kept = (name) => (listed.get(name)?.who === 'app_changes' ? NOBODY : othersDelete(tables[name]));
  return Object.entries(tables).flatMap(([name, table]) => (isPeople(table) ? [] : Object.entries(table.columns)
    .filter(([column, c]) => c.type === 'ref' && c.onDelete === 'cascade' && tables[c.to]
      && !(isShared(table) && table.shared.through === column) && othersDelete(tables[c.to]) > kept(name))
    .map(([column, c]) => ({ name, column, to: c.to }))));
}

/**
 * The rights a function is lent on rows whose people were told that nobody
 * else changes them. Where `viaFunctions` closes the right, a function needs
 * it even for its caller's own rows, and what it checks is the review's.
 */
function lentPast(listed, { tables, functions = {} }) {
  return Object.entries(functions).flatMap(([fn, { allow = {} }]) => Object.entries(allow).flatMap(([name, rights]) => {
    const said = listed.get(name);
    if (!said || ![AUTHOR, GROUP, PRIVATE].includes(NEEDED[said.who])) return [];
    const more = rights.filter((right) => ['edit', 'remove'].includes(right) && !tables[name].viaFunctions?.includes(right));
    return more.length ? [{ fn, name, more, said }] : [];
  }));
}

/**
 * The tables that would tell who did something nobody may see: a function
 * that uses data kept from other people adds their rows, each row names who
 * called it, and more people see the row. Each with the function and the data.
 */
function tellingWho(listed, { tables, functions = {} }) {
  const out = new Map();
  for (const [fn, { allow = {} }] of Object.entries(functions)) {
    const secret = Object.keys(allow).map((name) => listed.get(name)).find((d) => d && NEEDED[d.who] >= PRIVATE);
    if (!secret) continue;
    for (const [name, rights] of Object.entries(allow)) {
      const table = tables[name];
      if (out.has(name) || !rights.includes('add') || listed.has(name) || isPeople(table) || isShared(table)) continue;
      if (table.read === 'members' && !table.anonymous) out.set(name, { name, fn, secret });
    }
  }
  return [...out.values()];
}

/** The tables of a first version that nobody could put anything in: only a function may, and none does. */
function unreachable({ tables, functions = {} }) {
  return Object.keys(tables).filter((name) => !isPeople(tables[name])
    && (tables[name].read === 'none' || tables[name].viaFunctions?.includes('add'))
    && !Object.values(functions).some((fn) => fn.allow?.[name]?.includes('add')))
    .map((name) => `Nobody can add to ${name}: it leaves that to server functions, and none may. Write the function that adds its rows, with "allow": { "${name}": ${tables[name].read === 'none' ? '["read", "add"]' : '["add"]'} }, or let people add to it directly.`);
}

/**
 * How closed a table the agreement does not name must be, and which agreed
 * table says so. What points at an agreed table says something about its
 * rows. What only is pointed at is as open as the most open table that
 * shows it. What is linked to none could hold anything.
 */
function neededBy(name, tables, listed) {
  const walk = (next) => {
    const seen = new Set([name]);
    const found = [];
    for (const at of seen) {
      for (const to of next(at)) {
        if (!tables[to] || seen.has(to)) continue;
        if (listed.has(to)) found.push(listed.get(to));
        else seen.add(to);
      }
    }
    return found;
  };
  const by = (list, better) => list.reduce((a, b) => (a && !better(NEEDED[b.who], NEEDED[a.who]) ? a : b), null);
  const above = by(walk((at) => refsOf(tables[at])), (a, b) => a > b);
  if (above) return above;
  const below = by(walk((at) => Object.keys(tables).filter((t) => !isPeople(tables[t]) && refsOf(tables[t]).includes(at))), (a, b) => a < b);
  if (below) return below;
  return by([...listed.values()].filter((d) => NEEDED[d.who] >= GROUP), (a, b) => a > b);
}

const USE = Object.freeze({
  [AUTHOR]: 'Use the owner preset, or a more closed one.',
  [GROUP]: 'Share it with the people of the same group, or use the private preset.',
  [PRIVATE]: 'Use the private preset, or hidden.',
});

// Read once: the starter is part of this image.
let starter = null;
function starterDeclarations() {
  starter ||= require('./declarations').checkDeclarations(require('./starter/files/dapp.json')).declarations;
  return starter;
}

/** The tables of a first version that people outside the project could read. Nobody was asked about that, so none may yet. */
function openedUnasked({ tables }) {
  return Object.keys(tables).filter((name) => openToVisitors(tables[name]))
    .map((name) => `Take "visitors" off ${name}: a first version is for the project's members. Once it is live, a change can open the table to visitors.`);
}

/**
 * Where declarations leave the agreement, a sentence each. `base` is what
 * the project had before the build, the starter's when nothing says: a table
 * it had and the build left alone holds none of the agreed data.
 */
function problems(data, given, { base = null } = {}) {
  // Whether visitors read a table is refused on its own. The rest is about members.
  const tables = Object.fromEntries(Object.entries(given.tables).map(([name, t]) => [name, openToVisitors(t) ? { ...t, read: 'members' } : t]));
  const declarations = { ...given, tables };
  const listed = new Map(data.map((d) => [d.table, d]));
  const groups = data.some((d) => d.who === 'group_only');
  const out = openedUnasked(given);
  for (const d of data) {
    const table = tables[d.table];
    const said = `The creator agreed on "${d.what}": ${SENTENCES[d.who]}`;
    if (!table) {
      if (NEEDED[d.who] > OPEN) out.push(`Add the table ${d.table} with the ${ruleText(d.who)}. ${said}`);
      continue;
    }
    const level = levelOf(table);
    // A group's own table is shared, whoever else may see it.
    const fits = d.who === 'app_changes' ? !isShared(table) && table.read === 'members' && onlyFunctionsChange(table) : isShared(table) ? groups && d.who !== 'author_only' && level >= NEEDED[d.who] : level === NEEDED[d.who] && d.who !== 'group_only';
    if (!fits) out.push(`Use the ${ruleText(d.who)} for ${d.table}. ${said}`);
  }
  for (const [name, table] of Object.entries(tables)) {
    if (listed.has(name) || isPeople(table)) continue;
    if (isDeepStrictEqual((base || starterDeclarations()).tables[name], table)) continue;
    const need = neededBy(name, tables, listed);
    const level = closedness(table);
    // Beside a hidden table, a row only its author sees shows nobody else anything.
    const least = need && Math.min(NEEDED[need.who], PRIVATE);
    if (!need || level === null || level >= least) continue;
    out.push(`${name} is more open than what the creator agreed on "${need.what}". ${USE[least]} `
      + 'If its rows belong to data that more people may see, point a ref at that table.');
  }
  for (const { name, column, to } of lostWithOthers(tables, listed)) {
    const said = listed.get(name);
    out.push(`Keep the rows of ${name} when a row of ${to} is deleted: people who may not delete them could delete them that way. `
      + `Make ${column} optional with "onDelete": "setNull"${[OPEN, AUTHOR].includes(levelOf(tables[name])) ? ', or use "restrict"' : ''}.`
      + (said ? ` The creator agreed on "${said.what}": ${SENTENCES[said.who]}` : ''));
  }
  for (const { fn, name, more, said } of lentPast(listed, declarations)) {
    out.push(`Take ${more.map((right) => `"${right}"`).join(' and ')} on ${name} out of what the server function ${fn} is allowed: it could change rows other people added. `
      + `The creator agreed on "${said.what}": ${SENTENCES[said.who]} Keep what others may change in a table of its own.`);
  }
  for (const { name, fn, secret } of tellingWho(listed, declarations)) {
    out.push(`${name} tells who uses "${secret.what}": the server function ${fn} adds its rows, each row names whoever called, and every member sees it. `
      + `Give ${name} the members preset with "viaFunctions": ["add", "edit", "remove"] and "anonymous": true, so that nobody is recorded. `
      + 'Only if the request wants people named there, keep them in a user column.');
  }
  // Another group's people would see what this group's row holds.
  const rootOf = (name) => (tables[name] && isShared(tables[name]) && levelOf(tables[name]) === GROUP ? tables[name].shared.table : null);
  for (const [name, table] of Object.entries(tables)) {
    if (isPeople(table) || !rootOf(name)) continue;
    const other = refsOf(table).find((to) => rootOf(to) && rootOf(to) !== rootOf(name));
    if (other) out.push(`${name} points at ${other}, which other people can see. Share both through ${rootOf(other)}.`);
  }
  return out;
}

/** Where the rules a spec wrote down (table-rules.js fromPlan) leave the agreement: it has no columns yet, so only the presets are read. */
function specProblems(data, plan) {
  const groups = data.some((d) => d.who === 'group_only');
  const opened = [...plan.tables].filter(([, rules]) => rules.visitors).map(([name]) => `The specification opens ${name} to visitors, and a first version is for the project's members.`);
  return [...opened, ...data.flatMap((d) => {
    const preset = plan.tables.get(d.table)?.preset;
    if (!preset || preset === PRESETS[d.who] || (groups && preset === 'shared' && d.who !== 'author_only')) return [];
    return [`The specification gives ${d.table} the ${preset} preset, and the creator agreed to ${PRESETS[d.who]}.`];
  })];
}

module.exports = {
  WHO, MAX_KINDS, HEADING, SENTENCES, LATER, fromAnswer, unsettled, withSeen, byFunctions, allShared, valid, statement, isStatement, restricts, instructions, openedUnasked, problems, specProblems, unreachable,
};
