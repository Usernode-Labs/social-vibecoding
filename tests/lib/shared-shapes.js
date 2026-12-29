'use strict';

// Five differently shaped apps that share rows with chosen people, as their
// authors would declare them, and who may do what in them, read straight
// from that declaration. `allowed` is written from the design and knows
// neither the normalized form nor any SQL, so it checks both.

const note = { type: 'text' };
const ref = (to, more = {}) => ({ type: 'ref', to, ...more });

const SHAPES = Object.freeze({
  'todo list (defaults only)': {
    lists: { preset: 'shared', columns: { note } },
    items: { preset: 'shared', through: 'list', columns: { list: ref('lists'), note } },
  },
  'club chat': {
    clubs: { preset: 'shared', roles: ['member', 'leader'], join: 'member', grants: { leader: ['member'] },
      access: { read: ['members'], edit: ['owner', 'leader'] }, columns: { note } },
    messages: { preset: 'shared', through: 'club',
      access: { read: ['people'], add: ['people'], edit: { own: ['people'] }, remove: { own: ['people'], any: ['owner', 'leader'] } },
      columns: { club: ref('clubs'), note }, index: [['club', 'created_at']] },
  },
  'shop till': {
    shops: { preset: 'shared', roles: ['cashier', 'accountant', 'manager'], grants: { manager: ['cashier'] }, columns: { note } },
    products: { preset: 'shared', through: 'shop',
      access: { read: ['people'], add: ['owner', 'manager'], edit: ['owner', 'manager', 'accountant'], remove: ['owner', 'manager'] },
      columns: { shop: ref('shops'), note } },
    sales: { preset: 'shared', through: 'shop',
      access: { read: { own: ['cashier'], any: ['owner', 'manager', 'accountant'] }, add: ['owner', 'manager', 'cashier'], edit: [], remove: ['owner'] },
      columns: { shop: ref('shops'), note } },
  },
  'potluck (a host, and no roles)': {
    potlucks: { preset: 'shared', roles: [], access: { read: ['members'] }, columns: { note } },
    dishes: { preset: 'shared', through: 'potluck',
      access: { read: ['members'], add: ['members'], edit: { own: ['members'] }, remove: { own: ['members'], any: ['owner'] } },
      columns: { potluck: ref('potlucks'), note } },
  },
  'project board with comments': {
    boards: { preset: 'shared', roles: ['guest', 'teammate'], columns: { note } },
    cards: { preset: 'shared', through: 'board', onOwnerDeleted: 'keep',
      access: { read: ['people'], add: ['owner', 'teammate'], edit: ['owner', 'teammate'], remove: ['owner', 'teammate'] },
      columns: { board: ref('boards'), note } },
    comments: { preset: 'shared', through: 'board',
      access: { read: ['people'], add: ['people'], edit: { own: ['people'] }, remove: { own: ['people'], any: ['owner'] } },
      columns: { board: ref('boards'), card: ref('cards'), note } },
  },
});

const ROOT_DEFAULTS = { read: ['people'], add: ['members'], edit: ['owner'], remove: ['owner'] };
const FOLLOWING_DEFAULTS = { read: ['people'], add: ['owner', 'editor'], edit: ['owner', 'editor'], remove: ['owner', 'editor'] };

/** The shared table of a shape: { name, table, roles, grants, join }. */
function rootOf(tables) {
  const [name, table] = Object.entries(tables).find(([, t]) => t.preset === 'shared' && !t.through);
  return { name, table, roles: table.roles ?? ['viewer', 'editor'], grants: table.grants ?? {}, join: table.join ?? null };
}

/** The tables that follow it: [{ name, through }]. */
function followersOf(tables) {
  return Object.entries(tables).filter(([, t]) => t.through).map(([name, t]) => ({ name, through: t.through }));
}

/**
 * Whether a person may do `right` on a row of `tables[name]`. `person` is
 * { inProject, role }: `role` is `owner`, a role, or null when they are not on
 * the shared row; `mine`: whether they added the row themselves. A `visitor`
 * is outside the project with the app shared with them: they see what every
 * member sees, unless the table is private.
 */
function allowed(tables, name, right, person, mine) {
  const table = tables[name];
  const rule = { ...(table.through ? FOLLOWING_DEFAULTS : ROOT_DEFAULTS), ...(table.access ?? {}) }[right];
  if (person.visitor) return right === 'read' && !table.private && (Array.isArray(rule) ? rule : rule.any ?? []).includes('members');
  if (!person.inProject) return false;
  const is = (list = []) => list.some((who) => who === 'members' || (person.role != null && (who === 'people' || who === person.role)));
  return Array.isArray(rule) ? is(rule) : is(rule.any) || (mine && is(rule.own));
}

/** Whether they may put somebody on the row as `role`, or take them off it. */
function mayGive(tables, person, role) {
  return person.inProject && (person.role === 'owner' || (rootOf(tables).grants[person.role] ?? []).includes(role));
}

/** Whether an edit may move a row to another shared row at all. */
function movable(tables, name) {
  const { add, edit } = { ...FOLLOWING_DEFAULTS, ...(tables[name].access ?? {}) };
  const { roles } = rootOf(tables);
  const flat = (list = []) => list.flatMap((who) => (who === 'people' ? ['owner', ...roles] : [who]));
  const adders = flat(add);
  const editors = Array.isArray(edit) ? flat(edit) : [...flat(edit.any), ...flat(edit.own)];
  return adders.includes('members') || editors.every((who) => adders.includes(who));
}

module.exports = { SHAPES, rootOf, followersOf, allowed, mayGive, movable };
