# Building a React tables project

<!-- work-order:begin -->
Workshop opens the prepared React, strict TypeScript and Vite 8 project. Edit src/routes/index.tsx for the first screen. Add a screen with a file such as src/routes/settings.tsx and createFileRoute('/settings'). Build with Homeroom's design kit (src/styles.css imports it) and follow the look CLAUDE.md records under "## Design". For data, copy src/routes/example.tsx: declare tables in dapp.json and use table() and useLiveRows() from src/tables.ts. Give each new table the first preset that fits: members (everyone in the project reads and changes every row), owner (everyone reads, only the member who added a row changes it) or private (only the member who added a row reads or changes it). Use shared only when what someone may do depends on being added to a row, such as a club or a project board: read the section Rows shared with chosen people first. When a rule depends on other rows, such as a limit or "not after it is closed", or several changes belong together, write a server function: read the section Server functions first. When people need to see what is not worth keeping (cursors, who is here), many changes a second, or a clock that runs while they watch, use a room: read the section Rooms first. Homeroom enforces it. A filter or hidden button does not. Use homeroom.people() for the project's members and their names. The hook gets the initial rows, refreshes after committed writes, and unsubscribes on unmount. Preview data is isolated from the published project. Keep frontend.starter set to react-vite. Schema changes are additive even on the first build. Keep existing tables (including entries), columns, types and permissions. Remove the example route and its link if unused, keep its declaration, and add separate tables for real data. New columns on existing tables must be optional or have a default. Never reset data, add migrations or create an app server. Use the managed preview during hosted build and fix turns. Workshop starts social-vibecoding app dev for Fast Refresh and writes file/line diagnostics to .homeroom/preview.log. Start the same command in a local checkout. Run social-vibecoding app test for type, React lint, and two-user behavior checks. Copy tests/project.test.js. This project supports browser code, declared table operations, server functions and rooms.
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

Pick one preset per table: the first one that fits. Homeroom enforces it on every read, write, count and live list, so write no permission checks of your own.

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
- When a private or hidden table refers to a table everyone reads, use an optional `ref` with `"onDelete": "setNull"`. The default deletes its rows along with the row they refer to. It is refused unless that table declares `onOwnerDeleted`.
- A table that refers to a private table must say `"private": true`, which also keeps it from visitors.
- An existing table's rules can change too, its preset included, when the request asks for that: change them in `dapp.json`. The rows already in it stay and follow the new rules. So opening a `private` table shows what people wrote as private. If only new rows should be open, or only part of the data private, add a new table instead.
- When you add an `owner` or `private` table, or change a table's rules, correct any text on a screen that says otherwise, such as a notice that members share everything. The build refuses Homeroom's original notice in that case. A root layout that shows `accessLines` from `.homeroom/access` needs nothing: Homeroom writes those lines from `dapp.json` on every build. An older project can replace its notice with them: `import { accessLines } from '../../.homeroom/access'`, then one paragraph per line.
- Test it with two people: `as('ana')` adds a row, and `as('ben')` must fail to read or change it.

**Visitors** are people who open a shared app without being in its project. They read every table all members read, and never change anything. They get a stand-in number for each person, which `homeroom.people()` names `Member`, so they cannot see who added a row. What a text column says, they do see: keep phone numbers and other contact details in a table of their own with `"private": true`, which only members read. Look at the screen with `?role=visitor` on the preview: it should offer nothing a visitor cannot do. In tests, `visitor()` is one, while `guest()` and `as('zed', 'signed_in')` are people the app is not shared with, who see no rows.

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

**`viaFunctions`**, on a table in `dapp.json`, closes the direct way in. It lists any of `add`, `edit` and `remove`: only functions that are allowed to may do those, whoever asks. Without it people can still write to the table directly, past whatever your function checks. It works with every preset.

**Look for the way round.** Before you finish, ask what else could change the answer to each check:

- Closing `add` alone is seldom enough. While `edit` is open, people can move their own row onto a full event. Close it too, unless nothing a function checks is in those rows.
- What the check reads counts as well: a limit, a counter, a "closed" mark. If somebody may edit that row, they can change the answer. Close `edit` there too and change it in a function, unless the request lets that person change it.

**`"anonymous": true`**, on a table in `dapp.json`, records nobody as who added a row: `owner_id` is null. It is for rows the app keeps, such as totals of secret votes: otherwise the first voter's id is on the total. The table has the `members` preset and `"add"` in `viaFunctions`. To name somebody there on purpose, add a `user` column. Set on an existing table, it leaves the names already recorded.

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

## Rooms

A room is live, shared memory for the people looking at one row right now: a match, a map, a lesson. Homeroom connects people, checks who they are, saves the room and brings it back after a restart. You write its rules, in one file.

### Does it need one?

- It can wait half a second, and every change is worth keeping: **no room.** Use a list, with a server function if there are rules. Most games where people take turns fit here.
- People need to see something not worth keeping (a cursor, who is here, "is typing"), or many changes a second, or a clock that runs while they watch: **a room.**

A room sleeps when the last person leaves, and its clock stops. Nothing happens in it until somebody comes back.

### One room for each row

`on` names a table. Each of its rows has its own room.

- **Who may watch:** whoever may see the row. When the app is shared outside the project, that includes visitors, who never take part.
- **Who may take part** (send live values and call actions): every member. On a `shared` table, whoever may add rows to a table that follows it. To say otherwise, `act: ['owner', 'editor']`: roles of a shared table, or `owner`, `people`, `members`. For a rule about one person, check in the code.
- It goes away with its row.

### Three kinds of change

| | For | Kept |
| --- | --- | --- |
| **Action** | a move, joining a side, starting a match | Saved first. Then the person is answered and everyone sees it. All of it or nothing |
| **Live value** | a cursor, keys held down, "is typing" | Never. Gone when the person leaves |
| **Tick** (optional) | movement, a countdown | About once a second. After a restart it may go back that far |

**What should last goes in a table:** final scores, messages, finished work. An action can write to tables. The room's state is only for what is going on now, at most 64 KB. Use nothing else to remember things: a variable outside the state is lost at any moment.

### Example

A small space game. Everyone in the project sees the matches and flies in them. Points of a finished match are kept.

```json
{ "tables": {
  "matches": { "preset": "owner", "columns": { "name": { "type": "text", "required": true, "maxLength": 80 } } },
  "results": { "preset": "owner", "viaFunctions": ["add", "edit", "remove"],
    "columns": { "match": { "type": "ref", "to": "matches", "required": true }, "points": { "type": "int", "required": true } } }
} }
```

```ts
// src/match.room.ts
import { room } from 'homeroom/server';

interface Ship { x: number; y: number; angle: number; points: number }
interface Match { ships: Record<string, Ship>; left: number; claimed: string[] }

export const match = room({
  on: 'matches',
  ticksPerSecond: 20,
  live: { turn: { type: 'int', min: -1, max: 1 }, thrust: { type: 'bool' } },
  start: (): Match => ({ ships: {}, left: 120, claimed: [] }),
  tick(state, { players, seconds }) {
    if (state.left <= 0) return;
    state.left = Math.max(0, state.left - seconds);
    for (const p of players) {
      const ship = (state.ships[p.key] ??= { x: 0, y: 0, angle: 0, points: 0 });
      ship.angle += (p.live.turn ?? 0) * 4 * seconds;
      if (p.live.thrust) {
        ship.x += Math.cos(ship.angle) * 90 * seconds;
        ship.y += Math.sin(ship.angle) * 90 * seconds;
      }
    }
  },
  actions: {
    // Each screen calls this once the clock is at zero.
    keepPoints: {
      allow: { results: ['add'] },
      async run(state, { player, row, db, fail }) {
        const ship = state.ships[player.key];
        if (state.left > 0) return fail('not_over', 'This match is still going.');
        if (!ship || state.claimed.includes(player.key)) return fail('nothing', 'There is nothing to keep.');
        state.claimed.push(player.key);
        await db.query('INSERT INTO results (match, points) VALUES ($1, $2)', [row.id, ship.points]);
      },
    },
  },
});
```

```tsx
import { useRoom } from 'homeroom/client';
import { match } from './match.room';

const game = useRoom(match, matchId); // { state, players, me, live, act, connected, error }
game.live({ thrust: true });          // sent often. What you leave out stays as it was
await game.act.keepPoints();          // answered once it is saved
```

- `state` is null until the room has opened. `players` is who takes part: `{ key, username, live }`.
- `me` is this person's key, or null while they only watch. Show the controls only when it is not null.
- `useRoom(match, null)` joins none, for a screen with no row chosen yet.
- `connected` is false while the connection is away: say so, and keep showing the last state. Homeroom reconnects by itself and sends unanswered actions again, once each. `error` (`{ code, message }`) is set when the person may not be here or the row is gone.
- A refused action throws a `HomeroomError`, as a function's does.

Everyone's pointer on a map, whole server side. The pins on it are ordinary rows of a table:

```ts
export const map = room({ on: 'maps', live: { x: { type: 'number' }, y: { type: 'number' } } });
```

### The pieces

- `live`: values each person sends, written like a function's `input`. Homeroom refuses wrong ones. `null` clears one. **Everyone in the room sees everyone's live values**, so nothing secret goes there. Only `tick` reads them.
- `start({ row })`: the first state, plain JSON. Write its type, as above. Left out, it is `{}`.
- `tick(state, { players, seconds, now })`, with `ticksPerSecond` from 1 to 20: changes the state. It must be quick, and it has no `db`: when something it finds should last, let an action keep it. Never trust a screen to say what the score is: work it out here.
- `actions`: each has `input` and `allow`, as a server function's, and `run(state, { input, row, player, user, db, now, fail })`. It changes the state in place. `db`, `user`, `now` and `fail` are a server function's. `fail`, or an error, undoes the state and the rows together. What it returns goes to that person alone.
- `player.key`: who somebody is in this room, for the state. The screen gets names for keys from `players`. It is not their id. To know the row's owner in an action, compare `row.owner_id` with `user.id`. To name a person in a table later, keep their `user.id` in the state.
- `view(state, { me })`: what one person gets, `me` being their key, or null for somebody who only watches. **Without it, everybody in the room gets the whole state, even what no screen shows.** Give it whenever the state holds something somebody may not know: a hand of cards, for example. It is also how to keep what is sent under 16 KB a person, the most there is.
- An action with the same rights as a function needs the same care: close the direct way with `viaFunctions`, which covers actions too.

`on`, `ticksPerSecond`, `live`, `act`, `input` and `allow` are written out in plain values. A `.room.ts` file exports only rooms. Server functions stay in `.server.ts` files. A room cannot reach the internet, use npm packages, or do anything while nobody is in it.

**Limits:** 50 people taking part and 200 connected in one room, 50 actions a second in one room, 2 milliseconds for a tick on average. A project has at most 20 rooms, each with at most 30 actions.

**Changing a room later.** People may be in it when a change goes live, with a state the old code wrote. When the shape of the state changes, raise `version` (a whole number, 1 when left out) and give `upgrade(old)`, which returns today's state from what any earlier version saved.

**Test it** with two people, and move the clock yourself: in tests it stands still.

```js
test('points are kept once the match is over', async () => {
  const ana = as('ana');
  const row = await ana.table('matches').create({ name: 'One' });
  const a = await ana.room('match', row.id);
  const b = await as('ben').room('match', row.id);
  a.live({ thrust: true });
  await b.until((r) => r.players.find((p) => p.key === a.me)?.live.thrust); // it has arrived
  await assert.rejects(a.act.keepPoints(), (e) => e.code === 'not_over');
  await a.advance(121); // seconds
  await a.act.keepPoints();
  await a.restart();    // a room that stops without warning: what was answered is still there
  await assert.rejects(a.act.keepPoints(), (e) => e.code === 'nothing');
});
```

`room()` answers `{ state, players, me, connected, error, live, act, until, advance, cut, restart, leave }`. `cut()` loses the connection and waits until it is back.

## Changing the starter safely

Keep existing tables and columns as they are: dropping, renaming or altering one is refused, and can leave the running preview serving the previous schema even when fresh tests pass. Restore the previous declarations, add new ones alongside them and check the running screen again. A table's rules may change. Replace example tests with behavior checks for your own tables. Keep interactive sample data in local React state, separate from shared rows.

## People and their names

`homeroom.people()` answers `{ people: [{ id, username }], more }`, the project's members. A visitor gets an empty list. `{ ids }` gives the names of the ids rows hold, such as `owner_id` or a `user` column. `{ search }` keeps names that start with the text, for a picker. `more` is true when `limit` (100, at most 200) left some out. Store a person's id, never their name: names change. In tests, `as('ana')` is a member and so is in the list.

## Preview and diagnostics

Workshop prepares the pinned dependencies before the first prompt. In a local checkout use the Node version in `.node-version`, the npm version in `package.json`, and `npm ci`. Workshop manages the preview during build turns. Check `.homeroom/preview.log` before starting another process. Locally run `social-vibecoding app dev`. Run `social-vibecoding app test` in either environment. The preview runs React Fast Refresh and type checking alongside the edit loop. Tests compile the frontend, run strict TypeScript and Oxlint with React rules, and execute behavior tests against a fresh database. Use the filename and line in a diagnostic to find the source. Oxfmt reads the project’s `.oxfmtrc.json`.
