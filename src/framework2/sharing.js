'use strict';

// Rows shared with chosen people: the "shared" preset of a table
// (declarations.js reads it from dapp.json; schema/model.js writes its row
// policies). Pure, and it needs nothing but itself.
//
// The source form, on the table people share:
//
//   "clubs": { "preset": "shared",
//     "roles": ["member", "leader"],          default ["viewer", "editor"]
//     "join": "member",                       a role any member may take
//     "grants": { "leader": ["member"] },     who else adds and removes whom
//     "access": { "read": ["members"], "edit": ["owner", "leader"] },
//     "columns": { … } }
//
// and on a table whose rows belong to one of its rows:
//
//   "messages": { "preset": "shared", "through": "club",
//     "access": { "read": ["people"], "add": ["people"],
//       "edit": { "own": ["people"] },
//       "remove": { "own": ["people"], "any": ["owner", "leader"] } },
//     "columns": { "club": { "type": "ref", "to": "clubs" }, … } }
//
// Homeroom's own words are `owner` (who added the shared row), `people`
// (everyone on it, the owner included) and `members` (everyone in the
// project). Every other word is a role the app named, which means nothing
// here. A list is about any row; `own` is about rows the person added.
//
// Homeroom makes `<table>_people` (row, person, role) for a shared table
// with roles, and it is a table of the declarations from then on. The
// owner is on it too, as `people` says: Homeroom adds them with the role
// `owner` when the row is added, and nobody takes them off. Whoever may
// give roles may give the owner one and take it back; `owner` itself is
// only ever the owner's, and grants nothing the row's owner_id does not.
//
// The normalized form is described in declarations.js ("THE NORMALIZED
// SHAPE", `access` and `shared`): `people` is written out, `members` stands
// alone where it is listed, and `own` lists only who `any` does not.

const RIGHTS = Object.freeze(['read', 'add', 'edit', 'remove']);
const OWN_WORDS = Object.freeze(['owner', 'people', 'members']);
const DEFAULT_ROLES = Object.freeze(['viewer', 'editor']);
const ROLE_RE = /^[a-z][a-z0-9_]{0,30}$/;
const MAX_ROLES = 20;
const PEOPLE_SUFFIX = '_people';
// The role of the row's owner on its people: Homeroom's own, never declared.
const OWNER_ROLE = 'owner';
const PEOPLE_COLUMNS = Object.freeze({ row: 'row', person: 'person', role: 'role' });

const SHARED_KEYS = Object.freeze(['roles', 'join', 'grants', 'access', 'through']);

const DEFAULT_ACCESS = Object.freeze({ read: ['people'], add: ['members'], edit: ['owner'], remove: ['owner'] });
const DEFAULT_FOLLOWING = Object.freeze({
  read: ['people'], add: ['owner', 'editor'], edit: ['owner', 'editor'], remove: ['owner', 'editor'],
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const quote = (v) => JSON.stringify(v);
const words = (list) => list.map(quote).join(', ');

/** Whether a list of a right (`any`, `own`) holds `party`. */
const covers = (list, party) => list.includes('members') || list.includes(party);

function readRoles(r, path, value) {
  if (!Array.isArray(value)) { r.fail(path, 'is a list of role names, such as ["viewer", "editor"]'); return []; }
  if (value.length > MAX_ROLES) r.fail(path, `a table has at most ${MAX_ROLES} roles`);
  const out = [];
  for (const role of value) {
    if (typeof role !== 'string' || !ROLE_RE.test(role)) r.fail(path, `${quote(role)} is not a role name (lowercase letters, digits and _, starting with a letter, at most 31)`);
    else if (OWN_WORDS.includes(role)) r.fail(path, `${quote(role)} is Homeroom's own word, so it cannot be a role${role === 'owner' ? ': whoever adds the row is its owner already' : ''}`);
    else if (out.includes(role)) r.fail(path, `${quote(role)} is listed twice`);
    else out.push(role);
  }
  return out;
}

/** One right as { any, own }, with `people` written out; null when refused. */
function readRight(r, path, value, roles) {
  const order = ['owner', ...roles, 'members'];
  const known = [...OWN_WORDS, ...roles];
  const right = Array.isArray(value) ? { any: value } : value;
  if (!isObject(right)) return r.fail(path, 'is a list of who, or { "own": [...], "any": [...] }');
  let ok = true;
  for (const key of Object.keys(right)) {
    if (key !== 'own' && key !== 'any') { r.fail(`${path}.${key}`, `${quote(key)} is not "own" (rows the person added) or "any"`); ok = false; }
  }
  const list = (key) => {
    if (!has(right, key)) return [];
    if (!Array.isArray(right[key])) { r.fail(`${path}.${key}`, 'is a list of who; an empty list means nobody'); ok = false; return []; }
    const out = new Set();
    for (const who of right[key]) {
      if (!known.includes(who)) { r.fail(path, `${quote(who)} is not one of ${words(known)}`); ok = false; continue; }
      if (who === 'people') for (const p of ['owner', ...roles]) out.add(p);
      else out.add(who);
    }
    return out.has('members') ? ['members'] : order.filter((w) => out.has(w));
  };
  const any = list('any');
  const own = list('own');
  if (!ok) return null;
  return { any, own: own.filter((w) => !covers(any, w)) };
}

function readAccess(r, path, src, defaults, roles) {
  const given = has(src, 'access') ? src.access : {};
  if (!isObject(given)) return r.fail(`${path}.access`, 'is an object that says who may read, add, edit and remove');
  for (const key of Object.keys(given)) {
    if (!RIGHTS.includes(key)) r.fail(`${path}.access.${key}`, `${quote(key)} is not one of ${words(RIGHTS)}`);
  }
  const access = {};
  let ok = true;
  for (const right of RIGHTS) {
    const value = has(given, right) ? given[right] : defaults[right];
    access[right] = readRight(r, `${path}.access.${right}`, value, roles);
    if (!access[right]) ok = false;
  }
  return ok ? access : null;
}

// Whoever may add, edit or remove a row can also read it.
function readable(r, path, access, rights) {
  for (const right of rights) {
    const { any, own } = access[right];
    const refuse = (who, rows) => r.fail(`${path}.access.${right}`, `${quote(who)} may ${right} rows it cannot read: add it to "read"${rows}`);
    // A new row is the person's own, so reading their own is enough to add.
    for (const who of right === 'add' ? any : own) {
      if (!covers(access.read.any, who) && !covers(access.read.own, who)) refuse(who, '');
    }
    if (right !== 'add') for (const who of any) if (!covers(access.read.any, who)) refuse(who, covers(access.read.own, who) ? ' for any row, not only their own' : '');
  }
}

function readGrants(r, path, src, roles) {
  if (!has(src, 'grants')) return {};
  if (!isObject(src.grants)) { r.fail(`${path}.grants`, 'is an object of role to the roles it may give, such as { "leader": ["member"] }'); return {}; }
  const out = {};
  for (const role of Object.keys(src.grants).sort()) {
    const may = src.grants[role];
    if (role === 'owner') r.fail(`${path}.grants.owner`, 'leave "owner" out: the owner always adds and removes people, in every role');
    else if (!roles.includes(role)) r.fail(`${path}.grants.${role}`, `${quote(role)} is not one of its roles (${words(roles)})`);
    else if (!Array.isArray(may) || may.some((m) => !roles.includes(m))) r.fail(`${path}.grants.${role}`, `is a list of this table's roles (${words(roles)})`);
    else if (may.length) out[role] = roles.filter((m) => may.includes(m));
  }
  return out;
}

function readRoot(r, name, src, table) {
  const path = `tables.${name}`;
  const roles = has(src, 'roles') ? readRoles(r, `${path}.roles`, src.roles) : [...DEFAULT_ROLES];
  const shared = { table: name, through: null, roles, grants: readGrants(r, path, src, roles) };
  const access = readAccess(r, path, src, DEFAULT_ACCESS, roles);
  if (!access) return;
  if (access.add.own.length || access.add.any.join() !== 'members') {
    r.fail(`${path}.access.add`, 'leave "add" out: any project member can add a row to a shared table, and is its owner');
  }
  // Its owner reads the row back as they add it, and everyone on a row is
  // told so by the row being there.
  if (access.read.own.length || !['owner', ...roles].every((who) => covers(access.read.any, who))) {
    r.fail(`${path}.access.read`, 'is ["people"] or ["members"]: everyone on a shared row can see it');
  }
  readable(r, path, access, ['edit', 'remove']);
  if (has(src, 'join')) {
    if (!roles.includes(src.join)) r.fail(`${path}.join`, `${quote(src.join)} is not one of its roles (${words(roles)})`);
    else if (!covers(access.read.any, 'members')) r.fail(`${path}.join`, 'needs "access": { "read": ["members"] }: people can only join what they can see');
    else shared.join = src.join;
  }
  table.access = access;
  table.shared = shared;
}

function readFollowing(r, name, src, tables, sources) {
  const path = `tables.${name}`;
  const table = tables[name];
  const refs = Object.keys(table.columns).filter((c) => table.columns[c].type === 'ref');
  if (typeof src.through !== 'string' || !refs.includes(src.through)) {
    r.fail(`${path}.through`, `${quote(src.through)} is not a ref column of ${quote(name)}${refs.length ? ` (it has ${words(refs.sort())})` : ''}: name the column that points at the shared table`);
    return;
  }
  const column = table.columns[src.through];
  const root = column.to;
  if (!has(tables, root) || !sources.has(root)) {
    // A ref to a table that is not declared is refused with the other refs.
    if (has(tables, root)) r.fail(`${path}.through`, `${quote(src.through)} points at ${quote(root)}, which is not a shared table ("preset": "shared")`);
    return;
  }
  if (has(sources.get(root), 'through')) {
    r.fail(`${path}.through`, `${quote(root)} follows a shared table itself: give ${quote(name)} its own ref to that shared table, and name that column here`);
    return;
  }
  const shared = tables[root].shared;
  if (!shared) return; // Refused already, on its own table.
  if (has(sources.get(root), 'roles')) {
    const given = isObject(src.access) ? src.access : {};
    const missing = RIGHTS.filter((right) => !has(given, right));
    if (missing.length) {
      r.fail(`${path}.access`, `says who may ${missing.join(', ')}, because ${quote(root)} names its own roles (${words(shared.roles)}); an empty list means nobody`);
      return;
    }
  }
  const access = readAccess(r, path, src, DEFAULT_FOLLOWING, shared.roles);
  if (!access) return;
  if (access.add.own.length) r.fail(`${path}.access.add`, 'is a plain list: a new row always belongs to who adds it');
  readable(r, path, access, ['add', 'edit', 'remove']);
  if (!covers(tables[root].access.read.any, 'members')) {
    for (const right of RIGHTS) {
      if ([...access[right].any, ...access[right].own].includes('members')) {
        r.fail(`${path}.access.${right}`, `"members" reaches everyone in the project, who cannot see the row of ${quote(root)} it belongs to: use "people", or let members read ${quote(root)}`);
      }
    }
  }
  // Always a row's, and gone with it.
  if (has(src.columns[src.through], 'required') && src.columns[src.through].required === false) {
    r.fail(`${path}.columns.${src.through}.required`, `is true: every row of ${quote(name)} belongs to a row of ${quote(root)}`);
  }
  column.required = true;
  if (column.onDelete == null) column.onDelete = 'cascade';
  else if (column.onDelete !== 'cascade') r.fail(`${path}.columns.${src.through}.onDelete`, `is "cascade": the rows of ${quote(name)} go with the row of ${quote(root)} they belong to`);
  table.access = access;
  table.shared = { table: root, through: src.through };
}

/** `<table>_people`: who is on each row, and as what. */
function peopleTable(name, root) {
  const everyone = { any: ['owner', ...root.shared.roles], own: [] };
  const granting = { any: ['owner', ...root.shared.roles.filter((role) => has(root.shared.grants, role))], own: [] };
  return {
    read: 'shared',
    write: 'shared',
    private: true,
    // Whoever added a person may go; the person stays on the row.
    onOwnerDeleted: 'keep',
    access: { read: everyone, add: granting, edit: granting, remove: granting },
    shared: { table: name, through: PEOPLE_COLUMNS.row, people: true },
    columns: {
      person: { type: 'user', required: true },
      role: { type: 'text', required: true, maxLength: 31, oneOf: [OWNER_ROLE, ...root.shared.roles], sort: 'standard' },
      row: { type: 'ref', required: true, to: name, onDelete: 'cascade' },
    },
    unique: [[PEOPLE_COLUMNS.row, PEOPLE_COLUMNS.person]],
    index: [[PEOPLE_COLUMNS.person, PEOPLE_COLUMNS.row]],
  };
}

/** Whether a duplicate refused on this key would tell of a row the person cannot see. */
function keyTells(table, key) {
  if (key.includes('owner_id')) return false;
  const all = table.access.read.any;
  if (covers(all, 'members')) return false;
  const writers = [...table.access.add.any, ...table.access.edit.any, ...table.access.edit.own];
  return !(table.shared.through && key.includes(table.shared.through) && writers.every((who) => covers(all, who)));
}

/**
 * Read the shared tables, once every table's columns are read. `tables` is
 * the normalized tables so far, `sources` a Map of name → dapp.json's own
 * object for each table whose preset is "shared". Fills in their `access`,
 * `shared` and `private`, adds each `<table>_people`, and reports to `r`.
 * Answers the names of the tables Homeroom made.
 */
function resolve(r, tables, sources) {
  const made = [];
  for (const [name, src] of sources) if (!has(src, 'through')) readRoot(r, name, src, tables[name]);
  for (const [name, src] of sources) if (has(src, 'through')) {
    for (const key of ['roles', 'join', 'grants']) {
      if (has(src, key)) r.fail(`tables.${name}.${key}`, `belongs on the shared table, not on one that follows it ("through")`);
    }
    readFollowing(r, name, src, tables, sources);
  }
  for (const [name, src] of sources) {
    const table = tables[name];
    if (!table.access || !table.shared) { table.private = true; continue; } // Refused already.
    const root = tables[table.shared.table];
    const hidden = !covers(table.access.read.any, 'members');
    if (hidden && src.private === false) {
      r.fail(`tables.${name}.private`, 'a table not every member reads is always private: a preview\'s unvoted functions would read its rows');
    }
    if (hidden || root.private || !covers(root.access.read.any, 'members')) table.private = true;
    for (const key of table.unique) {
      if (!keyTells(table, key)) continue;
      r.fail(`tables.${name}.unique`, `${JSON.stringify(key)} must include "owner_id"${table.shared.through ? `, or ${quote(table.shared.through)} where everyone who may add or edit reads every row` : ''}: a duplicate's refusal would tell a person about a row they cannot see`);
    }
  }
  for (const name of sources.keys()) {
    const table = tables[name];
    if (!table.shared || table.shared.through || !table.shared.roles.length) continue;
    const people = `${name}${PEOPLE_SUFFIX}`;
    if (people.length > 63) r.fail(`tables.${name}`, `a shared table's name has at most ${63 - PEOPLE_SUFFIX.length} characters, because Homeroom makes ${quote(people)}`);
    else if (has(tables, people)) r.fail(`tables.${people}`, `leave this table out: Homeroom makes ${quote(people)} (row, person, role) for the shared table ${quote(name)}`);
    else { tables[people] = peopleTable(name, table); made.push(people); }
  }
  return made;
}

// ── What a normalized table's rules mean, for whoever reads them ─────────

/**
 * Whether a following table's rows may move to another shared row by an
 * edit: only when whoever edits may add there too.
 */
function movable(table) {
  const add = table.access.add.any;
  return [...table.access.edit.any, ...table.access.edit.own].every((who) => covers(add, who));
}

const isShared = (table) => table.read === 'shared';
const isPeople = (table) => isShared(table) && table.shared.people === true;

/** Whether every member of the project reads every row. */
const everyMemberReads = (table) => (isShared(table) ? covers(table.access.read.any, 'members') : table.read === 'anyone' || table.read === 'members');

/**
 * Whether a visitor reads it too: somebody who can open the app without
 * being in the project, through its public link or because the project is
 * public. Sharing the app is what lets them in, so what every member sees is
 * open to them, less a table marked "private". They never write, and the
 * table service gives them stand-ins for people (runtime/wasm/tables).
 */
const openToVisitors = (table) => !table.private && everyMemberReads(table);

module.exports = {
  RIGHTS, DEFAULT_ROLES, PEOPLE_SUFFIX, PEOPLE_COLUMNS, SHARED_KEYS, OWNER_ROLE,
  resolve, covers, movable, keyTells, isShared, isPeople, everyMemberReads, openToVisitors,
};
