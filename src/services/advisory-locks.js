'use strict';

/**
 * Postgres advisory-lock ids shared across route files.
 *
 * These are process-wide magic numbers: two call sites that mean "serialize
 * with each other" MUST pass the same integer, and two that don't must not
 * collide. Keeping them in one module is what makes that checkable — the
 * previous arrangement had ADMIN_MUTATION_LOCK as a private literal in
 * routes/admin.js, so the platform-variable writes that moved out of the
 * admin console onto routes/apps.js would otherwise have had to duplicate
 * the number and hope it stayed in sync.
 *
 * ADMIN_MUTATION_LOCK: taken (as a transaction-scoped lock) by every admin
 * mutation whose correctness depends on a read-modify-write not
 * interleaving with another admin's — promoting/demoting admins, and
 * setting/clearing the platform's own environment variables. Deliberately
 * ONE lock rather than one per resource: admin mutations are rare and
 * serializing all of them costs nothing, while a per-resource scheme is a
 * standing invitation to pick the wrong id.
 *
 * EXTERNAL_TASK_SUBMIT_LOCK: the CLASSIFIER half of a two-key
 * `pg_advisory_lock(classifier, taskId)`, taken around submit_work's whole
 * load-open-PR-close cycle for one external_agent_task. Unlike the admin
 * lock this one is per-resource by construction — the task id is the second
 * key — because the thing it serializes is genuinely concurrent: since the
 * work order now tells the coding agent to submit for itself, the user's
 * chat assistant and their coding agent can both submit the same task within
 * seconds, and without this they open two pull requests for one piece of
 * work.
 *
 * SESSION-scoped, not transaction-scoped, and that is deliberate: the
 * critical section spans a GitHub round trip, and holding a Postgres
 * transaction open across seconds of network is worse than the race it
 * prevents. services/external-agent-tasks.js takes it on a dedicated client
 * and releases it in a `finally`.
 *
 * PROPOSAL_UPDATE_LOCK: the same two-key shape, keyed on a chat_sessions id
 * rather than a task id, taken around #1056's fetch-verify-push-reconcile
 * cycle for one proposal. A DISTINCT classifier from the task lock on purpose:
 * the second key comes from a different id space, so sharing the classifier
 * would make task 4242 and proposal 4242 serialize against each other for no
 * reason — and, worse, would let a task submission and a proposal update that
 * genuinely must not interleave believe they were already serialized.
 */
const ADMIN_MUTATION_LOCK = 991001;
const EXTERNAL_TASK_SUBMIT_LOCK = 991002;
const PROPOSAL_UPDATE_LOCK = 991003;
// Shared by deployments; exclusive during successful kpack Build pruning.
const BUILD_RETENTION_LOCK = 991004;
// Exclusive across platform Pods; separate domains avoid id-space collisions.
const STAGING_BUILD_LOCK = 991005;
const PRODUCTION_BUILD_LOCK = 991006;
const STAGING_TEMPLATE_LOCK = 991007;
// 991008 was the preview lifecycle's (retired with it); not reused.
// #1374: the once-a-day "what needs your vote" digest, as a transaction
// lock per person (the second key is the user id): its INSERT checks again
// that none went out lately, so two passes at once send one digest.
const VOTE_DIGEST_LOCK = 991009;
// The automatic challenge scorer's tick. Exclusive across platform Pods for
// the same reason the digest is: every instance runs the same interval, and
// two of them planning the same credits at once would both read an empty
// ledger before either wrote to it. The unique index on `source_key` would
// still refuse the duplicate row, so this lock is about not doing the work
// (and not spending the grading calls) twice, rather than about correctness.
const CHALLENGE_SCORER_LOCK = 991010;
// 991011 was the Friday card's (#1688), whose conditional stamp of
// apps.weekly_digest_at is the fence; not reused.
// #2684: the Homeroom bot's work loop. Session-scoped, held by the leader
// for the length of one pass over the queue, because a pass runs container
// turns that cost money: two Pods draining the same queue would triage the
// same issue twice and pay twice. The queue's UNIQUE (app_id, issue_number)
// would still refuse a duplicate row, so this is about not doing the work
// twice rather than about correctness.
const HOMEROOM_BOT_LOCK = 991012;
// 991013: retired (the merge finalization lock; the merge is the proposal
// machine's now). Never reuse it: a release being replaced may still hold it.
// The Homeroom bot's activity cards for work already under way: the
// CLASSIFIER half of `pg_try_advisory_lock(classifier, userId)`, session-
// scoped, held while one person's missing cards are found and sent
// (homeroom-bot-activity.js catchUpCards). Two of their tabs opening the DM
// at once would otherwise each find the same piece of work without a card,
// and send it one each when it moved on a step between them.
const HOMEROOM_BOT_CARDS_LOCK = 991014;
// The checks queue's admission pass (services/checks-queue.js). Transaction-
// scoped and exclusive across platform Pods: a pass reads every run that
// holds or wants a checks slot and admits the next ones, and two passes
// reading the same free slot at once would both fill it.
const CHECKS_QUEUE_LOCK = 991015;
// 991016: retired (an app's merge queue pass; the queue is the merge-queue
// workflow machine now). Never reuse it.
// A preview attempt's Docker deploy (services/application-runtime.js): the
// CLASSIFIER half of `pg_advisory_lock(classifier, sessionId)`, session-
// scoped, held from reading the session's container's attempt label through
// starting the new container, so an older attempt cannot read the label,
// stall, and then replace a newer attempt's container. Kubernetes has its
// fence in the Deployment write itself (a replace on the version read).
const PREVIEW_DOCKER_DEPLOY_LOCK = 991017;
// A platform process's presence: the CLASSIFIER half of
// `pg_advisory_lock(classifier, key)`, session-scoped, held on one
// connection for the process's whole life (services/process-presence.js).
// What the process records as working on a session counts while it is held
// (src/workflow/rules/presence.ts, where the id is defined: the workflow's
// readers test it in SQL).
const { PROCESS_PRESENCE_LOCK } = require('../workflow/rules/presence.ts');
// #5121: an app database NAME, between a deleted app's purge and a new app
// taking the same name. The CLASSIFIER half of
// `pg_advisory_xact_lock(classifier, hashtext(db_name))`, transaction-scoped:
// taken by the apps trigger reserve_purged_app_name() (src/db/schema.sql,
// which spells the number; tests pin the two together) around a new or
// renamed slug's check and insert, and by services/app-data-retention.js
// around its re-check and drop.
const APP_NAME_PURGE_LOCK = 991019;
// A session's branch made on first use (services/session-lifecycle.js
// ensureSessionBranch): the CLASSIFIER half of
// `pg_advisory_lock(classifier, sessionId)`, session-scoped, on the
// process's lock connection (src/db/session-locks.js), held while GitHub
// creates the branch, so two first uses make one branch.
const SESSION_BRANCH_LOCK = 991020;
// A draining process's capacity claim (services/processes.js, the connection
// budget): `pg_advisory_lock(classifier, <the process's id, hashed>)`,
// session-scoped, on the process's lock connection, from the moment it is
// marked draining until it holds nothing above its drain sizes. The
// connection closes only after the pools' own end (src/db/session-locks.js),
// or at exit, so a claim still held goes no earlier than the connections it
// stands for. One classifier per role, so a process starting waits only on
// the claims of the roles it replaces.
const CAPACITY_CLAIM_LOCKS = new Map([['all', 991021], ['web', 991022], ['conductor', 991023]]);
// A change's worker evicted or about to be used (services/worker-eviction.js):
// `pg_advisory_lock(classifier, sessionId)`, session-scoped, on the
// process's lock connection, held by the eviction clock over its claim and
// the eviction, and by a turn's ensureWorker over its note of use. A turn
// starting while its worker is evicted waits, then finds it gone; an
// eviction about to claim a worker a turn just used sees it used.
const WORKER_EVICTION_LOCK = 991024;
// #6157: a preview put to sleep or woken (services/preview-sleep.js):
// `pg_advisory_lock(classifier, sessionId)`, session-scoped, on the
// process's lock connection, held by the sleep pass over its claim and the
// scale to no replicas, and by a wake over its scale back up and over the
// end of its sleep. A wake that comes during a sleep waits for it and then
// finds it asleep; a sleep never scales down what a wake just scaled up.
const PREVIEW_SLEEP_LOCK = 991025;
// One person's Monday row of the changes they voted on (services/voted-digest.js):
// the CLASSIFIER half of a transaction lock on the person, as VOTE_DIGEST_LOCK.
const VOTED_DIGEST_LOCK = 991026;
// A production app's activity admission and scale-to-zero claim. Workflows
// perform wake/deploy work; one process lock connection serves all app keys.
const APP_SLEEP_LOCK = 991027;
// One person's bring-a-friend nudge claimed (services/invite-nudge.js): the
// CLASSIFIER half of a transaction lock on the person, as VOTE_DIGEST_LOCK,
// so two projects' claims for one person cannot both pass the one-a-week cap.
const INVITE_NUDGE_LOCK = 991031;
// The text alerts sweep (services/limit-texts.js): session-scoped and held
// for one pass, so two processes' clocks cannot both text the same crossing
// before either has written its mark. A pass that cannot take it skips.
const LIMIT_TEXTS_LOCK = 991032;
// Review B3 (19 Nov 2026): one writer at a time of one stored work state
// (services/work-state.js refresh): the CLASSIFIER half of
// `pg_try_advisory_xact_lock(classifier, hashtext(item))`, transaction-
// scoped, taken before the item's facts are read. Only ever TRIED, never
// waited on: a writer that finds the item taken leaves it to the one that
// holds it (whatever it wrote marked the item, and the drain derives it
// again after that commit). Waiting could deadlock with a machine's
// transition, which holds its change's chat_sessions row FOR UPDATE while
// a holder's bell row (notifications.session_id) needs a key share on it.
const WORK_STATE_ITEM_LOCK = 991036;
// A runner runtime rolled out to production's Wasm runners
// (services/wasm-rolls.js): `pg_try_advisory_lock(classifier, 0)`,
// session-scoped, on the process's lock connection, held for a whole run of
// the roll (the check runner, every module made again, the decision, the
// Deployment written). Only ever tried: a conductor that finds it taken
// leaves the roll to the one that holds it.
const WASM_ROLL_LOCK = 991037;

module.exports = { ADMIN_MUTATION_LOCK, EXTERNAL_TASK_SUBMIT_LOCK, PROPOSAL_UPDATE_LOCK, BUILD_RETENTION_LOCK,
  STAGING_BUILD_LOCK, PRODUCTION_BUILD_LOCK, STAGING_TEMPLATE_LOCK,
  VOTE_DIGEST_LOCK, CHALLENGE_SCORER_LOCK, HOMEROOM_BOT_LOCK, HOMEROOM_BOT_CARDS_LOCK,
  CHECKS_QUEUE_LOCK, PREVIEW_DOCKER_DEPLOY_LOCK, PROCESS_PRESENCE_LOCK, APP_NAME_PURGE_LOCK, SESSION_BRANCH_LOCK, CAPACITY_CLAIM_LOCKS, WORKER_EVICTION_LOCK,
  PREVIEW_SLEEP_LOCK, VOTED_DIGEST_LOCK, APP_SLEEP_LOCK, INVITE_NUDGE_LOCK, LIMIT_TEXTS_LOCK, WORK_STATE_ITEM_LOCK, WASM_ROLL_LOCK };
