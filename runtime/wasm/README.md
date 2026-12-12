# Wasm backends for previews (pilot)

A project an admin switches to Wasm gets, for each proposal preview, a second
preview from the same commit: its backend compiled to WebAssembly (QuickJS
bytecode in Javy's module format) and run on shared **runners** in Kata microVMs, each app
database's requests in a locked-down process of its own, reaching its
database only through the **data service**. The Node preview is unchanged.
Evidence and thresholds: the v2 framework document's step 3 ("Previews on
Wasm"); this directory is the runtime, `src/services/wasm-*.js` the platform
side. An admin can also serve an app's production from the same runners, one
app at a time, beside its sleeping container: see "Production".

```
common/   the pass, the twin database's name and password, frames, log lines,
          the replica ranking (Rust)
runner/   the runner (Rust, Wasmtime 51)
dsvc/     the data service (Rust, tokio-postgres, pg_query)
tables/   the table service: new-framework apps' tables and live streams (Rust)
guest/    the guest runtime and the adapters bundled into every module (JavaScript)
test/     e2e.sh (Docker end to end) and its helpers
Dockerfile.runner, Dockerfile.data
```

## Parts and who trusts whom

```
browser ──> edge ──> app gate ──────────────> runner (Kata VM, many apps)
                       │  asks the platform:       │  checks the pass, answers host calls
                       │  identity + pass          ├─> app process (one per twin): runs its module
                       │                           │  queries ──> data service ──> preview Postgres
                       │                           │                (one login per twin)
platform ──(build: source tar)──────────────────> runner /_wasm/build (bundle + compile in the VM)
platform <──(module by hash)──────────────────── runner (module cache miss)
```

- The **platform** holds the pass signing key and the database secret. It
  never runs an app's code: it sends the source tree to a runner to bundle
  and compile, stores the returned module, and signs passes.
- The **app gate** (`scripts/app-gate.js`) holds no key. For a Wasm twin the
  platform's access answer names the runner Service, the identity, the pass
  and `X-Usernode-Runtime: wasm`; the gate adds an operation ID to every
  request that is not GET/HEAD/OPTIONS and resends it once, with the same
  ID and `x-usernode-resend: 1`, when the runner fails before sending a
  response byte. It sends every request of one app database to the same
  runner, the one that ranks highest for the database the pass names
  (rendezvous hashing, `src/services/wasm-runner-choice.js`), whatever host
  the request came in on, so a runner that comes or goes moves only its own
  share of databases. When a database's requests move, the gate ends its
  live-update streams on the runner it left, and their pages reconnect
  where its writes now go. A stream
  (`Accept: text/event-stream`) has a connection of its own, outside the
  pool every other request shares. The resend never goes back to the
  runner that failed: the gate reads the runners' addresses again (it keeps
  them 5 s otherwise, and reads them at most once a second after a
  failure) and, with no other runner listed, sends it to the Service
  address, which reaches only ready runners. A replaced runner keeps
  serving for 10 s (its preStop, `src/services/kubernetes.js`), longer than
  the gate keeps that list: it has no SIGTERM handler, and Kata stops such
  a process at once.
- A **runner** trusts nothing it is sent: it checks the pass's signature,
  loads only modules it compiled itself from Wasm whose SHA-256 the pass
  names, and never sees a database password. It never runs an app's code
  either: each app database's requests run in **an app process** of their
  own, which holds no pass, key or address and is locked down (see "App
  processes"). A way out of Wasm reaches that one app's requests.
- The **data service** checks the pass, derives the twin database's password
  from the database name and its secret, and keeps a pool per database.

## The pass (version 1)

`base64url(JSON) "." base64url(Ed25519 signature over the first part)`,
signed by the platform with `WASM_PASS_KEY` (PKCS#8), checked with
`WASM_PASS_PUBKEY` (raw 32 bytes, base64) by runners and the data service.

```json
{ "v": 1, "app": 123, "ses": 456, "mod": "<sha256 hex of the module>",
  "db": "app_slug_staging_s456_ab12cd_w", "user": 789, "scope": "req", "exp": 1795800000,
  "env": { "USERNODE_APP_NAME": "Plant Pal", "USERNODE_APP_SLUG": "plant-pal" } }
```

- `scope`: `req` for a request, `setup` for the release's setup run; each
  expires in 300 s. A request's pass outlives the request
  (`WASM_REQUEST_TIMEOUT_MS`): the data service checks it at every query. `user` is an integer, or null for a guest. `mod` is
  lowercase hex.
- `env` (optional): extra environment the app sees in `process.env`, as its
  container would: `USERNODE_APP_NAME` and `USERNODE_APP_SLUG` (the page's
  name, the canonical address), `USERNODE_PLATFORM_ORIGIN`,
  `USERNODE_PLATFORM_API_V1_URL` and the like. Keys `[A-Z0-9_]`, at most 64
  characters; values at most 4 KiB. The runner always sets `USERNODE_APP_ID`
  (the pass's `app`), `USERNODE_ENV` (`staging` unless `env` says otherwise),
  `USERNODE_JWT_PUBLIC_KEY`, `PORT` and a placeholder `DATABASE_URL`.
- The data service refuses a pass whose `db` does not match
  `^app_[a-z0-9_]+_staging_s[0-9]+_[0-9a-f]{6}_w$` (twin databases only;
  `src/services/wasm-previews.js` `TWIN_DB_RE`).
- A production pass (see "Production") is the same, signed with
  `WASM_PROD_PASS_KEY` instead, with `ses` 0 and `db` the app's own
  production database. Only production's own runners take one.

### New-framework passes

The same pass, still version 1, carries the new framework's scopes (step 2
build contract, section 2) and three optional fields:

```json
{ "v": 1, "app": 123, "ses": 0, "db": "app_slug_staging_s456_ab12cd_w", "user": 42,
  "username": "jo", "role": "member", "decl": "<sha256 hex of the declarations>",
  "scope": "tables", "exp": 1795800000 }
```

| scope | what it is for | `mod` | `decl` | `role` | lifetime signed |
|---|---|---|---|---|---|
| `req`, `setup` | an old app's twin or switched production app, unchanged | required | | | 300 s |
| `tables` | one table read or write, from the table service | absent | required | required | 60 s |
| `fn` | a function's statements, from the runner | required | required | required | 300 s |
| `watch` | a page's live stream | absent | | required | 1,800 s |
| `erase` | erasing a person's rows, from the platform | absent | | | 300 s |
| `migrate` | a release's data migrations, from the platform | absent | required | | 600 s |

- `role` is `guest`, `signed_in`, `member` or `admin`; when it is present,
  `user` is null exactly when it is `guest`. `username` (at most 128 bytes)
  needs a user. `decl` is lowercase SHA-256 hex.
- `common`'s `verify` refuses a pass that breaks any of these. An old pass
  reads and signs as before: an absent field is not written.
- Who takes which: the runner `req`, `setup`, `fn`; the table service
  `tables` and `watch`; the data service's frame port `req`, `setup`,
  `tables`, `fn`, `erase`, `migrate`, and its watch port `watch` and `fn`.

## Runner (`runner/`, port 3000)

- `GET /health` without a pass: 200 `{ok, engine, runtime, modules, module_bytes,
  failures, apps, spares, requests, locked_down, warm, warm_busy, warm_mb, streams,
  calls_in_flight, watched}`
  (`runtime`: the runtime id, see "What a module is"; `failures`: module
  failures remembered; `apps`: app processes; `requests`: in flight; `warm_mb`: the warm
  instances' memory; `streams`: event streams kept open; `calls_in_flight`:
  function calls with an operation ID running here; `watched`: new-framework
  databases whose signals this runner listens to, see "Functions"), 503 until an app process has started
  and locked itself down (the first spare at boot); with a pass it is the
  app's own `/health`.
- Any other request with `x-usernode-pass`: the app's request. Also read:
  the identity token, `?token=` first and then `x-usernode-token` (the order
  the generated `server.js` reads them; RS256, checked with
  `USERNODE_JWT_PUBLIC_KEY`, issuer `usernode`, audience
  `usernode:app:<pass.app>`; the claims reach the app as its signed-in user),
  `x-usernode-op` (operation ID, `[A-Za-z0-9_.:-]{1,128}`, sent on to the
  data service). No pass, a bad pass, a `setup` pass, or an unknown module:
  502 `{"error": "<short reason>"}`, never the app. The app's own failures:
  500 (it crashed, ran past its time limit, ended without answering, or
  its process stopped: the reason names the exit or signal), 504 past
  `WASM_REQUEST_TIMEOUT_MS`. No room for the app now: 503 with
  `retry-after: 1` (the app has `WASM_APP_MAX_REQUESTS` requests here
  already, or `WASM_APPS_MAX` other apps are busy).
- `POST /_homeroom/v1/f/<name>` with an `fn` pass: a new-framework app's
  function (see "Functions"). The same path with a `req` pass is an old
  app's own route, as before.
- `POST /_wasm/build`, `authorization: Bearer <WASM_RUNNER_TOKEN>` (else 401),
  body a gzip tar of the commit's tree (at most 20 MB, else 413; one wrapping
  top directory is unwrapped; only regular files are unpacked: links,
  hard links, devices are left out, and an entry with `..` or an absolute
  path refuses the build, so nothing is ever written outside the build
  directory). With `x-wasm-stylesheet-length: N` (1 to 2 MiB, else 422),
  the body is N bytes of the built stylesheet, then the tar; without it the
  runner makes the stylesheet itself when it can (see "The stylesheet").
  Either goes to `public/tailwind.css` of the unpacked tree, replacing a link
  or file at `public` or at that path and never following one (a directory
  at `public/tailwind.css` refuses the build). Bundles the server entry (`server.js`, else
  `package.json` `main`) with esbuild, pointing `express`, `pg`,
  `jsonwebtoken`, Node's modules and a few small Express companions at the
  adapters (`guest/aliases.json`), then compiles it to bytecode in a
  one-off app process and wraps that as Javy's dynamic module does (see
  "Making a module"). The project's files go into the module as
  they are written (see "What a module is"). Answers the module (`application/wasm`)
  with `x-module-sha256`, `x-wasm-runtime` (this runner's runtime id),
  `x-wasm-engine` (`base` or `intl`), `x-build-ms`, `x-bundle-bytes`, `x-files-bytes`
  and `x-wasm-stylesheet` (how the module got its stylesheet: `sent`,
  `built` with `x-wasm-stylesheet-ms`, or `none; <why>` or
  `failed; <why>`, the module then built without one), or 422
  `{"error": "<reason>"}` (an npm package or Node module the adapters do
  not cover, by name; a syntax error). With `x-wasm-framework: 2` it builds
  a new-framework app's functions instead (see "Functions").
- **The build runs no project code natively.** The one piece of project
  code it runs is the Tailwind config, and that only inside Wasm, in an app
  process of its own (see "The stylesheet"). Everything else is read:
  esbuild bundles and the engine compiles (in a locked-down process of its
  own), and neither runs what it reads.
- `POST /_wasm/setup`, the bearer token and a `setup` pass: runs the
  module's top-level code once with queries allowed (the `CREATE TABLE IF NOT
  EXISTS` a container runs at every boot: a generated project's `start()`,
  which awaits `api.migrate(pool)`). Answers 200 `{ ok, statements, ms }`,
  with `error` when not ok (a throw, `process.exit(n)`, `process.exitCode`
  set) and `log` (the app's console) when it printed anything; 401 without
  the token, 502 for the pass or the module.
- `POST /_wasm/check`, the bearer token, body JSON (at most 1 MiB)
  `{"mod": "<sha256>", "env": {…}, "app": <id>}` (`env` and `app` optional;
  `app` else `env.USERNODE_APP_ID`): gets the module as a request would
  (made again for this runtime when it is another's), then runs the start a
  request makes, in a one-off app process, with the given env and no
  database: every query the app sends while starting fails, and the read a
  start may send is answered with no rows, as a failed one always was. It
  never reaches the data service, so it needs no data address: the
  platform's check runner runs on production's side with
  `WASM_PROD_DATA_ADDR=127.0.0.1:9`, an address nothing answers on, only
  because a production runner does not start without one. Answers 200 with
  the module this runner runs for `mod` (`application/wasm`; the module
  itself, or the one made from it), `x-module-sha256` naming those bytes,
  `x-wasm-runtime`, `x-made-from: <mod>` and `x-wasm-check`: `started` when
  the start succeeded, or `inconclusive` when the app's own code threw or
  called `process.exit` after at least one of its reads was answered with
  no rows because there is no database (an app whose start reads a row it
  expects, and exits without it). With a database that start may well
  succeed, so it is not counted as a failure; the module was made and
  linked and the runtime started before the app's code read.
  `x-wasm-check-reason` then names the error (printable ASCII, at most 300
  characters). 422 `{"reason", "log"}` when the
  module cannot be had or made (a refusal, an unknown module) or its start
  fails otherwise: the app threw or exited before any read, or, whatever
  it read, the engine trapped, the start ran past its time limit, or it
  made no Express app or server, or gave no answer (`log` is what it
  printed while starting); 503 `{"reason"}` with `retry-after: 1` for a
  failure that may pass (no app process now, the process died, the start
  ran past `WASM_REQUEST_TIMEOUT_MS`, the module endpoint did not answer);
  400 for a body that is not a check or a `mod` that is not a SHA-256; 401
  without the token. The start runs under a request's limits
  (`WASM_CPU_MS`, `WASM_MEMORY_MB`, and `WASM_REQUEST_TIMEOUT_MS` for it
  and its outside calls, counted from when the start begins, after the
  module was had and made).
- Modules: on a miss, `GET ${WASM_MODULE_URL}/<sha256>` with the bearer
  token and `x-wasm-runtime: <runtime id>`. The runtime goes in a header and
  never in a query string: the cluster's policy for this path admits only
  `/internal/wasm/modules/<hex>`, and the path it checks includes the
  query. The endpoint answers the module itself or one it keeps that was
  made from it for this runtime, with `x-module-sha256` naming the bytes it
  sent (404: unknown module); the bytes must hash to that name. A made
  module is taken only when its meta says it was made from `<sha256>` for
  this runtime; otherwise the runner logs why, fetches `<sha256>` again
  without the header and makes it itself. A module whose meta names this
  runtime is used as it is; any other (version 1, or another runtime's) is
  made again from its own files (see "Making a module"), never refused for
  its runtime. A fetch
  answered with a 5xx, or whose connection was refused or cut, is tried
  again after 0.25 s and after 1 s more (a new runner's first fetch was once
  answered 503 on its way to the platform); a 404, any other status and a
  timeout are final. Compiled
  modules are kept in memory (LRU by bytes, `WASM_MODULE_CACHE_MB`) under
  the name the pass gives; a module asked for by many requests at once is
  fetched and made once. **Failures are remembered** per module: one that
  cannot pass (it does not bundle or compile, or the bytes fetched are not
  what they should be) for 5 minutes, one that may (a timeout, a process
  that died, a fetch that failed, an unknown module) for 10 seconds; at most 1,000, the least
  recently used out first. A request for a module remembered as failed is
  answered at once with that failure.
- Test hooks, only with `WASM_TEST_HOOKS=1`: on `/_wasm/build`,
  `x-usernode-test: bundle` answers the bundle esbuild made
  (`text/javascript`) in place of the module (which is still made and
  kept), so a test can compile the same bundle with Javy and compare.
  `x-usernode-test: kill-after-commit` on an app's request makes the process exit as soon as the data service has
  answered the request's first write (a statement outside a transaction
  that is not a read, or a COMMIT), before anything is sent back. Every
  test hook is ignored on a request carrying `x-usernode-resend` (the
  gate's resend), so the runner that takes it over never exits too, and on
  production's runners whatever `WASM_TEST_HOOKS` says, since any visitor
  of a switched app may send the header.
  The app process answers `exit-process` (exits 134) and
  `forbidden-open`, `forbidden-read-runner` (opens the runner's
  `/proc/<pid>/mem`), `forbidden-socket` and `forbidden-ptrace` (each
  killed by its lockdown: 500 naming SIGSYS), each before running the
  request. `x-usernode-test`, `x-usernode-resend`, `x-usernode-op` and the
  pass never reach the app.
- Logs: a JSON line on stderr for each request worth reading on its own
  (`WASM_LOG_REQUESTS=notable`, the default: it failed or answered 5xx,
  took `WASM_LOG_SLOW_MS` or more, its warm instance was let go, or the app
  wrote to its console), and every `WASM_LOG_SUMMARY_S` one line per active
  app (`msg: "requests"`: `n`, counts by status class, `ms_p50`, `ms_p99`,
  `ms_max`, `cpu_ms`, `queries`, `fetches`, `warm`, `slow_lane`, `logged`).
  `WASM_LOG_REQUESTS=all` writes a line for every request. A request's line
  carries (`app`, `ses`, `mod`, `m`,
  `path` without the query, `status`, `ms`, `cpu_ms` (the request's CPU in
  its process), `slow_lane`, `worker` (the process), `queries`, `fetches`,
  `user`, `op`, `warm` (the instance, when warm) and `discarded`, and
  `error`/`console` when there are), per build, per setup, and when an app
  process stops (`app process stopped`, with why) or is let go. Written in
  batches (`WASM_LOG_BATCH_MS`), every line kept: in a Kata microVM each
  write leaves the VM through the agent and the host's shim, and a write
  per request cost the runner's VM about a millisecond of CPU per request
  (measured on the cluster, 30 Nov 2026).

### The stylesheet

A project's page links `/tailwind.css`, which its image build compiles
with the Tailwind CLI from the project's own config. A twin started
beside that image build (the platform's `startTwin`, pilot threshold W4)
cannot wait for it, so the runner makes the stylesheet the same way, in
Wasm (`stylesheet/`, `runner/src/stylesheet.rs`):

- **Only the template's build.** `package.json`'s `build` script (or the
  script it names with `npm run`) is `tailwindcss` (or `npx tailwindcss`)
  with nothing but `-c`/`--config`, `-i`/`--input`, `-o public/tailwind.css`,
  `-m`/`--minify` and `--no-autoprefixer`, every path inside the project,
  and the project's Tailwind is 3.4.17 (the lockfile's, else
  `package.json`'s exact version). Anything else answers `none; <why>`,
  and the platform sends the Node preview's stylesheet in a second build.
- **The guest.** Tailwind 3.4.17 with its CLI's plugins (postcss-import,
  autoprefixer, cssnano, the CLI's own formatting), bundled by esbuild
  and compiled by Javy at image build into `/opt/wasm/stylesheet.wasm`
  (`WASM_STYLESHEET`; unset: the runner makes none). It reads the project
  from the job, never from a disk, and carries its own Promise and job
  queue, since the engine has no event loop. Its output matched the
  Tailwind CLI's byte for byte for the grocery list, the sign-up sheet and
  World Weather (measured on the test VM, 3 Dec 2026).
- **The job.** The project's UTF-8 files of at most 2 MiB each (8 MiB
  together; no `node_modules`, `.git` or lockfiles), read before the build
  changes any, and the config bundled by esbuild to CommonJS with what it
  requires from the project; `tailwindcss` itself and `@tailwindcss/*`
  stay outside. Inside the guest the config may require only Tailwind's
  own modules (`tailwindcss/colors`, `/defaultTheme`, `/defaultConfig`,
  `/plugin`, `/resolveConfig`): a plugin package it does not carry answers
  `failed; <why>`.
- **Its process.** A fresh app process of its own (`Pool::one_off`),
  nobody's tenant, let go when the stylesheet is made: the same lockdown,
  memory (`WASM_MEMORY_MB`) and a CPU limit of its own
  (`WASM_STYLESHEET_CPU_MS`). The run may make no host call: one stops
  the process, and the answer says so.
- **Time.** About 1.4 s for each starter and World Weather on the test VM
  (measured, 3 Dec 2026), within the build's own limit.

### App processes

One for each active app database (a twin's), so a request of one app never
shares a process, an address space or a thread with another's.

- **Lifetime.** The runner keeps `WASM_SPARES` processes started ahead; an
  app's first request takes one (else starts one) and it is that app
  database's until it has been idle `WASM_APP_IDLE_MS`, or the runner needs
  room (`WASM_APPS_MAX`, the app idle longest first). A process is this
  binary run as `wasm-runner --worker`, with an empty environment and one
  socket to the runner as its stdin; it dies with the runner.
- **What it holds.** The plugin, mapped from the file the runner compiled at
  boot (its code pages shared by every process), its app's compiled
  modules (the runner compiles; it only loads), and its requests' frames.
  Not a pass, a key, a token or an address: the runner keeps those, and
  answers every host call (queries, outside calls, files, tokens).
- **Lockdown** (`lockdown.rs`, Linux): not dumpable (and neither is the
  runner), so no process may read another's memory; first to go under
  memory pressure (`oom_score_adj` 1000); then a seccomp allowlist on every
  thread: memory, time, futexes, the signals Wasm's traps use, and reading
  and writing the descriptors it has. No files, sockets, new processes or
  threads, signals to others, ptrace or `process_vm_readv`: anything else
  kills it at once (SIGSYS), and the runner logs which process stopped and
  why. `WASM_SECCOMP_TRAP=1` makes a refused call print its number first
  (to find one missing while developing; never on a cluster).
- **Clocks** to the millisecond, whatever precision is asked: what
  `Date.now()` gives JavaScript anyway, and nothing finer to time another
  app's memory with.
- **CPU.** Each process runs its app's requests on two threads: the fast
  one, and the slow lane (nice 19, run only when nothing else wants the
  core). A request moves to the slow lane once it has used
  `WASM_SLOW_AFTER_MS` of CPU; an app that used more than
  `WASM_APP_CPU_SHARE` of a CPU over ten seconds starts its new requests
  there until its use falls back. Between apps, the VM's kernel shares the
  CPU: an app in a loop holds one fast thread at most. Requests waiting per
  app are capped (`WASM_APP_MAX_REQUESTS`, 503 beyond).
- **No more CPUs than the quota** (`cpus.rs`). At start the runner keeps
  itself, and so every app process, to as many CPUs as its container's
  quota (`cpu.max`) covers. A Kata VM has one vCPU more than its limit:
  spread over both, an app's slow lane used the quota up on the spare vCPU
  and the kernel throttled every process, a quiet app's included (measured
  on the cluster, 30 Nov 2026). On the quota's CPUs the priorities above
  decide who waits. `WASM_CPUS` overrides (0: no limit).
- **A crash** (a process that exits, is killed, or sends the runner
  anything it should not) costs its app the requests it had in flight
  (500 naming why); its next request gets a new process. Other apps do not
  notice.

### Functions (the new framework)

A new-framework app (`apps.framework = 2`) has no server: its backend is
`functions/*.js`, each a function its declarations in `dapp.json` name
(build contract, section 9; B5, B6, B7 of the design). The runner builds
them into a module and runs one per call. `runner/src/functions.rs` holds
the declarations, who may call and the input; `main.rs` (`build`,
`function_call`) the two routes; `guest/functions.js` the module's side.

**The build.** `POST /_wasm/build` with `x-wasm-framework: 2`,
`x-wasm-declarations` (the release's normalized declarations, canonical
JSON, base64url) and `x-wasm-declarations-sha256` (their hash, the
release's `declarations_hash`): 400 when the JSON does not hash to it or
is not declarations of version 1, or when a stylesheet is sent beside it.
The tree's top-level `functions/*.js` (a name of a lowercase letter, then
letters and digits, at most 64; `functions/_lib/` and other folders are shared code, never a
function) are bundled with `guest/functions.js` through a generated entry,
so the platform's part is never copied into an app. A refusal is 422
with the reason as plain text, at most 600 characters (the platform shows
it as the release's failure), naming each thing refused:
a `server.js`; a function file without a declaration, or a declaration
without a file; a `.mjs`, `.ts` or other file at the top of `functions/`;
the project's own code importing anything but `homeroom/state` and its own
files (express, pg, http, fs, Node's other modules, the old adapters); a
package importing a Node module the pure adapters do not cover (`assert`,
`buffer`, `crypto`, `events`, `os`, `path`, `process`, `querystring`,
`string_decoder`, `timers`, `url`, `util` are covered; a package comes in
the tree's `node_modules`). The module is answered with the same headers
as a server's, without `x-wasm-stylesheet` (a functions module has none),
and with `x-wasm-warning` when the reading below finds something (one
line, at most 1,000 characters, warnings joined by ` | `); a warning never
refuses the build. The platform records it with the release, as the
release's event (`src/framework2-platform/release.js`, `framework2_functions_warning`). The engine with Intl is taken only when the code names
it, as for a server. Its meta carries `framework: 2`, which a module made
again for another runtime keeps: a functions module carries no project
files, only the inputs its bundle read (`usernode.inputs`), and the
function files are listed again from those.

**The reading** (`runner/analyzer/`, `WASM_ANALYZER`): acorn, bundled and
compiled to Wasm when the image is built, run in an app process as the
stylesheet guest is (10 s of CPU), never natively. It reads each function
file and warns when one makes two or more writes outside `db.tx` (a
`.query` whose text starts with INSERT, UPDATE, DELETE or MERGE, or a WITH
that writes, not inside a callback given to `.tx`): each commits on its
own, so a failure between them leaves half the change. Without the guest
(or when it fails) the build answers without warnings and logs why.

**A call.** `POST /_homeroom/v1/f/<name>` with an `fn` pass (it names the
module, the declarations' hash in `decl`, and the caller's `role`), body
the input as JSON, at most 1 MiB (413). In order:

1. The declarations: `GET ${PLATFORM_INTERNAL_URL}/internal/declarations/<decl>`
   with the runner token, checked against the hash and kept (512 at most;
   an answer is never refetched). Unavailable: 502 or 503.
2. Who may call: `members` functions take a member or an admin, `admin`
   ones an admin. A guest is 401 `account_required` (as the table service
   answers one), a signed-in non-member 403 `join_required`, a member
   calling an admin function 403 `forbidden`.
3. The input, by the declared types (`wasm_tables::values`, the table
   service's own rules): a JSON object (empty body: `{}`), no undeclared
   key, every required one present, each value its type (text up to its
   `maxLength`, 10,000 by default; an int a whole number in range, and so
   on). 400 `{error: {code: "bad_request", message, field}}` naming the
   first field refused. The function gets the converted values.
4. A repeat (`x-usernode-op`, the gate's operation ID): a call of the same
   person and operation already running here is waited for and gets its
   answer; one that finished before gets its kept answer without running
   (the record `answer`); one that began writing and was cut off runs
   again with its first attempt's time (the record `start`), its
   statements answered from what the data service stored, and a statement
   that differs from the first attempt's ends it with 409
   `retry_diverged`, nothing more written. A repeat that writes nothing
   where the first attempt wrote is not caught (nothing is compared).
5. The run: the request frame's head carries `fn` (the name, the person,
   the role, the call's time in milliseconds, and the person's identity
   token when they sent one and it is theirs). `guest/functions.js` gives
   the function `ctx`: `user`, `role`, `now` (a Date), `db.query`,
   `db.tx(async (tx) => ...)` (one client: `begin`, then `commit` or
   `rollback`, through the data service's `tx` frames; not nested),
   `fail(status, code, message[, field])`, and `ai.messages(body)` where
   the pass's env has `USERNODE_LLM_PROXY_URL` (production; never a
   preview). The global `fetch` throws, saying why. The call is recorded as
   started (`start`, with its time) before its first write: a statement
   that is not a read, or `begin`.
6. Outside calls: the only one a function may make is to the AI proxy's
   `/v1/messages` at the env's address. Any other is refused
   (`refused`), one without the address `no_ai`, and one while a
   transaction is open `outside_call_in_tx` (the module refuses it too;
   the runner refuses it whatever the module sends). That one call carries
   the call's own `fn` pass as `x-usernode-pass`, added by the runner (any
   header of that name the function set is dropped) and never followed
   through a redirect: the proxy bills the person it names
   (`src/middleware/app-llm-auth.js`), since a function's process holds
   no user token and never sees its pass (the head carries none). No other
   address, and no old app's `fetch`, is ever given a pass.
7. The answer: the return value as JSON (200), or `{error: {code, message,
   field?}}` with `fail`'s status; anything thrown is 500
   `function_failed` (with the error's message outside production). A call
   that began writing keeps its answer (`returned` or `failed`, never a
   throw) as the record `answer`; the first one kept stands. Which of the
   three it was is the guest's `x-homeroom-answer`, read from its reply
   alone: a function's head carries no request header, so a browser's copy
   is never read, and the header is never sent back (a function's answer
   carries `content-type`, `cache-control` and `retry-after` only, and the
   request path drops it from a guest's headers).

Limits: a request's (`WASM_CPU_MS` 2 s, `WASM_MEMORY_MB` 64,
`WASM_REQUEST_TIMEOUT_MS` 280 s, `WASM_APP_MAX_REQUESTS` 32 at once per
app), and 1 MiB of input. Answers are `application/json`, `no-store`; a
503 carries `retry-after`. `x-usernode-test: kill-after-commit` (test
hooks) ends the process after a transaction's COMMIT or a write outside
one, as for a server.

**State (B7).** A function's `homeroom/state` is the app's, as for a
server (see "App state between requests"). A call that wrote drops the
app's `'clear'` entries at once; a write made elsewhere (another runner,
the table service) reaches this runner as the data service's signal. While
the app holds `'clear'` entries, the runner subscribes to its database on
every data-service replica's watch port (`WASM_DATA_WATCH_PORT`, at the
data address's name) with the newest `fn` pass it was given, and drops
them on each signal, when a connection is made again (what happened
meanwhile is unknown) and when the subscription's pass runs out with no
newer one (`runner/src/watch.rs`).

### Env

| Variable | Default | |
|---|---|---|
| `PORT` | 3000 | |
| `WASM_PASS_PUBKEY` | required (previews) | raw Ed25519 public key, base64 |
| `WASM_RUNNER_TOKEN` | required | bearer for build, setup and module fetches |
| `WASM_MODULE_URL` | none | without it, only modules built on this runner |
| `WASM_DATA_ADDR` | required (previews) | every data service replica, `host:port` of a name that lists them (the headless Service): each database's frames go to one replica (see "Connections"). Looked up again every 10 s in the background and after a failure |
| `WASM_PROD_PASS_PUBKEY`, `WASM_PROD_DATA_ADDR` | none | in place of the two above, on production's runners (see "Production"). A runner takes one pair, whole, and refuses to start with any of the other |
| `USERNODE_JWT_PUBLIC_KEY` | none | PEM; `\n` written as two characters is accepted. Without it everyone is signed out |
| `USERNODE_GUEST_JWT_PUBLIC_KEY` | none | PEM (ES256), for apps that verify guest tokens; the platform gives it to both pools where guests exist, as it gives every app container |
| `WORKERS` | CPUs | the runner's threads |
| `EPOCH_MS` | 10 | the interrupt tick; a running instance yields each tick |
| `WASM_CPU_MS`, `WASM_SETUP_CPU_MS` | 2000, 60000 | running time a request (a setup) may use |
| `WASM_REQUEST_TIMEOUT_MS`, `WASM_SETUP_TIMEOUT_MS` | 280000, 240000 | wall clock (a request's: see "The guest", outside calls) |
| `WASM_MEMORY_MB` | 64 | per instance, above its engine's own image (see "Intl") |
| `WASM_APPS_MAX` | 200 | app processes at once (one per active app database) |
| `WASM_APP_IDLE_MS` | 60000 | an app process idle this long is let go |
| `WASM_SPARES` | 2 | app processes started ahead of any app's first request |
| `WASM_APP_MAX_REQUESTS` | 32 | requests of one app in this runner at once; more answer 503 (its process holds this many instances, plus 8) |
| `WASM_SLOW_AFTER_MS` | 10 | CPU a request uses before it moves to its process's slow lane |
| `WASM_APP_CPU_SHARE` | 0.5 | part of one CPU an app may use over 10 s before its new requests start in the slow lane (0: no limit) |
| `WASM_LOG_REQUESTS` | `notable` | `notable`: a line for a request worth reading on its own, every request counted in its app's summary; `all`: a line for every request |
| `WASM_LOG_SLOW_MS` | 1000 | a request this slow gets a line of its own |
| `WASM_LOG_SUMMARY_S` | 60 | one summary line per active app this often |
| `WASM_LOG_BATCH_MS` | 100 | the runner's log lines are written in batches this often (or at 64 KiB, or at an error line); 0 writes each at once |
| `WASM_CPUS` | the quota's | CPUs the runner and its app processes keep to: as many as the container's `cpu.max` covers; 0 for no limit |
| `WASM_SECCOMP_TRAP` | 0 | 1: a system call an app process may not make prints its number before the process exits (developing only) |
| `WASM_MODULE_CACHE_MB` | 512 | compiled modules kept |
| `WASM_BUILD_DIR` | `/tmp` | must be writable (an emptyDir with a read-only root) |
| `WASM_BUILD_CONCURRENCY`, `WASM_BUILD_TIMEOUT_MS` | 2, 120000 | builds at once, and as many modules made again at once beside them; each within the time limit |
| `WASM_STYLESHEET` | the image's `/opt/wasm/stylesheet.wasm` | the stylesheet guest (see "The stylesheet"); empty: builds make no stylesheet |
| `WASM_STYLESHEET_CPU_MS` | 30000 | running time one stylesheet may use |
| `WASM_FETCH_TIMEOUT_MS` | 280000 | an app's outside call (never past its request's end) |
| `WASM_FETCH_ALLOW_PRIVATE` | 0 | 1 lets apps call private, loopback and link-local addresses (tests only) |
| `WASM_FETCH_EXTRA_CA` | none | a PEM bundle apps' outside calls trust besides the usual roots (tests only: stand-in providers) |
| `WASM_PLATFORM_URL` | none | production's runners only (a previews' runner refuses to start with it): the platform's in-network base URL, whose addresses for apps an app may call (see "Production") |
| `WASM_APP_ENV` | `staging` | the app's `USERNODE_ENV` |
| `PLATFORM_INTERNAL_URL` | the platform `WASM_MODULE_URL` names | the platform's in-network base URL, where a function call's declarations are read (`/internal/declarations/<hash>`, with the runner token). Unset, it is `WASM_MODULE_URL` less `/internal/wasm/modules`, so the platform's runners need no new setting; with neither, every function call answers 502 |
| `WASM_DATA_WATCH_PORT` | 3001 | the data service's watch port (its `DSVC_WATCH_PORT`), on the data address's name (see "Functions", State) |
| `WASM_ANALYZER` | the image's `/opt/wasm/analyzer.wasm` | the functions build's reading (see "Functions"); empty: no warnings |
| `WASM_TEST_HOOKS` | 0 | |
| `WASM_TEST_TWO_INSTANCES` | 0 | 1, with `WASM_TEST_HOOKS=1` on a previews' runner: requests one at a time alternate between two warm instances of their app (see "Guards" under "App state between requests") |
| `WASM_WARM` | 200 | warm instances (the default), each recycled after N requests; 0: a fresh instance per request (see "Warm instances") |
| `WASM_WARM_IDLE_MS` | 60000 | a warm instance unused this long is let go |
| `WASM_WARM_MAX` | 200 | warm instances per runner, least recently used let go first |
| `WASM_WARM_PER_MODULE` | 4 | warm instances per module, app, database and environment |
| `WASM_WARM_MEMORY_MB` | `WASM_MEMORY_MB` / 2 | a warm instance whose memory has grown past this is let go after its request |
| `WASM_STREAMS_MAX` | 2000 | event streams kept open on the runner (live updates); past it, a stream is answered and closed |
| `WASM_STREAMS_PER_APP` | 200 | event streams kept open for one app database |
| `WASM_STREAM_HEARTBEAT_S` | 15 | a comment line on each open stream this often, so the proxies in front never close it as idle |
| `WASM_STREAM_MAX_S` | 1800 | an open stream is closed after this long; its page reconnects |
| `WASM_WARM_BUDGET_MB` | a quarter of the container's `memory.max` (512 without one) | the memory all warm instances may hold together; past it the least recently used free ones are let go |
| `WASM_STATE_APP_MB`, `WASM_STATE_APP_KEYS` | 4, 10000 | app state one app database may hold (see "App state between requests"); past either, its own least recently used entries go |
| `WASM_STATE_BUDGET_MB` | an eighth of the container's `memory.max` (256 without one) | app state the whole runner may hold; past it, the app database holding the most loses its least recently used entries |
| `WASM_STATE_IDLE_CLEAR_MS` | 30000 | an app database with no request on this runner for longer loses its `'clear'` entries at its next request (a gate passes over a failed runner for 30 s) |
| `WASM_GUEST_DIR`, `WASM_PLUGIN`, `WASM_PLUGIN_INTL`, `WASM_ESBUILD` | the image's | the guest, the two engines (see "Intl") and esbuild: what the runtime id is made of |

## Warm instances (the default)

A request runs in a warm instance of its app: an instance kept after its
request, which serves the next requests of the same app. They are the
default because an app's start-up (the guest runtime, the Express adapter,
the app's own top level) is most of what a fresh instance costs: on the
cluster, in Kata, a list read cost 1.80 to 1.91 times tuned Node's CPU in a
warm instance and 2.18 times in a fresh one, and a snapshot taken after the
start-up saved nothing there (measured 30 Nov 2026). `WASM_WARM=0` turns
them off: every request then gets a fresh instance, and nothing an app
keeps in memory outlives the request. The platform's runners
(`src/services/kubernetes.js`) keep this default: the platform passes
`WASM_WARM` only when its own `KUBERNETES_WASM_WARM` is set, and its Helm
chart sets that only from `config.wasmWarm` (empty by default).

In a warm instance the app's globals last between the requests that
instance serves: World Weather's cache of
forecasts and place names, a parsed data file. This is not a container's
one copy: an app with several requests at once gets several instances
(`WASM_WARM_PER_MODULE`, then fresh ones), each with globals of its own,
on each runner, and they drift apart. Warm instances suit what any copy
may hold (a parsed file), not state an app relies on: that goes in
`homeroom/state` (next section). The trade-off: **an app's
requests share its globals** (one request can leave something a later one
sees, as on Node); **apps stay separated from each other exactly as
before**: an instance is bound to one module, one app, one database and one
environment (the pass's `env`), lives in that app database's process, and
is never used for anything else.

- An instance serves one request at a time. A request that finds its app's
  warm instances busy (`WASM_WARM_PER_MODULE`) runs in a fresh one; nothing
  waits.
- Garbage that refers to itself (Express's request and response, most app
  objects) is freed by QuickJS's cycle collector, which the engine runs by
  QuickJS's own rule (see "The engine plugin"). Linear memory never shrinks,
  but what a collection frees is used again, so a warm instance's memory
  stays near the most its app holds at once. A warm instance is also let go
  once its memory passes `WASM_WARM_MEMORY_MB` (half the instance limit by
  default), for an app whose own data keeps growing.
  Before the collector ran (until Dec 2026) every request's garbage stayed:
  about 15 KB a request for a small read, 60 to 80 KB for World Weather's 853
  districts, and about 1.4 MB for The Best Color's list of 500 players, whose
  instance passed a 32 MB line every 22 or 23 reads and whose next read then
  started the app again (about 0.3 s). Measured on the test VM (8 Dec 2026,
  The Best Color at that size, 200 reads): with the collector, no instance let
  go for memory, 16 to 17 MB at most, and 26% less runner CPU a read, since
  the app no longer starts again; on a small read with no garbage to speak of,
  4.7% more runner CPU (0.06 ms), most of it (3.1%) from Rust's allocator.
- Its memory is kept between requests. Measured on the test VM (20
  grocery-list apps, each its own process, one list read each, before the
  collector ran), a warm instance added about 0.8 MiB of private memory per
  active app (2.3 against 1.5 MiB per app, PSS), and its memory then grew
  about 24 KB a list read: 1.9 MB after its first, 6.6 MB at its 200th, when
  it is recycled. The pool keeps the memory of all warm instances under a budget
  (`WASM_WARM_BUDGET_MB`, by default a quarter of the container's memory
  limit): past it, the least recently used free instances are let go, so
  more active apps than fit mean more fresh starts, never a runner out of
  memory. An instance's memory is counted as its last request left it.
- Recycling after 200 requests costs one start-up per 200 requests: about
  1 to 2 ms of CPU, so about 0.01 ms a request (calculated from the
  start-up's measured cost, not measured itself).
- It is let go after N requests, after `WASM_WARM_IDLE_MS` unused, when the
  runner needs room (`WASM_WARM_MAX`, least recently used first, or the
  memory budget), and at
  once after a request that went wrong: a trap, the time limit, running out
  of memory, an uncaught error or unhandled rejection (Node stops for those
  too), `process.exit`, or no answer. The next request gets a new instance,
  which boots the app again.
- What belongs to a request is the request's alone, exactly as in a fresh
  instance: its headers, identity, environment, operation ID, host calls,
  pinned database connections (released or rolled back when it ends), time
  limit and kill-after-commit hook. Timers left when a request is done are
  dropped (in a fresh instance they were too).
- The guest learns it is warm from its request frame and reports each
  request's end with a `D` frame `{discard}`; a module built before this
  runs as a fresh instance whatever the setting.

## App state between requests (`homeroom/state`)

What an app keeps for its next requests (a cache of its own rows, a rate
limit, who is online) goes in `homeroom/state`, which the runner holds in
its own process (`runner/src/state.rs`), never in an instance: every warm
instance, and the app's next process, sees the same values. The guest's
`homeroom/state` (`guest/adapters/state.js`, aliased in
`guest/aliases.json`) reaches it with a host call (`k: "st"`) batched with
the app's queries. On Node the platform provides the same API under the
same name, held in the app's process (`app-runtime/homeroom/state.js`,
mounted at `/node_modules/homeroom` in every app container), so the same
code runs on both and nothing is copied into an app's repository. One
suite checks both backings
(`test/state-app.js` and `test/state-checks.js`, run by `test/e2e.sh` here
and by `tests/homeroom-state.test.js` on Node). The plan, and why it is
shaped so: `app-reviews/wasm-bench/STATE-PLAN.md`.

```js
const state = require('homeroom/state');
const rows = await state.cached('leaderboard', { ttlMs: 5000 }, async () => (await pool.query(SQL)).rows);
if (await state.incr('ai:' + req.user.id, 1, { ttlMs: 60_000 }) > 10) return res.sendStatus(429);
```

- `cached(key, { ttlMs, onWrite = 'clear', scope = 'public' }, compute)`:
  the stored value or `compute()`'s, stored. `'clear'` entries are dropped
  after every write the app answers (a 2xx answer to POST, PUT, PATCH or
  DELETE, whatever its path); a miss that began before such a write is
  answered but not stored. `'keep'` entries last their time (an outside
  service's answer) or until `del`. Concurrent misses of one key on the
  runner wait for one computation (its request's own second miss does
  not). A value too large to keep is answered, not stored, and the app's
  log says so once. `scope`: `'public'`, `'user'` (each signed-in person;
  for anyone not signed in it is computed and never stored, since guest
  tokens carry no id) or `'signed-in'` (one entry for signed-in people,
  one for everyone else): the runner takes who is asking from the verified
  token, never from the app.
- `get(key)` (undefined when absent), `set(key, value, { ttlMs })`: never
  cleared by writes. `del(key)` removes the plain key and every `cached`
  entry of that name, in every scope; a computation of it in progress is
  answered, not stored.
- `incr(key, by = 1, { ttlMs })`: the new number; the time counts from when
  the key was made (a fixed window). A request the gate resends (the same
  operation ID, within 2 minutes) gets the same answers from its `incr`
  calls, in order.
- `setIfAbsent(key, value, { ttlMs })`: whether it was set.
- `list(prefix, { limit = 100 })`: `[{ key, value }]` in key order (up to
  1000), plain keys only.

Values are JSON, copied in and out. `ttlMs` is required, at most a day.
Keys are up to 512 bytes, values up to 1 MiB and the app database's cap.
Entries belong to the pass's app database: a twin and production never
share one. Each module (release) of the app has entries of its own, so a
release starts empty, as a Node release does, and new code never reads
values the old code shaped; while both are served neither clears the
other, and the old one's entries go once it has served nothing for 10
minutes while the new one serves. Writes and `del` reach every module's
entries. A setup run (`/_wasm/setup`) has no app state. Entries end at
their time, by the caps (`WASM_STATE_*`) and when the runner restarts;
they outlive app processes and warm instances.
The gate sends an app database's requests to one runner (it ranks runners
by the pass's `db`); when it moves, the runner it moves to starts empty,
and the one it left drops its `'clear'` entries once the app had no
request there for `WASM_STATE_IDLE_CLEAR_MS`, since another runner may have
taken its writes. While two gates disagree about a failed runner (up to
30 s), two runners can serve one app: each copy is stale for at most its
time to live, a rate limit allows up to twice its number and a
`setIfAbsent` lock can be taken twice. Money and anything that must hold
exactly stays in the database.

### Guards

Two things catch an app that keeps values in module variables instead.

- The platform reads the server code (`src/services/wasm-state-guard.js`,
  a parse with acorn, never a run): a variable that outlives a request
  (declared at a file's top level or in start-up code) and that code
  running in a request writes. A proposal of an app on the Wasm production
  list fails the check "Nothing kept in memory between requests"
  (`src/services/wasm-state-check.js`), and the switch refuses such an
  app, so a release falls back to Node with the reason (`needs` in
  `src/services/wasm-production.js`). A value that truly belongs to one
  copy passes with `// homeroom: per instance, <why>` above its
  declaration; the template's `live-updates.js` (the streams a process
  holds open) passes by name. The reading cannot see a value kept through
  another name, through `this` or by a package.
- For what the reading misses, `WASM_TEST_TWO_INSTANCES=1` (with
  `WASM_TEST_HOOKS=1`, on a previews' runner only) gives an app a second
  warm instance before its first serves again; as always, a request takes
  the free instance that served least recently, so requests one at a time
  alternate A, B, A, B. A value one request leaves in a module variable
  is then missing from the next, as it would be under load, so the
  side-by-side checker (`app-reviews/wasm-bench/sbs`) sees the difference
  against Node.

## What a module is

Javy's dynamically linked module (the app's QuickJS bytecode; QuickJS itself
is the plugin every module shares) plus custom sections the runner
appends (module format 2):

- `usernode.files`: every file of the tree but dotfiles, `node_modules`,
  `*.md`, `LICENSE*`, `Dockerfile*`, lockfiles and `project.toml`; at most
  50 MiB. Sources are kept as written, before the build gives them their
  `__dirname`. The app reads its files (`fs.readFileSync`, `res.sendFile`,
  `express.static`) from there; a static file's bytes are sent by the
  runner and never enter the instance. The project is at `/app`, as in its
  container.
- `usernode.inputs` (absent when empty, same encoding): the files the
  bundle read from the project that `usernode.files` leaves out (a dotfile
  the server requires), from esbuild's metafile, as written. The app never
  sees them; only making the module again reads them.
- `usernode.meta`: `{"v":2, "runtime", "entry", "from", "abi", "engine"}`.
  `runtime` is the runtime id of the runner that made it; `from` is there
  only in a made module, naming the module it was made from. `abi` (the
  guest protocol) and `engine` (the first 16 hex of the SHA-256 of the two
  engines' hashes, see "Intl") are still written, so a runner from before
  format 2 reads a module of another engine as it always did. A version 1
  meta (`{abi, engine, entry}`) still loads, and is made again.

**The runtime id** names everything that decides what a module's bytes
are: the first 16 hex of the SHA-256 of `usernode-runtime`, the making
version (`bundle.rs` `MAKE_VERSION`), the guest protocol, the SHA-256 of
each engine and of esbuild, and the path and SHA-256 of every file of the
guest directory (the runtime and its adapters), one per line, sorted. The
runner works it out when it starts and logs it. Two runners with the same
id make the same module from the same tree, byte for byte; a fix to one
adapter gives a new id.

### Making a module

A build and making a module again take one path (`bundle.rs` `make`):
the server entry and the files' `__dirname` (step 5), esbuild with its
metafile, which engine, then **the compile in a one-off process**: a fresh
app process, locked down as an app's, instantiates the engine and calls
its `compile-src` export on the bundle (`engine.rs` `compile`), within 10 s
of CPU and 512 MiB. A bundle that does not compile is refused with the
engine's message. Then **the wrapper**: the runner writes the small module
that links the bytecode to the engine's import namespace itself
(`wrap.rs`), byte for byte what `javy build -C dynamic=y -C source=omitted`
writes for the same bytecode, less the `producers` section Javy adds
(Javy 9.1.0; `cargo test` and e2e compare).
The runner image has no Javy.

**Making again** writes a module's `usernode.files` and `usernode.inputs`
into a fresh directory and makes there, with the entry its meta names; the
two sections go into the new module unchanged, and its meta gets `from`.
A version 1 module's sources already carry their `__dirname` line;
adding it again is harmless. A version 1 module whose bundle read a dotfile
cannot be made again (version 1 kept no inputs): it is refused, naming the
file, and its app must be built again. The runner's `made` log line has
`from`, `mod`, `runtime`, `ms` and the parts' times (`bundle_ms`,
`compile_ms`, `wrap_ms`).

## The engine plugin (`plugin/`)

QuickJS, as every module links against it, built twice (see "Intl"):
Javy 9.1.0's default plugin
(javy-plugin-api 7.1.0, the same configuration, the same import namespace,
and the release's own versions of rquickjs and simd-json in its
`Cargo.lock`), plus the runtime's native helpers. `Dockerfile.runner`
builds it for wasm32-wasip1 and has the pinned Javy make it ready
(`javy init-plugin`: optimized, then initialized with Wizer), where the
image used to take the plugin `javy emit-plugin` makes. `src/shared_config`
is Javy's code, copied unchanged (Apache-2.0 WITH LLVM-exception).

- **QuickJS's collector runs by its own rule.** Javy turns it off
  (`gc_threshold` at `usize::MAX`); the plugin sets QuickJS's own first
  threshold, 256 KiB, after which QuickJS collects whenever its heap passes
  1.5 times what the last collection left, inside whichever request
  allocates past it. QuickJS counts the heap through its allocator, and with
  its own on wasm32-wasip1 it counts 8 bytes an allocation (an instance it
  took for 200 KB held 30 MiB), so its rule never fired: it allocates
  through Rust's allocator instead (rquickjs-core's `rust-alloc` feature),
  which keeps each allocation's size in an 8-byte header. That header makes
  the engine with `Intl`'s image 3.8 MiB larger (45 MiB). Measured against
  the alternatives on the test VM (8 Dec 2026): a collection after every
  request also removed The Best Color's restarts, but cost 19% more runner
  CPU on a small read; a collection after the answer, only once the heap had
  grown by half, came out the same as this rule.
- **`__rows(rows, names, kinds)`** builds node-pg's row objects from the
  data service's rows in compiled code: each column's name an atom once per
  result, each row one object, its properties defined in column order. The
  guest's JavaScript loop was a fetched row's largest cost: 7.3 µs a row
  against Node's 1.6 on the test VM, 2.0 µs built here (2 Dec 2026). A
  timestamp column becomes a `Date` there; the columns with another
  conversion (custom parsers, dates, bytes, floats sent as text, arrays) are
  finished by the guest afterwards. The guest keeps its own loop for array
  rows, a column named `__proto__` (assigning it sets the prototype) and a
  plugin without `__rows`.

A change to either engine changes the pair's hash, so every module is
built again, as an engine upgrade does. Each Javy upgrade means this crate follows: the
default plugin's `src/lib.rs` and `src/shared_config` at that tag, its
lockfile's engine versions, and the C interface `src/rows.rs` uses
(`JS_NewObject`, `JS_DefinePropertyValue`, `JS_NewDate`, atoms).

## Intl

QuickJS has no `Intl`, its `toLocaleString` methods answer in formats of
their own (`1234.5` where Node writes `1,234.5`), and its `localeCompare`
compares code points (`B` before `a`). The image carries two engines,
both built from `plugin/` and both evaluating a prelude from `intl/`
(`intl/build.sh`) while Wizer makes them ready, so no instance loads it:

- **The engine every app gets** (`plugin.wasm`, prelude `intl/base.js`).
  No `Intl`. `localeCompare` sorts in Node's order (`intl/collator.js`:
  Node's root collation, which en and id use, with the options Node takes:
  `sensitivity`, `numeric`, `caseFirst`, `ignorePunctuation`). The
  `toLocale…String` methods of numbers, dates and BigInts throw, naming the
  method and why.
- **The engine with `Intl`** (`plugin-intl.wasm`, the crate's `intl`
  feature, prelude `intl/main.js`, import namespace
  `usernode-intl-plugin-v1`). FormatJS's polyfills (`getCanonicalLocales`,
  `Locale`, `PluralRules`, `NumberFormat`, `DateTimeFormat` with every
  IANA time zone), the CLDR data of `intl/locales.txt` (en, en-CA, id),
  `Intl.Collator` and `localeCompare` from `collator.js`, and the
  `toLocale…String` methods. It formats as Node does in the apps' image:
  en-US by default, UTC, a plain space before AM and PM. Formatters are
  kept by their arguments (256 of each kind): building one costs 3 to 7 ms
  in QuickJS, formatting with a kept one about 0.1 ms (Node about
  0.001 ms). FormatJS's other parts (`RelativeTimeFormat`, `ListFormat`,
  `DisplayNames`, `Segmenter`) are not there: no app's server code used
  them on 7 Dec 2026. A locale the file does not list formats as the
  closest one it does (id-ID as id), else as en-US.

**Which engine.** The build looks at the bundle esbuild made: when it
names `Intl`, `toLocaleString`, `toLocaleDateString` or
`toLocaleTimeString` as a whole word, in code, a string or a comment, the
module is built against the engine with `Intl` (`bundle.rs` `uses_intl`).
The build's answer says which (`x-wasm-engine: intl` or `base`), as does
the runner's `built` line. A module names its engine by its import
namespace, and its app process gives it that engine (`engine.rs`
`plugin_for`). A call only a name made while the app runs can hide
(`d['toLocale' + 'String']()`) reaches the engine without `Intl`, and
throws rather than answering differently from Node. On 7 Dec 2026, 8 of
the 111 apps' server code named `Intl` or a `toLocale…String` method, and
14 used `localeCompare`.

**Memory.** Each engine's code and memory image are mapped copy-on-write
from one file and shared by every instance and app process. The image of
the engine with `Intl` is 45 MiB of linear memory, about half of it free
space the allocator kept after loading (the other engine's: about
1.4 MiB). `WASM_MEMORY_MB`, the warm line (`WASM_WARM_MEMORY_MB`) and the
warm budget count what an instance holds above its own engine's image, so
an app on either engine has the same room. Not counted: the image's pages
an instance writes to, and its free space an instance fills. Measured on
the test VM (9 Dec 2026, 13 apps, one warm instance an app as in
production, right after each one's walk): 7.0 to 22.6 MiB of private
memory per app process of an app using `Intl` (0.1 to 1.3 MiB more than
before the collector and Rust's allocator), 2.9 to 5.9 MiB for one on the
engine without it. Figures taken with `WASM_TEST_TWO_INSTANCES=1` count two
instances an app. A fresh instance of
the engine with `Intl` costs about 1.5 ms more CPU than one of the other
(the pages it touches); warm instances start alike. The runner compiles
both engines when it starts, then gives back the memory that took
(`malloc_trim`).

## The guest (`guest/`)

`runtime.js` is bundled first into every module: one request per instance,
an event loop in JavaScript over a replaced `Promise` (the plugin has none;
the build lowers `async` functions to generators), and the host calls.
Queries and outside calls an app starts together go to the runner as one
frame and run concurrently there: queries outside a transaction as one batch
to the data service, `fetch`es at the same time. Also there: `Buffer`,
`process`, timers, `URL`, `URLSearchParams`, `fetch` with `Headers`,
`Request`, `Response`, `AbortController` and `AbortSignal.timeout`,
`crypto.randomUUID`, `structuredClone`, `atob`/`btoa`, and a console that
writes to the log. The adapters (`guest/adapters/`) are Express 4, node-pg,
jsonwebtoken, read-only `fs`, `path`, `events`, `crypto` (random bytes,
md5, SHA and their HMACs), `url`, `util`, `http.createServer`, `querystring` and small
ones, plus `cors`, `body-parser`, `cookie-parser`, `dotenv`, `uuid`,
`node-fetch`, and `compression`, `helmet` and `morgan` as no-ops, and
Homeroom's own `homeroom/state` (app state held by the runner).

What differs from the same code on Node, known. Wasm in production reads
each commit's server code for these before it serves it
(`src/services/wasm-compat.js`, one rule a gap): a gap closed here removes
its rule there, and nothing else.

- A request runs the app's top-level code again (cheap), but the writes
  and schema changes it starts there are skipped and answered with no rows:
  migrations belong to `/_wasm/setup`. Its plain reads on the pool are
  sent, so a start that asks whether a table exists sees what a restarted
  Node would; one that fails is answered with no rows. A write on the pool
  whose rows it reads (one statement with `RETURNING`, such as a seed's
  `INSERT … ON CONFLICT … DO UPDATE … RETURNING id`) is sent on a
  connection of its own inside a transaction that is always rolled back:
  it answers the rows a restarted Node would read and commits nothing, so
  a row only such a write would add (no conflict) is not there afterwards,
  and its sequence still advances. What the app prints
  while starting is logged only if the start fails.
- In the entry file, `require.main` is the entry's own module, so an app
  that starts only `if (require.main === module)` starts.
- In-memory state may or may not be there at the next request (a cache, a
  counter, who is listening). A warm instance keeps its globals between the
  requests it serves (see "Warm instances"), but a later request of the same
  app may run in a fresh instance (the first after a recycle, a let-go or an
  error, or one that found the warm ones busy) or in another warm one, on
  this runner or another, each with globals of its own. So a global is a
  cache that may be empty or stale, never the one copy a container has:
  what the app relies on goes in `homeroom/state` (see "App state between
  requests").
- Timers fire only while the request waits for its answer, at once (time
  does not pass for them); those left after the answer are dropped.
- An event stream (`text/event-stream`, live-updates.js) is kept open by
  the runner, not the app: what the handler wrote goes out first, then a
  comment line every 15 s, and `event: change` after every write to
  `/api/*` the runner answers 2xx for the same app database (batched over
  100 ms), as live-updates.js does on Node. A change the app announces some
  other way (`notify()` from a timer) is not sent: timers do not outlive a
  request here. This needs every write of an app database to reach the
  runner holding its streams, so the app gate sends each app database to
  one runner (`scripts/app-gate.js`, `pickRunner`), and the platform's own
  calls go to the same one. Gates choose alike from the same
  runners, but each passes over a failed runner on its own (30 s): a page
  whose stream went through one gate and its writes through another can
  then miss changes, until a request of its twin reaches the stream's gate
  again or the stream reaches `WASM_STREAM_MAX_S`. Past `WASM_STREAMS_MAX` streams on
  the runner or `WASM_STREAMS_PER_APP` for one app database, a stream is
  answered and closed, and that page reconnects after its `retry` (3 s).
- `Intl` only for a module whose code names it (see "Intl"), with the
  locales of `intl/locales.txt`; `localeCompare` sorts in Node's order on
  both engines, except in scripts and symbols apps do not sort by. Engine
  error messages differ (`JSON.parse`'s wording, stack traces).
- `fs` is read-only; no `child_process`, `net`, sockets, `zlib`, streams,
  WebSockets; `crypto` has no ciphers or key pairs. A project that needs
  them fails its build by name.
- `crypto`'s digests (`createHash`, `createHmac`) are md5, sha1, sha256,
  sha384 and sha512; another one throws "Digest method not supported". A
  project whose server code names another one stays on Node in production
  (the release check's `digests` rule).
- No ETag or 304 answers, no `Last-Modified` on static files.
- An RS256 or ES256 token is checked against Homeroom's keys whatever key
  the app passes to `jsonwebtoken.verify` (the app is only ever given those).
- Outside calls cannot reach private addresses, apart from the platform's
  addresses for apps on production's runners (see "Production"); a response
  body is at most 16 MiB, and a call, like the request it is part of, ends
  after 280 s: about as long as one on Node may wait, so a long AI answer
  finishes. Only waiting is that long: a request's CPU is `WASM_CPU_MS`. The
  app gate waits 290 s for the answer to begin before it sends the request
  to another runner (a working runner has answered by then, if only with its
  504), and the ingress closes a request after 300 s with nothing sent.
- An app's secrets (dapp.json `secrets`) are not passed (the pass's `env`
  could carry them, but it travels in a header).

## Data service (`dsvc/`, port 3000)

Frames of `u32 little-endian length` + JSON, as measured in the validation
run, each carrying the request's `pass`:

- `{pass, r, c, s, p, op, seq}`: one statement. `p` are text values (or
  null); Postgres infers their types, as with node-pg. Without values a
  string holding several statements runs as a simple query (a migration).
- `{pass, r, b: [{s, p, op, seq}, …]}`: a batch. Reads with no operation ID
  run together on one connection (pipelined); anything else one by one, in
  order. Answer `{"rs": [...]}`.
- `c` > 0: a client (node-pg's `pool.connect()`, a transaction) holding one
  connection from its first statement until `{pass, r, c, rel: true}`
  (answer `{"ok":true}`; an open transaction is rolled back first) or until
  the runner's connection closes, when it is closed and so rolled back,
  never handed on. A client's frames must come over one runner connection.
- `{ctl: "health"}` and `{ctl: "stats"}` answer without a pass. The platform
  probes the TCP port; there is no HTTP endpoint.

A result is `{"f": [names], "t": [type oids], "n": rows, "cmd": "SELECT",
"rows": [[…], …]}` with values as node-pg gives them (int8 and numeric as
strings, timestamps as epoch milliseconds the guest makes Dates of, json as
JSON, bytea as base64, arrays as arrays). An error is `{"e": message, "code":
SQLSTATE, …}` with node-pg's fields (`detail`, `constraint`, `table`, …); a
refused pass is `{"e": …, "code": "pass"}`.

**Operation IDs.** Every statement carrying one (reads too) stores its
result in the database's `_ops` table (created on first use, rows kept a
day) in the same transaction as the statement; asked again with the same
`(op, seq)`, the stored result is answered instead. Inside a transaction
they are stored with it, and roll back with it. BEGIN, COMMIT and ROLLBACK
are never stored.

What is stored is the SQL statements' results, nothing else. A resent
request runs the app's JavaScript again from the start: its database
statements up to where the first attempt stopped get the stored results
(no write is done twice), but an outside call (`fetch`) is made again, and
an answer that depends on the time or on randomness (`req.now`, a UUID)
can differ from the one the first attempt would have sent. Statements run
in the same order on both attempts as long as the app's code takes the
same path, which those values can change.

### Connections

Each twin database has its own login, so a Postgres connection serves one
database only, and a new one is a login: a new server process, the password
check, the database's catalog read again and every statement prepared
again, about 4 ms of the server's CPU (Postgres 18: 4.4 ms a request with a
login each, 0.6 ms without). So the aim is a login per busy app, not per
request:

- **One replica per database.** The runner sends a database's frames to one
  data service replica, picked by rendezvous hashing of the database's name
  over the replicas the address lists, so only that replica holds its
  connections. A replica coming or going moves only its share; one that
  cannot be reached is passed over for 10 s.
- **A cap sized for many busy apps.** Each replica holds up to `CAP`
  connections, at most `PER_APP` for one database; one idle `IDLE_MS` is
  closed, and at the cap an idle connection of another database, picked
  at random, is closed to make room. Not the least recently used one:
  busy apps come back at a steady pace, so that is the one needed next,
  and a replica a few apps over its cap would log in for every request.
- **Logins bounded, waiting in order.** At most `LOGINS` logins at once per
  replica. A caller with no idle connection of its database and no room
  waits in arrival order, up to 10 s: a connection handed back goes first
  to a caller of the same database (no login), room to the first caller
  that can use it. More busy apps than the cap then cost a login per
  request at a pace Postgres keeps up with, instead of swamping it.

Measured on pc-ryzen5 (Docker, Postgres 18.1 with 1.5 CPUs, two replicas,
one runner; 200 grocery list twins at one request a second each, a fifth
of them an add and a delete): with a cap of 20 per replica, every
request logged in, one run held at the edge (p99 0.2 s) and three tipped
over (1.8 to 1.9 logins per request, p99 15 to 22 s and growing); with
one replica per database, 120 each and 8 per app, 200 logins in all,
0.55 ms of Postgres CPU per request against 4.4 to 7.3, and a p99 of 7 to
8 ms. With 400 twins
against the 240 connections, a login for most requests but steady: p99
0.45 s for the whole run, nothing queued, Postgres at two thirds of its
CPU. A held login costs the server about 2.7 MiB.

Measured on the cluster too (Kata, production's images and limits, two
runners and two replicas, a Postgres with the preview server's settings
and 10 CPUs; 3 Dec 2026), with the same 200 twins: neither side
collapsed, since a login a request took about 2 of the 10 CPUs. One
replica per database made 200 logins in all instead of one a request:
1.0 ms of Postgres CPU per request against 8.1, 4.5 ms for the whole path
against 12, and a p99 of 18 to 19 ms against 25 to 33.

With the platform's cap of 100 (test VM, 3 Dec 2026), 170 busy twins made
170 logins in all (p99 8 ms). With 200 the hash rarely splits them 100
and 100: a replica 3 apps over its cap logged in for about 1 in 20 of its
requests, one 14 over for 1 in 5. Closing the least recently used idle
connection instead, a replica one app over logged in for 3 of every 4.

Env: `PORT` (3000), `WASM_PASS_PUBKEY`, `WASM_DB_SECRET`, `WASM_PG_HOST`
(looked up once, again after a failure), `WASM_PG_PORT` (5432), `CAP`
(connections per replica, 20; the platform sets 100), `PER_APP` (per
database, 4; the platform sets 8), `LOGINS` (logins at once, 4),
`IDLE_MS` (5000), `WORKERS`, `WASM_STATEMENT_TIMEOUT_MS` (30000),
`WASM_IDLE_TX_TIMEOUT_MS` (15000: Postgres ends a transaction left idle
longer), `DSVC_WATCH_PORT` (3001, the new framework's change signals). No
TLS to Postgres.

Password of a twin database's owner login (`<db>_owner`):
`hex(HMAC-SHA256(WASM_DB_SECRET, db))`, the secret's bytes as the key, set
by the platform when it clones the database.

### The new framework

A database the platform made for the new framework (step 2 build contract,
section 4; B3 of the backend design) is reached only with the new scopes,
and an old twin or a switched production app only with `req` and `setup`,
as before: `dsvc/test/pg-check.sh` compares an old twin's answers with the
base commit's data service, byte for byte.

**Login.** `<db>_wasm`, the database's only login, with the password
derived as above, in both modes, started with `-c role=<db>_fn`: every
statement runs as `<db>_fn`, except under the tables sequence, which steps
down to `<db>_tbl`, and under `migrate`, which runs as `<db>_mig`. The login
is a member of those three roles to set them, not to inherit them.
`<db>_owner` is NOLOGIN there; the service never logs in as it.
Pools are kept per database and per framework, so an old pass never gets a
`<db>_fn` connection. Once a replica has served a database one way, a pass
of the other kind is refused (`code: "pass"`); before that, the wrong login
is refused by Postgres itself.

**The revoke check.** Before a new connection serves anything, the service
asks Postgres whether `<db>_tbl`, `<db>_fn` or `<db>_mig` may still execute
`set_config`, `setseed`, any overload of `pg_advisory_lock`,
`pg_advisory_lock_shared`, `pg_try_advisory_lock` or
`pg_try_advisory_lock_shared`, any `lo_*`, `loread` or `lowrite`, or UPDATE
`pg_catalog.pg_settings` (`pool.rs` `REVOKE_CHECK`). If one is granted the
connection is closed and the frame answered `<db> is not served: N still
granted (…)`, logged as `database refused: a revoke is missing` and counted
in `revokes_missing`. A database without one of the three roles is refused
too. The transaction-level advisory locks stay granted: the tables sequence
takes one. The platform's revokes must cover exactly this list.

**The statement check** (`check.rs`, Postgres's own parser through
`pg_query`) runs under `tables`, `fn`, `erase` and `migrate` before
Postgres sees anything: exactly one statement, which is a SELECT with no
INTO anywhere in it, an INSERT, an UPDATE, a DELETE, or under `fn` a MERGE.
Anything else (SET, RESET, BEGIN, COMMIT, savepoints, DDL, DO, CALL, COPY,
LISTEN, PREPARE, DECLARE, EXPLAIN, LOCK, SHOW, two statements, …) is
answered `{"e": "statement refused: …", "code": "refused"}`, counted in
`checks_refused`. The simple query that runs an old twin's several
statements is never reached. Verdicts are cached by text (4,096 entries).

**Frames by scope:**

- `tables`: `{pass, r, s, p, op?, ro}`, one statement the table service
  built; no batch, client or transaction. A read (`ro: true`) is one SELECT
  with no `op`: `BEGIN READ ONLY`, the settings, the statement and `COMMIT`,
  pipelined. A write is one INSERT, UPDATE or DELETE with its `op`, in B3's
  sequence: `BEGIN`; `pg_advisory_xact_lock(hashtextextended(key, 0))`,
  where the key is `sha256(user ":" op)` (user empty for a guest); the key
  looked up in `_ops`, and if it is there `ROLLBACK` and the stored answer;
  `SET LOCAL homeroom."user"` (`''` for a guest), `SET LOCAL homeroom.role`,
  `SET LOCAL ROLE <db>_tbl`; the statement; back to `<db>_fn` and the result
  stored with `user_id` and `stmt` (the statement's SHA-256); `COMMIT`. Two
  repeats of one write at once queue on the lock: one runs, the other gets
  its stored answer.
- `fn`: today's statement, batch and client frames, as `<db>_fn`, every
  statement checked (a batch item by item: a refused item is answered in
  its place). `op` and `seq` as today, stored under `sha256(user ":" op)`
  with `user_id` and `stmt`; a repeat whose statement differs from the
  stored one is answered `code: "retry_diverged"`. Since a BEGIN statement
  is refused, a client's transaction is opened and ended by frames:
  `{pass, r, c, tx: "begin" | "commit" | "rollback"}`, answered with `cmd`
  `BEGIN`, `COMMIT` or `ROLLBACK`. Every transaction a function opens
  carries the person's settings, as `tables` sets them (`SET LOCAL
  homeroom."user"`, `''` for a guest, and `SET LOCAL homeroom.role`, from
  the pass's own claims; the role stays `<db>_fn`): a client's `begin`, a
  statement with an `op`, and a statement sent outside a transaction, which
  runs in one of its own (`BEGIN` and the settings, the statement and
  `COMMIT` in one flight, under the 30 s statement limit as before; a
  batch's plain reads each so, in order, so a read that fails ends only its
  own). A row a function inserts thus gets the caller as `owner_id`
  through the column's default (NULL for a guest), unless the function
  sets it. Being LOCAL, the settings end with their transaction: nothing is
  left on a connection for the next request. The function host's records, kept in
  `_ops` at seq −1 and −2 under the same key: `{pass, r, op, rec: "get"}`
  answers `{"start": …, "answer": …}` (null when not kept); `{…, rec:
  "start" | "answer", v}` keeps `v` unless one is kept already and answers
  `{"v": <the kept one>}`.
- `erase`: statement and client frames (no batch, no `op`), as `<db>_fn`,
  every statement checked (no MERGE). The platform sends B10's statements
  in one client, between `tx: "begin"` and `tx: "commit"`, under the
  `migrate` scope's timers (below). A statement sent outside a client runs
  in a transaction of its own, so the same limits apply to it.
- `migrate`: `{pass, r, s, p, seq}`, one statement a frame, run as
  `<db>_mig` (`SET LOCAL ROLE`, after `BEGIN`), committed on its own with a
  `statement_timeout` of 300 s and recorded in `_homeroom_schema` as
  `(kind 'migrate', decl, seq, stmt)` in the same transaction. `<db>_mig`
  holds what `<db>_fn` holds, plus SELECT and INSERT on `_homeroom_schema`;
  `<db>_fn` has no grant on it, so a function can neither read a record
  nor forge one that would make a later run skip a statement. Asked again for a `(decl, seq)` already recorded, it answers
  `{…, "done": true}` without running it, or `retry_diverged` when the
  statement differs: a release that failed halfway resumes where it stopped.

**`_ops`.** The platform makes it (contract section 4); the service never
creates or marks it on a new-framework database. Rows older than an hour
are deleted at most once an hour per database, on a connection of its own,
when a write is stored.

**Timers.** The service cuts each statement at 30 s, besides Postgres's
own `statement_timeout`. A client's transaction is ended 10 s after its
BEGIN, idle or mid-statement: the statement is cancelled, the connection
dropped (Postgres rolls back), and the client's next frame answered
`code: "tx_timeout"`; the frame after it opens a new client. Under
`migrate` and `erase` a statement may run 5 minutes (the service raises
`statement_timeout` inside the transaction), and an erasure's transaction
is ended 5 minutes after its BEGIN instead of 10 s; a migration's
transaction is one statement and its record. Postgres still ends a
transaction left idle for 15 s (`WASM_IDLE_TX_TIMEOUT_MS`), so the
platform sends an erasure's statements without pauses. Clients holding a transaction take at most
`PER_APP − 2` of a database's connections (at least one); one more waits up
to 10 s and is then refused, so table reads and single statements keep
theirs.

**Change signals.** After a COMMIT whose statements changed an app table's
rows (an INSERT, UPDATE, DELETE or MERGE with a row count above 0 on a
table whose name does not start with `_`; a writing WITH always counts),
the replica signals the database on its watch port, once for the commit.
Writes to `_ops` and `_homeroom_*`, a stored answer and a rollback never
signal. A database's signals come only from the replica that holds it, the
one the ranking in `common` (`rank`) picks.

**Watch port** (`DSVC_WATCH_PORT`, 3001), same framing:

- `{pass, sub: "<db>"}`, scope `watch` or `fn` naming that database:
  answered `{"sub": db, "exp": …}`, or `{"sub": db, "e": …, "code":
  "pass"}`. `{unsub: db}`: answered `{"unsub": db}`.
- Then `{"db": db}` after each commit that changed its rows, and
  `{"unsub": db, "e": "pass expired", "code": "pass"}` when the pass that
  subscribed expires: subscribe again with a fresh one.

Error codes besides SQLSTATEs and `pass`: `refused`, `retry_diverged`,
`tx_timeout`. `{ctl: "stats"}` adds `checks_refused`, `tx_cut`,
`revokes_missing`, `signals`, `watch_subscriptions` and
`watch_connections`.

## Production

An admin lists the apps whose production is served from the runners (Admin ›
Wasm runtime; `src/services/wasm-production.js`, table `wasm_production`).
A listed app's production address goes to the runners, with its own
production database, while its container sleeps; nothing about the app's
code or data changes. The list is meant for apps that passed the
side-by-side check (`app-reviews/wasm-bench`), at most 20.

**Its own pool.** Production has runners of its own
(`usernode-wasm-prod-runner`, `KUBERNETES_WASM_PROD_RUNNER_REPLICAS`, 2 by
default, one a Kata node beside the previews' one) and a data service of its
own (`usernode-wasm-prod-data`), made only where Wasm in production is on.
No preview (a member's unvoted change) ever runs on them, and they build
only production commits, which the group has voted for. What escapes a
module and the walls around it on the previews' runners finds no production
pass, key, module build or data service there; it stays among previews, as
before production existed. Each runner serves one side: it is started with
the previews' pair of settings or production's, never both
(`config.rs` `side_of`), and checks passes with that one key alone. The
platform reaches production's runners with a token of their own,
`hex(HMAC-SHA256(<production pass private key, PKCS#8 DER>,
"usernode-wasm-prod-runner-token"))` (`wasm-production.js` `runnerToken`),
which no previews' runner can derive; the module reads take either token.
Production's runners never take test hooks.

- **Switching on.** The `wasm-production` clock job (every 30 s) hands each
  listed app's production commit (`apps.main_sha`) to a switch: a fresh
  checkout, its declared secrets checked (an app that needs one with a value
  stays on Node: the runners have none), its server code read for what the
  runtime does not give it yet (`src/services/wasm-compat.js`: `Intl`,
  timers, files the image build makes, and the rest of "What differs" above; an app that uses one stays on Node,
  with which and where), the stylesheet made by the running
  container, the module built by production's runners, the app's Wasm login made, and
  the release's setup run against the production database. Only then does
  the row say `wasm`; the gate's cache and the platform's are let run out
  (11 s) before the container is put to sleep. A failure anywhere leaves the
  app on Node, says why on the admin page, and is not tried again for that
  commit until a release or Try again.
- **Releases.** A release of a switched app deploys its container asleep (0
  replicas, with the sleep mark), and the job builds and sets up the new
  commit on Wasm, through the same checks. Until it has, the previous
  module keeps serving. If it fails, the app goes back to Node: the row says
  `node` with why, the container is woken, and an unexpected event
  (`wasm_fell_back`) is recorded, which the full admins are told of at the
  first one (`platform-incident-alerts.js` `KIND_THRESHOLDS`, within the
  sweep's five minutes), not in the next day's digest.
- **One runtime at a time.** While an app is on Wasm its container's wake is
  refused, the idle sweep does not wake it, and a container found running
  is put back to sleep. Removing the app from the list routes its address
  back to the container at once and wakes it.
- **The platform's settings.** A production pass carries what the app's
  container gets from its tokens (`wasm-production.js` `platformEnv`): the
  AI proxy and the platform API (`USERNODE_LLM_PROXY_*`,
  `USERNODE_PLATFORM_API_*`, one token), file storage
  (`USERNODE_STORAGE_*`) and the groups API (`USERNODE_GROUPS_*`). Their
  addresses are the platform's in-network ones, and production's runners let
  an app's calls through to those four paths alone (`fetch.rs`
  `PLATFORM_APP_PATHS` on `WASM_PLATFORM_URL`: the platform's own scheme,
  host and port, no redirect followed); every other private address stays
  closed, and the cluster's policy for production's runners opens the same
  paths and nothing else. The platform answers them as it answers the
  container: the call comes from inside the cluster, with the app's token.
  A pass travels from the gate to a runner only, never to the browser, and
  the runner hands the app its `env` and nothing else of it. The previews'
  runners get none of this: a preview's twin gets no token, as a staging
  container gets none.
- **The platform's own calls** to a switched app (the shell probe, an
  account's erasure request, the design bot's read of its built
  stylesheet) go to production's runners as the gate sends a visitor's: a
  pass naming its module and database, and an operation ID for a write
  (`application-runtime.js` `productionTarget`). Its sleeping container
  would answer nothing. They reach the runner the gate sends the app's
  database to, read from the runners' headless Service, so a write such as
  an erasure reaches the runner holding the app's live updates; the runner
  Service only when no runner is listed.
- **The modules a row names** (its module and the one before) are kept by
  the module sweep.

**Its own key and its own data service.** Production passes are signed with
`WASM_PROD_PASS_KEY`, which the platform refuses to use if it is the
previews' key. Production's runners check a pass against
`WASM_PROD_PASS_PUBKEY` alone, and the previews' against `WASM_PASS_PUBKEY`
alone; each side's passes may name only its own kind of database, and each
side's frames go only to its own data service. The production data service
(`WASM_DATA_MODE=production`, Deployment `usernode-wasm-prod-data`) holds
only the production key's public half and the production secret, accepts
only passes naming a production database (`app_<slug>`, at most 57 bytes,
never a name the preview side builds: `common` `is_production_db`, the same
rule as the platform's `isProductionDb`), and refuses every preview pass. A
leaked preview pass, key or secret therefore opens no production database.

**Its own login per database.** The platform never changes the container's
`<db>_owner` login or its password (the app's own SQL can, on Wasm as in its
container: `ALTER ROLE CURRENT_USER PASSWORD` is open to every login). The
platform makes `<db>_wasm` (`db-manager.js` `ensureWasmLogin`): LOGIN,
NOINHERIT, a member of `<db>_owner` WITH INHERIT FALSE, SET TRUE, with
CONNECT on that database (and, as every login, on the server's `postgres`
and `template1`, which hold no app's data), its own settings cleared, and
password `hex(HMAC-SHA256(WASM_PROD_DB_SECRET, db))`. The production data
service logs in as it and becomes the owner (`-c role=<db>_owner`), so what
it creates belongs to the owner as the container's would. While Wasm does
not serve the app, and is not about to, the login is closed (NOLOGIN: the
`wasm-production` job closes it within 30 s of a fall back or of the app
leaving the list, and a switch opens it again), so the secret opens only the
apps Wasm serves. It is dropped with the database.

| Variable | Where | |
|---|---|---|
| `WASM_PRODUCTION` | every platform Pod (chart `config.wasmProduction`) | `on` to serve listed apps; anything else sends them all back to Node |
| `WASM_PROD_PASS_KEY` | every platform Pod (`secrets.wasmProdPassKey`) | Ed25519 private key (PKCS#8 PEM), not the previews': the web Pods' gate signs with it |
| `WASM_PROD_DB_SECRET` | the conductor only (`secrets.wasmProdDbSecret`) | 32 characters at least, not `WASM_DB_SECRET`: every switched app's login derives from it |
| `WASM_PROD_PG_HOST`, `WASM_PROD_PG_PORT` | platform (`config.wasmProdPgHost`) | the main Postgres the production data service reaches (5432) |
| `KUBERNETES_WASM_PROD_RUNNER_REPLICAS` | platform (`config.wasmProdRunnerReplicas`) | production's runners, 2 by default: one a Kata node, so no more than the Kata nodes |
| `WASM_PROD_PASS_PUBKEY`, `WASM_PROD_DATA_ADDR` | production's runners | in place of `WASM_PASS_PUBKEY` and `WASM_DATA_ADDR`, from production's Secret (`usernode-wasm-prod-keys`), with its own `WASM_RUNNER_TOKEN` |
| `WASM_PLATFORM_URL` | production's runners | the platform's in-network base URL (`PLATFORM_INTERNAL_URL`), whose addresses for apps an app may call |
| `WASM_DATA_MODE` | data service | `preview` (the default) or `production` |

Production also needs `WASM_PREVIEWS`' runners, `APP_GATE` and production
sleep. A switched app is served where those and the pass key are set
(`servingState`, every platform Pod); apps are switched where the secret and
the database address are set too (`deployState`, the conductor). A
conductor without them puts every switched app back on Node, with why on the
admin page, and the gate follows the list.

## Images

`Dockerfile.runner` (the runner, esbuild 0.28.2, the two
engines built from `plugin/` with WASI SDK 24.0 and their preludes from
`intl/` with the FormatJS packages pinned by `intl/package-lock.json`, the
guest, the stylesheet
guest built from `stylesheet/` with its packages pinned by
`stylesheet/package-lock.json`) and `Dockerfile.data` (the data
service; its build stage installs `libclang-dev`, which `pg_query`'s
bindgen needs), both with build context `runtime/wasm`, no build target. Javy
9.1.0 is in the `tools` stage only: it makes the engines ready
(`javy init-plugin`) and compiles the stylesheet guest, and the runner
image takes their output and not Javy. Built by
`.github/workflows/build-kubernetes-images.yml` as the `wasm-runner` and
`wasm-data` components (linux/amd64; they build on arm64 too). The runner image also carries
`analyzer.wasm`, the functions build's reading: acorn, pinned by
`runner/analyzer/package-lock.json`, bundled in a Node stage and compiled
by Javy in the `tools` stage, as the stylesheet guest is. Debian trixie
slim, base images pinned by digest, tool downloads by version and SHA-256.
Both run as UID 1000 and listen on `PORT` (3000). Runner pods have no init
container: work in an init container kills a Kata VM 45 s in (measured on
the cluster, 27 Nov 2026). The engine is per image architecture: a module
built by an arm64 runner is refused by an amd64 one.

The Rust binaries are built with `cargo auditable` and esbuild is compiled
from source, so the image's SBOM lists their crates and Go modules.
**Known gap: Javy.** Its CLI is the prebuilt release binary, pinned by
SHA-256, used while the image is built; what it contains (Wasmtime, Wizer)
is invisible to the scan of the stage that runs it.
Building it from source with `cargo auditable` was tried and stopped: the
9.1.0 CLI's `build.rs` embeds `target/wasm32-wasip1/release/plugin.wasm`,
so the plugin must be built first for wasm32-wasip1. The plugin itself is
now built from source (`plugin/`, its crates pinned by `plugin/Cargo.lock`),
but as a Wasm file, not a binary the scan reads, so its crates are not in
the SBOM either. The same holds for the stylesheet guest: Tailwind,
PostCSS and the rest of `stylesheet/package-lock.json` are inside
`stylesheet.wasm`, and the Node stage that bundles them is not in the
image.

## Tests

- `cargo test --workspace`: the pass (signing, refusals), the twin
  database's name and password, frames (the guest's, and between the
  runner and its app processes, with their limits), the module cache's LRU
  and its checks, result encoding, transaction statements, the build's file
  rules, the warm pool (binding, busy means fresh, recycling, letting go
  after an error, least recently used, idle, the memory budget and its
  default), app state (times to live, each app database's own, `incr` once
  per resent request and never past a finite number, the caps, clear on
  any write, a miss that raced a write, one computation for concurrent
  misses, scopes, `del` of every entry of a key, a value too large to keep,
  each module's own entries and an old one's end, a quiet spell), live
  updates (which answers are kept open, which writes
  announce, batching, heartbeats, a stream's age, a page that goes, the
  limits), a CPU quota in CPUs, the clocks to the
  millisecond, the slow lane (a run moves to it and finishes; an app over
  its budget starts there) and, on Linux, the lockdown: a sealed process
  keeps memory, time, randomness and stderr, and is killed for opening a
  file, a socket, ptrace, `process_vm_readv` or a new thread. Module
  format 2: the meta's versions, the sections, the runtime id (the same
  inputs give the same id; one guest file changed gives another), the
  wrapper against Javy's own output (base and Intl), failure memory's
  times and bound, a module of this runtime used as it is, another's made
  again, a made module checked, a version 1 module made again, and a
  check's queries refused. The new framework: the pass's new scopes and
  fields and their rules, old passes unchanged; the replica ranking pinned
  to the runner's; the statement check (what passes, a long list refused,
  SELECT INTO anywhere, writes and writing WITHs found); logins, roles and
  the revoke list; operations bound to the person; the watch port's
  subscriptions, signals and expiry. Functions on the runner: names, the
  declarations read (the grocery fixture), who may call, the input checks,
  answers and their records, a repeat waiting for a call in flight, the
  declarations fetched (refused, a wrong hash, a 404) and kept; the
  build's function files and refusals; the watch (only an app with
  `'clear'` entries, the newest pass, a signal, an expiry).
- `runner/analyzer`: `node --test analyze.test.js` (writes inside and
  outside `db.tx`, reads, a writing WITH).
- `dsvc/test/pg-check.sh` (Docker, node and cargo; `PG_VERSIONS`,
  `TOOLCHAIN=+1.97.1`): the data service against `postgres:17` and
  `postgres:18` (`max_locks_per_transaction` 1024), on a new-framework
  database made by hand as the platform makes one (roles, tables with
  policies, the revokes as the superuser): the tables sequence as a member,
  a guest, a row's owner and an admin; the statement check's refusals; SET
  ROLE through `set_config`, `pg_settings` and `query_to_xml`, session
  advisory locks, large objects and `setseed` refused; a missing revoke
  refuses the database; two repeats of one write at once give one row and
  one answer (without the lock, one of them fails on the unique rule);
  `retry_diverged` and the
  records; a function's transactions carrying the caller (`owner_id` by
  default or set by the function, a guest's NULL, a failed batch read
  ending only its own) and nothing left on a connection afterwards; the
  10 s cut, idle and mid-statement; the pinned share; signals
  only for changing commits; erase, past 10 s and under 5-minute limits;
  migrate as `<db>_mig`, resumed, its records closed to functions; a
  revoke missing for `<db>_mig` alone, and a database without that role,
  refused; production mode's login. It also builds the base commit's data service (`BASE`, `WORK`
  keeps it) and checks that an old twin's answers are the same, byte for
  byte.
- `test/e2e.sh` (Docker and node on the host; `SKIP_BUILD=1` reuses the
  images, `KEEP=1` leaves them up): Postgres 17, the data service, three
  runners, a stand-in module endpoint (`test/module-server.js`: it serves
  `made/<sha>.<runtime>` when one is kept for the runtime asked, and
  refuses a query string as the cluster does), and each starter on Node beside it.
  It generates the `grocery-list` and `signup-shifts` projects with the
  platform's own generator (`src/services/template.js`), builds them
  through runner A (the grocery list's stylesheet made by the runner, the
  sign-up sheet's sent beside the source; small projects for a stylesheet
  the runner does not make, one it cannot, and a config that makes a host
  call), sets them up through runner B (which fetches the modules by
  hash), compares every answer of a walkthrough per app with the Node twin
  (signed in, as another person, signed out), kills runner A after a commit
  (a write, and a transaction) and resends to B with the same operation ID
  and `x-usernode-resend` (the kill hook sent again, and ignored),
  races 20 people for a sign-up sheet's last place on both twins, and checks
  outside calls (they overlap), timers, crypto, the time limit, the
  private-address guard and an event stream; the two engines: a project
  that names `Intl` is built against the engine with it and formats as
  Node (dates, numbers, plurals, sorting), one that does not gets the
  other, where `localeCompare` sorts as Node and a `toLocaleString` named
  at run time throws. Then the app processes: each
  forbidden test hook kills its app's process (SIGSYS) and `exit-process`
  ends it, while another app's request in flight is answered and the app's
  next request gets a new process; and with runner A held to one CPU
  (`docker update --cpuset-cpus 0`), a quiet app's 50 requests a second
  beside another app's four loops (`neighbour` in the summary). Then
  runtimes: runner C runs image B (`RUNNER_IMAGE_B`, the tree with one
  adapter changed, so another runtime id) on production's side with a dead
  data address. The runner's wrapper equals Javy's for a real bundle on
  each engine (Javy run from the `tools` stage, `TOOLS_IMAGE`); C serves A's
  module made again (the changed adapter answers, a required dotfile comes
  from `usernode.inputs`), asking with `x-wasm-runtime`; after a restart it
  takes the made module the endpoint keeps without making it again; a
  wrong made module is refused and the module made on the runner;
  `/_wasm/check` answers the module on A and a made one on C (`started`),
  200 `inconclusive` for a start that throws or exits only after a read got
  no rows, and 422 for a start that throws before any read (with what it
  printed), exits, makes no app (even after a read) or runs past its time
  limit after a read; a
  failure is remembered. `OLD_RUNNER_IMAGE=<image>` adds a runner from
  before format 2: its version 1 module is made again on A and answers as
  there, and one whose bundle read a dotfile is refused naming it. Last,
  the platform's own `src/services/wasm-runtime.js` against these runners:
  `moduleMeta` and `moduleRuntime` read A's and the old runner's modules,
  and `checkModule`, with production's runner token as the platform derives
  it (runner C runs with that token), takes C's answers: started (the app
  id it sends reaching the app), inconclusive with its reason, refused, a
  module for another runtime refused, and a version 1 module made again.
  Then a framework-2 project (`test/functions-e2e.js`, alone with
  `ONLY=functions`): a twin made as the schema step makes one (its own
  login, `_fn`, the revokes) with two hand-made tables, and four functions
  built through runner A with the declarations in the headers (the
  platform's own `src/framework2/declarations.js` writes and hashes them;
  the stand-in endpoint serves them): the warning for two writes outside
  `db.tx`, the engines, and each refusal by name; who may call and the
  input; 20 people racing for a shift's last place across runners A and B,
  one winner; runner A killed right after a call's commit and the call
  resent to B (one write, the answer kept); a repeat on another path (409
  `retry_diverged`, nothing more written); one operation twice at once;
  `fetch` throwing; `ctx.ai` inside `db.tx` throwing and outside it
  reaching a stand-in proxy with the app's and the person's tokens (never
  another person's) and the call's own `fn` pass, which the function
  cannot read; a browser's `x-homeroom-answer` never read and never sent
  back; and a cached read on A dropped by a write through B (the watch
  signal).
  Prints a JSON summary.
  - `WW_SRC=<checkout>` adds World Weather (somebody else's code: its Node
    twin runs only in a container of its own, unprivileged, on its own
    network, with a read-only copy of the source). Its outside services are
    stand-ins (`test/mock-providers.js`) under the real host names
    (`--add-host`, and a test certificate authority both twins trust), so
    its code is not edited. Differences that are known (a list sorted by
    `localeCompare`) are reported under `known_differences`, not failed.
  - `BENCH=1` (`BENCH_SECONDS`, 20) also measures, at 50 requests a second,
    each side's wall time and CPU per request from its containers' cgroups:
    the grocery list's read and World Weather's routes. And the runner's
    memory per app (PSS of every process in its container, read as root;
    20 grocery-list apps, 10 World Weather apps, each its own process) and
    each new app's first request against its second.
  - The runners run with warm instances, as by default (runner A recycles
    after `WASM_WARM` requests, 200 unless set; runner B every 3,
    `WASM_WARM_B`): the walkthroughs, kill test and race, plus checks that
    an app's globals last between its requests, never reach another app,
    database or environment, start empty after a recycle and after an
    error, and that a busy instance is not waited for (the request runs in
    another instance). `WASM_WARM=0` runs both with a fresh instance per
    request instead, and checks that nothing lasts.
  - App state (`state` in the summary): the checks the Node copy passes
    too (`test/state-checks.js` on `test/state-app.js`): each press, then
    a reload, answers the new count; only a write that succeeds clears; a
    cached read that raced a write does not keep the old rows; five
    concurrent misses compute once; a computation that fails is not kept;
    a value too large to keep is answered; a `'keep'` entry outlasts writes
    and `del` removes it; a write outside `/api/` clears; `'user'` and
    `'signed-in'` entries; values are copied; every refusal in the same
    words; a time to live ends. Then what only the runner has: the reloads
    reach several warm instances, a resent `incr` counts once, and the
    values outlive the app's process.
