# Building an app on Homeroom's new framework

This app is made on Homeroom's new framework. It has **no server of its own**:
a project is the frontend's files, the tables it keeps (declared in
`dapp.json`) and, when a table's rules are not enough, a few named functions.
Homeroom serves the files, answers the tables' reads and writes with the rules
you declared, runs the functions, keeps the lists live and retries writes
safely. Everything below is about that contract. What it does not change
(content and data rules, the native UI kit, the theme, the frame) is in the
platform's general conventions, listed in the last section.

<!-- work-order:begin -->
## Essentials

- **No server.** Never add `server.js`, Express, `pg`, a `Dockerfile`, a
  `package.json` start script or a database connection. The build refuses a
  `server.js`, and a function that imports anything but its own files and
  `homeroom/state`: no npm package, none of Node's modules (`crypto`,
  `path`, `fs`, …), none of the old server's (`express`, `pg`, …).
- **The files:** `public/` (the frontend: `index.html`, `app.js`, pictures),
  `dapp.json` (`tables`, `functions`, the declared checks in `tests`),
  `functions/<name>.js` (one per declared function), `tests/*.test.js` (your
  own tests, run by `social-vibecoding app test`), `migrations/<name>.sql`
  (rare: a one-off change to existing rows).
- **A table is enough** when each write is one row created, changed or
  removed by someone the table's rule allows. **Write a function** when a
  write must check other rows first (a last place, a balance, a vote counted
  once), touches several rows together, needs a rule that depends on the
  data, or computes something across rows the person may not all read.
- **A function decides from the database and `ctx.now`,** never from
  `Date.now()`, `new Date()` or `Math.random()`: a repeated call must take
  the same path as the first. Writes that belong together go in one `db.tx`.
- **Pick each table's rule** with `read` and `write` (or a `preset`); the
  database enforces it, for the page and for direct calls alike. Every table
  has `id`, `owner_id`, `created_at` and `updated_at`; `owner_id` is set to
  the person who creates the row and cannot be changed by them.
- **The page talks to Homeroom only through the SDK** in
  `/usernode-bridge/v1/bridge.js`: `homeroom.table(name)`, `homeroom.call(name,
  input)`, `homeroom.me()`. Never `fetch` the API by hand: the SDK carries the
  operation IDs that make retries safe.
- **Three rules for dates, numbers and text:** format in the frontend (the
  browser's `Intl`); compute days and time zones in SQL, from a stored or sent
  `zone`; sort text in SQL (a list's `order`, or a declared column's
  collation), never with `localeCompare` in a function.
- **Changing a table later:** rename with `"was"`, remove with `"drop"`; a
  type only widens. A `drop`, a rule opened wider, or a new file in
  `migrations/` needs a second person's Yes before it merges.
- **The loop:** `social-vibecoding app dev` serves the project on one local
  address with a real PostgreSQL (`?as=ana&role=admin` to be someone else);
  `social-vibecoding app test` runs `tests/*.test.js` against a fresh
  database. Run both before you finish.
<!-- work-order:end -->

## Project files

| Path | What it is |
|---|---|
| `dapp.json` | `tables`, `functions`, `drop` (when removing), `apiVersion` (raised by a breaking change), `tests` (the declared checks the preview runs), `category` |
| `public/index.html` | the page. It loads `/tailwind.css`, `/usernode-bridge/v1/bridge.js` and your scripts. `{{APP_NAME}}` is filled with the project's name at build |
| `public/*.js`, `public/**` | the rest of the frontend, served as written (JavaScript is not bundled; no `import` from npm in the page) |
| `styles/tailwind-input.css`, `tailwind.config.js` | the stylesheet's source; the build compiles `/tailwind.css` and names assets by content hash. Change the input freely; keep `tailwind.config.js` as the starter wrote it (the build refuses another, and nothing is installed: its comments about npm are for older apps). Never commit `public/tailwind.css` |
| `functions/<name>.js` | one function each; helpers in `functions/_lib/`, which are not callable |
| `migrations/<name>.sql` | data migrations, run once each, in name order |
| `tests/*.test.js` | your tests, for `app test` |

`frontend.spa: true` in `dapp.json` serves `index.html` for any path with no
file (a single-page app); otherwise an unknown path is a 404.

## Tables

### Declaring

```json
"tables": {
  "lists": { "preset": "members",
             "onOwnerDeleted": "keep",
             "columns": { "name": { "type": "text", "required": true, "maxLength": 80, "sort": "natural" } } },
  "items": { "read": "members", "write": "members",
             "columns": {
               "list":  { "type": "ref", "to": "lists", "onDelete": "cascade", "required": true },
               "title": { "type": "text", "required": true, "maxLength": 200 },
               "done":  { "type": "bool", "default": false },
               "due":   { "type": "date" } },
             "unique": [["list", "title"]],
             "index":  [["list", "created_at"]] }
}
```

- **Names:** lowercase letters, digits and `_`, starting with a letter. Never
  declare `id`, `owner_id`, `created_at` or `updated_at`: every table has them.
- **Types:** `text`, `int` (a whole number within ±2^53−1), `number`, `bool`,
  `timestamp` (an instant, ISO 8601 in JSON), `date` (`YYYY-MM-DD`), `json`,
  `ref` (another table's `id`; `to` names it), `user` (a person's id), `zone`
  (a time-zone name such as `Europe/Lisbon`; old names are stored under their
  current one). Money is an `int` in minor units (cents).
- **Column rules:** `required` (not null: a missing or null value is
  refused, an empty text `""` is not), `default`, `maxLength` (text; 10,000
  unless set), `min`, `max`, `oneOf`; on text, `"sort": "natural"` sorts numbers
  inside it as numbers (`item 2` before `item 10`). On a ref, `onDelete`:
  `restrict` (the default: a row others point at cannot be deleted, 409
  `in_use`), `cascade`, or `setNull` (on an optional ref).
- **Table rules:** `unique` (lists of columns; a duplicate is refused with 409
  `conflict`), `index` (lists of columns a list filters or sorts by), `private`
  and `onOwnerDeleted` (below). Each rule is a database constraint, so a
  function cannot break it either.
- **Empty text:** no declared rule refuses `""` (there is no `minLength`).
  When an empty title must never be stored, give the table `"write": "none"`
  and write through a function that checks it
  (`if (!title.trim()) fail(400, 'empty', 'Write a title first.', 'title')`);
  otherwise trim and check in the page, which helps the person but does not
  stop a direct call.
- Unknown keys are refused, so a typo fails at once, naming the key.

### Who can do what

`read` is `anyone` (guests too), `members`, `owner`, `admin` or `none`;
`write` is `members`, `owner`, `admin` or `none`. Whoever may change a row
must be able to read it, so `read: owner` takes `write: owner` or `none`, and
`read: admin` takes `admin` or `none`. A `preset` names a common pair:

| Preset | read / write | For |
|---|---|---|
| `public` | anyone / members | a shared board guests may read: any member edits any row |
| `members` | members / members | a shared list inside the community: any member edits any row |
| `owner` | members / owner | posts or notes everyone reads, each changed only by its writer |
| `private` | owner / owner | a person's own rows, seen by nobody else |
| `admin` | members / admin | settings or a menu the admins keep |
| `functions_only` | none / none | rows only functions read and write |

What each pair means for each person (a **member** is anyone who has joined
the community, admins included):

- **Create:** a member under `write: members` or `owner` (the row is theirs);
  an admin only under `write: admin`.
- **Update:** any member under `members`; the row's owner under `owner`; an
  admin under `admin`. An admin does not edit other people's rows under
  `owner`.
- **Delete:** as update, and under `write: owner` an admin may also delete
  another person's row when members can read the table (moderation).
- **Guests** (not signed in) read only `read: anyone` tables, and never
  write or call a function: 401 `account_required`. The SDK offers them the
  account sheet. **Signed-in people who have not joined** the community
  read only `anyone` tables: a write or a call is 403 `join_required`. The
  SDK throws it and announces `homeroom:join-required` on `window`; no Join
  sheet is drawn inside the app yet, so the page says that joining the
  community lets them write. `homeroom.me()` gives their `role`
  (`signed_in`, `member` or `admin`; null for a guest), so the page can say
  so before they try.

**A list shows only what the person may read.** A count over a `private`
table counts their own rows only, so "3 of 5 places taken" is a function.

### `owner_id` and the system columns

`owner_id` is set to the person who creates the row, and nobody changes it
through the table API. A row a function inserts is the caller's too (the
column's default reads the person, whom every transaction of the call
carries); a function may set `owner_id` itself, to make a row someone
else's (`INSERT … (owner_id, …) VALUES ($1, …)`). `updated_at` moves on
every change.

## Reading and writing from the page

```html
<script src="/usernode-bridge/v1/bridge.js"></script>
<script src="/app.js" defer></script>
```

```js
const items = homeroom.table('items');
const { rows, next } = await items.list({ where: { list: listId, done: false }, order: 'title', limit: 50 });
const more = await items.list({ where: { list: listId, done: false }, order: 'title', cursor: next });
const one = await items.get(id);                       // null when it is gone or not yours to read
const { count, more: atLeast } = await items.count({ where: { done: false } });   // capped at 10,000
const row = await items.create({ list: listId, title });   // the stored row, id and owner_id included
await items.create([{ list: listId, title: 'a' }, { list: listId, title: 'b' }]);   // up to 100, all or none
await items.update(id, { done: true });                // the changed row
await items.remove(id);
const me = await homeroom.me();                        // { id, username, role } or null for a guest
```

- **Filters** (`where`), all joined by AND, at most 10: a value is `eq`;
  `null` is "is null"; an array is `in` (up to 100); an object names
  operators: `{ due: { lt: '2026-12-31' }, done: { ne: true } }` with `eq`,
  `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `null` (true or false). `ne` treats
  null as a value, as JavaScript does. `mine: true` is "rows I own". OR, text
  search, joins and anything computed are a function's job.
- **Order:** `'-created_at'` (newest first), `'title'`, or two columns
  (`'-due,title'`); `id` always breaks ties. A null sorts as the largest value.
  Text sorts as people expect (accents and case together; `"sort": "natural"`
  for numbers in names). Index the columns a list filters and sorts by.
- **Paging:** `limit` 50 by default, 200 at most; pass the answer's `next` as
  `cursor` for the following page (no offsets). `select: ['id', 'title']`
  narrows the columns.
- **Values:** `int` and `ref` as numbers, `timestamp` as an ISO string in UTC,
  `date` as `YYYY-MM-DD`, `json` as JSON.
- **Errors** are thrown as `homeroom.HomeroomError` with `status`, `code`,
  `message` and `field` (the column at fault): 400 `bad_request` (a value
  breaks a rule; `field` says which), 401 `account_required`, 403
  `join_required` or `forbidden`, 404 `not_found`, 409 `conflict` (a `unique`
  rule) or `in_use` (a row others point at), 413 `too_large`. Show the person
  what to do; never a raw message.

### Live lists

```js
const stop = items.live({ where: { list: listId }, order: 'title' },
  (rows) => draw(rows),
  (err) => showError(err));
```

`live` draws the list at once and again after every change anyone commits
(one stream per page; several changes within 100 ms make one read). It reads
with the person's own rights, so nobody sees a row they may not read. It
keeps one page (its `limit`, 50 by default, 200 at most): the callback's
second argument is that page, whose `next` is set when there are more rows.
Call `stop()` when the list leaves the screen. Draw what the list answers,
not what you expect after your own write: the live read brings it back.

### Retries and operation IDs

The SDK gives every write an operation ID and sends it again when the network
fails or Homeroom is briefly busy (up to three times over about 30 s). A
write that arrives twice is done once and answered the same both times, so
a double tap or a lost answer never makes two rows. This holds only through
the SDK.

## Functions

### When to write one

When one row's rule is not the whole story: "claim the last place", "clear
every finished item", "count today's entries for everyone", "move points from
one person to another", "only the list's maker may rename it". Not for a
plain create, update or delete a table rule already allows.

### The file and its declaration

```js
// functions/claimSpot.js
export default async function claimSpot({ shiftId }, { db, user, fail }) {
  return db.tx(async (tx) => {
    const { rows: [s] } = await tx.query(
      'SELECT capacity, (SELECT count(*) FROM claims WHERE shift_id = $1)::int AS taken FROM shifts WHERE id = $1 FOR UPDATE',
      [shiftId]);
    if (!s) fail(404, 'no_shift', 'This shift is gone.');
    if (s.taken >= s.capacity) fail(409, 'full', 'The last place was just taken.');
    const { rows: [c] } = await tx.query(
      'INSERT INTO claims (shift_id, owner_id) VALUES ($1, $2) RETURNING id', [shiftId, user.id]);
    return { claim: c.id };
  });
}
```

```json
"functions": {
  "claimSpot": { "input": { "shiftId": "int" } },
  "resetAll":  { "call": "admin", "input": { "confirm": "bool", "note?": "text" } }
}
```

- The file's name is the function's (`[a-z][A-Za-z0-9]*`); it exports one
  async function `(input, ctx)` as its default (`module.exports = …` works
  too).
- **`input`** is declared with the column types and rules:
  `"title": { "type": "text", "maxLength": 80 }`, or `"count": "int"` for
  short. A parameter is required unless the short form's name ends in `?`
  (`"note?": "text"`) or the object form says `"required": false`. Homeroom
  checks the input before your code runs (400
  `bad_request` naming the parameter; an undeclared parameter is refused), so
  do not check types yourself. An optional parameter that was not sent is
  absent from `input`.
- **`call`** is `members` (the default) or `admin`. Guests (401
  `account_required`) and people who have not joined (403 `join_required`)
  never call a function; a member calling an `admin` function gets 403
  `forbidden`.
- From the page: `const { claim } = await homeroom.call('claimSpot', { shiftId })`.
  The page gets the value the function returned, as JSON (`undefined` is
  `null`). `fail(status, code, message, field)` answers that
  status with `{ error: { code, message, field } }`, which the page receives
  as a `HomeroomError` with that `code` (and `field`, the input at fault,
  when you name one); anything else thrown is a 500 `function_failed` (its
  message names your error, for you, not for people).

### What `ctx` holds

| | |
|---|---|
| `user` | `{ id, username }` of the caller, also the `owner_id` of the rows the call inserts |
| `role` | `member` or `admin` |
| `db.query(sql, params)` | one statement on its own (it commits by itself), answering `{ rows, rowCount }` |
| `db.tx(async (tx) => …)` | one transaction: committed when the callback returns, rolled back when it throws; `tx.query` inside |
| `fail(status, code, message, field?)` | a refusal the page can read; `code` is a short word such as `full`, `field` the input it is about |
| `now` | the call's time, one `Date` for the whole call and the same on a repeat: use it, never `Date.now()` |
| `ai` | the platform's AI, in production only, where the app has it: absent in previews and locally, so check `if (ctx.ai)` |

- **SQL:** one statement per call, with `$1, $2` parameters (never build SQL
  from input). `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `WITH`. A
  function reads and writes every row of every table, whatever the table
  rules say: it is the function's own logic that decides who may do what, so
  check `user` and `role` before you act on someone else's rows.
- **No automatic transaction.** Statements outside `db.tx` commit one by
  one, so two writes that must happen together go in one `db.tx`; check and
  write in the same transaction (`SELECT … FOR UPDATE`, or one `UPDATE … WHERE`
  that checks as it writes). A transaction must end within 10 s of its start,
  or it is rolled back. `db.tx` does not nest. Two or more writes outside
  `db.tx` in one file draw a warning from the build (not a refusal): read it.
- **No outside calls** but `ctx.ai`, and never inside `db.tx`. The global
  `fetch` throws. No files, no timers that outlive the call.
- **Imports:** your own files (`functions/_lib/…`, JSON too) and
  `homeroom/state` (a cache kept between calls; lost on any restart, never
  what decides that something happens once: the database decides that).
  Nothing else: no npm package is installed, and Node's modules (`crypto`,
  `path`, `util`, `node:…`) and the old server's are refused at build. A
  pure-JavaScript package you need is copied into the project as its own
  files (`functions/_lib/<package>/`, its licence file beside it) and
  imported by its path. An id or a random pick comes from SQL (the row's `id`,
  `gen_random_uuid()`, `ORDER BY random() LIMIT 1`), a hash too
  (`encode(sha256(convert_to($1, 'UTF8')), 'hex')`).
- **Limits:** 2 s of CPU and 1 MiB of input a call; a call may wait up to
  280 s (for the AI). Values from the database: `int` columns and `count(*)`
  come back as strings unless cast (`count(*)::int`), `date` as `YYYY-MM-DD`,
  `timestamp` as a `Date`.

### When a call is repeated

The page's retries carry the call's operation ID, so a call is applied once:

- A repeat while the first call still runs waits for it and gets its answer.
- A repeat after it answered gets the same answer without running again, once
  the call has written anything (a call that only reads simply runs again).
- A call that died midway (rare: a restart) runs again from the start with
  the same `ctx.now`. Each statement it had already run gets its first
  result back instead of running again; its AI call is made again.

That last case compares each statement's **text** with the first attempt's,
not its values. SQL that differs fails with 409 `retry_diverged`; the same
SQL with other values silently gets the first attempt's result. So **decide
from the database and `ctx.now`, never from `Date.now()`, `new Date()`,
`Math.random()` or anything else that changes between attempts**: a random
pick or an id made in SQL is replayed with the statement. Check, then write,
in one `db.tx`. The dev host sends these statements through the same data service.

## Dates, numbers and text

Functions run without `Intl` unless their code names it, and the three rules
below are why they need not:

1. **Format in the frontend.** Send and store values (an ISO time, an integer,
   cents) and format them in the page with the browser's
   `Intl.DateTimeFormat`, `Intl.NumberFormat` or `toLocaleString`, which know
   the person's language and time zone.
2. **Days and time zones in SQL.** Which day a row belongs to, a streak or a
   daily limit is computed by the database from a zone, never from a date the
   browser sends. The page sends its zone
   (`Intl.DateTimeFormat().resolvedOptions().timeZone`) as a `zone` input or
   column, and the SQL reads it through `_homeroom_zones`, which also turns old
   names into current ones:
   ```sql
   SELECT count(*)::int AS today FROM entries,
     (SELECT coalesce((SELECT canonical FROM _homeroom_zones WHERE name = $1), 'UTC') AS name) AS z
   WHERE (created_at AT TIME ZONE z.name)::date = (now() AT TIME ZONE z.name)::date
   ```
3. **Sort text in SQL.** A list's `order` and a text column's `sort` already
   do it. In a function's own SQL, a declared text column sorts correctly with
   `ORDER BY title`; an expression needs the collation named:
   `ORDER BY lower(title) COLLATE "und-x-icu"` (`"homeroom_natural"` for
   numbers inside names, where some column declares `"sort": "natural"`).

A function whose files name `Intl`, `toLocaleString`, `toLocaleDateString` or
`toLocaleTimeString` anywhere, a comment included, gets the engine with
`Intl` (more memory for the app);
keep it for text that leaves without the page, such as an email.

## Changing tables later

- **Add** tables, columns and rules freely. A new `required` column on a table
  with rows needs a `default`, or a data migration that fills it.
- **Rename** with `"was"`: `"title": { "type": "text", "was": "name" }` on a
  column, `"was": "old_name"` on a table. Without it a vanished name is a
  removal, which the build refuses.
- **Remove** by deleting the declaration and listing it under
  `"drop": { "tables": ["old"], "columns": { "items": ["note"] } }`. Dropped
  data leaves the API at once and is kept 30 days.
- **Types** only widen (`int` to `number`, a larger `maxLength`). Anything
  else is a new column, a data migration and a `drop`.
- **Data migrations:** `migrations/<name>.sql`, plain `UPDATE`/`INSERT`/
  `DELETE` statements on existing rows, run once each in name order. Each
  statement commits on its own, so the file must be right if resumed after any
  statement; never change a file once merged.
- **A second person's Yes** is needed for a change with a `drop`, with a new
  file in `migrations/`, or that opens a table's `read`/`write` or a
  function's `call` wider (or removes `"private": true`), since data that goes
  or that is shown wider cannot be taken back. Narrowing needs nothing extra.
- **A breaking change raises `apiVersion`.** Removing or renaming a table, a
  column, a function or a parameter, changing a type, a new `required` column
  with no default, or a parameter made required breaks pages already open.
  Such a change must raise `dapp.json`'s `"apiVersion"` (an integer, 1 when
  absent; it never goes down), or the build refuses it; once it is live, open
  pages reload on their next request. Adding, and a rule made stricter, are
  not breaking.

## Previews and private tables

A proposal's preview runs its change on a copy of the app's database. Tables
read only by their owner, an admin or the functions (`read: owner`, `admin`,
`none`) are private: the copy has them empty, since the preview runs
functions nobody has voted on yet. Mark any other table that holds something
personal with `"private": true`; a table with a `ref` to a private table must
be private too. Seed what a preview needs through the page or a function,
never from a migration that copies private rows.

## A person's data

Homeroom exports and erases a person's rows itself: every row they own
(`owner_id`) and every `user` column naming them. Key a person's data by
`owner_id` or a `user` column, never by a name inside `json`. On erasure their
rows are deleted, unless the table says `"onOwnerDeleted": "keep"` (their rows
stay, with no owner). A table that another table's `cascade` ref points at
must say which (`keep` is usual for a shared list others add to).

## Working locally: `app dev` and `app test`

```sh
social-vibecoding app new my-app      # a project from the starter
cd my-app
social-vibecoding app dev             # http://127.0.0.1:4400, reloads on every edit
social-vibecoding app test            # tests/*.test.js against a fresh database
social-vibecoding app conventions     # this document
```

- In the Homeroom build workspace both commands are installed. They use the
  worker's PostgreSQL, Wasm function runner, and Rust table and data services.
  Run `social-vibecoding app dev --port "$INLOOP_PORT"` to browse a change.
  Function edits build a new Wasm module. While it builds, open pages can
  still call the last good module. A refused edit prints the compiler error.
  Commits from a function notify the same live subscriptions as table writes.
- In a macOS or Linux source checkout, install Cargo and libclang (the worker
  builds with Rust 1.97.1). The first run uses Docker Buildx and npm to prepare
  the matching Wasm engines and bundler. Subsequent runs reuse the build.
  Use a local PostgreSQL 17 or 18 superuser `DATABASE_URL`, or let the CLI
  start it in Docker. To use prebuilt tools, set `HOMEROOM_WASM_BIN_DIR` to
  the directory with `wasm-runner`, `wasm-tables` and `wasm-data`,
  `HOMEROOM_WASM_ASSET_DIR` to the matching engines and analyzer, and
  `WASM_ESBUILD` to the matching native esbuild binary.
- **Be someone else:** open `http://127.0.0.1:4400/?as=ana&role=member`, then
  `?as=ben`, `?as=boss&role=admin`, `?role=signed_in`, `?role=guest`. The
  choice is a cookie, so it stays until you change it and is the same in
  every tab of that browser: for two people side by side, use a private
  window for the second, or `curl`. `--as` and `--role` set the default.
- **By hand with `curl`:** the API the SDK calls is `/_homeroom/v1/t/<table>`
  (`GET` lists, e.g. `?where=done.eq.false&order=-created_at&limit=20`;
  `POST` a JSON row creates), `/_homeroom/v1/t/<table>/<id>` (`GET`,
  `PATCH`, `DELETE`), `/_homeroom/v1/f/<name>` (`POST` the JSON input) and
  `/_homeroom/v1/me`; the headers `x-homeroom-dev-as: ana` and
  `x-homeroom-dev-role: admin` pick the person. The page itself always goes
  through the SDK.
- **Tests** are Node's test runner with the page's own SDK:

  ```js
  import { test, beforeEach } from 'node:test';
  import assert from 'node:assert/strict';
  import { as, guest, reset } from 'homeroom/test';

  beforeEach(reset);   // every table empty again

  test('a member adds an item and the others see it', async () => {
    const ana = as('ana');                 // a member; as('boss', 'admin') for an admin
    await ana.table('items').create({ title: 'Milk' });
    const { rows } = await as('ben').table('items').list();
    assert.equal(rows[0].title, 'Milk');
    await assert.rejects(guest().table('items').create({ title: 'x' }), { status: 401 });
  });
  ```

  Test each rule you rely on (who may write, who may not), each function's
  answers and refusals, and the days in another zone. `as(name)` is the same
  person in every test; `guest()` is someone not signed in; `reset()` keeps
  the schema. A `live` list opened in a test ends with the file's tests, so
  a test that forgets `stop()` does not hang the run.
- Changing `dapp.json` while `app dev` runs applies it as a new release, and
  a change the build would refuse (a vanished table without `drop`, a type
  narrowed) is refused there first, with the same words.
- The declared checks in `dapp.json`'s `tests` run on the proposal's preview,
  not locally. Keep at least one, rewritten for what your page shows when
  you replace the starter's screen, and add one for each new screen.
- Warnings the build would give (writes outside `db.tx`, a change that
  breaks open pages) are printed by `app dev` and `app test` as they happen.

## What the build refuses, and why

| Refused | Why |
|---|---|
| a `server.js`, or a function importing anything but its own files and `homeroom/state` (an npm package, Node's modules, `express`, `pg`, …) | the app has no server; a function has `ctx.db` and no files or outside calls, and nothing is installed |
| a change that breaks what open pages may still call, with `apiVersion` not raised | an open page would call a table, column or function that is gone |
| a `functions/<name>.js` with no declaration, or a declared function with no file | every callable function says who may call it and what it takes |
| an unknown key, type or rule in `tables` or `functions` | a typo would otherwise silently change a rule |
| a `read`/`write` pair where a writer cannot read | whoever may change a row must see it |
| a table or column gone without `drop`, a narrowed type, a changed applied migration | data would be lost without anyone saying so |
| a `ref` with `restrict` from a table not every member reads | its refusal would tell someone about rows they cannot see |
| a table a `cascade` ref points at without `onOwnerDeleted` | erasing one person would delete others' rows unannounced |
| a table with a `ref` to a private table that is not private | the preview's copy would point at rows it does not have |
| a `unique` rule on a `read: owner` table without `owner_id` | a duplicate's refusal would reveal another person's value |
| files under `/usernode-bridge/`, `/usernode-native/`, `/usernode-tailwind/` | those paths are the platform's, shared by every app |

## Platform-wide rules that still apply

These sections of the platform's general conventions apply to this app as to
every other (read them with `get_platform_conventions`, or at
`{{PLATFORM_ORIGIN}}/claude.md`): the native UI kit
(`native-feel-ui-kit-centrally-hosted-usernode-native`), the theme and the
frame (`the-platforms-light-dark-theme-inside-the-app-frame`,
`safe-area-insets-inside-the-app-frame`, `browser-capabilities-in-the-app-frame`,
`user-language-preference`), the bridge (`bridge-centrally-hosted-not-vendored`),
the declared checks (`proposal-tests-ci-for-proposals`), and what no app may
show or collect (`content-rules-what-no-app-may-show`,
`data-rules-what-no-app-may-collect-or-load`,
`writing-user-facing-copy-no-em-dashes`). Sections about `server.js`,
Express, `DATABASE_URL`, `USERNODE_ENV`, start-up, graceful shutdown and
secrets are for apps made before this framework and do not apply here.
