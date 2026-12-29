# The table service

A new-framework app's tables over HTTP, with no app code, and the app's
live-update streams (app framework v2 step 2: build contract section 6;
backend design B1, B2, B4, B7). A third binary beside the runner and the
data service, hyper 1 like the runner.

It holds no database secret and no login. Each statement it builds goes to
the data service as a `tables` frame and runs there as the database's
`<db>_tbl`, under the row policies, with the person and the role the pass
names (B3). What a mistake here could do is send a wrong statement for a
database whose pass it holds; the policies still apply.

## Requests

From the gate only, each with the pass the platform's decision signed for
it in `x-usernode-pass` (checked with `wasm_common::pass`, cached until it
expires). A write also carries the gate's `x-usernode-op`
(`[A-Za-z0-9_.:-]{1,128}`): the data service stores the answer under
`sha256(user ":" op)`, so a repeat gets the first answer and never a
second row.

| Request | Pass | Answer |
|---|---|---|
| `GET /_homeroom/v1/t/<table>?where=…&order=…&limit=…&cursor=…&select=…&mine=1` | `tables` | `{rows, next}` |
| `GET /_homeroom/v1/t/<table>/count?where=…&mine=1` | `tables` | `{count, more}`: counted up to 10,000 (`LIMIT 10001`), `more` past it |
| `GET /_homeroom/v1/t/<table>/<id>?select=…` | `tables` | the row, or 404 |
| `POST /_homeroom/v1/t/<table>` | `tables` | 201: an object gets the row; an array of 1 to 100 gets `{rows}` |
| `PATCH /_homeroom/v1/t/<table>/<id>` | `tables` | the row |
| `DELETE /_homeroom/v1/t/<table>/<id>` | `tables` | `{id}` |
| `GET /_homeroom/v1/me` | `tables` | `{id, username, role}`, or `null` for a guest; from the pass only |
| `GET /_homeroom/v1/live` | `watch` | `text/event-stream` (below) |
| `GET /health` | none | `{ok, streams, requests, failures, retries, decl_fetches}` |

**Checked before any SQL** against the release's declarations: an unknown
table is 404 (and so is a platform table, `_ops`, `_homeroom_*`), an unknown
key, column or value 400 naming it, never ignored. A body is at most
256 KiB (413). `owner_id`, `id`, `created_at` and `updated_at` are never
written by a body; `owner_id` is the asker's, by its column default.
A create names every required column that has no default.

- Filters: `where=col.op.value`, repeated, at most 10, joined by AND. `op`
  is `eq`, `ne` (IS DISTINCT FROM), `lt`, `lte`, `gt`, `gte`, `in` (a JSON
  array, at most 100: `list.in.[1,2]`) or `null` (`true` or `false`). The
  value is the rest of the parameter, read by the column's type. A `zone`
  is compared through `_homeroom_zones`' canonical name. `json` columns are
  neither filtered nor sorted on.
- Order: `order=-due,title`, at most two columns, then `id`, which goes
  the way of the last column unless named itself (last). Nulls sort as the
  largest value (Postgres's default order, so no `NULLS` clause).
- `limit` 1 to 200 (50). `select=a,b` names the columns answered (`id` is
  always answered). `mine=1` keeps the asker's own rows.
- The cursor (`next`, sent back as `cursor`): opaque base64url of the table,
  the order, the last row's sort values and its id; refused for another
  table or order. A timestamp keeps its microseconds (selected again as
  text). A cursor over 2 KiB instead carries the last row's id. The service
  reads its sort values under the reader's row policies. If the row is gone
  or no longer visible, it returns 409 with `cursor_stale` so the caller
  can restart the list. For an inline cursor the page is one statement; with a nullable sort column it
  is two ranges in the list's own order (ascending after a value: values,
  then nulls; descending after a null: nulls, then values) under an outer
  `ORDER BY` and `LIMIT`, each range starting from the index.

**The preset's rule first** (B3): a write to a `none` table, or by anyone
but an admin to an `admin` table, is 403; a guest's write elsewhere is 401
`account_required`, a signed-in non-member's 403 `join_required`. Reads of
a `none` table are 403; other reads are the policies' to filter (an empty
list, a 404). A change or delete that touched no row is followed by a
read-only `EXISTS` under the same pass: 403 when the person can read the
row, 404 when not.

**People outside the project** (`src/visitors.rs`), a guest or a signed-in
non-member, read the rows of a table every member reads and that is not
`"private": true` (`src/framework2/sharing.js`, `openToVisitors`), and get a
stand-in for every person in them: `owner_id` and each `user` column. The
database opens the table only to a read this service marks (`visitor`), so a
version that did not hide people would read nothing for them. A stand-in is a number that is always the
same for one person in one app and leads back to nobody without the key,
which is made from `WASM_RUNNER_TOKEN`: a new token gives new stand-ins. They
may filter by one (`eq`, `ne`, `in`), which is turned back here; sorting on or
comparing by a person is 400. A real id finds nobody's rows.

**Values.** `int` and `id` as numbers, `timestamp` as ISO 8601 UTC with
milliseconds, `date` as `YYYY-MM-DD`, `json` as JSON. In a body: `int`
within ±2^53−1, `timestamp` ISO 8601 with its offset, `text` within its
`maxLength` and without NUL, `min`, `max` and `oneOf` as declared.

**Errors** are `{"error": {code, message, field?}}`, worded here from the
SQLSTATE alone; Postgres's message and detail never reach the browser.
23505 → 409 `conflict` with `columns` (the unique rule's, by its index name
`hr_ix_…`, else the detail's column list); on a delete any 23xxx → 409
`in_use`, nothing named; on a write 23503 or a policy refusal of a write
with a reference → 400 "no such row to refer to" (a hidden row and a
missing one read the same); an unknown `zone` → 400 naming it; 23502,
23514 and 22xxx → 400; 42703 and 42P01 (mid-release) and transient
classes → 503 with `retry-after: 1`; 57014 → 504; a refused pass → 502.

## Declarations

The pass's `decl` names them by SHA-256. Fetched once per hash from
`GET ${PLATFORM_INTERNAL_URL}/internal/declarations/<hash>` with the
runners' bearer token (the module fetch's guard), checked against the hash
(the body is the canonical JSON itself), parsed, and kept (the 512 most
recently used). The normalized shape is the platform's
(`src/framework2/declarations.js`); this service reads `v`, each table's
`read`, `write`, `columns` (`type`, `required`, `default`, `maxLength`,
`min`, `max`, `oneOf`, `to`) and `unique`, and ignores the rest.

## Live updates

`GET /_homeroom/v1/live`: headers and `retry: 3000` at once, a comment
every 15 s, `event: change` (`data: {}`) when the database committed a
change to an app table, at most once every 100 ms per database (the first
at once, the rest of a burst as one), closed after 30 minutes or when the
pass expires. It tells that something changed, not what. At most 10,000
streams on a replica and 2,000 for one app; past either, 503 with
`retry-after`.

The service keeps one connection to each data-service replica's watch
port (`DSVC_URLS` looked up every 5 s, `DSVC_WATCH_PORT`), subscribed to
every database it holds a stream for with the newest pass it holds. When a
connection drops or a replica appears it subscribes again and sends every
stream a change, since a signal may have been missed.

## Env

`PORT` (3000), `WASM_PASS_PUBKEY` (the side's pass key, as the runners'),
`DSVC_URLS` (the data service's replicas: the ranking in
`wasm_common::rank` picks one per database, as the runners do),
`DSVC_WATCH_PORT` (3001), `PLATFORM_INTERNAL_URL`, `WASM_RUNNER_TOKEN`,
`LIVE_MAX` (10000), `LIVE_PER_APP` (2000), `WORKERS`.

Image: `docker build -f runtime/wasm/Dockerfile.tables runtime/wasm`.

## Tests

- `cargo test -p wasm-tables`: validation, golden SQL for each filter,
  order and cursor case (both null orders, mixed directions), value
  shaping, error mapping, the declarations' fixture
  (`tests/fixtures/declarations/normalized-grocery.json`), the live streams
  and a stand-in watch port.
- `tables/test/it.sh` (Docker): Postgres 17 and 18 with
  `max_locks_per_transaction=1024`, a database made by hand as contract
  section 4 says (roles, policies, revokes, `_ops`, `_homeroom_zones`), the
  data service built from this workspace, and `tests/postgres.rs` through
  the table service: every allowed preset pair × guest, signed-in, member,
  owner, someone who left and admin × list, get, count, create, update
  and delete (468 calls); conflicts, references, `in_use`, zones, a repeated write; lists
  with nulls paged both ways (no row skipped or repeated, never more than
  the limit); a deep page's plan over 200,000 rows, custom and generic,
  which starts from the index; a count past 10,000; `/me`; live signals.
  `DSVC_BIN=<path>` uses a data service built elsewhere.
