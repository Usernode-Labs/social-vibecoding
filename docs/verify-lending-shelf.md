# Verify a Lending Shelf first draft locally

Use this replay to check whether a specific React tables first version can
complete the loan workflow. The input is a trusted JSON run report already
obtained through normal report access. The script reads its measured first
version journey and a local Git repository containing the draft commit.
It makes no calls to Homeroom production.

## Prepare the local environment

Run only reviewed projects in a disposable development environment without
production credentials. The dev host builds project code on your machine.
Use the normal `app test` prerequisites (Node with TypeScript support, the
Rust runtime toolchain and local PostgreSQL). The dev host defaults to its
Docker database. To use an existing disposable server, set
`INLOOP_DATABASE_URL` to a PostgreSQL maintenance URL on 127.0.0.1 without
query parameters. Each replay creates and drops a random test database.

Install the draft's locked frontend dependencies with `npm ci` in its own
checkout. Alternatively, use the existing `HOMEROOM_REACT_TOOLCHAIN`
directory containing the same package-lock.json and installed node_modules.
The standalone browser test uses Playwright Core and its matching Chromium.
One way to install those outside the repository is

```sh
browser_tools=$(mktemp -d)
npm install --prefix "$browser_tools" playwright-core@1.56.1
"$browser_tools/node_modules/.bin/playwright-core" install chromium
export NODE_PATH="$browser_tools/node_modules"
```

## Run

From the platform repository, supply the report path, draft repository,
build session ID, full commit SHA and a new output path.

```sh
node scripts/verify-lending-shelf.js "$report" "$draft" "$session" "$sha" "$output"
```

The script reads regular files from the commit, ignoring local edits.
It refuses a missing or truncated journey, an unmatched attempt, ambiguous
release or mismatched dependency lock. A fresh browser acts as a member,
adds a synthetic loan, checks the outstanding list, reloads, and checks
again with fresh browser storage. It marks that loan returned and checks
both lists immediately and in another fresh browser context. Browser
requests are restricted to the local dev host. No project test or generated
telemetry code is needed.

Exit 0 means the workflow passed. Exit 1 means the JSON companion report
identifies the first failed step. Review that step against the UI before
diagnosing an app defect. The adapter in
`src/framework2-creation/lending-verification.js` expects labeled fields,
named lists or regions, and a return control in the matching row. Different
layouts may need a different adapter. Exit 2 means setup or report writing
failed. Keep build logs separate from the JSON file.

Match `independentVerification` to the input by app, run, session, revision
and release when known. The observer is always `scripted_member`. A pass
associates the verified revision with its observed preview readiness time,
which may be later than first availability. Missing readiness stays null.
`verifiedAt` is the later local replay time. The replay does not establish
when a human completed the flow, test other members, or change the source
report, creator analytics or publication decisions.

## Reproduce the browser regression tests

Set `HOMEROOM_REACT_TOOLCHAIN` to an installed copy of the React starter
with its matching lockfile. Use the same browser and database setup as above.

```sh
node --test tests/fixtures/lending-shelf/replay.js
```

This creates three temporary Git revisions and tests the command end to end.
The working draft passes. The lost write fails after reload, and a return
that leaves the loan in both lists fails the outstanding-list check.
