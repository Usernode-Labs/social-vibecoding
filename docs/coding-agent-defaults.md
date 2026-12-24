# Coding-agent defaults: OpenRouter model and design guidance

This page records two coding-agent defaults and why they are what they are,
so the next person who wants to change one starts from what was already
checked: the default OpenRouter model (#2819), and the design guidance every
coding agent builds with (#2817).

## Default coding model: DeepSeek V4.1 Flash 1214 (decided 2026-12-15)

`deepseek/deepseek-v4.1-flash-1214` replaces the 1017 snapshot as the default
OpenRouter coding model, the short helper calls' model, and the triage,
build and follow-up model of both Homeroom bot configurations (first
versions and later changes; their plans and a first version's review stay on
Opus 5.5). It runs in Claude Code on the same Parasail and InferenceNet
shortlist as 1017. The admin settings and the two configurations were
switched on 15 Dec 2026; the fallback in `src/config.js`, `dapp.json` and
`.env.example` follow them. 1017 keeps its harness and its hosts, so a
session or a retired configuration that names it still runs.

What decided it, on the Homeroom bot bench's Core suite (graded blind, both
snapshots in Claude Code, 1017 as the baseline). Only the 10 build tasks on
the Homeroom repository could start (see the 1214 section below):

| | DeepSeek V4.1 Flash 1214 | DeepSeek V4.1 Flash 1017 |
|---|---|---|
| Build tasks passed, run 346 (1214 mostly on a 4-bit host) | 4 of 10 | 2 of 10 |
| Build tasks passed, run 348 (both on the 8-bit shortlist) | 6 of 10 | 4 of 10 |
| Pairs where only one passed, both runs | 5 | 1 |
| Run 348: model calls a build | 134 | 172 |
| Run 348: median time a build | 644 s | 764 s |
| Run 348: estimated cost a build, at catalog prices | $0.143 | $0.049 |
| Run 348: cost a build at InferenceNet's list prices | about $0.19 | about $0.21 |
| Triage accuracy, run 347 (63 trials each) | 66.7% | 65.1% |

It is a decision on a lead, not on a settled difference. Run 348's paired
difference is +20 points with a 95% interval of 0 to +50, resampling its ten
tasks, which are all on one repository; a 5 to 1 split of disagreeing pairs
happens about one time in five between equal models; and the two runs reuse
the same ten tasks. Four of the ten failed for 1214 in both runs. What made
the lead enough: it points the same way on two sets of hosts, 1214 did less
work a build on the 8-bit hosts (22% fewer model calls, 16% fewer output
tokens), and it costs about the same to run.

What it costs. The recorded dollars use each model's catalog price whatever
host served it ($0.15/$0.003/$0.60 per million tokens in, cached and out for
1214, $0.026/$0.0013/$0.26 for 1017), so a 1214 build is recorded at about
2.9 times a 1017 build, and budgets, caps and a person's weekly building
time read that estimate. What OpenRouter said it billed in run 348 matched
InferenceNet's list price for both snapshots ($0.088/$0.009/$0.698), at
which 1017's builds cost about 4.4 times their recorded estimate and a 1214
build slightly less than a 1017 build. The estimate, not the bill, is what
went up.

Not tested before the switch: first versions (no App bench studio run),
follow-ups, the helper calls, and the DM stage (2 of 5 tasks ran, 1 of 2
against 2 of 2). Neither host is probed for 1214, and in run 348 about 1% of
its requests (14 of 1,341) left the shortlist for Relace's 4-bit endpoint.
Triage's slowest answers were slower in run 347 (95th percentile 209 s
against 126 s), measured before the shortlist. To go back, set the platform
default, the helper model and the stage models to 1017 in the bot's settings
and make configuration versions 14 (later changes) and 16 (first versions)
current again.

## Claude models: Opus 5.6 and Sonnet 5.6 (December 2026)

Every Claude call the platform names in code moved from Opus 5.5 and Sonnet
5.5 to the 5.6 models: the two entries in the model picker and its default
(`services/models.js`), a change's title and summary, the since-your-last-visit
line, the Workshop's categories, translations, a first version's early look,
the merge of main into a change, and the shots agent. A saved pick of a
retired id runs on its successor. Prices are the 5.5 models'.

What the 5.6 models do differently, and what the platform does about it:

- **An answer that does not hold its schema** ends as a billed 200 with
  `stop_reason: "schema_enforcement_failed"`. `llm.js`
  `createMessageWithTelemetry` throws on it, so nothing parses half a JSON
  object.
- **An edited conversation is refused.** The worker's OpenRouter adapter cuts
  old screenshots, and under `lean_turns` old tool output, from what it
  resends. It no longer does either for an Anthropic model.
- **Opus 5.6's maker keeps requests for 30 days** for safety checks, and does
  not train on them. On OpenRouter no zero-retention host serves it, so an
  account set to zero retention only could not call it. Sonnet 5.6 has such
  hosts.
- **Claude Code must be 2.1.354 or later.** Worker images take the newest
  release when they are built.

What still names Opus 5.5:

- **The question who sees and changes a first version's data**
  (`framework2-creation/rules-question.js`). It was chosen on a test (64 of 64
  tries right) that has not been run on 5.6, and a wrong answer shows
  somebody's data to others.
- **Saved bot configurations.** A version is never rewritten, so an admin
  moves the configuration in use by saving its next version with
  `anthropic/claude-opus-5.6` and making that current.

Not measured before the switch: none of these calls was compared side by side
on the two generations.

## Before 2026-12-15: DeepSeek V4.1 Flash 1017 (decided 2026-10-19)

`deepseek/deepseek-v4.1-flash-1017` replaced GLM 5.3 Flash as the default
OpenRouter coding model. It is the model a change with no model of its own
is built on, and the one the Homeroom bot's chat replies use, which read the
same default. It runs in Claude Code (`OPENROUTER_MODEL_HARNESSES`) on its
Parasail and InferenceNet host shortlist
(`worker/claude-openrouter-request.js` `PROVIDER_ROUTING_BY_MODEL`). The chat
client in `services/openrouter-mayor.js`, which the Homeroom bot's reviewer
reads a change through, routes a model to the same hosts (#5507).

What decided it, on the Homeroom bot bench (blind judge, both models in
Claude Code):

| | DeepSeek V4.1 Flash 1017 | GLM 5.3 Flash |
|---|---|---|
| Core build tasks, runs 210 to 212 (54 trials each) | 33 passed | 26 passed |
| Of those, on the Homeroom repository (30 each) | 17 | 12 |
| Core triage accuracy, run 217 (129 trials each) | 65.1% | 62.8% |
| Triage tasks right all three times (of 43) | 26 | 17 |
| Triage answers with no readable verdict | 0 | 11 |
| Triage latency, median / 95th percentile | 23 s / 77 s | 34 s / 108 s |
| First versions passing the taste judge, App bench run 216 (of 10) | 9 | 6 |

The triage difference, paired, is +2.3 points with a 95% interval of -12.7 to
+10.3: no worse, not shown to be better. What it costs (the bench's dollars
are estimates at the requested model's catalog price, not what the hosts
billed): about 3.4 times GLM per triage call ($0.011 against $0.0034), and a first version's build and
review fixes about $0.17 more ($0.41 against $0.24, the Opus plan aside).
Where it is weaker: it asks a clarifying question less often (29% against 42%
on the triage tasks whose right answer is a question), and its first
versions kept 0.8 tap targets under 44px a build to GLM's none, which the
first-version review now raises as an issue to fix (#5529).

Not covered by this default: the build model of later changes (the `later`
configuration in `services/bot-configs.js`, still GLM while a 1017 version
is compared blind beside it), and the Homeroom bot's per-stage models
(triage, follow-up), which an admin sets in the bot's console settings.

Changing the default is an admin setting: Admin → Homeroom bot → Settings
→ Models → Platform default (`services/default-model.js`, stored in
`platform_settings`). Every server follows a save within 10 seconds, with no
deploy. Blank goes back to the deployment's default, which is
`OPENROUTER_DEFAULT_CODEX_MODEL` where the deploy sets it, else the fallback
in `src/config.js`. On the Kubernetes deploy nothing sets it: the platform
chart does not carry it and the Platform variables panel is not applied
there, so the deployment's default is `src/config.js`'s. The VPS deploy
workflow (`.github/workflows/deploy.yml`, run by hand only) writes its own
fallback, still `z-ai/glm-5.3-flash`; the admin setting wins over it too.
`OPENROUTER_RECOMMENDED_MODELS` has no admin setting and comes from the same
places.

What follows the default: a change whose coding agent names no model, the
model catalog's recommended model, and the Homeroom bot's stages left on the
platform default and its answers in DMs and chats. A key set up for an account stores no model, so the account
follows the default until its person picks one. Before this, setting up a
key stored the default of the day, so a one-time migration
(`followPlatformDefaultModel` in `src/db/migrate.js`) moved the GLM 5.3
Flash preferences nobody had touched since their key was set up back to
following the default. A model a person picked stays theirs.

## Before 2026-10-19: GLM 5.3 Flash stays (reviewed 2026-09-23)

#2819 asked whether `xiaomi/mimo-v2.6-pro` should replace the default. It
should not yet. GLM 5.3 Flash (`z-ai/glm-5.3-flash`) remains the default at
`xhigh` reasoning.

What was known about MiMo-V2.6-Pro on 2026-09-23. The research sandbox could
not reach openrouter.ai, Hugging Face or Xiaomi's site directly. The figures
below come from machine-readable mirrors of those sources (LiteLLM's model
registry, the models.dev catalog, snapshots of Artificial Analysis and
LMArena data) and from search results. Xiaomi's own benchmark claims are
left out because nobody has reproduced them yet.

| | MiMo-V2.6-Pro | GLM 5.3 Flash (current default) |
|---|---|---|
| Released | 2026-09-21 | |
| OpenRouter providers | one (Xiaomi) | |
| Price per 1M tokens, in / out | $0.435 / $0.87 | $0.10 / $0.40 in `model-costs.js` |
| Context | 1,048,576 | |
| Reasoning control on OpenRouter | on/off only, no effort levels | effort levels |
| Artificial Analysis Coding Index | not yet published | 71.5 |
| LMArena WebDev rank | not yet ranked (V2.5-Pro: #51) | #18 |
| Time to first answer token | about 38 s | |

Why it is not the default yet:

1. **Tool-loop reliability is unproven.** Issues opened on 2026-09-22 report
   the kind of failure a Codex agent loop hits: 120 parallel tool calls in one
   message, thousands of tool calls in one turn, native tool-call markup
   leaking into text when Codex's `exec` tool is converted to a function
   tool, and a control character corrupting tool-call JSON. Nobody has
   reported running it through Codex over OpenRouter's Responses API.
2. **One provider, no failover.** If Xiaomi's endpoint degrades, every new
   session degrades with it.
3. **No independent coding or UI ranking yet.** The strongest published
   numbers are Xiaomi's own. Its predecessor sits mid-table on WebDev.
4. **Cost and latency.** Roughly 4x GLM 5.3 Flash's input price and 2x its
   output price, with a much slower first token.

Look again when it has an independent Coding Index and a WebDev Arena rank,
has more than one OpenRouter provider, and the tool-loop issues are closed.
Until then it stays selectable like any other model in the user's catalog;
it is just not what a new session starts with.

One discrepancy seen during the review and not acted on: an Artificial
Analysis snapshot lists GLM 5.3 Flash at $0.15 / $0.50, above the $0.10 /
$0.40 in `src/services/model-costs.js`. The live OpenRouter catalog is what a
turn is priced with; the table only feeds estimates when no catalog is at
hand.

## Which CLI runs each OpenRouter model (#3296)

An OpenRouter model used to mean the Codex CLI: `codex_openrouter` was the
only way any OpenRouter model ran. #3296 reported that GLM 5.3 Flash does
better in Claude Code, while DeepSeek v4.1 Flash does better in Codex, and
asked for the harness to follow the model. So the platform now picks the CLI
per model from `OPENROUTER_MODEL_HARNESSES` (`src/config.js`
`openrouterModelHarnesses`):

| Model | Harness |
|---|---|
| `z-ai/glm-5.3-flash` | Claude Code |
| `deepseek/deepseek-v4.1-flash` | Codex |
| `deepseek/deepseek-v4.1-flash-1017` | Claude Code |
| `deepseek/deepseek-v4.1-flash-1214` | Claude Code |
| anything not listed | Codex |

#3296's evidence was one admin's impression ("apparently"), not a measured
run. The 2 Oct Core bench runs (3, 4 and 5) then put DeepSeek V4.1 Flash, in
Codex, level with GLM 5.3 Flash on triage (73% and 74%), and found it cost
1.4 to 10 times as much per attempt across triage, DM, checks fix and build,
although the two models' token prices are almost the same.

### DeepSeek V4.1 Flash 1017 (17 Oct 2026)

The 1017 snapshot runs in Claude Code. DeepSeek documents both Claude Code
and Codex without preferring either, but it measured 1017's Terminal-Bench 4.0
score in Claude Code. Core bench run 205, launched the same day, is the
"before": 1017 and the 0910 snapshot both in Codex, routed by OpenRouter's
defaults. Its other settings follow DeepSeek's own documentation:

- **Host:** Parasail, then InferenceNet, fastest first
  (`PROVIDER_ROUTING_BY_MODEL` in both worker listeners), with the
  shortlist's usual fallback to every host. It first named DeepSeek's own
  host alone, but the platform's OpenRouter account excludes endpoints that
  may train on prompts, and DeepSeek's is one: every request was refused
  (404, "Paid model training violation") and sent again to every host, so
  bench run 206's 1017 builds ran on InferenceNet and Parasail with a round
  trip lost per call. Allowing it would open every such endpoint, for every
  model and all of the platform's traffic. Of the hosts left, both kept
  1017's thinking across a tool call and gave the same three effort levels
  (17 Oct probes, below), and Parasail ran 130 to 150 tokens/s and 3.1 s a
  call in a build. InferenceNet's window is 262k tokens, so a longer prompt
  goes to Parasail alone (measured). Left out: Cloudflare (rate-limited in
  bursts, and recalled its thinking 2 times of 3), DeepInfra (its base slug
  includes the slow flex tier, 40 to 80 tokens/s) and Baseten (untested).
  Parasail costs $0.30/$1.20 per million tokens in and out, InferenceNet
  $0.08/$0.50, against GLM's usual hosts at $0.15/$0.50. A turn's ledger row
  keeps every host its requests used and how many left the shortlist
  (`routed_providers`, `shortlist_fallbacks`), and since Dec 2026 the model
  OpenRouter's replies named (`routed_model`, every one in
  `metadata.routed_models`; both listeners read it, and before then nothing
  did, so older rows have none). The bench's build and plan speed show the
  hosts, and a run's results show, per stage and model, the hosts and the
  model ids that served its turns with a flag when a reply named another
  model (`serving`), so a shortlist that never holds is visible at once.
  Which quantization a host served is not recorded: the replies do not say.
- **Compaction in Claude Code:** at 786,432 tokens, DeepSeek's own
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (`worker/claude-openrouter-request.js`
  `autoCompactLimit`), for every `deepseek/` model. A first version's
  `roomy_context` tweak never lowers it. Codex keeps its 200k limit.
- **Thinking level:** unchanged. The platform default `xhigh` is what
  DeepSeek's API runs as `high`, the level its Codex guide sets, and on
  OpenRouter it is the same: over 15 calls a level across four hosts, the
  same prompt took 3.0k output tokens at `low`, 3.9k at `high`, 3.8k at
  `xhigh` and 4.6k at `max`. DeepSeek's Claude Code guide sets `max`.
- **Sampling:** nothing to send. DeepSeek ignores temperature in thinking
  mode and clamps top_p to 0.95 to 1.0.
- **Reasoning across tool calls:** with tools, DeepSeek's API refuses (400) a
  request that does not send back the earlier reasoning; Parasail and
  InferenceNet accept it, and the model then has silently lost its own
  reasoning. Claude Code sends the thinking back, unsigned, with its text,
  and the listeners pass it through: asked for a number it had chosen only in
  its thinking, before a tool call, 1017 recalled it 4 times of 4 with the
  thinking sent back and 0 of 6 without, and 2 of 2 through Claude Code
  itself (17 Oct). Claude Code asks for at most 32,000 output tokens a
  request.

### DeepSeek V4.1 Flash 1214 (14 Dec 2026)

`deepseek/deepseek-v4.1-flash-1214` went up on OpenRouter on 14 Dec 2026 and
became the default on 15 Dec (the section at the top has the decision). This
section is how it is set up and what each run measured.

- **Harness:** Claude Code, as 1017. DeepSeek measured its coding scores
  there again, and says its gain is parallel tool calls: about the same
  output as 1017 with fewer waits for tool results. The Codex catalog the
  worker writes tells Codex a model makes no parallel tool calls
  (`worker/build-codex-model-catalog.js`), so an unlisted 1214 would have run
  in Codex without them.
- **Host:** Parasail and InferenceNet, the same shortlist as 1017
  (`PROVIDER_ROUTING_BY_MODEL`). On the morning of 14 Dec OpenRouter listed
  two hosts for 1214: DeepSeek's own, which the platform's
  account refuses (above), and Cloudflare, the host 1017's shortlist leaves
  out. With no shortlist, the first bench runs (below) went where
  OpenRouter's price balancing sent them: mostly Relace's 4-bit endpoint,
  which listed 1214 during the day, and Cloudflare for the rest, while 1017
  ran on InferenceNet at 8-bit. Parasail and InferenceNet both listed 1214
  at 8-bit that evening (Parasail at $0.15/$0.60 per million tokens in and
  out with cache reads at $0.003, InferenceNet at $0.088/$0.698 and $0.009),
  so the two snapshots can now be compared on the same hosts at the same
  precision. **Neither host is probed for 1214 yet:** the 17 Oct probes
  (thinking kept across a tool call, the effort levels, tokens a second)
  have not been repeated, and no host states more than 8-bit for either
  snapshot. Read `routed_providers` beside a 1214 run's numbers.
- **Compaction, thinking level, sampling:** as 1017. The 786,432-token limit
  applies to every `deepseek/` model, the catalog lists the same efforts
  (low, high, max, and none), and the window is the same 1,048,576 tokens.
- **Measured before the shortlist:** Core bench runs 346 (build) and 347
  (triage and DM), 14 Dec, 1017 as the baseline, graded blind.
  - Build, the 10 platform tasks: 1214 passed 4 and 1017 passed 2. 1017
    itself passed 4 of the same ten in run 341 (21 Oct), so two passes is
    inside what one model moves between runs. Median time 643 s against
    622 s.
  - Triage, 21 tasks three times over: 66.7% against 65.1%, and right all
    three times on 12 tasks each.
  - 1214 does make parallel tool calls: in three task pairs it made 2.06
    tool calls a model request against 1.24, with two or more in 56% of
    requests against 21%. It made about as many requests and 62% more tool
    calls, so its builds were no shorter, and it used about 1.2 times the
    tokens.
  - What the runs could not show. Core's tasks on apps other than the
    platform (8 of 18 builds, 22 of 43 triage, 3 of 5 DM) could not start:
    their snapshots pin commits those apps' repositories lost in the move to
    Homeroom's git host on 26 Oct. The two models ran on different hosts at
    different precision (above). A run's dollars are the requested model's
    catalog price times tokens, not what the serving host charged, so the
    recorded 3.7 times cost per build is not a comparison of bills.
- **Measured on the shared shortlist:** Core bench run 348 (build), 14 Dec,
  graded blind by a judge that applied each diff and ran the suites.
  - The 10 platform tasks: 1214 passed 6 and 1017 passed 4. Paired, +20
    points with a 95% interval of 0 to +50 (resampling tasks). Across runs
    346 and 348, 1214 passed 10 of 20 and 1017 passed 6 of 20.
  - Hosts: 1017 on InferenceNet for every turn. 1214 on InferenceNet for
    every turn and Parasail on 5 of 20; 14 of its 1,341 requests, in three
    turns, left the shortlist for Relace. Every reply that named a model
    named the one asked for, some by its dated id
    (`deepseek/deepseek-v4.1-flash-20261214`).
  - Work a build: 1214 made 134 model calls against 172, read 10.5M cached
    input tokens against 14.2M, 0.44M uncached against 0.27M (96.0% of its
    input came from the cache against 98.1%), and wrote 76K output tokens
    against 90K. Its plans took a third fewer calls. A request took longer
    on these hosts (about 138 output tokens a second against 183), so the
    median build was 644 s against 764 s and the slowest about level.
  - Cost: recorded at $0.143 a build against $0.049, each at its catalog
    price. OpenRouter's billed figures, on the 10 turns that carried one,
    matched InferenceNet's list price: $0.776 for two 1017 builds recorded
    at $0.169, $0.927 for three 1214 builds recorded at $0.702.
- **Still to do:** DeepSeek's own figures (Terminal-Bench 4.1 at 61.1
  against 1017's 39.2) are its own. What decided 1017 and was not repeated
  for 1214: Core build tasks three times over, Core DM, first versions in
  the App bench studio on shared plans, the helper calls with thinking off,
  and a side configuration picked blind beside live builds. Probe Parasail
  and InferenceNet for 1214 as on 17 Oct, and find why a few of its requests
  leave the shortlist.

Users do not choose it. The model picker marks the Claude Code models, and the
OpenRouter settings description says what that mark means. The transcript
names the CLI that actually ran. That description is written at runtime by
`settings.js` `_normalizeOpenRouterCopy()`, over the static
`sections/openrouter.tsx` markup, so an edit to one is an edit to both; a test
holds them equal.

What stays the same for either harness, because `codex_openrouter` is still
the session's backend id and it identifies the OpenRouter venue: the user's
key (included or personal), the `agent_turns` ledger and its cost estimate,
the narrow capability tokens (push-only for a build, no general worker token,
no production-debug grant), the model catalog, and the inline conventions
block in the prompt.

How a Claude Code turn reaches OpenRouter. `run-cc.sh` runs with
`AGENT_PROVIDER=openrouter` and wraps `claude` in
`worker/claude-openrouter-request.js`. That wrapper is the counterpart of
Codex's request adapter: a listener on 127.0.0.1 for one invocation, holding
that turn's key, forwarding Anthropic Messages requests to OpenRouter's
`/messages` endpoint. There is still no platform relay. Claude Code gets the
listener's address and a random local token, never the key. The wrapper
scrubs the key and the Homeroom grant from everything Claude prints, and
`run-cc.sh` removes the key from its own environment before git, the in-loop
database, the commit or the push run. Every request is pinned to the
session's model, because Claude Code's background calls ask for a Haiku
alias that would bill a different model. Replies are capped at the catalog's
output limit. Images and PDFs in a request are replaced with a short note: the
platform runs OpenRouter models on text only, as Codex's model catalog does,
and a text-only model would refuse the whole request.

The thinking level still applies. The adapter sends the session's reasoning
effort as the Messages API's `output_config.effort`. OpenRouter documents that
field as its unified `reasoning.effort`, translated to each model's own levels,
and ranks it above Claude Code's `thinking`. A `thinking: disabled` would
still switch reasoning off for a non-Anthropic model, so the adapter drops it
when an effort is set.

Web search works, which it never did on this venue: Codex's OpenRouter model
catalog declares `supports_search_tool: false`. Claude Code's WebSearch sends
Anthropic's server-side search tool (`web_search_20250305`), which only
Anthropic runs. The adapter swaps it for OpenRouter's `openrouter:web_search`
server tool, which the Messages API accepts for any model. OpenRouter runs
the search with the model's native search, or with Exa (about $0.007 a search,
billed to the key) for models without one, GLM included. Searches are capped
at 5 per WebSearch call. Claude Code sends that tool only on WebSearch's own
sub-request, so a reply Claude Code cannot read fails that search, not the
turn. OpenRouter's server tools are in beta.

Known differences from a Codex turn:

- **Usage covers the run, not the thread.** Claude Code reports totals for one
  invocation, and Anthropic's `input_tokens` excludes cache reads and writes.
  The ledger adds the three and skips the thread-delta step Codex's cumulative
  totals need.
- **Search fees are not in the ledger estimate.** The estimate prices tokens
  from the catalog. OpenRouter bills each web search separately, and the key's
  own limit still covers it.
- **Who uses the map.** Every coding turn of the Homeroom bot (its triage,
  spec, build and follow-up) and a benchmark trial that replays them ask the
  runtime for `harness: 'auto'`. A caller that names no harness gets Codex.
  Before & after shots do not come through here: they run Claude Code on
  Anthropic's models.

Changing the map mid-conversation is safe. The ledger records which CLI wrote
each thread (`agent_turns.metadata.harness`). A turn whose harness differs
from its saved thread's starts a fresh agent context instead of asking one
CLI to resume the other's thread. The branch and the conversation are kept.

## Comparing what plans and what builds (Dec 2026)

Every Core build run before this had one model write its own plan and then
build from it, so no run said what the Opus plan buys, and the plan is where
most of a later change's money goes (about 85% of the recorded average: the
spec and the plan a requester approved, on Opus 5.5). A Core run now takes a
**Homeroom bot configuration as an arm**, written `config:<version id>`
beside the model ids (`services/bench/arms.js`; the launcher lists them, and
`launch_bench_run` takes them):

- Its trials run each stage on the model its recipe names: a triage or a DM
  on its triage model, a spec task on its spec model, a build as its spec
  model's plan and then its build model's build, a follow-up or a checks fix
  on its follow-up model (its build model when it names none). The plan is
  written in the CLI and at the effort a live build of that recipe gets
  (`homeroom-bot-live.js` `recipeHarness`, `recipeSpecEffort`), and a later
  change has no review, whatever the recipe's reviewer.
- **The arms that plan alike build from one plan** (`runner.js`
  `sharedLaterBuild`): the same spec model, CLI, effort, clock, pack and
  tweaks. The first trial of a task to need that plan writes it and builds;
  the others build from its spec with no spec turn of their own, the way a
  live build goes on from a plan its requester approved. So "Opus plans,
  1214 builds" against "Opus plans, another model builds" differ by the
  builder alone, and the run pays for that plan once. Arms that plan
  differently never share. `sharedPlans: false` on the launch has every
  trial write its own.
- **A run can build from each task's recorded plan** (`recordedPlans: true`
  on the launch, "Build from each task's recorded plan" under More settings;
  off unless asked; `runner.js` `recordedPlanFor`). A build task is a real
  build replayed, and the plan that build built from is kept on its build
  session: the spec it wrote, or its copy of the plan its requester approved
  or a person posted. A configuration arm whose recipe plans as that build
  did (`bot-configs.js` `plansAlike`: the same spec model, effort, clock,
  pack and tweaks; the build's own recipe is its run's configuration, or,
  for a run from before runs named one, its build snapshot's spec model)
  builds from that plan with no spec turn. So no plan is written or paid
  for, and two runs launched weeks apart build the same tasks from the same
  plans, which a shared plan (one per run) cannot give. A model arm, an arm
  that plans differently, and a task whose build kept no plan get a plan as
  above, and each trial says which it was (`parsed.recordedPlan`: `used`,
  and `why` when not). The results count what the recorded build paid for
  the plan under the arm's plan and its "attempt, plan included"
  (`stageParts.recordedPlans`: the trials built from one, and how many of
  those plans have a cost on record), and what it took: its turns on the
  live build's session are timed like the run's own. The launch estimate
  still prices a plan for every build, so it is an upper bound.
- **The results say what each part cost and took** (`report.js`
  `stageParts`; "What each part cost" on a run's page, `stageParts` in
  `get_bench_run`): the plan, the build and a review, in dollars and time
  per trial, with the model that ran each. A trial that built from another
  trial's plan counts that plan under its own, so every arm reads as what
  one build of it costs, plan included. A cell's median time counts only
  the trial itself; `withPlan.p50Ms` and `p95Ms` add the time of a plan it
  built from but did not write, so an arm built from recorded or shared
  plans compares with one that plans for itself.

To compare planners, save one side version per candidate under Homeroom bot,
Configurations (later changes), each with the same build model and a
different spec model, and launch a Core run on the build stage with those
versions as its arms. What this does not do yet: the judge still grades a
build on its own rubric and never two plans side by side, a build trial's
hidden checks do not run, and Core v1's build tasks are from September, half
of them no longer startable.

## Which CLI a stage runs in: pi and DeepSeek's harness (Dec 2026)

A configuration can name the CLI each stage's turns run in
(`recipe.harness`, per stage: `codex`, `claude`, `pi` or `dsh`; "Runs in" on
the configuration form; `save_bot_config`). A stage that names none keeps the
platform's choice for its model, so nothing changes harness until a saved
version says so. The reason is the comparison: the same model scores very
differently from one CLI to another, and "1214 builds in Codex" against
"1214 builds in pi" is now two side versions and one Core run.

- **Only a recipe can name pi or dsh** (`registry.RECIPE_ONLY_HARNESSES`).
  `OPENROUTER_MODEL_HARNESSES` and the admin per-model map still take
  `codex` and `claude` alone, so neither can become a model's default by a
  setting. The operator's switch still wins: a recipe that names Claude Code
  while the map sends nothing there runs the platform's choice
  (`homeroom-bot-live.js` `harnessOfRecipe`).
- **Both run under the Codex runner and its contract**
  (`worker/run-codex-agent.sh`, `AGENT_HARNESS`): the same checkout, scout
  restore, commit, result line and `agent_retry_fresh`. The CLI is started by
  `worker/harness-openrouter-request.js`, which writes its events as the
  journal lines `codex-openrouter.js` already reads, so the host has one
  reader.
- **The CLI never holds the OpenRouter key.** The runner takes the key out of
  its own environment and hands it to the wrapper alone; the wrapper's
  listener on 127.0.0.1 gives the CLI a one-turn token, accepts only the
  turn's model on the chat-completions route, caps the reply, adds the
  provider shortlist and `data_collection: "deny"`
  (`openrouter-privacy.js`), and reports usage, route and refusals. The
  narrow grants a build already has (`WORKER_JWT`, `HOMEROOM_MCP_TOKEN`)
  reach the MCP bridges by environment name and are written into no config
  file.
- **Usage is the run's own** (`registry.usageScopeForHarness` is `run` for
  both, as for Claude Code): the wrapper sums each request's usage into the
  final `turn.completed`.
- **Effort `max` is Claude Code's alone.** Any other CLI runs it at `xhigh`,
  the most OpenRouter's chat API takes (`agent-turn.js`).
- **A turn runs at an effort the model lists.** OpenRouter publishes each
  model's own efforts (`reasoning.supported_efforts`; 1214: max, high, low).
  A level asked for that is not on the list, the platform default or one a
  session stored, runs at the strongest listed level below it
  (`agent-turn.js` `effortOnPublishedList`): a bot or bench session's
  `xhigh` runs 1214 at `high`, its own default and what DeepSeek's API maps
  `xhigh` to. Until December 2026 the list was never read (it moved out of
  the parameter list), so every 1214 turn was sent `xhigh`. A model with no
  list gets the asked level.
- **Both are told a 222,222-token window** (`HARNESS_CONTEXT_WINDOW_CAP`), so
  their own compaction starts near the 200k where Codex's does and a long
  build's requests cost alike. dsh sets aside its reply cap and, by default,
  64K more for the summary before it compacts, which left ~122K; its profile
  keeps 16K instead (`DSH_COMPACTION`), so it compacts at ~174K.
- **dsh ends a turn when one reply reaches the output cap** (a `max-tokens`
  stop), where Codex and pi go on. The wrapper resumes that conversation
  once, told to continue (`DSH_CONTINUE`); a second such stop fails the turn.
- **pi builds with its search tools.** A build names
  `read,bash,edit,write,grep,find,ls`; pi's default is the first four, and
  a scout has no edit or write. The list also names each MCP server the
  turn is given (`mcp__playwright__*`, `mcp__visible_changes__*`,
  `mcp__homeroom__*`): once `--tools` lists names, pi declares only the MCP
  tools an entry matches. Without those entries pi's builds lost the
  browser, and with it every screenshot (bench run 350).
- **Pins and what is switched off.** `worker/Dockerfile` pins
  `@earendil-works/pi-coding-agent` (`PI_VERSION`); `worker/dsh/package.json`
  pins `@deepseek-ai/dsh`. Both are installed with `--ignore-scripts`. pi
  runs with `PI_OFFLINE=1`. dsh runs with `DSH_TELEMETRY_MODE=DISABLED`, its
  session-log upload to DeepSeek off (`session-log-deepseek`) and its title
  model disabled, on a route of ours rather than its built-in OpenRouter one
  (which refuses a model its own list lacks). With those set, a system-call
  trace of a turn showed it connect to the local listener and nothing else.
  Re-run that trace before raising either pin.
- **dsh runs on Node 22, and three of its dependencies are overridden.** The
  release declares Node 24; the image policy allows Node 22 alone
  (`tests/security-update.test.js`), so it runs on the image's own. Its
  shell, read, write, edit, patch, glob and grep tools, its MCP client,
  resume, refusals and retries were each exercised there against a stand-in
  endpoint, and the image build fails if the pinned release stops starting.
  The release also ships `tar` 7 and the MCP client and server libraries at
  2.2, each with open advisories (the tar and server ones rated high, which
  the image scan blocks): the manifest's `overrides` move them to fixed
  releases. What stays is one moderate advisory in `fflate`, under a
  LibreOffice kit no turn loads. Check `npm audit` in that folder again
  before raising the pin, and drop an override once the release carries the
  fix itself.
- **`npm audit` does not see everything the image scan does.** dsh also
  ships desktop-control helpers for Windows and macOS (`native` under
  `dsh-cua-animations` and `dsh-cua-windows`): C# and Swift sources and
  Windows .NET binaries. Their lockfile and DLLs name `System.Text.Json`
  11.0.0, which has two high-severity advisories with a fix, and the pull
  request's image scan (trivy on the image and on its syft SBOM,
  `scripts/check-image-security.sh`) blocks those. Nothing on Linux loads
  the helpers, so the image build removes both directories. Before raising
  the pin, run those two scans on the installed tree, not `npm audit` alone.
- **What they add to the worker image.** pi is about 170 MB installed and
  dsh about 610 MB, after the image build removes the LibreOffice dsh
  bundles for office documents (another 240 MB; no build opens one). dsh's
  other optional packages stay: its native bindings are among them, and it
  does not start without them.
- **A resumed turn needs the CLI's saved conversation on this worker**
  (`PI_HARNESS_HOME`, `DSH_HARNESS_HOME`, under the worker's persistent
  home). When it is gone the wrapper exits 86 before any request and the
  runner asks for a fresh attempt, as it does for a missing Codex thread.

What has not been done: neither CLI has run a real model turn on the
platform. Everything above was exercised against a stand-in endpoint, so the
first real turn should be a small Core run with one arm per CLI.

## Design guidance for every coding agent (#2817)

Every Homeroom bot build and revision carries `src/prompts/design-guidance.md`
inline in its prompt (`homeroom-bot-live.js`), its triage reads it as
reference, and every spec writes a plain-language `### Design` subsection for
anything a person will see (`SPEC_DESIGN_BRIEF` in `src/services/prompts.js`,
which the spec format `get_spec_format` gives a connected agent also
carries). #2817 asked for this on OpenRouter agents; Claude gets the same
text so the two backends stay in parity and a difference in their output
reflects the model, not the prompt.

The one line that differs is the self-check. Claude looks at screenshots of
the changed screens; OpenRouter models are given text input only by the
Codex runner, so they read the in-loop browser's accessibility snapshot
instead.

The rules were chosen because they are concrete and checkable in a review,
which is what makes a written brief work across models of different
strength:

- **The app's own kit before anything invented.** Negative instructions
  ("don't use purple") move a model to another fixed palette; an explicit
  system it must reuse is followed. Sources: Anthropic's `frontend-design`
  skill and prompting guidance, OpenAI's GPT-5 prompting guide.
- **A short brief before code**: the screen's one job, one primary action,
  the components reused, the word for each thing. This is the plan step both
  Anthropic's and OpenAI's frontend guidance use.
- **One primary action and one word per concept, checked across
  neighbouring screens.** This is the cross-element coherence #2817 asks for
  (Nielsen Norman Group on internal consistency, OpenAI's frontend skill).
- **Named tells to avoid** (emoji as icons, ALL-CAPS eyebrows, cards around
  everything, taglines inside an app), each with the kit alternative.
- **Empty, loading, error and populated states for every data view.**
- **A self-check against the same checklist before committing**, with
  screenshots for Claude and the accessibility snapshot for text-only
  OpenRouter models. Recent UI-generation studies (seen here only as
  search-result summaries) report self-critique against a written checklist
  beating the other prompting strategies they tried.

Deliberately not changed: reasoning effort (the OpenRouter `xhigh` default
from #2600 still applies) and sampling temperature (Codex does not send one;
no evidence tied it to design quality). For OpenRouter, a vision-capable
reviewer that checks screenshots against the same checklist is the obvious
next step, and it needs its own proposal.
