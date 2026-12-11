# Building a React tables project

<!-- work-order:begin -->
Workshop opens the prepared React, strict TypeScript and Vite 8 project. Edit src/routes/index.tsx for the first screen. Add a screen with a file such as src/routes/settings.tsx and createFileRoute('/settings'). Reuse the native UI kit and src/styles.css. For data, copy src/routes/example.tsx: declare member tables in dapp.json and use table() and useLiveRows() from src/tables.ts. The hook gets the initial rows, refreshes after committed writes, and unsubscribes on unmount. Preview data is isolated from the published project. Workshop starts social-vibecoding app dev for Fast Refresh and writes file/line diagnostics to .homeroom/preview.log. Start the same command in a local checkout. Run social-vibecoding app test for type, React lint, and two-user behavior checks. Copy tests/project.test.js. This project supports browser code and declared table operations.
<!-- work-order:end -->

## Screens and shared styles

The working first screen is `src/routes/index.tsx`. The root layout is `src/routes/__root.tsx`. TanStack Router derives routes from filenames. Copy the route form from `src/routes/example.tsx`, change the path in `createFileRoute`, and link to it with `Link`. Homeroom supplies `/usernode-native/v1/native.css` and the bridge. Reuse the starter’s grouped rows, pressable controls, theme colors and spacing. Keep project-specific CSS in `src/styles.css` and transient UI in React state.

## Typed data and live reads

Declare tables and columns in `dapp.json`. The CLI generates types from those declarations. Import `table` to read or write, and `useLiveRows` for initial rows, live updates, errors and cleanup. Copy the create and live-read example in `src/routes/example.tsx` and the two-member test in `tests/project.test.js`. Members can read and write the shared example table. The gateway selects preview or published data for the frame.

## Preview and diagnostics

Workshop prepares the pinned dependencies before the first prompt. In a local checkout use the Node version in `.node-version`, the npm version in `package.json`, and `npm ci`. Use `social-vibecoding app dev` and `social-vibecoding app test` in both places. The preview runs React Fast Refresh and type checking alongside the edit loop. Tests compile the frontend, run strict TypeScript and Oxlint with React rules, and execute behavior tests against a fresh database. Use the filename and line in a diagnostic to find the source. Oxfmt reads the project’s `.oxfmtrc.json`.
