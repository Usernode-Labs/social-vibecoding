'use strict';

// How a change alters who can see and change an app's data: the declared
// rules (declarations.js) of the version it was made from and of its own,
// compared for the people who decide on it. Pure, and no model reads or
// writes any of it. It informs; nothing is refused or asked for here.
//
// It answers codes, never sentences: the client says them in the reader's
// language (frontend/src/features/dev-board/card/access-changes.tsx).
//
//   [{ kind: 'list' | 'function' | 'room', name, title, effect, rows, … }]
//
// `effect`, in the order people read them, what touches data that was there
// before what is added:
//   wider     somebody may do more than before with data that was there
//   changed   its rules differ in a way the rows cannot say
//   gone      a list or a function the change removes
//   code      a function with rights of its own whose code differs
//   narrower  fewer people, or only through functions
//   new       a list or a function the change adds
//
// A list that goes with the rows of another says which: `of`. A list's row
// is { rights, before, after, more }: the rights that change
// alike, and who holds them, as { to: [who], via: [function] }. `before` is
// null for a new list. A right is read, add, edit, remove, `named` (see who
// added a row) or `give:<role>`. `to` holds
//   anyone, members, admins   whoever can open the app, project members, project admins
//   author                    whoever added the row
//   people, owner, role:<R>   the people a shared row is shared with
//   own:<one of those>        the same, for rows they added themselves
//   self                      a member, for themselves (a role's `join`)
//   functions                 nobody directly: `via` names what does it
//   nobody
// A function's row is { use: true, before, after } (who may call it), or
// { table, before, after }: the rights it has over every row of that list,
// whoever calls it. A room's are the same: `use` is taking part in it, and
// the rights are its actions' together. `on` is the list whose rows have it.

const { isDeepStrictEqual } = require('node:util');
const { RIGHTS, isShared, isPeople, openToVisitors } = require('./sharing');

const EFFECTS = Object.freeze(['wider', 'changed', 'gone', 'code', 'narrower', 'new']);
const READ = new Map([
  ['anyone', { any: ['anyone'] }], ['members', { any: ['members'] }], ['owner', { own: ['members'] }], ['admin', { any: ['admins'] }],
]);
const WRITE = new Map([['members', { any: ['members'] }], ['owner', { own: ['members'] }], ['admin', { any: ['admins'] }]]);

/** "sign_ups" and "signUp" as a person would write them: "Sign ups", "Sign up". */
function titleOf(name) {
  const words = String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Who holds a right directly, as { any, own }: over every row, and over the
 * rows they added. Null when it is left to functions. The owner of a shared
 * row is who added it, except in a list that follows another one's rows.
 */
function reach(name, right, tables) {
  const table = tables[name];
  if (table.viaFunctions?.includes(right)) return null;
  if (right === 'read' && openToVisitors(table)) return { any: ['anyone'], own: [] };
  if (isShared(table)) {
    const { any, own } = table.access[right];
    const follows = !!table.shared.through;
    if (follows) return { any, own };
    return { any: any.filter((w) => w !== 'owner'), own: [...any, ...own].includes('owner') ? ['members'] : own };
  }
  if (right === 'read') return READ.has(table.read) ? { any: [], own: [], ...READ.get(table.read) } : null;
  if (!WRITE.has(table.write)) return null;
  if (table.write !== 'owner') return { any: [], own: [], ...WRITE.get(table.write) };
  if (right === 'add') return { any: ['members'], own: [] };
  // An admin may delete, never edit, a row that every member can see.
  return { any: right === 'remove' && table.read !== 'owner' ? ['admins'] : [], own: ['members'] };
}

const holds = (list, who) => list.includes(who) || list.includes('anyone') || (who !== 'anyone' && list.includes('members'));

/** Whether somebody holds the right in `after` who did not in `before`. */
function gained(before, after) {
  if (!after) return false;
  const was = before || { any: [], own: [] };
  return after.any.some((w) => !holds(was.any, w)) || after.own.some((w) => !holds(was.any, w) && !holds(was.own, w));
}

const functionsWith = (table, right, functions) => Object.keys(functions).filter((f) => functions[f].allow?.[table]?.includes(right)).map(titleOf);
const NOBODY = Object.freeze({ to: ['nobody'], via: [] });

/** A right's holders, as the client says them. */
function holders(name, right, { tables, functions }) {
  const table = tables[name];
  const held = reach(name, right, tables);
  if (!held) {
    const via = functionsWith(name, right, functions);
    return via.length ? { to: ['functions'], via } : NOBODY;
  }
  const roles = isShared(table) ? tables[table.shared.table].shared.roles : [];
  // Everyone the row is shared with is said in one word.
  const raw = isShared(table) && !held.any.includes('anyone') ? table.access[right] : held;
  const say = (list, own) => {
    // Rows of their own: whoever may do it to any row may do it to theirs.
    const reached = own && list.length ? [...list, ...raw.any] : list;
    const words = roles.length && ['owner', ...roles].every((w) => reached.includes(w)) ? ['people'] : list;
    return words.map((w) => {
      if (w === 'owner' && !table.shared.through) return 'author';
      const word = roles.includes(w) ? `role:${titleOf(w)}` : w;
      return own ? (word === 'members' ? 'author' : `own:${word}`) : word;
    });
  };
  const to = [...new Set([...say(raw.any, false), ...say(raw.own, true)])];
  return to.length ? { to, via: [] } : NOBODY;
}

/** Each right a list has, in order: { right, who, held }. */
function rightsOf(name, declarations) {
  const { tables } = declarations;
  const table = tables[name];
  const out = RIGHTS.map((right) => ({ right, who: holders(name, right, declarations), held: reach(name, right, tables) }));
  // Who chooses the people of a shared row, role by role.
  if (isShared(table) && !table.shared.through) {
    const { roles, grants, join } = table.shared;
    for (const role of roles) {
      const givers = roles.filter((by) => grants[by]?.includes(role));
      const self = join === role ? ['self'] : [];
      out.push({ right: `give:${titleOf(role)}`, who: { to: ['author', ...givers.map((by) => `role:${titleOf(by)}`), ...self], via: [] },
        held: { any: [...givers, ...self], own: ['members'] } });
    }
  }
  // A visitor is never told who added a row.
  const read = openToVisitors(table) ? { who: { to: ['members'], via: [] }, held: { any: ['members'], own: [] } } : out[0];
  if (table.anonymous) out.push({ right: 'named', who: NOBODY, held: null });
  else out.push({ right: 'named', who: read.who, held: read.held, implied: true });
  return out;
}

// What the rows do not say: which list's people a shared one goes by.
const unsaid = (table) => table.shared?.through ?? null;

/** Rows whose holders are the same before and after are one row with their rights. */
function grouped(rows) {
  const out = [];
  for (const { right, before, after, more } of rows) {
    const same = out.find((r) => r.more === more && isDeepStrictEqual([r.before, r.after], [before, after]));
    if (same) same.rights.push(right);
    else out.push({ rights: [right], before, after, more });
  }
  return out.sort((a, b) => b.more - a.more);
}

function listChange(name, was, base, next) {
  const table = next.tables[name];
  const item = { kind: 'list', name, title: titleOf(name), ...(isShared(table) && table.shared.through ? { of: titleOf(table.shared.table) } : {}) };
  const now = rightsOf(name, next);
  if (!was) return { ...item, effect: 'new', rows: grouped(now.filter((r) => !r.implied).map((r) => ({ right: r.right, before: null, after: r.who, more: false }))) };
  const had = new Map(rightsOf(was, base).map((r) => [r.right, r]));
  const rows = [];
  for (const r of now) {
    const before = had.get(r.right);
    had.delete(r.right);
    // Which function does it is told with the function.
    if (before && isDeepStrictEqual(before.who.to, r.who.to)) continue;
    // Who sees who added a row goes with who sees the row, unless its own rule changed.
    if (r.right === 'named' && !!before.implied === !!r.implied) continue;
    // A function that comes or goes is told as that, not as a right of this list.
    if (before && !before.held && !r.held && r.right !== 'named') continue;
    rows.push({ right: r.right, before: before?.who ?? NOBODY, after: r.who, more: gained(before?.held, r.held) });
  }
  for (const [right, before] of had) rows.push({ right, before: before.who, after: NOBODY, more: false });
  if (rows.length) return { ...item, effect: rows.some((r) => r.more) ? 'wider' : 'narrower', rows: grouped(rows) };
  if (unsaid(base.tables[was]) !== unsaid(table)) return { ...item, effect: 'changed', rows: [] };
  return null;
}

const callers = (fn) => (fn.call === 'admin' ? 'admins' : 'members');
const useRow = (before, after) => ({ use: true, before: before && { to: [callers(before)], via: [] }, after: { to: [callers(after)], via: [] } });

/**
 * Whether the function does for its callers what they could not do to rows
 * that were there before. One that takes over a right this change closes, and
 * that they had, if only over their own rows, is the new way to do it: the
 * list says it closed, and the function that it reaches every row.
 */
function opens(before, after, base, next, oldName) {
  if (before && callers(before) === 'admins' && callers(after) === 'members') return true;
  const caller = callers(after);
  return Object.entries(after.allow || {}).some(([table, rights]) => {
    const old = oldName.get(table);
    return !!old && rights.some((right) => {
      if (before?.allow?.[old]?.includes(right)) return false;
      const had = reach(old, right, base.tables) || { any: [], own: [] };
      const takesOver = !reach(table, right, next.tables) && holds(had.own, caller);
      return !holds(had.any, caller) && !takesOver;
    });
  });
}

function functionChange(name, base, next, oldName, code) {
  const item = { kind: 'function', name, title: titleOf(name) };
  const before = base.functions[name];
  const after = next.functions[name];
  // One that can do only what its caller can changes nobody's access.
  if (!after.allow && !before?.allow) return null;
  const rows = [];
  if (!before || before.call !== after.call) rows.push(useRow(before || null, after));
  const had = new Map(Object.entries(before?.allow || {}).map(([table, rights]) => [table, rights]));
  for (const [table, rights] of Object.entries(after.allow || {})) {
    const old = oldName.get(table);
    const was = (old && had.get(old)) || [];
    had.delete(old);
    if (!isDeepStrictEqual(was, rights)) rows.push({ table: titleOf(table), before: before ? was : null, after: rights });
  }
  for (const [table, rights] of had) rows.push({ table: titleOf(table), before: rights, after: [] });
  if (!rows.length && !code) return null;
  const effect = opens(before, after, base, next, oldName) ? 'wider' : !before ? 'new' : rows.length ? 'narrower' : 'code';
  return { ...item, effect, rows, ...(before && code ? { code } : {}) };
}

/** Who takes part in a room, as the client says them. */
function takesPart(room, tables) {
  const table = tables[room.on];
  const roles = isShared(table) ? tables[table.shared.table].shared.roles : [];
  if (roles.length && ['owner', ...roles].every((w) => room.act.includes(w))) return { to: ['people'], via: [] };
  return { to: room.act.map((w) => (w === 'owner' && !table.shared?.through ? 'author' : roles.includes(w) ? `role:${titleOf(w)}` : w)), via: [] };
}

/** What a room's actions may do beyond who calls them, together: { table: rights }. */
function lentBy(room) {
  const out = {};
  for (const { allow } of Object.values(room?.actions || {})) {
    for (const [table, rights] of Object.entries(allow || {})) out[table] = RIGHTS.filter((r) => rights.includes(r) || out[table]?.includes(r));
  }
  return out;
}

function roomChange(name, base, next, oldName, code) {
  const before = base.rooms?.[name];
  const after = next.rooms[name];
  const item = { kind: 'room', name, title: titleOf(name), on: titleOf(after.on) };
  const rows = [];
  const was = before && takesPart(before, base.tables);
  const now = takesPart(after, next.tables);
  if (!before || !isDeepStrictEqual(was, now)) rows.push({ use: true, before: was || null, after: now });
  const had = lentBy(before);
  const lent = lentBy(after);
  for (const table of new Set([...Object.keys(lent), ...Object.keys(had).map((t) => [...oldName].find(([, old]) => old === t)?.[0] ?? t)])) {
    const [then, today] = [had[oldName.get(table) ?? table] || [], lent[table] || []];
    if (!isDeepStrictEqual(then, today)) rows.push({ table: titleOf(table), before: before ? then : null, after: today });
  }
  const lends = Object.keys(lent).length > 0;
  if (!rows.length && !(code && lends)) return null;
  const more = before && after.act.some((w) => !before.act.includes(w) && !before.act.includes('members'));
  const opened = opens(before && { call: 'members', allow: had }, { call: 'members', allow: lent }, base, next, oldName);
  const effect = more || opened ? 'wider' : !before ? 'new' : rows.length ? 'narrower' : 'code';
  return { ...item, effect, rows, ...(before && code && lends ? { code } : {}) };
}

/**
 * What changes from `base` to `next`, two versions' normalized declarations;
 * `base` is null for an app's first version. `codeOf(name)` says whether a
 * function or room both have has other code: 'changed', 'maybe' or null.
 */
function accessChanges(base, next, { codeOf = () => null } = {}) {
  const from = base || { tables: {}, functions: {} };
  const oldName = new Map(); // A list's name now, to its name before.
  for (const [name, table] of Object.entries(next.tables)) {
    if (from.tables[name]) oldName.set(name, name);
    else if (table.was && from.tables[table.was]) oldName.set(name, table.was);
  }
  // Homeroom's own people lists are told with the list they belong to.
  // One that goes with another's rows (`of`) comes after it.
  const follows = (table) => Number(!!table.shared?.through);
  const lists = (tables) => Object.keys(tables).filter((name) => !isPeople(tables[name])).sort((a, b) => follows(tables[a]) - follows(tables[b]));
  const kept = new Set(oldName.values());
  const gone = (kind, name) => ({ kind, name, title: titleOf(name), effect: 'gone', rows: [] });
  const items = [
    ...lists(next.tables).map((name) => listChange(name, oldName.get(name), from, next)),
    ...lists(from.tables).filter((name) => !kept.has(name)).map((name) => gone('list', name)),
    ...Object.keys(next.functions).map((name) => functionChange(name, from, next, oldName, from.functions[name] ? codeOf(name) : null)),
    ...Object.keys(from.functions).filter((name) => !next.functions[name] && from.functions[name].allow).map((name) => gone('function', name)),
    ...Object.keys(next.rooms || {}).map((name) => roomChange(name, from, next, oldName, from.rooms?.[name] ? codeOf(name) : null)),
    ...Object.keys(from.rooms || {}).filter((name) => !next.rooms?.[name]).map((name) => gone('room', name)),
  ].filter(Boolean);
  return items.sort((a, b) => EFFECTS.indexOf(a.effect) - EFFECTS.indexOf(b.effect));
}

module.exports = { EFFECTS, titleOf, accessChanges };
