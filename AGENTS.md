# Coding-agent project guidance

## Scope of this guidance

These instructions govern only files inside the
`Usernode-Labs/social-vibecoding` Git worktree. Every path below is relative
to this repository's root; a same-named path in a separate repository does
not inherit the rule. When a task opens or clones another repository, use
that repository's own agent instructions for its files instead of applying
this file to them.

Some coding agents retain the repository-instruction chain from where a task
started. If a task started in this repository and the work moves to an
unrelated repository, do not carry these instructions across that boundary.
Make sure the agent has loaded the other repository's own guidance; if it
cannot refresh repository context in place, start a fresh task rooted there
before editing it.

## Check that this checkout is current before you read or write code

- **The code in front of you may not be the code that runs.** Sessions are
  often started on a user's fork, and a fork's `main` can sit hundreds of
  merged pull requests behind `Usernode-Labs/social-vibecoding` main.
  `git fetch origin` cannot tell you: it compares the fork with itself. This
  applies before you *read* code to answer a question about how the platform
  behaves now, not only before an edit. An answer read from a stale checkout
  describes a version that may no longer exist.
- **Check against the canonical repository, not against `origin`:**

  ```sh
  git fetch https://github.com/Usernode-Labs/social-vibecoding main
  git merge-base --is-ancestor FETCH_HEAD HEAD && echo current || echo behind
  ```

  `behind` means HEAD does not contain the canonical main. To answer a
  question, read the canonical code instead: `git show FETCH_HEAD:<path>` or
  `git grep <pattern> FETCH_HEAD`. To change code, follow the next section:
  the base commit comes from the work order or `proposal_start`, never from
  merging `FETCH_HEAD` yourself. With the Homeroom connector,
  `get_checkout_status` answers the same question.
- **A session-start check runs this for you.**
  `.agents/hooks/upstream-drift.js` runs when a Claude Code session starts
  (`.claude/settings.json`), on the first prompt of a Codex session once its
  project config has been generated, and in OpenCode through
  `.opencode/plugins/`. When HEAD is behind, it puts a notice in your
  context; act on it. The notice covers instructions too: a behind
  checkout's own `AGENTS.md` and `.agents/skills/` are as old as its code,
  so read main's copy of a skill (`git show FETCH_HEAD:.agents/skills/<name>/SKILL.md`)
  before following it, and with the Homeroom web connector connected use
  `prepare_work` and `submit_work`, never the CLI or its login. It also has
  you tell the user, once, that syncing their fork (next bullet) fixes this
  for later sessions; never sync or pull for them unless they ask. It is advisory: offline, or in a Homeroom hosted worker
  (which sets `SOCIAL_VIBECODING_DRIFT_CHECK=off` because the harness fixes
  its base), it stays silent. Silence is therefore not proof the checkout is current: when
  the answer depends on current behavior and you have not seen a verdict,
  run the two commands above.
- **A fork gets the check only once it contains it.** A fork cut before the
  check existed has neither the hook nor this section. Syncing that fork's
  `main` with the canonical one once fixes it for every later session.

## Know your base commit and create its work branch before you write code

- **This checkout can be a fork whose `main` is far behind the platform
  repository, and nothing in it says so** (the section above shows how to
  check). A session dispatched onto a ready-made branch inherits whatever
  commit that branch was cut from. Once
  that was ~190 merged pull requests behind the commit the request itself
  described: the files it named had moved, `src/services/mcp-charter.js` did
  not exist yet, and the drift surfaced only because the request happened to
  quote a SHA. **Do not assume the branch you were handed is based
  correctly**, and do not reach for the fork's default branch as the base —
  that is the thing most likely to be stale.
- **Choose the proposal workflow before resolving the base.** For a native
  locally authored proposal, follow `usernode-proposal`: resolve the app and
  exact base through the authenticated Homeroom API, then use `proposal_start`
  and the platform-managed commit upload. This path needs no personal GitHub
  link and no `prepare_work`. That tool prepares an external fork contribution
  and requires GitHub identity for that different workflow; do not call it
  merely to discover a native proposal's base. When only the hosted Homeroom
  connector is connected, that connector path is the one to take: do not set
  up the CLI to reach `proposal_start` (see `usernode-api`, which keeps the
  connector first for every Homeroom call).
- **Establish the base commit before the first edit.** Use an already supplied
  work order or guided hand-off's `Base commit:` when present. For a new native
  proposal, use the exact canonical revision resolved through Homeroom as
  described in `usernode-proposal`; a verified API result is sufficient and
  does not require another user confirmation. Ask only when no trustworthy
  exact revision can be resolved or the user has requested an ambiguous base.
  Inspect the current checkout with
  `git status --short --branch`, `git rev-parse HEAD`, and
  `git rev-parse --abbrev-ref HEAD`; compare all forty characters of `HEAD`.
  This is the check step 2 of the `usernode-proposal` skill already makes,
  hoisted here on purpose: a skill body loads only when a task selects that
  skill, so a session that arrives on a branch somebody else cut never reads
  it.
- **Never implement or commit proposal work directly on `main`, `master`, or
  another default branch.** Unless the harness already supplied a dedicated
  non-default branch at the exact base, create and check out a uniquely named
  proposal branch at that SHA before editing:

  ```sh
  git switch -c <proposal-branch> <40-character-base-sha>
  git rev-parse HEAD
  git rev-parse --abbrev-ref HEAD
  ```

  Work and commit only on that branch. If the base object is missing locally,
  fetch that exact SHA and repeat the switch; never substitute a branch tip.
- **A mismatched `HEAD` is a reason to branch from the known base, not to merge
  or rebase the default branch.** Creating the proposal branch from the exact
  SHA leaves commits on the previous branch untouched. If switching in place
  would overwrite tracked changes, preserve them by using an isolated
  worktree or stop and ask before moving them. Which commit a proposal is
  diffed against decides what the group is voting on; a wrong base is caught
  only at submission, after the expensive work is already done.

## Shared task workflows

This repository keeps conditional procedures as portable Agent Skills instead
of loading them for every task. The canonical copies live in
`.agents/skills/`; `.claude/skills/` links to that directory for Claude
Code discovery. OpenCode discovers `.agents/skills/` directly, so it does not
need a duplicate skill tree; its project plugin entry points under
`.opencode/plugins/` link back to the canonical adapters in `.agents/hooks/`.
Use the matching skill whenever its description fits:

- `usernode-api` — inspect or change Homeroom app/platform state.
- `usernode-proposal` — run a locally authored native proposal through
  staging, checks, and optional promotion from an agent on the user's own
  machine. This skill does not apply inside a Homeroom hosted worker:
  that worker commits on its assigned branch, declares its visible changes
  with its supplied tool, and leaves push, PR, and staging to the harness.
- `react-shell-migration` — convert a legacy-owned shell region to React.
- `mobile-push-testing` — verify push delivery through a real phone.

`CLAUDE.md` imports this file for the always-on repository rules below.
Claude Code, Codex, and OpenCode load the full workflow bodies only when a task
selects a skill.

## Read the interface documents before you change what people see

Before you change anything people see, read the document that applies, and
change a rule in the document that holds it:

- `docs/agents/interface-design.md`: "One language, two surfaces — keep the
  boundary", "Type and colour on the platform shell — one scale, one
  accent" (rows, one tag, small caps, cards, one accent, "say it in words",
  one pill), each page's own look, the shell's dialogs and
  "The console is React — add a section the same way".
- `docs/agents/product-map.md`: every screen and place, and the file that
  draws it.
- `docs/agents/brand.md`: the palette, type, logo, voice and the four
  design references a new design starts from.

A code comment that cites `AGENTS.md` by one of those names means that
document. Keep this file under 32 KiB (`tests/agents-md-size.test.js`):
Codex cuts AGENTS.md there by default, so a rule past it never reaches a
Codex session. Guidance for one area goes in that area's document.

## Run the suites that pin what you changed; leave the whole suite to Homeroom

- **The platform runs everything on every submission.** `npm run lint:sql`,
  the full unit suite (`npm test`) and every declared `dapp.json` check run
  against the submitted commit in a clean container, and they gate the merge.
  A local run of all 19,000+ tests duplicates that, minutes at a time, and
  one hung test once held such a run open for an hour with no failure in it.
  The local run's job is narrower: to know, before you submit, whether the
  files you touched still satisfy the suites that read them.
- **`npm run test:changed -- --base <40-character-base-sha>` runs exactly
  those.** It diffs the working tree against the base commit (committed,
  staged, unstaged and untracked alike), maps each changed file to the suites
  that name it — tests here read their sources by path — plus the suites of
  the files that import a changed module under `frontend/` or `src/`, and
  runs them with the `test` script's own preload, flags and timeout.
  `--list` prints the mapping and the command without running; `--files a,b`
  names the changed files yourself. A changed file no suite names is printed
  as such: for a screen, that is the test that does not exist yet; for shared
  code, it is the cue below. It also runs, on every change, the few fast
  whole-tree guards that name no file (icons, inks, em dashes, the admin
  console's registry, …). A guard opts in with a
  `// test:changed: always (…)` line; mark a new one only if it is fast.
  A suite that reaches a file only through a chain of modules declares it
  with a `// test:changed: when <path> (…)` line, and a change to that file
  or anything under that directory selects it: the design-guidance suite
  declares `src/prompts/design-guidance.md`, because it reads that guidance
  through `services/prompts.js`.
  A new `tests/*.test.js` needs its entry in `tests/baselines/test-durations.json`
  (`npm run test:durations -- --add <file>`); test:changed reports one that is
  missing and the unit suite fails on it.
- **Run `npm test` only when shared code moved and the mapping cannot see
  who depends on it** — a `public/js/**` module other modules reach through
  a global (the mapping runs the suites that name the module, not those of
  its callers), `app.css`, a primitive many screens draw with. After a check
  fails on the platform, re-run the failing suites and the ones for your fix,
  not everything.
- **A hang is a failure, not a wait.** `npm test` runs with
  `--test-timeout=180000`, which bounds every test and every file as a whole
  (the slowest file takes about twelve seconds); a test that never settles
  fails after three minutes instead of holding the summary open.

## Schema changes need a tracked migration

`src/db/migrations/` is the SQL source of truth. Add a SQL file named for
what it does (no number: the manifest's order is the history's), then run
`node scripts/record-schema-migration.js <name>` to append its checksums.
When `manifest.json` conflicts with main's, never merge it by hand: run
`node scripts/record-schema-migration.js --onto origin/main` after the merge
or rebase. Never edit, reorder or delete applied files or the immutable
baseline. Reference inserts live once in `src/db/reference-data.js`.
`src/db/schema.sql` is generated and ignored: never edit or commit it.
`npm run build:schema` regenerates it; npm test/start/dev and image builds do
this automatically. See `docs/database/schema-migrations.md` for adoption,
transaction boundaries, preview compatibility and PostgreSQL checks.

## Declare visible changes for before/after shots

Every proposal that changes something people can see gets before/after shots.
A hosted worker declares its changes with its supplied tool. An
external agent sends the same version-1 object as `visibleChanges` on
`submit_work`. Homeroom's shots agent then follows each declared change on
the exact before and after builds and saves what it sees: a still for each
screen size and side, plus a short clip of each side for
`animation: "motion"`. People look at the shots to judge the change. There
is no replay plan to write and nothing to verify locally.
`docs/proposal-visuals/before-after-shots.md` describes the whole flow.

- Declare one to three changes, each as a person would say it, with the real
  `startPath` and `steps` that reach it and the persona and screen sizes
  it needs. Declare only a state you actually reached in the running app.
  Changes that show on the same screen are one declared change: name
  everything that differs there in its claim, and one screen of shots shows
  it, outlined where it differs.
- Declare `intent.shot` on every change you can: a real `path` that opens
  the state, a `target` that is a stable id or `data-*` selector matching
  exactly one element, and at most 5 `actions` (`{click:{role,name}}`,
  `{click:{selector}}`, `{fill:{selector,text}}`, `{press:key}`,
  `{scroll:{selector}}`). Homeroom then shoots it in seconds with no model;
  the steps stay, for people and as the fallback.
- Add `intent.hints` when you learned something the shots agent would
  otherwise have to rediscover. `setup` names data to create through the UI
  first, `expectText` gives short text that shows the state was reached, and
  `focusTarget` locates the element to point at. Hints guide; they are never
  executed.
- Another project's app does not run on Homeroom's copies: `/app/<slug>`
  shows "App not available" on both sides. A change seen around a running
  app (the bar, the frame, the side menu beside it) declares
  `startPath: "/app/@shots-app"` with persona `member`, and each run opens
  its own app, "Homeroom shots app", there
  (`docs/proposal-visuals/before-after-shots.md`, "A running app on
  Homeroom's copies").
- If a fresh staging copy lacks the state a change shows, seed it in the same
  proposal (`src/db/migrate.js`, idempotent, obviously fake): it reaches both
  copies when main's schema can hold it. A seed that needs a table or column
  main lacks reaches the after copy only. Seed rows for the shots' fixture
  accounts (`usernode-capture` is the member) and fake people, never a signal
  the code reads to decide something, and a bot's reply as the stored message,
  never asked for. A change to a state that already existed can be seeded in
  its own proposal too.
- `impact: none` applies only when no user-visible state changes. Changed
  text, counts, loading, error, and status states need a `ui` change even if
  the code reuses existing markup and styles. If a required state can be
  neither reached nor seeded, report that blocker instead of declaring `none`.
- For an error state caused by a failed API request, declare
  `intent.controlledFailurePath` as one exact same-origin `GET /api/...`
  path, and make the first `intent.steps` entry exactly
  `Controlled test: deliberately block the declared API GET on both revisions.`
  The shots agent blocks that request on both builds, and people see the
  controlled-test label. Do not use this for a normal success state.
- For a state a helper model's answer brings (a suggested name, title,
  short description or summary), declare `intent.controlledReply` with the
  exact same-origin `/api/` path, `GET` or `POST`, and a JSON body of at most
  16 KB, and make the first `intent.steps` entry exactly
  `Controlled test: the declared request's answer is a fixed reply on both revisions.`
  The browser answers that one request with the body on both builds, so
  neither build carries a fake and no model is spent. A change declares
  either this or a controlled failure, never both. If the after build never
  sends the request, the change is shown as skipped.
- A change the shots agent cannot reach is shown as skipped with its
  reason, and the other changes still publish. A change it could only show
  in part is published with its note ("Not in these shots: ..."). Either way,
  better steps or hints, then "Take the shots again", is the fix. Declare
  steps that reach the claimed state as written: a search with one match
  that opens the result directly, for example, never shows the result list.

## Communities own projects — name them the way the screen does

- **Internally the container is a `community`; on screen it is named by its
  audience.** Every app belongs to exactly one community (`apps.community_id`,
  the "Communities" block at the end of `src/db/schema.sql`,
  `src/services/communities.js`), and a community is what people join.
  People see it by its audience — **Just you** (`solo`), **Private
  community** (`invited`) or **Public community** (`open`) — and what it
  owns are **projects**. Use "project" in user-facing copy where the app is
  the thing being built; keep "app" where it is the thing being used (the
  App tab, Pinned apps).
- **A channel is what people said.** A project's channel lives on its page,
  not in Messages, and #general is the Homeroom community's channel; Messages
  is people and agents. Homeroom writes no activity (a proposal put up for a
  vote, a merge, a check verdict, a setting changed) into a project's channel
  or #general. `ws.sendSystemMessage` writes nothing without a thread, so a
  new platform line names the proposal's, request's or decision's own thread
  (`{ type: 'session' | 'issue' | 'governance', ref }`) or is not written.
  Homeroom bot answering somebody who mentioned it there is conversation,
  not activity: it replies in a reply thread under their message
  (`services/homeroom-bot-voice.js`), never unprompted and never in the
  channel's own stream. App-wide state is shown where it lives: merges paused
  and a stalled release are banners on the project page. Settings changed
  lately and the Friday card are recorded in `events` and read back by
  `services/app-notices.js` (`GET /api/apps/:slug/notices`); record a new kind
  there, not a chat line.
- **Audience is derived, never stored.** `communities.audienceSql` reads it
  off the app's `view_visibility` and its member/invite count. A second
  stored copy is one the visibility reconcile would have to remember.
- **A community can own up to eight apps** (`docs/plans/community-apps.md`).
  The first is the community's face: its icon, hub, people and audience are
  the community's, and so is its name until the community sets its own (a
  query naming the community calls `community_name(app id)`, never `a.name`).
  `apps.home_app_id` on every other app points at it. A query from a community to its app adds `a.home_app_id IS NULL`, and a
  route that manages people acts on `communityApps.homeOf(pool, app)`. A
  community with one app is drawn as that project, with no separate layer.
- **Membership gates taking part, not reading.** Starting a change,
  proposing, filing a request, voting (on proposals and requests) and posting
  in an app's chat answer 403 `join_required` to a non-member
  (`communities.requireAppMembership` / `requireSessionMembership` /
  `requireIssueMembership`, and `chatNeedsJoin` on the WebSocket, which
  answers with a `join_required` frame). Mount the matching gate on any new
  write route of that kind; the client's fetch wrapper
  (`frontend/src/lib/join-required.ts`) turns the 403 into a Join prompt and
  a retry, so no caller handles it by hand. A connector tool keeps the code
  (`mcp-tools.platformError` answers `join_required` with the app), and
  Homeroom bot, refused the same way, tells the person to join the project
  from its page. The collab guard in
  `app-access.js` still decides who may be there at all; admins pass.
  Collaborators and platform access join by trigger — write those rows,
  not `community_members`, unless the action is literally Join or Leave. The vote threshold counts active MEMBERS
  (`services/active-users.js`, concept #3).
- **A change built for a request lives on the request's page** (`threads.lead
  = 'request'`): its addresses (`dev/changes/<N>`, `dev/proposals/<id>`,
  `dev/shared/<id>`) land there. Keep producing change addresses as they are
  (notifications, bot messages, pull request bodies, agents' `webPath`): the
  router is where they land.
- **Both task lists, All workshop threads and a project's Workshop, are drawn
  by one component with one set of rules**
  (`features/dev-board/list/task-cards.tsx` `TaskCards`, `task-model.ts`):
  which card a row is in, its card's facts, its tag and the cards' order are
  decided there, off the facts each row carries (`Line.task`: `ai/model.ts`
  `threadTask` for a thread, `list/model.ts` `entryTask` for a Workshop row).
  Change a rule there, never in an adapter.

Where each screen is, what it shows and which file draws it is in
`docs/agents/product-map.md`.

## `public/index.html` is a GENERATED artifact — edit `frontend/`, never commit outputs

- The shell's markup is React now. **Do not edit `public/index.html`** — it is
  built from `frontend/` and any hand edit is overwritten by the next build.
  The sources are:
  - `frontend/src/Shell.tsx` — the whole `<body>`: a static tree that composes
    the converted screens' island components (see the statefulness rule
    below). It holds no state itself.
  - `frontend/src/head.html` — the `<head>`, carried over tag for tag. Its
    comments stay in the source: the build takes them out of the served
    document (`frontend/scripts/slim-document.cjs`, checked by a parser), so
    explain as much as you need there. A comment the served page must keep
    is added to that call's `keep` list.
  - `frontend/@/components/ui/` — shadcn primitives, restyled to the
    platform's existing `zinc`/`violet` palette (`cssVariables: false`).
- **Never add or commit `public/index.html` or
  `public/shell/assets/shell.js`.** Both are gitignored and rebuilt from the
  lockfile-pinned frontend sources by every Docker image. For local browser
  work run `npm run ensure:shell` (or `npm run build:shell` after installing
  `frontend/`); `npm test`, `npm start`, and `npm run dev` ensure the ignored
  outputs they need automatically. `tests/shell-build.test.js` pins that
  lifecycle instead of comparing a committed fixture.
- `npm run ensure:shell` generates the shell and then its CSS in the required
  order. If invoking the low-level commands directly, **run `build:shell`
  FIRST, then `build:css`.**
  `public/index.html` is a Tailwind content source *and* a shell-build output,
  so compiling the stylesheet first scans the previous document. The Docker
  image build enforces the same ordering: its shell builder prerenders the
  current `index.html`, then the CSS builder scans that generated document.
  There is no loop — `tailwind.css` is not a shell input.
- **In `Dockerfile.kubernetes`, `ARG GIT_SHA` comes after the bundle and the
  stylesheet, and nothing above it may read it.** A build arg above a `RUN`
  is part of that step's cache key, so the commit id there rebuilds both on
  every commit. `tests/kubernetes-deployment-contract.test.js` pins the
  order; `docs/shell-updates.md` ("The commit id in the image build") says
  how the two passes work.
- **`Shell.tsx` is hand-maintained; resolve conflicts in it directly**, like
  any other source file: the generators that once derived it are gone.
- Two constraints in `frontend/src/Shell.tsx` are load-bearing, and its header
  comment explains each: it **renders the legacy `<script>` tags** in their
  original order (`app.js` must stay last), and **converted markup is
  like-for-like** — same ids, class strings, `hidden` semantics and `data-*`
  attributes as the hand-written shell, because `public/js/**` looks those up
  by `getElementById` and `dapp.json`'s declared checks (its `tests` array)
  select on deep chains of them. Their ceiling is `MAX_DECLARED_TESTS` in
  `src/services/app-manifest.js`, and the manifest keeps 20 slots clear of it
  (`tests/lib/check-cap.js`): fold a new check into an existing one first, as
  the guards' message in `check-cap.js` says. The structural baseline is
  `tests/baselines/shell-markup.json` (ids, `data-*` names, script order,
  stylesheet order), enforced by `tests/shell-id-inventory.test.js`,
  `tests/dapp-selectors-resolve.test.js` and
  `tests/shell-script-order.test.js`. **Never refresh the baseline to go
  green** — record each deliberate change in that chunk's commit in the
  `RETIRED_IDS`/`ADDED_IDS` and `RETIRED_SCRIPTS`/`ADDED_SCRIPTS` maps, with a
  reason. `scripts/derive-shell-baseline.js` exists for a reviewed wholesale
  refresh only.
- **A region may become stateful only when its entire subtree is React-owned**
  — no `public/js/**` module may write into any node inside it. The shell is a
  static tree containing stateful islands; React reconciling over DOM that a
  legacy module also mutates is the failure this rule prevents. Two corollaries:
  an island's *initial* render must emit exactly the empty/hidden markup the
  hand-written shell shipped (data loads in effects, never in initial render —
  otherwise hydration mismatches `console.error`, which fails proposal checks),
  and screen visibility must be published through
  `frontend/src/lib/visibility-store.ts` rather than by toggling `.hidden` from
  outside React.
- **Drive a shell dialog only through `useDialog`**
  (`features/dialogs/use-dialog.ts`): `docs/agents/interface-design.md`
  ("The shell's dialogs") says what it owns and what stays a controller's
  host.
- Adding or removing a `public/js/**` script means updating `SHELL_ASSETS` in
  `public/sw.js` and the count in `tests/shell-script-order.test.js` too.

## Translatable text is written once, in English — never translate by hand

- **The client's text lives in catalogs, in English, and Homeroom translates
  it.**
  `frontend/locales/README.md` describes the language runtime
  (`frontend/src/lib/i18n/`) and the rules for an entry. Everything the shell
  shows or announces, in `frontend/src/**` and `public/js/**`, is read from
  `frontend/locales/en/<namespace>.json`, one namespace per surface. New or
  changed interface text goes into the surface's catalog in the same change;
  do not write an English literal into a component or a classic script. What
  stays in code is listed in the README: the admin console, a server's own
  error sentences, text a person wrote, developer-only messages, and the
  standalone pages that load no shell bundle.
- **An email's words are not catalog text, and never code.** Every mail is a
  stored template, written and translated by admins in the admin console
  (`frontend/locales/README.md`, "An email"; `tests/mail-no-hardcoded.test.js`).
- **A catalog entry is a whole message with a description.**
  `{ "text": "…", "description": "…" }`: no fragment joined to another, named
  parameters (`{{email}}`, never `{{value1}}`), a `_one`/`_other` pair for a
  count, one line saying where it appears, and numbered tags with
  `RichMessage` (or `PlatformI18n.htmlRich` in a classic script) for a link
  inside a sentence. The shell build and `tests/language-packs.test.js`
  reject an entry that breaks the format, because that is a mistake in the
  change itself.
- **A message id is one whole literal**, `'namespace:area.element'`, so
  `node scripts/language-inventory.js --ids` (run by
  `tests/language-extraction.test.js`) can check that every id the code asks
  for exists. `--literals` reports English still written in code, less
  `frontend/locales/literal-allowlist.json`; it is a report, not a gate.
- **A suite that pinned English in a source file pins the id and the catalog
  text instead** (`message(id)` from `tests/lib/platform-i18n.js`), and a
  sandboxed classic script gets `PlatformI18n: englishPlatformI18n()`.
- **Do not add, edit or hash another language's catalog.** Translations come
  from the translation step (`src/services/language-sync-runner.js`), which
  Homeroom runs in the background against the running build and keeps in the
  translation cache (`src/services/language-cache.js`), served at once
  through `GET /api/languages` with no proposal and no deploy. A build never
  waits on one: a missing or out-of-date translation shows English for that
  one message. Nothing in a build or a test may fail because a translation is
  absent, or because one is present: never pin which languages ship. A person
  correcting a translation commits its text with `"locked": true`, which wins
  over the cache.
- **Adding a language** is one line in `frontend/locales/config.json`
  (`frontend/locales/README.md`).
- `public/locales/` (its packs and `.source.json`, the catalogs the server's
  cache reads) and `frontend/src/lib/i18n/catalogs.generated.json` are
  generated by `scripts/language-packs.js` on every shell build. Never commit
  them.

## Shell CSS is generated by the image build — do not commit it

- **Cache releases are generated too** (`scripts/build-shell-release.js`,
  `docs/shell-updates.md`): do not bump `SW_VERSION` for UI changes, and
  keep all image paths and `ensure:shell` in the same shell → CSS → release
  order. Hosted images must carry their exact `GIT_SHA` through build and
  runtime. Test updates with an existing cache as well as a fresh browser:
  the stable API cache and assets used by open tabs must survive a shell
  upgrade.

- The shell's Tailwind is **compiled** (`npm run build:css`, from
  `tailwind.config.js` and `styles/tailwind-input.css`; `docs/shell-updates.md`,
  "The Tailwind build"), never loaded from a CDN.
- `public/css/tailwind.css` is gitignored and excluded from the Docker build
  context. **Never add or commit it.** For local browser work, run
  `npm run build:css` (or `npm run watch:css`); the ignored output is only a
  convenience for that checkout.
- Tailwind stays pinned at **v3.4.17**. v4 changes utility semantics (default
  border colour, ring width, opacity utilities, the `space-*` selector) and
  would silently restyle the whole shell — it is a deliberate later decision
  with its own before/after evidence, not a free upgrade.
- The shell loads **no cross-origin assets**. marked, DOMPurify and qrcodejs
  are vendored under `public/vendor/` by `npm run vendor:assets` (provenance
  in `public/vendor/README.md`). Don't add a CDN `<script>`/`<link>` to
  `frontend/src/head.html` — vendor or compile it instead; three tests
  enforce this.
- The three stylesheet links must stay in the order `native.css` → `app.css`
  → `tailwind.css`, with the compiled utilities **last**. `app.css` was
  written against a cascade where Tailwind wins equal-specificity conflicts;
  inverting it silently restyled the whole dev screen once (#938). The head
  also probes this at runtime and `console.error`s when it breaks — which
  fails proposal checks, since a console error on any route does.
