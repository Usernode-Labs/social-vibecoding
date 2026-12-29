# Building a React tables project

<!-- work-order:begin -->
Workshop opens the prepared React, strict TypeScript and Vite 8 project. Edit src/routes/index.tsx for the first screen. Add a screen with a file such as src/routes/settings.tsx and createFileRoute('/settings'). Build with Homeroom's design kit (src/styles.css imports it) and follow the look CLAUDE.md records under "## Design". For data, copy src/routes/example.tsx: declare tables in dapp.json and use table() and useLiveRows() from src/tables.ts. Give each new table the first preset that fits: members (everyone in the project reads and changes every row), owner (everyone reads, only the member who added a row changes it) or private (only the member who added a row reads or changes it). Use shared only when what someone may do depends on being added to a row, such as a club or a project board: read the section Rows shared with chosen people first. When a rule depends on other rows, such as a limit or "not after it is closed", or several changes belong together, write a server function: read the section Server functions first. Homeroom enforces it. A filter or hidden button does not. Use homeroom.people() for the project's members and their names. The hook gets the initial rows, refreshes after committed writes, and unsubscribes on unmount. Preview data is isolated from the published project. Keep frontend.starter set to react-vite. Schema changes are additive even on the first build. Keep existing tables (including entries), columns, types and permissions. Remove the example route and its link if unused, keep its declaration, and add separate tables for real data. New columns on existing tables must be optional or have a default. Never reset data, add migrations or create an app server. Use the managed preview during hosted build and fix turns. Workshop starts social-vibecoding app dev for Fast Refresh and writes file/line diagnostics to .homeroom/preview.log. Start the same command in a local checkout. Run social-vibecoding app test for type, React lint, and two-user behavior checks. Copy tests/project.test.js. This project supports browser code, declared table operations and server functions.
<!-- work-order:end -->

## Screens and shared styles

The working first screen is `src/routes/index.tsx`. The root layout is `src/routes/__root.tsx`. TanStack Router derives routes from filenames. Copy the route form from `src/routes/example.tsx`, change the path in `createFileRoute`, and link to it with `Link`. Homeroom supplies `/usernode-native/v1/native.css` and the bridge. The theme script in `index.html` puts the `dark` class on `<html>` from the viewer’s Homeroom theme and follows it live: keep it, style dark under `.dark`, and set no `color-scheme` on `body`. Keep transient UI in React state.

**The design kit.** Homeroom’s build writes its design kit to `.homeroom/design-kit.css`, and `src/styles.css` starts with `@import '../.homeroom/design-kit.css';`. It is the same kit every Homeroom app gets: Tailwind utilities, colour tokens with a light and a dark value, a type scale and a few components (`page-column`, `btn-primary`, `field`, `list-row`, `state-empty` and others). Read the file for what each one is. Never edit, copy or commit it.

**This project’s own look** is what `src/styles.css` sets after that import, and nothing else:

- Colours: the token values under `:root` and `.dark`, as `R G B` numbers. A new variable written that way, such as `--second: 60 120 80;`, also becomes a colour: `bg-second`, `text-second`.
- Fonts: `--font-<name>` becomes the class `font-<name>`. `--font-sans` is the whole app’s font.
- Type sizes: `--text-title`, `--text-heading`, `--text-body` and `--text-small`, each with an optional `-weight` and `-line`.
- CSS the kit has no class for, such as this app’s signature element. `@apply` works.

CLAUDE.md records the look under `## Design`. Every change follows it. A change that is about looks updates it.

**A project made before the kit** has no such import in `src/styles.css`. Leave its look as it is unless the request is about looks. Then make the import the first line, set the token values, give `<body>` in `index.html` the classes `min-h-screen bg-ground text-fg`, rebuild the screens on the kit’s classes, and add a `## Design` section to CLAUDE.md with the palette, the signature element and the type scale.

## Typed data and live reads

Declare tables and columns in `dapp.json`. The CLI generates types from those declarations. Import `table` to read or write, and `useLiveRows` for initial rows, live updates, errors and cleanup. Copy the create and live-read example in `src/routes/example.tsx` and the two-member test in `tests/project.test.js`. Members can read and write the shared example table. A first version made by Homeroom bot uses the tables and presets its creator agreed to. The gateway selects preview or published data for the frame.

## Who can see and change a table

Pick one preset per new table: the first one that fits. Homeroom enforces it on every read, write, count and live list, so write no permission checks of your own.

| Preset | Who reads a row | Who changes it |
| --- | --- | --- |
| `members` | every member | every member |
| `owner` | every member | the member who added it. A project admin can also delete it |
| `private` | only the member who added it | only the member who added it |
| `shared` | the people added to a row | the people added to it, by role. See [Rows shared with chosen people](#rows-shared-with-chosen-people) |
| `hidden` | nobody directly | nobody directly. Only a [server function](#server-functions) reads or changes it |

Use `members` for lists everyone keeps together, `owner` for posts and comments, and `private` for a person's own notes or settings. Hiding rows with `mine` or a filter protects nothing: other members can still read them. Project admins cannot read or change someone else's private rows in the app.

- `owner_id` is set from the signed-in person. Compare it with `homeroom.me()` to show Edit and Delete only where they work. A refused change is 403 `forbidden`, or 404 `not_found` for a row the person cannot see.
- Someone who leaves the project loses access to their rows. They get them back by rejoining.
- `"unique": [["poll", "owner_id"]]` on an `owner` table lets each person add one row per poll. No server function is needed for that.
- A `unique` rule on a private table must include `owner_id`.
- When a private or hidden table refers to a table everyone reads, use an optional `ref` with `"onDelete": "setNull"`. The default deletes its rows along with the row they refer to. It is refused unless that table declares `onOwnerDeleted`, which an existing table cannot add.
- A table that refers to a private table must say `"private": true`.
- An existing table keeps its preset. To make part of the data private, add a new table. Two things about it may still change: `viaFunctions` can be added, and not taken back, and `visitors` can be added or taken off ([People outside the project](#people-outside-the-project)).
- When you add an `owner` or `private` table, correct any text that says members share everything, such as the notice in the root layout. The build refuses Homeroom's original notice in that case. A root layout that shows `accessLines` from `.homeroom/access` needs nothing: Homeroom writes those lines from `dapp.json` on every build. An older project can replace its notice with them: `import { accessLines } from '../../.homeroom/access'`, then one paragraph per line.
- Test it with two people: `as('ana')` adds a row, and `as('ben')` must fail to read or change it.

## People outside the project

A public project, or a private one with a public link, can be opened by people who are not in it: visitors. Homeroom gives them no rows, whatever the preset. Their lists come back empty with no error, and Homeroom's bar at the bottom of the app says why.

**`"visitors": "read"`**, on a `members` or `owner` table in `dapp.json`, opens that table to them. Use it only when the request wants people outside the project to see that data, and on no more tables than that needs. A first version made by Homeroom bot opens none: a later change can.

```json
"results": { "preset": "owner", "visitors": "read", "columns": { "round": { "type": "text", "required": true, "maxLength": 80 }, "winner": { "type": "user" } } }
```

- **They only read.** They get every row, the ones added before included, and every column, the ones you add later included. Keep what they should not see in another table, which stays closed.
- **It can change.** An existing table can be opened, and closed again by taking `visitors` off. No row changes. Opening one needs a second person's Yes on Homeroom.
- **They never learn who somebody is.** For them `owner_id` and every `user` column hold a number that stands for the person: the same one everywhere in this app, so counting and grouping by person still work. `homeroom.people({ ids })` names each of them `Member`. Sorting or comparing by a person is refused. Homeroom cannot do this for a name in a `text` column or a person's id in an `int` column, so do not keep either in an open table.
- **A closed table reads as an empty one**, with no sign that rows exist. So a screen that says "No damage reported" from a closed table tells visitors something false. For them leave that part out, or open the table too if the request wants that. The same goes for a row that points at a closed table: they get its number and no row.
- **Server functions refuse them**, with 401 or 403. A screen meant for them reads tables instead, and shows no error for what only members can do.
- `homeroom.me()` is null for somebody signed out. A visitor with an account has the role `signed_in`. Show Edit and Delete only to the roles `member` and `admin`. A button to add something may stay: pressing it makes Homeroom ask the visitor to make an account or join.
- **Look at it as they do:** open the preview with `?role=guest`, and `?role=member` to go back. Fix what is empty, broken or offers something they cannot do.
- Test it: `guest()` from `homeroom/test` reads the open table, does not get a member's id, and gets no rows from a closed one.

## Rows shared with chosen people

Use this only when what someone may do depends on their place in a row, such as a club or a project, and other tables follow it. When every member has the same rights, or a row belongs to one person, use a preset above.

**The shared table.** `"preset": "shared"`. Any project member can add a row and becomes its `owner`. Homeroom keeps the list of who is on each row and in which role.

- `"roles"`: the roles people can have. Left out, they are `viewer` and `editor`.
- `"join"`: a role any member can take by themselves. Only for a table every member can read.
- `"grants"`: who else may add and remove people, and in which roles: `{ "leader": ["member"] }`. The owner always may, in every role. Nobody else may unless it is written here.

**A table that follows it.** `"preset": "shared", "through": "<the ref column that points at the shared table>"`. A table about a following table's rows, such as comments on a card, has its own ref to the shared table too.

**`"access"`** says who may `read`, `add`, `edit` and `remove` rows. Each is a list of roles, or of these words:

- `owner`: who added the shared row
- `people`: everyone on the shared row, the owner included
- `members`: everyone in the project

A list means any row. For only the rows a person added themselves, write `{ "own": [...] }`, and combine the two as `{ "own": [...], "any": [...] }`. An empty list means nobody.

Left out, a right has its default:

| | read | add | edit | remove |
| --- | --- | --- | --- | --- |
| shared table | `people` | any member, always | `owner` | `owner` |
| following table, roles left out | `people` | `owner`, `editor` | `owner`, `editor` | `owner`, `editor` |

When you name your own roles, write `access` for every following table, with all four rights.

**Always true.** Only project members get in. Everyone on a row sees who else is on it. Anyone can take themselves off. Project admins get nothing extra. A role that may add, edit or remove rows must be able to read them.

**Example.** A book club app. Every member sees the clubs and can join one as a reader. Hosts add readers and rename the club. Everyone in a club sees its picks. Readers and hosts add picks, and change only their own. Hosts and the owner can remove any pick.

```json
{ "tables": {
  "clubs": { "preset": "shared", "roles": ["reader", "host"], "join": "reader", "grants": { "host": ["reader"] },
    "access": { "read": ["members"], "edit": ["owner", "host"] },
    "columns": { "name": { "type": "text", "required": true, "maxLength": 80 } } },
  "picks": { "preset": "shared", "through": "club",
    "access": { "read": ["people"], "add": ["people"], "edit": { "own": ["people"] },
      "remove": { "own": ["people"], "any": ["owner", "host"] } },
    "columns": { "club": { "type": "ref", "to": "clubs" }, "title": { "type": "text", "required": true, "maxLength": 200 } } }
} }
```

**The people on a row.** For a shared table with roles, Homeroom makes `<table>_people` with `row`, `person` and `role`. Do not declare it. Use it like any table: a live list of it shows who is on a row, and a person added elsewhere sees the row appear. The owner is in it too: Homeroom adds them with the role `owner` as the row is added, and they cannot leave or be taken off. So a list of it is everyone on the row, the owner included; say who started it by comparing `person` with the row's `owner_id`, not by adding the owner again. Only Homeroom gives the role `owner`. To give the owner one of the table's roles, change their entry; they cannot join as well.

```ts
const { people } = await homeroom.people();                             // to choose from
await table('clubs_people').create({ row: club.id, person: id, role: 'reader' }); // add, or join as yourself
await table('clubs_people').update(entry.id, { role: 'host' });          // change a role
await table('clubs_people').remove(entry.id);                           // take off, or leave (not the owner)
```

On the screen of one shared row, ask for that row's own data: `useLiveRows('picks', { where: { club: club.id } })`. If the project's `useLiveRows` in src/tables.ts takes only a name, give it a second argument and pass that to `live()`. Show an action only to people whose role has it.

**Counts can be short.** A list or `count()` holds only the rows the viewer may see, with no error and no sign that others exist. When everybody can see a row but only the people on it can see its people, somebody who has not joined counts nobody and would read "1 person" for a full group. Show a number only to people who can see every row behind it. For everyone else leave it out.

Test it with one person per role: the owner adds a row and people, each role does what it may, and somebody who is not on the row gets nothing.

## Server functions

Backend code for what a table's rules cannot hold. **Use a table rule if one fits.** Adding, changing or deleting one row that the rules already cover needs no function. Write one when

- a rule depends on other rows: a limit, "not after it is closed", "only if it is free"
- several changes belong together: all of them or none
- people may see a result but not the rows behind it.

Write it in a `.server.ts` file under `src`, exported by name. The screen imports it and calls it. Its code never reaches the browser.

**Example.** A tool library with one of each tool. Everyone sees who has what. Whoever borrowed a tool brings it back by deleting their row.

```json
{ "tables": {
  "tools": { "preset": "owner", "columns": { "name": { "type": "text", "required": true, "maxLength": 80 } } },
  "loans": { "preset": "owner", "viaFunctions": ["add", "edit"], "columns": { "tool": { "type": "ref", "to": "tools", "required": true } } }
} }
```

```ts
// src/loans.server.ts
import { serverFunction } from 'homeroom/server';

export const borrow = serverFunction({
  input: { tool: { type: 'ref', to: 'tools', required: true } },
  allow: { loans: ['add'] },
  async run({ tool }, { db, fail }) {
    const { rows: tools } = await db.query('SELECT id FROM tools WHERE id = $1', [tool]);
    if (!tools.length) return fail('no_tool', 'This tool is gone.');
    const { rows: loans } = await db.query('SELECT id FROM loans WHERE tool = $1', [tool]);
    if (loans.length) return fail('taken', 'Somebody else has it.');
    const { rows } = await db.query<{ id: number }>('INSERT INTO loans (tool) VALUES ($1) RETURNING id', [tool]);
    return { loan: rows[0].id };
  },
});
```

```tsx
// src/BorrowButton.tsx
import { useState } from 'react';
import type { HomeroomError } from './tables.gen';
import { borrow } from './loans.server';

export function BorrowButton({ tool }: { tool: number }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  async function press() {
    setBusy(true);
    setProblem('');
    try {
      await borrow({ tool });
    } catch (error) {
      const { status, message } = error as HomeroomError;
      setProblem(status === 409 ? message : 'Couldn’t borrow this. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button className="btn-primary" disabled={busy} onClick={press}>
        Borrow
      </button>
      {problem && (
        <p className="text-small text-danger" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}
```

**What Homeroom does for you**

- **Permissions.** Every query runs with the rights of the person calling. They see and change exactly the rows the table rules give them.
- **All or nothing.** The whole call is one transaction. An error or `fail` undoes everything it did.
- **Clashes.** Calls that would trip over each other are run again until each saw the other's result. Check, then write. `FOR UPDATE` and other locks are refused.
- **Repeats.** A call sent twice counts once.
- **Input.** It is checked against `input` before your code runs.
- **Live lists.** Rows it changes show up in everyone's live lists. What it returns is not live: to show a total that updates by itself, keep it in a table the function writes. When it comes from rows people may not see, make that table `anonymous` (below).

**`viaFunctions`**, on a table in `dapp.json`, closes the direct way in. It lists any of `add`, `edit` and `remove`: only functions that are allowed to may do those, whoever asks. Without it people can still write to the table directly, past whatever your function checks. It works with every preset, and may be added to an existing table.

**Look for the way round.** Before you finish, ask what else could change the answer to each check:

- Closing `add` alone is seldom enough. While `edit` is open, people can move their own row onto a full event. Close it too, unless nothing a function checks is in those rows.
- What the check reads counts as well: a limit, a counter, a "closed" mark. If somebody may edit that row, they can change the answer. Close `edit` there too and change it in a function, unless the request lets that person change it.

**`"anonymous": true`**, on a table in `dapp.json`, records nobody as who added a row: `owner_id` is null. It is for rows the app keeps, such as totals of secret votes: otherwise the first voter's id is on the total. The table has the `members` preset and `"add"` in `viaFunctions`. To name somebody there on purpose, add a `user` column.

```json
"totals": { "preset": "members", "viaFunctions": ["add", "edit", "remove"], "anonymous": true, "columns": { "votes": { "type": "int", "required": true, "default": 0 } } }
```

**`allow`**, in the function, gives that one function more than the caller has: any of `read`, `add`, `edit` and `remove`, by table. It covers every row of the table, whoever calls, so check in your code what this person may do. Ask only for what the caller lacks. To add to, edit or remove from a `hidden` table it needs `read` too, and so does editing or removing rows the caller may not see in a `private` or `shared` one. A row may only point at rows the function can see: to put somebody on a `shared` row they cannot see yet, it needs `read` on that table. People read these rights when they vote on the change.

**The pieces**

- `input`: a column's type and rules by name: `text` (`maxLength`, `oneOf`), `int` and `number` (`min`, `max`), `bool`, `ref` (`to`), `user` (a person's id), `json`, `date`, `timestamp`. Add `required: true` unless it may be left out. What is inside `json` is for you to check. Later changes may only add optional ones: open screens still send the old input.
- `db.query(sql, params)`: one PostgreSQL statement, `SELECT`, `INSERT`, `UPDATE`, `DELETE` or `WITH`, with `$1, $2`. Answers `{ rows, rowCount }`. Whole numbers, counts and ids, such as `owner_id`, come back as numbers.
- `user.id` and `user.username`: who is calling. `now`: the time, a `Date`.
- `return fail(code, message)`: stop, undo everything and tell the person. The screen gets a `HomeroomError` with status 409, that code and that message. A second row where `unique` allows one is 409 `conflict`: check first, so that the message is yours.
- What `run` returns goes to the screen as JSON.
- Any project member can call it. Add `call: 'admin'` for project admins only.
- A row it adds belongs to the caller: `owner_id` is set for you and cannot be written. Everybody who sees the row can read it.

`input`, `allow` and `call` are written out in plain values: Homeroom reads them without running the file. Nothing about a function goes in `dapp.json`. Other code the file needs stays unexported, or in a plain `.ts` file.

**It cannot** reach the internet or other services (email, text messages, AI, payments), run by itself at a set time, use npm packages, or use the screen's `homeroom` object, such as `homeroom.people()`. If the request needs one of these, say so. Do not build something close to it.

**Test it** with two people: that it works, each refusal, and that the direct way is closed. Tests call a function by its name.

```js
test('a tool is lent to one person at a time', async () => {
  const drill = await as('ana').table('tools').create({ name: 'Drill' });
  const { loan } = await as('ben').call('borrow', { tool: drill.id });
  await assert.rejects(as('ana').call('borrow', { tool: drill.id }), (e) => e.code === 'taken');
  await assert.rejects(as('ana').table('loans').create({ tool: drill.id }), (e) => e.code === 'forbidden');
  await as('ben').table('loans').remove(loan);
  await as('ana').call('borrow', { tool: drill.id });
});
```

## Changing the starter safely

Changing or dropping an existing declaration can leave the running preview serving the previous schema even when fresh tests pass. Restore the previous declarations, add new ones alongside them and check the running screen again. Replace example tests with behavior checks for your own tables. Keep interactive sample data in local React state, separate from shared rows.

A new table's rules can still be corrected until its change is merged. Then they are fixed, except `viaFunctions` and `visitors`, as [Who can see and change a table](#who-can-see-and-change-a-table) says.

## People and their names

`homeroom.people()` answers `{ people: [{ id, username }], more }`, the project's members. Somebody outside the project gets an empty list, and `Member` for every name. `{ ids }` gives the names of the ids rows hold, such as `owner_id` or a `user` column. `{ search }` keeps names that start with the text, for a picker. `more` is true when `limit` (100, at most 200) left some out. Store a person's id, never their name: names change. In tests, `as('ana')` is a member and so is in the list.

## Preview and diagnostics

Workshop prepares the pinned dependencies before the first prompt. In a local checkout use the Node version in `.node-version`, the npm version in `package.json`, and `npm ci`. Workshop manages the preview during build turns. Check `.homeroom/preview.log` before starting another process. Locally run `social-vibecoding app dev`. Run `social-vibecoding app test` in either environment. The preview runs React Fast Refresh and type checking alongside the edit loop. Tests compile the frontend, run strict TypeScript and Oxlint with React rules, and execute behavior tests against a fresh database. Use the filename and line in a diagnostic to find the source. Oxfmt reads the project’s `.oxfmtrc.json`.
