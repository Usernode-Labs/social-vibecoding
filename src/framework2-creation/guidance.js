'use strict';

// The creation contract owns access and the main action. Guidance can change
// independently, so only new first versions get this prompt set.
const { TABLE_POLICY } = require('../framework2/tables-only');

const plan = 'Start from the React/Vite tables starter. Plan a working main action with shared member data. Keep the existing project icon and card unless the creator asked for artwork.';
const project = [
  'REACT TABLES FIRST VERSION',
  'Use strict TypeScript and Vite. Start in src/routes/index.tsx and src/styles.css. TanStack Router owns src/routes. Follow the repository instructions and consult specific convention sections as needed.',
  'Use src/routes/example.tsx as a reference. Declare tables in dapp.json, keep frontend.starter react-vite and import table() and useLiveRows() from src/tables.ts. Types and the route tree are generated.',
  `Table read and write access is fixed (read=${TABLE_POLICY.read}, write=${TABLE_POLICY.write}). Homeroom supplies the spec disclosure. Filters never restrict access.`,
  'Keep entries and all existing tables, columns, types and permissions. Only add tables and columns. New required columns on existing tables need defaults. No custom functions, server, migrations, drops or renames.',
  'Preserve the approved scope and accessible names. Keep the default project icon and card. If the creator explicitly requested artwork, include it in final acceptance and handle unavailable assets gracefully.',
  // What builds otherwise read Homeroom's own source to find out (runs 352
  // and 353: every measured build read it before its first edit).
  'PLATFORM FACTS. These, the starter files and get_platform_conventions are complete. Do not read Homeroom\'s own source under /opt/homeroom or ~/.claude.',
  '- Column types: text, int, number, bool, timestamp, date, json, ref (with "to": a table). Options: required, default, oneOf (text, int, number), maxLength (text), min and max (int, number). Every row has id, owner_id, created_at and updated_at; never declare them.',
  '- list(), count() and live() take { where, order, limit, mine }. where maps a column to a value or to { eq, ne, lt, lte, gt, gte, in, null }. order is a column list such as "-created_at,title" (minus for descending, at most two). mine: true keeps your own rows.',
  '- Types: src/tables.ts types window.homeroom, window.usernode and their window events, and exports Row, Input, Query, Me and Theme. Homeroom generates them in src/tables.gen.d.ts with your tables; never fetch bridge.js or write your own declarations for them.',
  '- homeroom.me() resolves { id, username, role } (role signed_in, member or admin), or null when signed out. homeroom.people({ ids }) resolves { people: [{ id, username }] }: show who added a row by its owner_id. Never store a username.',
  '- Report: usernode.reportContent({ id: String(row.id), text, author }) opens Homeroom\'s own form and resolves { opened: true }. Leave it off the viewer\'s own rows and never show "Reported". It rejects with code unavailable_here in previews; ignore that.',
  '- Theme: the theme script in index.html sets the dark class and the color scheme on <html> from the viewer\'s Homeroom theme, live. Keep it, and set no color-scheme on body. A project without that script needs it right after the bridge script: read usernode.theme (null outside Homeroom: use prefers-color-scheme) and follow the window event usernode:theme-changed. The native kit and your CSS style dark under .dark.',
  '- tests/project.test.js imports as, guest and reset from homeroom/test. as(name, role) acts as that person, role member (default), admin or signed_in (signed in, not a member). guest() is signed out. Errors carry status and code: a non-member write is 403 join_required.',
].join('\n');

const design = 'Use a centered column on wide screens. Give each screen one job and at most one filled primary action. Use a distinctive detail from the subject, consistent type and spacing, readable contrast and a restrained accent. Support light and dark themes, narrow phones and desktop. Label fields, support keyboard focus and 44px touch targets, keep actions above the keyboard and prevent clipping. Reserve content space during loading. Give the empty state its own action and errors a Retry button. Show success and handle long text. '
  // The review measures these on every capture and sends a build back for
  // each (runs 352 and 353: cards in cards in 25 of 50 builds, small tap
  // targets in 11), so the build meets them before review.
  + 'Review measures these, so meet them first time. Every tappable control, text buttons and links included, is at least 44px wide and 44px tall on a phone. '
  + 'A box with a border or shadow, rounded corners and padding is a card: never put a card inside another card; inside one, separate rows with spacing or a divider. '
  + 'Use sentence case, never uppercase letter-spaced labels. Draw icons as inline SVG, never emoji. Keep one type scale and theme colors, no one-off sizes or hex colors. '
  + 'At 390x844 the main action and the start of its list sit on the first screen. Loading and error states say so and never claim there is no data.';
const reviewSample = 'For populated review captures only, provide a labelled Sample data view at ?demo=1 on staging. Put data-usernode-demo-note on the single Sample data label. Use realistic fictional rows and isolated in-memory React state for interactions. Never mix samples with table reads or writes, seed live data or change the plain route.';
const checks = 'Declare two or three independent signed-in browser checks in the top-level dapp.json tests array. They run concurrently with one account and database. Cover the plain route as well as any sample route. Each check is { "name", "path", "expectSelector" or "expectText" }: it opens the path and waits for that element or text. Checks cannot click or type; cover interactions in tests/project.test.js.';
const tests = 'Cover persistence and two-member behavior in tests/project.test.js. Run social-vibecoding app test after edits for types, lint and behavior.';
const preview = 'Use the managed preview at http://127.0.0.1:$INLOOP_PORT and .homeroom/preview.log for diagnostics. Do not start a second server.';

function spec(lean) {
  return [
    'Describe the requested behavior, data, edge cases and acceptance criteria. Respect approved choices and state unsupported requirements honestly. Include a way to report posts wherever people post.',
    'Give a Build order with the main action, access disclosure and two-member persistence tests in tests/project.test.js first. Put review samples and polish after the working action.',
    lean ? 'List excluded extras under "Not in this version". Keep only the must-haves.' : 'Separate must-haves from optional polish. Finish all explicit requests.',
    checks, reviewSample,
    'Include a Design subsection with the layout, signature detail, colors for both themes and interaction states. ' + design,
  ];
}

const compact = [
  'Write a compact Markdown spec for this first version. Aim for 300 to 600 words, longer only to preserve requirements. State each choice once.',
  'Use the supplied starter facts. Inspect specific files only for unresolved details. This is read-only planning. Do not write files, save screens or run usernode-screen.',
  'Start with a # title naming the change in at most 72 characters. Use exactly these two English H2 headings in order even when the content is in another language.',
  '## User-facing changes',
  'Describe screens, actions, results, key states and assumptions in plain language. Creator answers take precedence over suggestions. Keep the approved action labels exact.',
  'Describe layout, signature detail, interaction and theme choices in words. Preserve explicit design, asset and accessibility requests. No mockups, HTML, code blocks, diagrams or screen markup.',
  // The build follows the spec's layout, so the spec places the main action
  // and its list where the review's first phone capture sees them.
  'Plan the phone layout so the main action and the start of its list fit the first 390x844 screen. Keep it flat: rows inside a card are separated by spacing or a divider, never by another card.',
  '## Technical implementation',
  'Name the affected files, fields, types, validation, failures and acceptance checks. Start with the main action and two-member persistence tests. Include reporting where people post. Keep polish and isolated sample data for after the working action.',
  checks, reviewSample,
  'Return only the raw Markdown. If impossible, return only BLOCKED: followed by the reason. Never block on an open design choice.',
];

const screens = 'FIRST VERSION SCREENS: replace the before/after rules. Open the user section with a screens figure showing one or two faithful phone screens, main screen first. Use realistic examples without the staging label. Keep each screen including styles under 20,000 characters. Use consistent inline SVG icons and no external assets. Draw the light look with self-contained CSS. Set data-size="phone" and data-height to the scroll length up to 2400, omit data-focus and wrap each complete screen in <div data-side="after" data-change="N"> matching its numbered list item. No before screen.';
const finish = [
  'Implement the primary flow with real member tables first, including the visible sharing note and project tests. Follow the approved words for behavior and the spec drawings for layout. Keep design/sketch.json as context only if present.',
  'After the working main action, finish every approved requirement and the visual design before review. Keep design choices in the styles, with no separate write-up unless requested.',
  reviewSample,
  'Remove the example route and link if unused. Keep its table. Cover persistence and two-member behavior in tests/project.test.js.',
  design,
];

// Validate generated output only. Saved plans accept the broader shared format.
function compactShape(markdown) {
  const text = markdown.trim().replace(/\r\n/g, '\n');
  if (!/^# [^\n]+\n/.test(text) || /^ *(?:```|~~~|### Screen markup\b)|<(?:article|figure|template|svg|style)\b/im.test(text)) return false;
  const parts = text.split(/^##[ \t]+(.+?)\s*$/gm);
  return parts.length === 5 && parts[1] === 'User-facing changes' && !!parts[2].trim()
    && parts[3] === 'Technical implementation' && !!parts[4].trim();
}

function buildFinish(compactSpec) {
  if (!compactSpec) return finish;
  return [
    'Implement the primary flow with real member tables first, including the visible sharing note and project tests. Follow the written visual direction and explicit creator choices. Keep design/sketch.json as context only if present.',
    ...finish.slice(1),
  ];
}

module.exports = { compactShape, compact, buildFinish, plan, project, design, spec, screens, finish, checks, preview, tests };
