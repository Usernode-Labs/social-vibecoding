# The Core benchmark suites

Core is the default suite of the Homeroom bot's benchmark: the one the
launcher starts on. It is made from a checked-in definition, not by hand
(`src/services/bench/core.js`). There are two definitions, and each becomes a
suite of its own, both named "Core":

| Definition | Suite | File | Drawn from |
| --- | --- | --- | --- |
| `core-v1` | Core version 1 | `src/services/bench/suites/core-v1.json` | Runs up to early October 2026, listed one by one |
| `core-v2` | Core version 2 | `src/services/bench/suites/core-v2.json` | The bot's runs from 28 October 2026 on, by rule |

A new definition never changes an older one's suite. Core version 1 stays as
it is, frozen, and every run on it stays readable. The launcher's default
moves to the newest definition's suite once that suite is made; while it is
still being filled, the default stays on the one before it. The Benchmark
area's Core card shows the newest definition that has been started.

## What Core v2 holds

Homeroom moved off GitHub on 26 October 2026, so v2 takes only runs from
28 October on (`since` on every rule). It lists no run, request or pull
request: every task but four is picked by a rule when the suite is made, and
replays what the run itself recorded, so no request text is checked in.

| Stage | Rule | Wanted | What it takes |
| --- | --- | --- | --- |
| build | `build:small` | 20 | The bot's merged later changes on small apps, newest first, at most 2 an app (8 apps wanted) |
| build | `build:platform` | 10 | The same on the platform's own repository |
| spec | (twins) | 30 | One beside each build, replaying the same build snapshot |
| followup | `followup:bot_followups` | 6 | Its follow-up runs on its own proposals, at most 2 an app |
| checks_fix | `checks_fix:bot_checks_fixes` | 4 | Its looks at a proposal whose checks were red, one an app |
| triage | `triage:sample` | 36 | The newest triage of each request, drawn in turn from every pair of the bot's verdict and platform or small app |
| triage | (written out) | 4 | The four authored adversarial requests, as in v1 |
| dm | `dm:bot_dm_answers` | 5 | Questions the requester answered in a DM, with their own answer |

Its stages must add up to: triage 30 to 50, build 25 to 35, spec 25 to 35,
follow-ups plus checks fixes 6 to 12, DM 3 to 8 (the definition's `ranges`;
v1 keeps the defaults in `STAGE_RANGES`).

A build task replays the build snapshot of the run that built the change:
the seed and the triage's build note, at the commit the live build started
from. A first version is never taken, by any rule. A rule that finds fewer
than it wants says so in the materialization's summary, and nothing fails.

Every task carries tags to slice a report by: `verdict`, `verdict_bot`,
`app_slug`, `platform`, `repo_size`, `request_type` (when the request is
known), `known_outcome`, `snapshot_origin`, `core_ref`, `core_rule` and
`core_definition` (`core-v2@2`).

## Before freezing Core v2

The suite is made unfrozen, and freezing refuses while a task has no
reference.

- Build and spec tasks start with a reference: the merged pull request of
  the proposal the run made (`reference_source` `merged_pr`). A build's
  expected files and hidden checks are read from that pull request's own
  diff when the suite is made.
- Triage, follow-up and checks-fix tasks start with none, except a triage a
  labeller already gave a verdict. Label them through the connector
  (`list_bench_grading_queue` with kind `label`, then `label_bench_task`)
  or in the Benchmark area. The bot's own verdict is a tag, never the
  reference.
- A DM task carries the requester's real answer as its script. It still
  needs its verdict labelled.

Then an admin presses Freeze on the Core card.

## Adding a definition

Add the file beside the others and its name to `DEFINITION_FILES` in
`core.js`, oldest first. Give it a new `key`, the same `name`, and the
version people will see on the Core card. `validateDefinition` says what is
wrong with it, and `tests/bench-core.test.js` pins both checked-in
definitions.
