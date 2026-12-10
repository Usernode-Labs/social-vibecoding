# This app

A Homeroom app on the new framework: **no server of its own**. It is

- `public/` — the frontend (`index.html`, `app.js`), which reads and writes
  through `window.homeroom` (the SDK the platform's bridge provides);
- `dapp.json` — the tables it keeps, who may read and write each, and its
  functions;
- `functions/` — one file per function, for writes a table's rule cannot
  express (here `stats`, which counts notes for everyone, "today" in the
  caller's time zone);
- `tests/` — tests run by `social-vibecoding app test`.

The starter is a small notes board: anyone reads, members post, each note is
changed or deleted by its writer or an admin. Replace it with the app you are
building; keep the shape.

## Working on it

```sh
social-vibecoding app conventions   # how to build on this framework: read it first
social-vibecoding app conventions --list   # its sections, and the platform's that apply too
social-vibecoding app dev           # serve it at http://127.0.0.1:4400, reloading on edits
social-vibecoding app test          # run tests/*.test.js against a fresh database
```

In a Homeroom build workspace, both commands use the bundled production Wasm
function runner, table and data services, and local PostgreSQL. A function
edit rebuilds its module in place. On your own Mac or Linux machine, the
first build needs Cargo, libclang, Docker Buildx and npm. See
`social-vibecoding app conventions` for prebuilt tools and PostgreSQL setup.

In the browser, `?as=ana&role=member` (or
`admin`, `signed_in`, `guest`) makes you someone else, in every tab of that
browser. There is no `package.json` and nothing to install: Homeroom
compiles `public/tailwind.css` from `styles/tailwind-input.css` (leave
`tailwind.config.js` as it is, whatever its comments say about npm).

## The rules that matter most

- Never add `server.js`, Express, `pg` or a database connection: declare
  tables in `dapp.json` and use `homeroom.table(...)` from the page.
- A function only when a table's rule is not enough (a check across rows,
  several writes together, a count over rows the person cannot all read). It
  decides from the database and `ctx.now`, never `Date.now()` or
  `Math.random()`, and imports only its own files and `homeroom/state` (no
  npm package: copy a pure-JavaScript one into `functions/_lib/` with its
  licence).
- Format dates and numbers in the page; compute days and time zones in SQL;
  let the list's `order` sort text.
- Test each rule you rely on in `tests/`, as `tests/notes.test.js` does.
