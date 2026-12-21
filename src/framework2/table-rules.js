'use strict';

// Who may see and change each table, for people and for the review of a
// change: a table's rules in plain words, the rules a plan wrote down
// (a JSON block of dapp.json's `tables`, columns left out), and where what
// was built differs from them. Pure: no model reads or writes any of it.

const { isDeepStrictEqual } = require('node:util');
const D = require('./declarations');
const { RIGHTS, SHARED_KEYS, isShared, isPeople } = require('./sharing');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const FENCE_RE = /^[ \t]*(```|~~~)[^\n]*\n([\s\S]*?)\n?^[ \t]*\1[ \t]*$/gm;
const RULE_KEYS = Object.freeze(['preset', 'read', 'write', ...SHARED_KEYS]);

const LABELS = Object.freeze({ read: 'See', add: 'Add', edit: 'Change', remove: 'Delete' });
const PLAIN = new Map([
  ['members/members', 'See, add, change and delete: every project member.'],
  ['members/owner', 'See and add: every project member. Change: who added the row. Delete: who added the row, or a project admin.'],
  ['owner/owner', 'Add: every project member. See, change and delete: who added the row.'],
]);

/** Who holds a right, in as few words as say it: "owner, leader". */
function who(list, roles) {
  if (list.includes('members')) return 'every project member';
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

/** One table's rules, in a few plain words each. */
function describe(name, declarations) {
  const table = declarations.tables[name];
  if (!isShared(table)) return PLAIN.get(`${table.read}/${table.write}`) || `Read: ${table.read}. Write: ${table.write}.`;
  const { roles, grants, join } = declarations.tables[table.shared.table].shared;
  const said = (right) => rightWords(right, table.access[right], roles);
  if (table.shared.through) return `In each row of \`${table.shared.table}\`. ${RIGHTS.map(said).join(' ')}`;
  const people = [
    ...(roles.length ? [`owner is always on it, and adds and removes ${roles.join(', ')}`] : []),
    ...Object.entries(grants).map(([role, may]) => `${role} adds and removes ${may.join(', ')}`),
    ...(join ? [`any project member can join as ${join}`] : []),
  ];
  return [
    said('read'), 'Add: every project member, who is then its owner.', said('edit'), said('remove'),
    ...(people.length ? [`People: ${people.join('; ')}.`] : []),
  ].join(' ');
}

/** The tables `next` adds to `base`, Homeroom's own people tables left out. */
function added(base, next) {
  return Object.keys(next.tables).filter((name) => !base?.tables[name] && !isPeople(next.tables[name]));
}

/**
 * The rules a plan wrote down: every fenced block that is JSON with a
 * `tables` object naming a preset, later blocks over earlier ones. A Map of
 * table name to the plan's own object, empty when the plan has none.
 */
function fromPlan(markdown) {
  const out = new Map();
  for (const [, , body] of String(markdown || '').matchAll(FENCE_RE)) {
    let block;
    try { block = JSON.parse(body); } catch { continue; }
    if (!isObject(block) || !isObject(block.tables)) continue;
    for (const [name, table] of Object.entries(block.tables)) if (isObject(table) && table.preset) out.set(name, table);
  }
  return out;
}

const rulesOf = (table) => ({ read: table.read, write: table.write, access: table.access ?? null, shared: table.shared ?? null });

/**
 * Where the built dapp.json's rules differ from the plan's, a sentence
 * each. The plan's rules are read on the built columns, so a rule left to
 * its default and the same rule written out are one rule.
 */
function differences(plan, manifest) {
  const built = D.checkDeclarations(manifest);
  if (!plan.size || !built.ok) return [];
  const out = [];
  const tables = { ...manifest.tables };
  for (const [name, rules] of plan) {
    if (!built.declarations.tables[name]) { out.push(`The plan has a table ${name}, and the change does not add it.`); continue; }
    const own = Object.fromEntries(Object.entries(tables[name]).filter(([key]) => !RULE_KEYS.includes(key)));
    tables[name] = { ...own, ...Object.fromEntries(Object.entries(rules).filter(([key]) => RULE_KEYS.includes(key))) };
  }
  const planned = D.checkDeclarations({ ...manifest, tables });
  if (!planned.ok) {
    return [...out, `The plan's rules cannot be used as written: ${planned.errors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join('; ')}.`];
  }
  for (const name of plan.keys()) {
    const now = built.declarations.tables[name];
    const then = planned.declarations.tables[name];
    if (!now || !then || isDeepStrictEqual(rulesOf(now), rulesOf(then))) continue;
    out.push(`${name} was built with other rules than the plan. The plan says: ${describe(name, planned.declarations)}`);
  }
  return out;
}

/**
 * What a change's rules are, for people: { shares, tables: [{ name, text }],
 * differences }. `manifest` and `base` are dapp.json at the change and at
 * main (null when there is none). Null when the change adds no table, or
 * its dapp.json is refused (its preview says why).
 */
function report({ manifest, base = null, plan = null }) {
  const next = D.checkDeclarations(manifest);
  if (!next.ok) return null;
  const before = base ? D.checkDeclarations(base) : null;
  const names = added(before?.ok ? before.declarations : null, next.declarations);
  if (!names.length) return null;
  return {
    shares: names.some((name) => isShared(next.declarations.tables[name])),
    tables: names.map((name) => ({ name, text: describe(name, next.declarations) })),
    differences: differences(fromPlan(plan), manifest),
  };
}

const HEADING = '**Who can see and change the new data** (Homeroom enforces this)';

/** A change's description, ending with its rules and where they left the plan. */
function lines(found) {
  if (!found) return '';
  return [HEADING, '', ...found.tables.map(({ name, text }) => `- \`${name}\`: ${text}`),
    ...found.differences.map((text) => `- Not as planned: ${text}`)].join('\n');
}

module.exports = { HEADING, describe, fromPlan, differences, report, lines };
