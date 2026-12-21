# Building a React tables project

<!-- work-order:begin -->
Workshop opens the prepared React, strict TypeScript and Vite 8 project. Edit src/routes/index.tsx for the first screen. Add a screen with a file such as src/routes/settings.tsx and createFileRoute('/settings'). Reuse the native UI kit and src/styles.css. For data, copy src/routes/example.tsx: declare tables in dapp.json and use table() and useLiveRows() from src/tables.ts. Give each new table a preset: members (everyone in the project reads and changes every row), owner (everyone reads, only the member who added a row changes it) or private (only the member who added a row reads or changes it). Homeroom enforces it. A filter or hidden button does not. The hook gets the initial rows, refreshes after committed writes, and unsubscribes on unmount. Preview data is isolated from the published project. Keep frontend.starter set to react-vite. Schema changes are additive even on the first build. Keep existing tables (including entries), columns, types and permissions. Remove the example route and its link if unused, keep its declaration, and add separate tables for real data. New columns on existing tables must be optional or have a default. Never reset data, add migrations or create an app server. Use the managed preview during hosted build and fix turns. Workshop starts social-vibecoding app dev for Fast Refresh and writes file/line diagnostics to .homeroom/preview.log. Start the same command in a local checkout. Run social-vibecoding app test for type, React lint, and two-user behavior checks. Copy tests/project.test.js. This project supports browser code and declared table operations.
<!-- work-order:end -->

## Screens and shared styles

The working first screen is `src/routes/index.tsx`. The root layout is `src/routes/__root.tsx`. TanStack Router derives routes from filenames. Copy the route form from `src/routes/example.tsx`, change the path in `createFileRoute`, and link to it with `Link`. Homeroom supplies `/usernode-native/v1/native.css` and the bridge. Reuse the starter’s grouped rows, pressable controls, theme colors and spacing. Keep project-specific CSS in `src/styles.css` and transient UI in React state.

## Typed data and live reads

Declare tables and columns in `dapp.json`. The CLI generates types from those declarations. Import `table` to read or write, and `useLiveRows` for initial rows, live updates, errors and cleanup. Copy the create and live-read example in `src/routes/example.tsx` and the two-member test in `tests/project.test.js`. Members can read and write the shared example table. A first version made by Homeroom bot uses only `members` tables. The gateway selects preview or published data for the frame.

## Who can see and change a table

Pick one preset per new table. Homeroom enforces it on every read, write, count and live list, so write no permission checks of your own.

| Preset | Who reads a row | Who changes it |
| --- | --- | --- |
| `members` | every member | every member |
| `owner` | every member | the member who added it. A project admin can also delete it |
| `private` | only the member who added it | only the member who added it |

Use `members` for shared lists, `owner` for posts and comments, and `private` for a person's own notes or settings. Hiding rows with `mine` or a filter protects nothing: other members can still read them. Project admins cannot read or change someone else's private rows in the app.

- `owner_id` is set from the signed-in person. Compare it with `homeroom.me()` to show Edit and Delete only where they work. A refused change is 403 `forbidden`, or 404 `not_found` for a row the person cannot see.
- Someone who leaves the project loses access to their rows. They get them back by rejoining.
- A `unique` rule on a private table must include `owner_id`.
- When a private table refers to a shared one, use an optional `ref` with `"onDelete": "setNull"`. The default deletes people's private rows along with the shared row. It is refused unless the shared table declares `onOwnerDeleted`, which an existing table cannot add.
- A table that refers to a private table must say `"private": true`.
- An existing table keeps its preset. To make part of the data private, add a new table.
- When you add an `owner` or `private` table, correct any text that says members share everything, such as the notice in the root layout. The build refuses Homeroom's original notice in that case.
- Test it with two people: `as('ana')` adds a row, and `as('ben')` must fail to read or change it.

## Changing the starter safely

Changing or dropping an existing declaration can leave the running preview serving the previous schema even when fresh tests pass. Restore the previous declarations, add new ones alongside them and check the running screen again. Replace example tests with behavior checks for your own tables. Keep interactive sample data in local React state, separate from shared rows.

## Preview and diagnostics

Workshop prepares the pinned dependencies before the first prompt. In a local checkout use the Node version in `.node-version`, the npm version in `package.json`, and `npm ci`. Workshop manages the preview during build turns. Check `.homeroom/preview.log` before starting another process. Locally run `social-vibecoding app dev`. Run `social-vibecoding app test` in either environment. The preview runs React Fast Refresh and type checking alongside the edit loop. Tests compile the frontend, run strict TypeScript and Oxlint with React rules, and execute behavior tests against a fresh database. Use the filename and line in a diagnostic to find the source. Oxfmt reads the project’s `.oxfmtrc.json`.
