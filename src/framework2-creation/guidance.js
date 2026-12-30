'use strict';

// What a React tables project's prompts say that v1's do not: its files, its
// tables, its access and its checks. How an app should look is not here: every
// prompt takes that from v1's own text (tests/framework2-design.test.js).
const { KIT_CSS } = require('../framework2/design-kit');

const plan = 'Start from the React/Vite tables starter. Plan a working main action that saves real data.';
const project = [
  'REACT TABLES FIRST VERSION',
  'Use strict TypeScript and Vite. Start in src/routes/index.tsx and src/styles.css. TanStack Router owns src/routes. Follow the repository instructions and consult specific convention sections as needed.',
  'Use src/routes/example.tsx as a reference. Declare tables in dapp.json, keep frontend.starter react-vite and import table() and useLiveRows() from src/tables.ts. Types and the route tree are generated.',
  'Who may read and write each table is agreed with the creator and fixed. Homeroom supplies the spec disclosure. Filters never restrict access.',
  'Keep entries and all existing tables, columns, types and permissions. Only add tables and columns. New required columns on existing tables need defaults. No app server, migrations, drops or renames.',
  'Server functions: write exactly those the SPEC names, and none when it names none. Read "Server functions" in the platform conventions before you plan or write one. Rooms (.room.ts files) are for later changes: a first version has none.',
  'Preserve the approved scope and accessible names.',
  // What builds otherwise read Homeroom's own source to find out (runs 352
  // and 353: every measured build read it before its first edit).
  'PLATFORM FACTS. These, the starter files and get_platform_conventions are complete. Do not read Homeroom\'s own source under /opt/homeroom or ~/.claude.',
  '- Column types: text, int, number, bool, timestamp, date, json, ref (with "to": a table). Options: required, default, oneOf (text, int, number), maxLength (text), min and max (int, number). Every row has id, owner_id, created_at and updated_at; never declare them.',
  '- list(), count() and live() take { where, order, limit, mine }. where maps a column to a value or to { eq, ne, lt, lte, gt, gte, in, null }. order is a column list such as "-created_at,title" (minus for descending, at most two). mine: true keeps your own rows.',
  '- Types: src/tables.ts types window.homeroom, window.usernode and their window events, and exports Row, Input, Query, Me and Theme. Homeroom generates them in src/tables.gen.d.ts with your tables; never fetch bridge.js or write your own declarations for them.',
  '- homeroom.me() resolves { id, username, role } (role signed_in, member or admin), or null when signed out. homeroom.people({ ids }) resolves { people: [{ id, username }] }: show who added a row by its owner_id. Never store a username.',
  '- Report: usernode.reportContent({ id: String(row.id), text, author }) opens Homeroom\'s own form and resolves { opened: true }. Leave it off the viewer\'s own rows and never show "Reported". It rejects with code unavailable_here in previews; ignore that.',
  '- Theme: the theme script in index.html sets the dark class and the color scheme on <html> from the viewer\'s Homeroom theme, live. Keep it, and set no color-scheme on body. A project without that script needs it right after the bridge script: read usernode.theme (null outside Homeroom: use prefers-color-scheme) and follow the window event usernode:theme-changed. The native kit and your CSS style dark under .dark.',
  '- tests/project.test.js imports as, guest, visitor and reset from homeroom/test. as(name, role) acts as that person, role member (default), admin or signed_in (signed in, not a member). guest() is signed out. The app is not shared with either: they read no rows. visitor() is somebody it is shared with, who reads what every member reads. Errors carry status and code: a non-member write is 403 join_required.',
].join('\n');

const reviewSample = 'For populated review captures only, provide a labelled Sample data view at ?demo=1 on staging. Put data-usernode-demo-note on the single Sample data label. Use realistic fictional rows and isolated in-memory React state for interactions. Never mix samples with table reads or writes, seed live data or change the plain route.';
const checks = 'Declare two or three independent signed-in browser checks in the top-level dapp.json tests array. They run concurrently with one account and database. Cover the plain route as well as any sample route. Each check is { "name", "path", "expectSelector" or "expectText" }: it opens the path and waits for that element or text. Checks cannot click or type; cover interactions in tests/project.test.js.';
const tests = 'Cover persistence and two-member behavior in tests/project.test.js. Run social-vibecoding app test after edits for types, lint and behavior.';
const preview = 'Use the managed preview at http://127.0.0.1:$INLOOP_PORT and .homeroom/preview.log for diagnostics. Do not start a second server.';

// What a first version's spec holds that only a React tables project needs,
// beside v1's own scope and design lines (homeroom-bot-live.js specPrompt).
const spec = [
  '- State unsupported requirements honestly.',
  '- Must-haves start with the main action, the access disclosure and two-member persistence tests in tests/project.test.js.',
  '- ' + checks,
  '- ' + reviewSample,
];

// The kit as the project's build writes it, for the turn that plans and draws
// before any build has run.
const kit = [
  'THE DESIGN KIT this project is built on. src/styles.css imports it, and Homeroom writes it when the preview starts, so it may not be in this checkout yet:',
  '```css',
  KIT_CSS.trim(),
  '```',
];

const finish = [
  'Implement the primary flow with real tables first, including the visible access note and project tests. Homeroom writes that note\'s lines: leave the footer in src/routes/__root.tsx as it is.',
  'Keep the creator\'s explicit answers, the fixed access terms and the approved action labels, even where the spec differs.',
  reviewSample,
  'Remove the example route and link if unused. Keep its table. Cover persistence and two-member behavior in tests/project.test.js.',
];

module.exports = { plan, project, spec, kit, finish, checks, preview, tests };
