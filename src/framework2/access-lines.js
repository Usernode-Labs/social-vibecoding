'use strict';

// The lines at the foot of a React tables project that say who can see and
// change what. Homeroom writes them from dapp.json on every build
// (react-toolchain.js, `.homeroom/access.ts`), so they stay true after a
// change to the tables. Pure.

const { isShared, isPeople, openToVisitors } = require('./sharing');
const { SENTENCES, HEADING, LATER } = require('./agreed-rules');
const { MEMBER_NOTICE, restrictedTables } = require('./tables-only');

const BY_FUNCTIONS = 'The app itself checks some of these changes.';

// Nobody changes these directly, not even who added one.
const BY_THE_APP = 'every member can see them. The app changes them by its own rules.';

const VISITORS = 'Visitors can see them, but not who added them.';

function sentence(table) {
  if (openToVisitors(table)) {
    const said = sentence({ ...table, read: 'members' });
    return said && `${said} ${VISITORS}`;
  }
  const closed = table.viaFunctions?.length ? ` ${BY_FUNCTIONS}` : '';
  if (table.read === 'none') return 'no member can open these directly. The app shows and changes them by its own rules.';
  if (!isShared(table)) {
    if (table.read === 'members' && ['edit', 'remove'].every((right) => table.viaFunctions?.includes(right))) return BY_THE_APP;
    const who = { 'members/members': 'everyone', 'members/owner': 'author_changes', 'owner/owner': 'author_only' }[`${table.read}/${table.write}`];
    return who ? SENTENCES[who] + closed : null;
  }
  const { read, edit, remove } = table.access;
  if (![read, edit, remove].some((right) => right.any.includes('members'))) return SENTENCES.group_only + closed;
  const others = [...edit.any, ...remove.any].filter((who) => who !== 'owner');
  const may = others.includes('members') ? 'Every member can change or delete them too.'
    : `Only the person who added one${others.length ? ', and people on it whose role allows it,' : ''} can change or delete it.`;
  return `every member can see them. ${may}${table.shared.join ? ' Any member can join one.' : ''}${closed}`;
}

/** A table's name as people read it: `race_results` is "Race results". */
const words = (name) => {
  const text = name.replace(/_+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * `sources` is the text of the project's own files. A table every member
 * shares that no file names, such as the starter's example, is left out.
 */
function accessLines(declarations, sources) {
  if (!restrictedTables(declarations).length) return [MEMBER_NOTICE];
  const lines = Object.entries(declarations.tables).flatMap(([name, table]) => {
    if (isPeople(table)) return [];
    const open = table.read === 'members' && table.write === 'members' && !table.viaFunctions;
    if (open && !sources.some((text) => new RegExp(`\\b${name}\\b`).test(text))) return [];
    const said = sentence(table);
    return said ? [`${words(name)}: ${said}`] : [];
  });
  return [HEADING, ...lines, LATER];
}

module.exports = { accessLines, words };
