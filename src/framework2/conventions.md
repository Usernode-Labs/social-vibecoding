# Building a tables-only Homeroom project

<!-- work-order:begin -->
Keep frontend files in public/ and declare tables in dapp.json with the members, owner or private preset. Use homeroom.table(name) for data and live lists. Serve the project with social-vibecoding app dev and run social-vibecoding app test in the worker. Existing tables and columns retain their definitions across releases. Add a new table or an optional column, or supply a default for a new required column. Build app-specific actions using the declared table operations. Do not add a custom server, functions or migrations.
<!-- work-order:end -->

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
- When a private table refers to a shared one, use an optional `ref` with `"onDelete": "setNull"`. The default deletes people's private rows along with the shared row. It is refused unless the shared table declares `onOwnerDeleted`.
- A table that refers to a private table must say `"private": true`.
- An existing table's rules can change too, its preset included, when the request asks for that. The rows already in it stay and follow the new rules. So opening a `private` table shows what people wrote as private. If only new rows should be open, or only part of the data private, add a new table instead.
- When you add an `owner` or `private` table, or change a table's rules, correct any text on a screen that says otherwise, such as a notice that members share everything. The build refuses Homeroom's original notice in that case.
- Test it with two people: `as('ana')` adds a row, and `as('ben')` must fail to read or change it.

Include the platform bridge from /usernode-bridge/v1/bridge.js. It supplies window.homeroom. Use textContent for member-entered text.

## Reading and writing rows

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
  null as a value, as JavaScript does. `mine: true` is "rows I own". Use successive table reads for related rows.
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


## Preview and release

A preview starts with its own database. Add sample rows there to review changes with other members. Publishing switches the live frontend and applies additive declarations to the existing live database. Live items stay with their project.

## Checking a change

Run social-vibecoding app test. Tests in tests/*.test.js can import as, guest and reset from homeroom/test. Use two different members to check a shared edit and a non-member to check access. Run social-vibecoding app dev for hot reload using the same Rust table and data services.
