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
].join('\n');

const design = 'Use a centered column on wide screens. Give each screen one job and at most one filled primary action. Use a distinctive detail from the subject, consistent type and spacing, readable contrast and a restrained accent. Support light and dark themes, narrow phones and desktop. Label fields, support keyboard focus and 44px touch targets, keep actions above the keyboard and prevent clipping. Reserve content space during loading. Give the empty state its own action and errors a Retry button. Show success and handle long text.';
const reviewSample = 'For populated review captures only, provide a labelled Sample data view at ?demo=1 on staging. Put data-usernode-demo-note on the single Sample data label. Use realistic fictional rows and isolated in-memory React state for interactions. Never mix samples with table reads or writes, seed live data or change the plain route.';
const checks = 'Declare two or three independent signed-in browser checks in the top-level dapp.json tests array. They run concurrently with one account and database. Cover the plain route as well as any sample route.';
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

const screens = 'FIRST VERSION SCREENS: replace the before/after rules. Open the user section with a screens figure showing one or two faithful phone screens, main screen first. Use realistic examples without the staging label. Keep each screen including styles under 20,000 characters. Use consistent inline SVG icons and no external assets. Draw the light look with self-contained CSS. Set data-size="phone" and data-height to the scroll length up to 2400, omit data-focus and wrap each complete screen in <div data-side="after" data-change="N"> matching its numbered list item. No before screen.';
const finish = [
  'Implement the primary flow with real member tables first, including the visible sharing note and project tests. Follow the approved words for behavior and the spec drawings for layout. Keep design/sketch.json as context only if present.',
  'After the working main action, finish every approved requirement and the visual design before review. Keep design choices in the styles, with no separate write-up unless requested.',
  reviewSample,
  'Remove the example route and link if unused. Keep its table. Cover persistence and two-member behavior in tests/project.test.js.',
  design,
];

module.exports = { plan, project, design, spec, screens, finish, checks, preview, tests };
