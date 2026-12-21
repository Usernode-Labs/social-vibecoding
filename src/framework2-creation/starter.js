'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Apply only to fresh files from starterFiles. Keep the original template
// byte-for-byte for older assignments and projects without a bot first build.
function addRecovery(files) {
  const { TABLE_POLICY } = require('../framework2/tables-only');
  const { POLICY } = require('./access');
  if (TABLE_POLICY.read !== 'members' || TABLE_POLICY.write !== 'members') throw new Error('Unknown starter access policy');
  const read = name => fs.readFileSync(path.join(__dirname, 'recovery', name), 'utf8');
  const file = name => files.find(f => f.path === name);
  const tables = file('src/tables.ts');
  // Both versions use exactly the same typed bridge declarations.
  const hook = tables.content.indexOf('export function useLiveRows<');
  if (hook < 0) throw new Error('Missing React starter hook');
  tables.content = tables.content.slice(0, hook) + read('live.ts');
  file('src/routes/example.tsx').content = read('example.tsx');
  file('src/routes/__root.tsx').content = read('root.tsx').replace('MEMBERS_POLICY', () => JSON.stringify(POLICY));
  // Before the "## Design" notes, which every later change reads as one section.
  const notes = file('CLAUDE.md');
  if (!notes.content.includes('\n## Design\n')) throw new Error('Missing React starter design notes');
  notes.content = notes.content.replace('\n## Design\n', () => [
    '',
    'Keep the single visible member access notice in src/routes/__root.tsx. It supplies the sharing disclosure on every route. Do not repeat or hide it. A later change that adds an owner or private table rewords it to say who can see and change what.',
    'Use retry from useLiveRows for failed reads. Keep the form mounted, preserve input and return focus to a useful control. See src/routes/example.tsx for loading, empty and error states. Never replay a write on read retry.',
    '',
    '## Design',
    '',
  ].join('\n'));
}

module.exports = { addRecovery };
