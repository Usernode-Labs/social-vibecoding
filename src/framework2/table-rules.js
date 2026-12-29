'use strict';

// Who may see and change each table, for people and for the review of a
// change: a table's rules and a server function's rights in plain words,
// what a plan wrote down of both (a JSON block: dapp.json's `tables` with
// the columns left out, and `functions`), and where what was built differs
// from it. Pure: no model reads or writes any of it.

const { isDeepStrictEqual } = require('node:util');
const D = require('./declarations');
const { readFunctions } = require('./server-functions');
const { problems: agreedProblems } = require('./agreed-rules');
const { RIGHTS, SHARED_KEYS, isShared, isPeople, openToVisitors } = require('./sharing');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const FENCE_RE = /^[ \t]*(```|~~~)[^\n]*\n([\s\S]*?)\n?^[ \t]*\1[ \t]*$/gm;
const RULE_KEYS = Object.freeze(['preset', 'read', 'write', 'visitors', 'viaFunctions', 'anonymous', ...SHARED_KEYS]);

const LABELS = Object.freeze({ read: 'See', add: 'Add', edit: 'Change', remove: 'Delete' });
const EVERYONE = 'every project member';
const AUTHOR = 'who added the row';
const VIA = 'only through a server function';
// By a table's read/write pair, who holds each right directly.
const PLAIN = new Map([
  ['members/members', { read: EVERYONE, add: EVERYONE, edit: EVERYONE, remove: EVERYONE }],
  ['members/owner', { read: EVERYONE, add: EVERYONE, edit: AUTHOR, remove: `${AUTHOR}, or a project admin` }],
  ['owner/owner', { read: AUTHOR, add: EVERYONE, edit: AUTHOR, remove: AUTHOR }],
  ['none/none', { read: VIA, add: VIA, edit: VIA, remove: VIA }],
]);

// Whoever can open the app without being in the project: with a public link,
// or anybody when the project is public.
const visitorsSee = (table, existed) => `Visitors, who can open the app without being in the project, can ${existed ? 'now ' : ''}see the rows${
  existed ? ', including the ones added before' : ' too'}${table.anonymous ? '' : ', but not who added them'}.`;

const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);

/** "See and add: every project member. Change: only through a server function." */
function plainWords(holders, closed) {
  const by = new Map();
  for (const right of RIGHTS) {
    const holder = closed.includes(right) ? VIA : holders[right];
    by.set(holder, [...(by.get(holder) || []), LABELS[right]]);
  }
  return [...by].map(([holder, labels]) => {
    const words = listed(labels);
    return `${words[0]}${words.slice(1).toLowerCase()}: ${holder}.`;
  }).join(' ');
}

/** Who holds a right, in as few words as say it: "owner, leader". */
function who(list, roles) {
  if (list.includes('members')) return EVERYONE;
  if (roles.length && ['owner', ...roles].every((w) => list.includes(w))) return 'everyone on it';
  return list.join(', ');
}

function rightWords(right, { any, own }, roles) {
  const parts = [
    ...(any.length ? [who(any, roles)] : []),
    ...(own.length ? [`${who(own, roles)} (only rows they added)`] : []),
  ];
  return `${LABELS[right]}: ${parts.join('; ') || 'nobody'}.`;
}

/** One table's rules, in a few plain words each. `existed`: visitors may see it from now on, and its rows were there before. */
function describe(name, declarations, { existed = false } = {}) {
  const table = declarations.tables[name];
  if (openToVisitors(table)) {
    const members = { ...declarations, tables: { ...declarations.tables, [name]: { ...table, read: 'members' } } };
    return `${describe(name, members)} ${visitorsSee(table, existed)}`;
  }
  const closed = table.viaFunctions || [];
  if (!isShared(table)) {
    const holders = PLAIN.get(`${table.read}/${table.write}`);
    // Somebody who calls a function may not know that a row then names them.
    const named = table.read === 'none' || table.read === 'owner' || !closed.includes('add') ? ''
      : table.anonymous ? ' Nobody is recorded as who added a row.' : ' Whoever sees a row sees whose call added it.';
    if (holders) return plainWords(holders, closed) + named;
    return `Read: ${table.read}. Write: ${table.write}.${closed.length ? ` ${VIA[0].toUpperCase()}${VIA.slice(1)}: ${closed.join(', ')}.` : ''}`;
  }
  const { roles, grants, join } = declarations.tables[table.shared.table].shared;
  const said = (right) => (closed.includes(right) ? `${LABELS[right]}: ${VIA}.` : rightWords(right, table.access[right], roles));
  if (table.shared.through) return `In each row of \`${table.shared.table}\`. ${RIGHTS.map(said).join(' ')}`;
  const people = [
    ...(roles.length ? [`owner is always on it, and adds and removes ${roles.join(', ')}`] : []),
    ...Object.entries(grants).map(([role, may]) => `${role} adds and removes ${may.join(', ')}`),
    ...(join ? [`any project member can join as ${join}`] : []),
    ...(roles.length ? ['anyone but the owner can take themselves off'] : []),
  ];
  return [
    said('read'), `Add: ${closed.includes('add') ? `${VIA}. Who calls it` : `${EVERYONE}, who`} is then its owner.`, said('edit'), said('remove'),
    ...(people.length ? [`People: ${people.join('; ')}.`] : []),
  ].join(' ');
}

const LENT = Object.freeze({
  read: (table) => `see every row of ${table}`,
  add: (table) => `add rows to ${table}`,
  edit: (table) => `change any row of ${table}`,
  remove: (table) => `delete any row of ${table}`,
});

/** What a server function may do, in plain words: who calls it, and what it may do that they may not. */
function describeFunction(name, declarations) {
  const { call, allow = {} } = declarations.functions[name];
  const lent = Object.entries(allow).flatMap(([table, rights]) => rights.map((right) => LENT[right](`\`${table}\``)));
  return `Called by: ${call === 'admin' ? 'project admins only' : EVERYONE}. ${lent.length
    ? `Beyond what they may do themselves, it can ${listed(lent)}.` : 'It can do only what they may do themselves.'}`;
}

/**
 * What a plan wrote down: every fenced block that is JSON, later blocks over
 * earlier ones. `tables` holds the plan's own object for each table given a
 * preset, `viaFunctions` or `visitors`, `functions` the one for each server function.
 * Two Maps by name, empty when the plan has none.
 */
function fromPlan(markdown) {
  const tables = new Map();
  const functions = new Map();
  for (const [, , body] of String(markdown || '').matchAll(FENCE_RE)) {
    let block;
    try { block = JSON.parse(body); } catch { continue; }
    const entries = (key) => (isObject(block) && isObject(block[key]) ? Object.entries(block[key]).filter(([, v]) => isObject(v)) : []);
    for (const [name, table] of entries('tables')) if (table.preset || table.viaFunctions || table.visitors) tables.set(name, table);
    for (const [name, fn] of entries('functions')) functions.set(name, fn);
  }
  return { tables, functions };
}

const rulesOf = (table) => ({
  read: table.read, write: table.write, access: table.access ?? null, shared: table.shared ?? null, viaFunctions: table.viaFunctions ?? null,
  anonymous: !!table.anonymous,
});
const rightsOf = (fn) => ({ call: fn.call, allow: fn.allow ?? null });
const pick = (obj, test) => Object.fromEntries(Object.entries(obj).filter(([key]) => test(key)));

/**
 * Where what was built differs from the plan, a sentence each. `manifest`
 * is dapp.json with the server functions read into it (`whole`). The plan's
 * rules are read on the built columns, so a rule left to its default and the
 * same rule written out are one rule. `agreed` is what a first version's
 * creator agreed to (agreed-rules.js), which comes before its plan: where the
 * plan's rules for a table would leave it, following them is no request.
 */
function differences(plan, manifest, agreed = null) {
  const built = D.checkDeclarations(manifest);
  if (!(plan.tables.size || plan.functions.size) || !built.ok) return [];
  const out = [];
  const tables = { ...manifest.tables };
  for (const [name, rules] of plan.tables) {
    if (!built.declarations.tables[name]) { out.push(`The plan has a table ${name}, and the change does not add it.`); continue; }
    // An existing table is planned by what may still change on it: its other rules stay.
    const planned = (key) => (rules.preset ? RULE_KEYS.includes(key) : ['viaFunctions', 'visitors'].includes(key) && Object.hasOwn(rules, key));
    tables[name] = { ...pick(tables[name], (key) => !planned(key)), ...pick(rules, planned) };
  }
  const functions = { ...manifest.functions };
  for (const [name, fn] of plan.functions) {
    if (!built.declarations.functions[name]) { out.push(`The plan has a server function ${name}, and the change does not add it.`); continue; }
    const planned = (key) => key === 'call' || key === 'allow';
    functions[name] = { ...pick(functions[name], (key) => !planned(key)), ...pick(fn, planned) };
  }
  const planned = D.checkDeclarations({ ...manifest, tables, functions });
  if (!planned.ok) {
    return [...out, `The plan's rules cannot be used as written: ${planned.errors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join('; ')}.`];
  }
  for (const name of plan.tables.keys()) {
    const now = built.declarations.tables[name];
    const then = planned.declarations.tables[name];
    if (!now || !then || isDeepStrictEqual(rulesOf(now), rulesOf(then))) continue;
    if (agreed) {
      const leaves = (table) => agreedProblems(agreed, { ...built.declarations, tables: { ...built.declarations.tables, [name]: table } }).length;
      if (leaves(then) > leaves(now)) continue;
    }
    out.push(`${name} was built with other rules than the plan. The plan says: ${describe(name, planned.declarations)}`);
  }
  for (const name of plan.functions.keys()) {
    const now = built.declarations.functions[name];
    if (!now || isDeepStrictEqual(rightsOf(now), rightsOf(planned.declarations.functions[name]))) continue;
    out.push(`The server function ${name} was built with other rights than the plan. The plan says: ${describeFunction(name, planned.declarations)}`);
  }
  return out;
}

/** dapp.json with the project's server functions read into it, checked. Null when either is refused. */
function whole(manifest, sources) {
  const { functions, files, problems } = readFunctions([...sources.keys()], (path) => sources.get(path));
  if (problems.length || !isObject(manifest) || Object.hasOwn(manifest, 'functions')) return null;
  const full = { ...manifest, functions };
  const got = D.checkDeclarations(full);
  return got.ok ? { manifest: full, declarations: got.declarations, sourceOf: (name) => sources.get(files[name]), files } : null;
}

/**
 * What a change's rules are, for people:
 *   tables       [{ name, text }]: the tables it adds, those it leaves more of to functions, and
 *                those it opens to visitors or closes to them, or gives a column visitors will see
 *   functions    [{ name, text, path, source }]: the server functions it adds or gives other
 *                rights, and those with rights of their own whose file it changes
 *   differences  [sentence]: where they left the plan
 *   shares       a table's rows are shared one by one
 *   visitors     people outside the project can see some of these tables
 *   lends        a function may do more than its caller, or people may do something only through one
 *   shown        [sentence]: the columns of each table visitors can see
 *   held         [sentence]: which rows of its tables are not deleted while other rows point at them
 * `manifest` and `base` are dapp.json at the change and at main (null when
 * there is none), `sources` and `baseSources` their .server.ts files, a Map
 * of path to text. Null when the change does none of this, or its rules are
 * refused (its preview says why).
 */
function report({ manifest, base = null, plan = null, agreed = null, sources = new Map(), baseSources = new Map() }) {
  const next = whole(manifest, sources);
  if (!next) return null;
  const before = base ? whole(base, baseSources) : null;
  const { tables, functions } = next.declarations;
  const had = before?.declarations ?? { tables: {}, functions: {} };
  const closes = (name) => (tables[name].viaFunctions || []).some((right) => !had.tables[name].viaFunctions?.includes(right));
  const opened = (name) => openToVisitors(tables[name]) && !(had.tables[name] && openToVisitors(had.tables[name]));
  const shut = (name) => !openToVisitors(tables[name]) && !!had.tables[name] && openToVisitors(had.tables[name]);
  const added = (name) => (openToVisitors(tables[name]) && had.tables[name] && !opened(name)
    ? Object.keys(tables[name].columns).filter((col) => !Object.hasOwn(had.tables[name].columns, col)) : []);
  const text = (name) => `${describe(name, next.declarations, { existed: opened(name) && !!had.tables[name] })}${
    shut(name) ? ' Visitors can no longer see the rows.' : ''}${
    added(name).length ? ` New for visitors to see: ${listed(added(name).map((col) => `\`${col}\``))}.` : ''}`;
  // Homeroom's own people tables are told with the table they belong to.
  const newTables = Object.keys(tables).filter((name) => !isPeople(tables[name]) && (!had.tables[name] || closes(name) || opened(name) || shut(name) || added(name).length));
  const newFunctions = Object.keys(functions).filter((name) => {
    const fn = had.functions[name];
    return !fn || !isDeepStrictEqual(rightsOf(fn), rightsOf(functions[name]))
      || (!!functions[name].allow && before.sourceOf(name) !== next.sourceOf(name));
  });
  if (!newTables.length && !newFunctions.length) return null;
  const planned = fromPlan(plan);
  const unplanned = plan == null ? [] : newFunctions.filter((name) => functions[name].allow && !planned.functions.has(name)
    && !isDeepStrictEqual(had.functions[name]?.allow, functions[name].allow));
  const unasked = plan == null ? [] : newTables.filter((name) => opened(name) && !['preset', 'visitors'].some((key) => planned.tables.get(name)?.[key]));
  return {
    shares: newTables.some((name) => isShared(tables[name])),
    visitors: newTables.some((name) => openToVisitors(tables[name])),
    lends: newFunctions.some((name) => functions[name].allow) || newTables.some((name) => tables[name].viaFunctions || tables[name].read === 'none'),
    tables: newTables.map((name) => ({ name, text: text(name) })),
    functions: newFunctions.map((name) => ({ name, text: describeFunction(name, next.declarations), path: next.files[name], source: next.sourceOf(name) })),
    shown: newTables.filter((name) => openToVisitors(tables[name])).map((name) => shownColumns(name, tables[name])),
    held: newTables.flatMap((name) => heldBy(name, tables)),
    differences: [...differences(planned, next.manifest, agreed),
      ...unasked.map((name) => `The plan says nothing of visitors seeing ${name}.`),
      ...unplanned.map((name) => `The plan says nothing of the server function ${name} and its rights.`)],
  };
}

/** What of a table's rows visitors get, for the reviewer: people read the rules, not the columns. */
function shownColumns(name, table) {
  const columns = Object.entries(table.columns).map(([key, col]) => `${key} (${col.type === 'user' ? 'a person, kept from visitors' : col.type === 'ref' ? `ref to ${col.to}` : col.type})`);
  return `Visitors can see these columns of \`${name}\`: ${columns.join(', ')}.`;
}

/** Which tables' rows keep a row of this one from being deleted, whoever may delete it: a sentence, or none. */
function heldBy(name, tables) {
  const by = Object.keys(tables).filter((other) => other !== name
    && Object.values(tables[other].columns).some((col) => col.type === 'ref' && col.to === name && col.onDelete === 'restrict'));
  return by.length ? [`A row of \`${name}\` cannot be deleted while a row of ${listed(by.map((other) => `\`${other}\``))} points at it.`] : [];
}

const HEADING = '**Who can see and change the data** (Homeroom enforces this)';

/** What people read of a change's rules: each table's, each function's, and where they left the plan. */
function lines(found) {
  if (!found) return '';
  return [HEADING, '', ...found.tables.map(({ name, text }) => `- \`${name}\`: ${text}`),
    ...found.functions.map(({ name, text }) => `- Server function \`${name}\`: ${text}`),
    ...found.differences.map((text) => `- Not as planned: ${text}`)].join('\n');
}

const MAX_CODE_CHARS = 40000;

/**
 * The same for the reviewer, with the columns visitors see, which rows cannot be
 * deleted and the functions' code: a right they are lent covers every row of a table, so what one person
 * may do is in their checks.
 */
function linesWithCode(found) {
  const files = new Map((found?.functions || []).map(({ path, source }) => [path, source]));
  const code = [...files].map(([path, source]) => `==== ${path} ====\n${source}`).join('\n\n');
  const rules = [lines(found), ...[...(found?.shown || []), ...(found?.held || [])].map((text) => `- ${text}`)].join('\n');
  if (!code) return rules;
  return `${rules}\n\n${code.length > MAX_CODE_CHARS ? `${code.slice(0, MAX_CODE_CHARS)}\n(cut here: the rest was not shown to you)` : code}`;
}

module.exports = { HEADING, describe, describeFunction, fromPlan, differences, report, lines, linesWithCode };
