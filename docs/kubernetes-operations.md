# Kubernetes runtime operations

Use this runbook when `APP_RUNTIME=kubernetes`. The standalone Compose and
host-deployer instructions in `README.md` and `SELF-HOSTING.md` describe the
Docker installation. Kubernetes platform, worker, and capture images have no
Docker daemon or socket. Talos workloads are observed through Kubernetes APIs.

## Ownership and releases

The `Build Kubernetes images` workflow resolves the current Claude Code
version once, builds the platform Dockerfile in CI, builds or reuses
worker/capture images by their tracked build inputs, and publishes one OCI
Helm chart containing all three image digests. `main` produces the stable
`0.1.*` releases tracked by Argo CD. The platform's own release uses this
workflow; generated child apps use kpack and Paketo from exact Git revisions.
Child-app Dockerfiles are not executed by kpack.

The platform image build receives the exact `GIT_SHA` that the chart supplies
at runtime. Before packaging a chart, CI runs the immutable platform image's
shell-release validator with that revision and `NODE_ENV=production`, without
network access or application startup. Missing or inconsistent generated shell
artifacts block the release.
An image built with the default `dev` stamp cannot pass this check; rebuild it
with the intended commit SHA rather than changing the runtime revision.

A push to `main` or a manual dispatch on `main` checks the current Claude
Code version. A new version changes the worker's reuse key. During quiet
periods, dispatch the workflow to pick up a release without a source push.

The worker takes whole source directories from `worker/Dockerfile.dockerignore`.
The release resolver fingerprints those same paths. Put CLI code in `src/cli`,
the local app runtime and React build entry point in `src/framework2`, and
helpers used by both the worker and platform in `src/shared`. The CLI reads
the conventions in `src/prompts`. Any file change in those directories
invalidates reuse. Hosted releases, routing decisions and maintenance belong
in `src/framework2-platform`. Keep platform services out of worker imports.

Run `node --test tests/kubernetes-image-reuse.test.js` after moving modules.
It checks relative imports against a copy of the packaged source and runs
the CLI and React release checkout. A new command launched directly by the
platform also needs an entry point test. An import check cannot see a shell
command or a path assembled at runtime.

Pull request checks run in `kubernetes-pr-checks.yml`. The required Security
merge gate covers its security and database jobs. The image jobs build and
scan when a change can reach an image's packages, and otherwise report success
without building (`scripts/pr-image-inputs.js`; the job summary says which). The release can reuse a
passing PostgreSQL 17/18 run for the merged PR when it tested the same Git
tree. The planner checks the result from the exact run attempt. If the tree
differs or the result is missing, expired, or unreadable, the release runs
the two-server role and preview-copy tests. The single-server workflow and
access tests run on pull requests.

Worker and capture image reuse is keyed to the shared build action, the
resolver that supplies the context, and each image's tracked inputs. Changes
to the release scheduler leave those keys alone. Capture's Dockerfile-specific
ignore file lists the inputs for both Docker and the reuse key, including the
worker helpers copied into the image.
For worker, the key includes the exact resolved Claude Code version. Switching
to these keys causes one build per component to populate them. Use
`force_rebuild` to refresh mutable upstream layers.

The workflow allows overlapping image builds and serializes publication.
After the image and PostgreSQL checks pass, the publisher gives the slot
to a newer verified commit on `main`. It gives a newer build up to 90
seconds to finish. If that build fails or the wait ends, the verified
revision holding the slot can publish. After the oldest unpublished
merge reaches 15 minutes, a verified revision can publish without waiting
for further builds.

Before a regular promotion, Argo CD must report the current OCI chart
digest synced and healthy with a successful sync and no pending
operation. The publisher polls for up to six minutes and fails the run if
it cannot confirm that rollout. The `release` tag stays on its current
digest in that case.

**To release at once, for example an urgent fix,** run the workflow on
`main` by hand:

```bash
gh workflow run build-kubernetes-images.yml --ref main
```

A manual run still verifies the image digests and the database and can
publish while Argo CD is unhealthy. If its checks have completed, an
automatic run waiting on the same revision gives it the slot.

Argo owns the platform Deployment, database, namespaces, service accounts and
runtime permissions. The platform owns generated apps, previews, workers and
check Jobs. Keep each change with its owner; source commits do not themselves
change the cluster. Review the normal release/GitOps diff before deployment.

Argo notices a new chart on its periodic reconcile, up to three minutes
after the push. The publisher asks Argo once, as soon as the release tag has
moved, without waiting for the answer. After a successful chart push,
`refresh-kubernetes-release.yml` requests a hard refresh to bypass Argo's cached
chart lookup, unless Argo has already started on the release. This workflow
runs outside the release queue and reports refresh failures independently
of the release result. Periodic reconciliation handles unused or failed
refresh requests.

The refresh uses `ARGOCD_REFRESH_TOKEN`, an Argo CD project-role token
that can only get the platform Application. The role, mint procedure, and
rotation live in the infra repository's
`docs/22-social-vibecoding-runtime-operations.md`.

The same workflow's **Observe Kubernetes rollout timings** job starts
independently of the refresh. It reads the successful promotion step and
resolves the immutable chart for that run and attempt. Its summary pairs
Argo's recorded sync times with the first observed digest comparison,
migration completion, healthy state, and exact source SHA from the public
`/api/version`. It samples every ten seconds for up to four minutes.
Short-lived or superseded states can be unobserved. Use the hard refresh
timestamps in the refresh job to compare the time spent requesting refresh
with the time spent waiting for the controller or rollout.

The shared build-slot prototype runs offline against recorded job times:

```bash
node scripts/replay-kubernetes-build-queue.js tests/fixtures/kubernetes-release-queue-sample.json
```

The sample uses 36 runs starting with #6960, with one row per run and
seconds relative to the first merge. Each row records the plan completion,
the wall time of each required verification job, and the time the last check
actually finished. Worker and capture use the fast path only if their
resolved digest matched the release at verification time. Three shared
slots moved the last required check for #6952 forward 182 seconds. Two
shared slots delayed the cold #6954 run 151 seconds. The replay keeps
observed job durations and models runner startup at two seconds. It covers
verification queueing. Publisher batching, chart promotion and the rollout
are governed by their existing policy. The release workflow still uses
its fixed lanes.

A merged platform PR is therefore "merged" on its card before it is running,
and nothing in that chain reports back to the platform when a link fails. The
platform watches the gap itself: `services/release-watch.js` compares the
self-hosted app row's `main_sha` (the running build) with GitHub's `main` on the
main-drift clock's cadence, reads the `Build Kubernetes images` run for the merged
commit, and once (per commit and verdict) records the stall on
`apps.release_stall`, posts to the app's group chat, and notifies the app's
admins. The Dev board shows an amber banner with the workflow run linked until
the running build catches up. A red run is reported at once; a run still going,
a run that succeeded without a rollout, or no run at all is reported after
`RELEASE_GRACE_MS` (default ten minutes). After a burst of merges,
ready runs can wait on the publication lock and the previous rollout. A run
that has not finished is reported only once no run of the workflow on
`main` has finished for the grace. A run that succeeded gives the
rollout its own grace from when it finished. Re-running the failed workflow
jobs, or the next merge, releases the commit; a build that already carries the recorded commit
reads as resolved at once, and the poller clears the record on the new build's
first tick at `main`. A token without `actions:read` degrades to the time-based
verdict rather than failing.

Nothing in that chain tells open browser tabs about the new build either; the
Pod being replaced does. The rolling update terminates the old Pod only after
the new one has been Ready for `minReadySeconds`, and the `preStop` sleep has
taken it out of the Service before `SIGTERM` arrives. On `SIGTERM`, `server.js`
`cleanup()` reads the Deployment's target revision through
`services/deploy-status.js` and, if it is another build, pushes
`platform_version` to every open `/ws/events` socket
(`ws.pushPlatformVersion`), then closes the sockets so the tabs reconnect to
the new Pod. The replaced Pod then finishes the work it started before it
exits: see "Releases let work finish" below. Every events handshake carries the same message
with the build the socket landed on. A tab prefetches the announced build into
its service-worker cache and turns the Settings version row into the reload
button (`handlePlatformVersion` in `public/js/app.js`); it never reloads
itself — the user does, from that button or a pull-to-refresh. The 10s
`/api/version` poll paints the rollout in progress and remains the fallback. A
`SIGTERM` for any other reason finds the target equal to the running build and
announces nothing.

When a stable release changes `KUBERNETES_WORKER_IMAGE`, an existing warm
worker is compared with that immutable digest before its next dispatch. An
idle worker on the old digest is recreated while its per-session PVC is kept,
so Claude's on-disk session state survives. An in-flight turn is never
interrupted for an image refresh; replacement is deferred until a later safe
dispatch. This makes the new worker image effective without a manual fleet
restart, while avoiding a rollout that kills paid work already in progress.

See the [platform chart](../deploy/helm/social-vibecoding-platform/README.md)
for configuration and the `infra/prototype/bare-metal-platform` runbooks for
cluster foundation and database operations. Read the installed image and Argo
revision when comparing source behavior with a live failure.

## Releases let work finish

A platform Pod a release replaces keeps finishing the work it started rather
than cutting it (`docs/plans/draining-releases.md`), once another platform
process of its role is serving (it waits up to a minute for one; without one,
as on a scale to zero, it cuts over as it always did). No process leads. On
`SIGTERM` it:

1. refuses anything new and marks its row in `platform_processes` `draining`;
2. quiesces the workflow runtime (no slot, timer or claim; its running work
   goes on: a person's turn, a build, a merge under way);
3. announces the new build to its tabs and closes their sockets;
4. keeps its listener open (a request it still answers, and its own loopback
   calls) and waits until it holds nothing (its own holds, in its memory),
   has no registered background work, no running workflow work and no
   request still answering;
5. then does what shutdown always did: closes the listener, stops the
   workflow runtime (its work items are given up to the next claim, which
   carries each on from what it saved), hands back checks runs, deletes its
   row and exits.

It waits at most `platform.drainMinutes` (`PLATFORM_DRAIN_TIMEOUT_MS`), and
ends early when `platform.drainingMax` (`PLATFORM_DRAINING_MAX`) newer releases
are draining too: counted by release, since one release drains every conductor
replica (a `rollout restart` of the same build is no newer release). The log says what it is still finishing every minute
(`Still finishing work before exiting`), and how it ended: `Finished this
process's work`, or `Drain deadline passed` / `Newer processes are draining
too`, with what it handed over. What it hands over is claimed again once each
item's lease lapses (a person's turn follows its coding run's journal to its
end), and a coding record nothing carries is taken to an end by the
`turn-leftovers` clock within a few minutes.

The live processes, and the workflow work running now:

```sql
SELECT id, release, role, state, drain_deadline_at FROM platform_processes
 WHERE heartbeat_at > NOW() - interval '45 seconds' ORDER BY started_at;

SELECT machine, key, kind, work_key, attempt_count, lease_until FROM wf_work
 WHERE status = 'running' ORDER BY machine, key;
```

A schema change has to stay compatible with the code of the release before it
for as long as such a Pod drains, not only for the seconds of the overlap: the
migration Job applies the new schema while it still runs. A node drain
(`kubectl drain`) waits for a platform Pod's drain as well; pass
`--grace-period` to cut it short. Each draining Pod keeps its database pools
open until it exits, so with `drainingMax` 2 up to three Pods' pools are open
at once.

The migration Job checks tenant role names in one catalog query before it
adopts databases or recreates missing roles. A failed inventory stops that
check instead of treating every role as missing. Previews skip the fleet
check. Its completion log includes `inventoryMs` and the adoption, verification
and repair counts.

Release permission setup compares the live catalog with the current policy.
Unchanged runtime grants, workflow restrictions and read-only roles execute
no permission DDL. Missing grants, changed defaults, newly added objects and
unexpected read-only access trigger repair. The debug role also authenticates
with its saved encrypted credential before reusing it; an unusable credential
is replaced. Failed read-only policy checks leave the capability unavailable.
No saved success marker substitutes for checking actual permissions. Runtime
permission logs include the objects examined, statements applied and elapsed
time.

## Shared app and preview TLS

Generated apps and previews share the installation-owned TLS Secret named by
`APP_TLS_SECRET_NAME` (default `social-apps-wildcard-tls`) in `APP_NAMESPACE`.
Provision a trusted wildcard covering `*.USERNODE_APPS_DOMAIN` before deploying
this runtime version. The foundation chart owns its Certificate and DNS-01
renewal. App Ingresses have no certificate issuer annotation; ordinary preview
rebuilds, failed-start cleanup and idle teardown neither request certificates
nor delete TLS Secrets. An installation can also supply an existing wildcard
Secret with the same ownership and coverage contract.

This is a rollout prerequisite, not an optional per-host fallback. Deploying
the runtime before the Secret is ready can leave new/rebuilt previews without
working HTTPS even when their Pods are Ready. Existing Ingresses keep their old
TLS references until reconciled or migrated. The infra runbook
`docs/23-social-vibecoding-shared-tls.md` includes a read-only migration planner,
issuance-limit recovery and explicit retirement of legacy Certificates.

## Custom domains

A project's manager can serve it at a web address they own (#4405,
`services/app-domains.js`): they add a CNAME from `app.example.com` to
`<slug>.USERNODE_APPS_DOMAIN` and a TXT record `_homeroom.app.example.com`
carrying the claim's token, and the `app-domains` clock verifies both against
public resolvers every minute. Once verified, `deployCustomDomain`
(`services/kubernetes.js`) writes a second Ingress, `sv-domain-<id>`, beside
the app's own: the same asset prefixes and gate routing, the custom host, and
a `cert-manager.io/cluster-issuer` annotation naming `CLUSTER_ISSUER`
(default `letsencrypt-public`), the one place an app Ingress asks for a
certificate of its own. The certificate lands in `sv-domain-<id>-tls` in
`APP_NAMESPACE` and goes with the Ingress when the domain is removed,
disabled or the app is deleted.

Prerequisites: the ClusterIssuer must have an HTTP-01 solver for the apps'
ingress class (the platform host's own certificate is issued the same way),
port 80 must reach the ingress for the challenge, and the app namespace's
policy must let ingress-controller traffic reach cert-manager's solver pods
there. The app's own Ingress and the shared wildcard Secret are never touched
(`tests/kubernetes-app-tls.test.js`).

To take a domain out of service without touching the project, use Disable in
the admin console's Domains section (`#admin/domains`), which deletes the
Ingress and its Secret; Enable verifies the claim again from the start.

## Before/after shots cleanup

Shots recovery retries resource cleanup for every terminal run outcome, including
superseded cancellations and stale runs. It removes current and legacy base/head
environments, their disposable databases, and hosted screenshot fixture apps.
The two-minute recovery poll handles at most 20 terminal cleanup retries, after
a five-minute grace period. Failed attempts remain pending and move behind runs
that have not been attempted, so an API outage cannot strand the rest of the queue.

`trace_summary.cleanupComplete` is trusted only with the current
`cleanupVersion` (2). Earlier versions omitted hosted fixture runtimes; these rows
are rechecked automatically. Run metadata is retained until cleanup succeeds.
A successful capture can still publish its shots with cleanup pending.

At startup and every six hours, the retention sweep also checks Kubernetes
Deployments against their shots/evidence run labels, exact runtime names and run
state. It removes up to 100 abandoned runtimes per pass, including those whose run
rows disappeared with a deleted session. It leaves nonterminal runs and resources
younger than 45 minutes alone. Ordinary apps and proposal previews are excluded.
The synthetic hosted fixture app id is `2147482999`; its `production` environment
label does not mean that it is a user's deployed app.

Recovery logs report `cleanupRetried`; retention logs additionally report
`orphanRuntimesExamined`, `orphanRuntimesRemoved` and `orphanRuntimeFailures`.
Kubernetes or database read failures abort inventory cleanup without deletion.
No separate manual cleanup is required for the historical fixture backlog after
deploying this change; use the normal platform image/chart release path.

## HTTP keep-alive ordering

The platform server (including self-previews) and newly scaffolded Node apps
set `server.keepAliveTimeout` to 75 seconds. This gives the ingress's 60-second
upstream idle timeout a 15-second margin to retire unused connections before
Node closes them. Preserve this ordering if the ingress timeout changes.
Node's default keep-alive buffer remains in effect; request and header timeouts
are separate and unchanged. The app-host gate keeps the same order toward the
apps: it closes a connection idle for 4 seconds, before an app on Node's
5-second default would (see "App-host gate").

The platform setting takes effect when the updated server is deployed. Existing
child-app repositories and previews built from older commits retain their own
server code; changing the scaffold does not retrofit them.

## Coordinated preview lifecycle (retired)

`PREVIEW_LIFECYCLE_ENABLED` and its per-session advisory lock are gone: the
preview machine (below) owns every build, checks run and teardown, one at a time
per session, as durable work. Its `preview_operations` table is dropped (a
rollback past the preview machine's deletion recreates it empty).

## Preview cleanup

Merge, archive and the preview machine's idle give-back
(`STAGING_IDLE_TEARDOWN_MS`) retire a preview through the preview machine.
Anything those paths leave behind is found by the `preview-gc` clock
(`services/staging-reap.js` `leftovers`), which lists the
`sv-preview-<appId>-s<sessionId>` Deployments and managed preview Services and
Ingresses in the app namespace and joins them back to `chat_sessions`.
Routing left after a Deployment disappeared is included once per preview;
only objects whose app and session labels agree with the exact preview name
are accepted. Every `STAGING_STALE_SWEEP_INTERVAL_MS` (15 min)
it takes each preview whose session merged, was archived or no longer exists,
and each one its row no longer names that the machine does not hold, one
target at a time. A preview whose `usernode.env.fp` label is out of date is
the release's to find: the new build's release work tells the preview
machine, which rebuilds one backing a live vote (`promoted` or `merging`) and
gives the rest back. The `preview-runtimes` clock reports a vote-backed
preview whose runtime or database is gone, and the machine builds it again.
Admin → Stale previews takes the out-of-date and finished ones at once. A
preview whose row no longer names it keeps its staging database until the
orphan database pass (`STAGING_ORPHAN_DB_SWEEP_INTERVAL_MS`, 6 h) finds nothing
connected to it.

A preview is not already gone merely because its Deployment is gone: the
cleanup presence check also reads its Service and Ingress. Routing-only
leftovers are deleted with the UID and resourceVersion from inventory, so
a same-named replacement or an object updated by a newer build survives.
An unreadable resource list aborts that pass; failed deletes remain retryable.
Live linked previews, sleeping previews, checks and active work stay protected.
If a failed workflow still holds a finished session, cleanup asks that workflow
to retire it; the transition refuses if the session reopened meanwhile.

The runtime controller needs `list` on Services in the app namespace, in
addition to its existing Deployment and Ingress inventory permissions. Apply
the foundation RBAC change before deploying this cleanup version. It grants
no Service-list access to the web role and no Secret-list access in the app
namespace. Ordinary runtime status still inventories Deployments only.

## Sleeping previews

A preview nobody has used for `PREVIEW_SLEEP_AFTER_MS` (1 h by default; 0
switches it off) sleeps (#6157, `src/services/preview-sleep.js`): the
`preview-sleep` clock (every 5 minutes, a few previews a run) scales its
Deployment to `replicas: 0`. Its image, Deployment, Service, env Secret,
database copy and the session's row stay; `chat_sessions.staging_asleep_at`
records the sleep and `staging_asleep_db_bytes` the copy's size, which
Admin → Stale previews totals. Previews backing a live vote sleep too. A
preview sleeps only while nothing works on it: no worker turn, shots run,
recorded operation, build or checks run.

Whatever opens it wakes it: a Preview click (`ensure-staging`, behind the
"spinning back up" loader), a checks run (before it starts; one that does not
wake in time is a platform-fault retry), and a direct link. A wake scales it
back to one replica and waits for the pod and its public address; nothing is
rebuilt and no checks run again. One built with another platform environment
is rebuilt instead, as the stale pass would have done. A build of a new head
deploys one replica, which ends the sleep too.

A live app draft's preview can also be asked to sleep before its hour is up
(`chat_sessions.staging_sleep_asked_at`, `live-drafts.js` `makeRoom`): a
person may keep any number of drafts, and only a few of their previews run at
once, so opening or using one more pauses the one they used longest ago. The
web role only writes the ask; the same clock takes asked previews first on
its next run, under the same "nothing works on it" rule, and a wake, a new
build or an unpublish clears the ask.

The direct link's door depends on the app-host gate:

- `APP_GATE=on`: the gate proxies to the preview's Service, finds no pod, and
  falls back to the platform's `/__app_unavailable`, which answers a sleeping
  preview's host with the "Waking this preview…" page and wakes it.
- `APP_GATE=off` (the default, and production's today): Cilium's Envoy has no
  custom error backend, so a Service with no endpoints would answer a bare
  503. While a preview sleeps, its Ingress catch-all path is pointed at the
  shared `usernode-platform-assets` Service in the same namespace instead,
  which serves the same waking page for a preview's host
  (`scripts/serve-platform-assets.js`), and it is pointed back when the
  preview wakes. The page asks the platform to wake it with a POST to
  `https://<platform domain>/__preview_wake` from the visitor's browser, so
  no new network path is needed in the cluster: the ingress controller
  already reaches the asset backend for every app's asset paths. The asset
  backend runs the platform's image and picks the page up when the release
  upserts it (`ensurePlatformAssetBackend`).

No operator step is required. Check: `kubectl -n social-apps get deploy -l
social.usernode.io/environment=staging` shows sleeping previews at `0/0`;
open one's address and expect the waking page, then the app.

Nothing is put to sleep while a workflow process of another build still
serves (a rollout or a rollback): a build from before sleep would start a
checks run on a sleeping preview without waking it. A rollback past this
change leaves the previews already asleep as they are, and the older build
reads each as stopped: it rebuilds one when it is opened, and its
`preview-runtimes` clock rebuilds the vote-backed ones, so expect a burst of
preview builds after such a rollback.

## A separate server for preview databases

By default one PostgreSQL server holds everything: the platform's database,
every app's production database, and every database a preview needs (each
app's redacted staging template, each preview's copy of it, and the copies
before & after shots are taken on). `STAGING_DB_ADMIN_URL` names a second
server for the preview side, so that the copies, the template rebuilds and
whatever previews write stop going through production's WAL, replicas and
archive. It is off unless set, and with it unset nothing changes.

What moves and what stays (`src/services/db-manager.js`, "Two servers"):

- On the preview server: staging templates (`app_<slug>_stgtmpl`), preview
  copies (`app_<slug>_staging_s<session>_<commit>`), shots copies and their
  frozen source (`…_shots_…`, `…_evsrc_…`), and the roles of all of them.
- On the main server, always: the platform's database, every app's production
  database, app forks, and the advisory locks. The redacted dump is still
  read from the main server; it is restored on the preview server, and both
  redaction passes run there and fail the build if they cannot finish.
- No table records which server a preview database is on. A drop runs on
  both servers by the database's exact name, and the sweeps list both. A
  preview built before the switch keeps working and is cleaned up on the main
  server. A preview connects with the address its container was given when it
  was built, and its runtime carries two labels written at deploy
  (`usernode.db.id`, `usernode.db.server`): a digest of the database it was
  given, as Postgres stores the name (its first 63 bytes), and the server it
  was made on. Those labels, not the session's number, are what the heal
  pass, the connection-pressure pass and the drain status judge by, because
  one proposal can have older copies on the other server.
- There is no fallback to the main server. If the preview server is down,
  preview builds fail as a platform fault and retry on the checks' own
  schedule; they do not move their full copies onto production.

### What the cluster has to provide

The chart does not create the server. It needs:

- **A PostgreSQL server that holds nothing else, with one instance.** No
  replicas and no backups or WAL archive: everything on it can be rebuilt
  from the main server.
- **PostgreSQL 18 or later** for shared-block copies. An older server works;
  it gets the plain copy, and the platform logs that once. The platform image's
  `pg_dump` and `pg_restore` (`postgresql-client` in `Dockerfile.kubernetes`,
  18 at the time of writing) must not be older than either server.
- **A data volume on a filesystem with reflink**: XFS made with `reflink=1`
  (check with `xfs_info <mount>`), or Btrfs. On Linux a copy on a filesystem
  without reflink does not fail: the kernel copies the files instead. The
  copy still skips the WAL but shares no blocks, and nothing the platform can
  query says which happened, so check the volume rather than the logs.
- **A superuser credential for the platform**, as `DB_ADMIN_URL` is on the
  main server: it creates and drops databases and roles, takes ownership of
  restored objects and ends sessions on its own disposable databases.
- **A maintenance database that exists**, named in the URL's path
  (`postgres` if the path is empty).
- **The same encoding, locale and collation provider as the main server.**
  This is yours to ensure: each copy is created from the preview server's own
  `template0`, nothing compares the two servers' settings, and a restore that
  succeeds proves nothing about them. A mismatch can change sort order and
  text comparison in previews without any error.
- **Every extension an app's database uses.** A missing one fails the
  restore, and with it that app's builds.
- **Network reach from two places.** From the platform Pods: the chart adds
  that egress rule (`previewPostgresql.namespace`, `podSelector`, `port`),
  and the server's own ingress policy has to admit them. From preview and
  shots Pods in the app namespace (`APP_NAMESPACE`): that namespace's egress
  policy is in the foundation, not in this repository, and the server's
  ingress has to admit Pods labelled
  `app.kubernetes.io/managed-by: social-vibecoding-runtime` from it. Until
  both are in place a preview builds and then cannot reach its database.
- **One address that resolves the same from both places.** A preview is
  handed the URL's host and port with its own role and password, so use the
  server's fully qualified Service name, not a Pod address. The URL it
  receives ends in `?sslmode=disable`: it connects without TLS, whatever its
  client's own default would have been.
- **Enough `max_connections` for the previews.** Each preview database is
  capped at `STAGING_DB_CONNECTION_LIMIT` (12). The connection-pressure pass
  reads the preview server's own budget and reclaims idle previews there at
  90% of it.

Lighter write settings are reasonable on a server whose contents can be
rebuilt: `synchronous_commit = off`, and `wal_level = minimal` with
`max_wal_senders = 0`, which CloudNativePG accepts only for a one-instance
cluster with archiving off. Whether the operator lets `fsync` be turned off
was not confirmed, and nothing here depends on it. The file-copy strategy
forces a checkpoint before and after every copy, which is why it is never
used on the main server.

With PostgreSQL 18 on the preview server and 17 on the main one, previews
and their checks run on a newer PostgreSQL than production does. That is a
known cost of the shared-block copy.

### Switching it on

1. Create the server and its credential, and open the two network paths.
2. Add `STAGING_DB_ADMIN_URL` to the platform Secret
   (`postgres://<user>:<password>@<host>:<port>/<maintenance database>`). It
   carries a password: keep it in the Secret, never in plaintext values.
   The host, port, user, password and database go in the address. The only
   query parameter accepted is `sslmode`; a
   URL with any other parameter (`?host=`, `?port=`, `?user=`, `?password=`,
   `?options=` and so on) is refused as a whole and preview builds fail until
   it is corrected, because the platform's two database clients would read
   such a URL as two different servers. **`sslmode` may only be `disable`
   (or left out): the preview server is reached without TLS**, by the
   platform, by its `psql`, `pg_dump` and `pg_restore` processes and by each
   preview, which is how the main server is reached today. Each is told so
   outright: the child processes get `PGSSLMODE=disable`, the platform's own
   client is given `ssl: false`, and every database URL handed to a preview,
   a shots runtime or the shots fixtures ends in `?sslmode=disable`,
   whichever of the two accepted forms the setting took. Every other mode
   is refused by name. The reason is that the three clients do not agree on
   what a mode means (node-postgres verifies the certificate for `require`
   where libpq does not) or on where the certificate authority comes from,
   and a server only one of them could reach produced previews that could
   not open their database. The server must therefore accept plain
   connections from the platform and the app namespace; one that takes TLS
   only fails every build, before production is read. TLS with a shared
   certificate authority for all three clients is a follow-up. For the same reason the address names
   exactly one host, as a DNS name or an IPv4 address (no host list, no IPv6
   literal, no socket path), and the user is made of letters, digits and
   underscores: restored objects are handed from that user to each preview's
   role by name. The platform's own `PG*` environment variables (`PGSERVICE`,
   `PGHOSTADDR` and the rest) are not passed to the `psql`, `pg_dump` and
   `pg_restore` processes that talk to the preview server; the URL is their
   whole connection. Point it at the server itself, not at a pooler that
   hands each statement to a different backend: the shared-block copy relies
   on one session staying on one server.
   With `secrets.create=true` the chart writes it from `previewPostgresql.*`
   and `secrets.previewDatabasePassword`.
3. Set `previewPostgresql.enabled: true` with `namespace`, `podSelector` and
   `port`, and sync. While `enabled` is false the chart sets the variable to
   an empty value on the platform, which overrides the key in the Secret, so
   this is the switch.

From the next platform Pod on, new previews are made on the preview server.
Each app's template is rebuilt there on its first build, and its old template
on the main server is dropped by that build. Templates of apps that do not
build again are dropped by the orphan database pass, which runs every six
hours, takes at most 50 apps a pass and skips what it cannot drop, so a large
fleet takes several passes and nothing promises a deadline. A template left
behind costs disk and nothing else. Previews that already exist stay on the main server
until they are rebuilt or torn down. `Staging template refreshed` log lines
carry `server: preview`; `refused a shared-block copy` and `older than
PostgreSQL 18` say why a server gets plain copies. `STAGING_DB_FILE_CLONE=0`
turns the shared-block attempt off without moving anything.

### Switching it off

1. Set `previewPostgresql.drain: true` (`STAGING_DB_SERVER_DRAIN=1`) and
   sync. New previews are made on the main server again. Previews still on
   the preview server keep working and are still cleaned up there; a preview
   backing a live vote is rebuilt onto the main server by the heal pass, a
   few per sweep, and any other is rebuilt the next time somebody opens it.
   Until then such a preview is reported as needing a rebuild. Builds on the
   main server do not need the preview server to answer: an old database of
   the same name there is left for the sweep if it cannot be dropped.
2. Wait until nothing depends on the preview server. This takes three
   things, and the log line is only one of them:
   - **The rollout that set the drain has finished**: every platform Pod now
     running was started with it. A Pod from before still makes previews on
     the preview server, and nothing in the line below can see what it is
     about to start.
   - **The platform's own count is empty, twice in a row.** Every ten minutes
     while draining it logs `Preview database server drain: still in use`
     with what it counted, or `Preview database server drain: no dependent
     preview, build or shots run found`. It counts every preview runtime
     that exists, in any state (running, starting, restarting, stopped),
     whose labels say its database is there; every runtime it could not
     read; the builds it can see (sessions whose checks are pending in their
     build phase, on any platform Pod, and this Pod's own builds); every
     unfinished before & after shots run; and every shots database still on
     the server. It does not see every build: a rebuild another Pod starts
     from recovery, for a proposal whose checks commit is already recorded,
     is in neither count. That is why the rollout comes first (a Pod with the
     drain setting builds on the main server, so an unseen build adds nothing
     here) and why one empty line is not enough (a build that was under way
     shows up as a runtime on the next pass). Wait for the second line on two
     consecutive passes after the rollout finished.
   - **A look at the server itself**: `pg_stat_activity` there shows no
     client on an `app_…` database. This is supporting evidence only. A
     preview holds no connection between requests or after its pool's idle
     timeout and still breaks when the server goes.
3. Then set `previewPostgresql.enabled: false` and sync, and remove the key
   from the Secret and the server. Do it in that order and without a long
   gap: once the setting is off the platform no longer looks at that server
   at all, so a preview built there in the meantime would not be noticed.

Removing the setting at once, without draining, is safe for everything on
the main server and for building: the platform is back to one server. What
it leaves behind is on the preview server: previews there keep running for as
long as the server exists, nothing cleans them up, nothing checks whether
their database is still there, and once the server is deleted each of them
answers errors until its next rebuild.

### If the preview server is wiped

Nothing has to be done by hand. The next build of each app finds no template
and rebuilds it. A preview whose database is gone is detected by looking for
the exact database its runtime was given, on the server it was made on
(at the next look, or up to a minute later while an earlier "it is there"
is still believed, and only when that server answers); the heal pass
rebuilds the ones backing a live vote,
a re-run of the checks rebuilds first, and any other is rebuilt when it is
opened. A preview built before the setting was turned on carries no labels; it
is on the main server and is not checked. If the server comes back on another version, the next copy sees it:
the version is read on the connection that makes each copy.

A failed build on the preview server is stored as a platform fault, so it
keeps being retried on the checks' platform-fault schedule (for up to a day,
two to thirty minutes apart). What people see has not changed with that: the
proposal's checks read "Couldn't finish" and the step is shown as the
author's, as for any checks error, although nothing is asked of them.

## Check runs across platform rollouts

Every merge to the self-app rolls the platform Deployment, and every checks
run in flight at that moment loses the process that was streaming its capture
and unit-suite Jobs. The Jobs themselves belong to the cluster and finish
regardless, and they are read rather than started over.

A preview checks run is the preview machine's `checks.run` work item. Each run
writes a manifest row to `check_runs` (session, commit, launch context, the
work item's key) before its Jobs are created and heartbeats it every
`CHECK_RUN_HEARTBEAT_MS` (15s). When the item's claim is lost (its process
died, or its lease ran out), the retry of the same item collects the Jobs the
manifest names (`check-harvest.collectForWorkflow`): a finished Job's log is
read, a running one is waited on, and the output goes through the same
settlement a live run ends with. It runs the checks again only when there is
nothing to read, and never settles without a unit suite that blocks merges.
A run that starts stops the still-running Jobs of the session's runs for other
commits (background deletion; their input Secrets go with them).

The repo's unit suite usually starts with the preview build: the machine's
`checks.unitEarly` launches it under an id derived from the attempt
(`sv-unit-early-…` Jobs), and the checks run against that attempt reads it,
from its own process or after a restart. It does not start for a head whose
last checks errored, or while the cluster already runs as many unit suites as
the checks queue admits (`EARLY_UNIT_SUITE=0` turns it off). In a required
pool the launcher reserves a regular proposal slot, with at most one early
reservation and another shared slot free. Waiting checks take priority when
the launcher tries to reserve. The checks run can take over the reservation
for the same attempt and commit once all the unit Jobs exist. The attempt's
retirement deletes its Jobs.

The main-watch suite after a direct merge keeps its own hand-over: a platform
process that shuts down stamps its `check_runs` rows' heartbeat as long past,
so the next attempt of the main-check machine's `main.suite` work adopts them at once
instead of a minute later (`main-watch.adoptRun`).

Every capture rechecks the exact deployed revision, image, environment
fingerprint, completed rollout, application health and public edge before
starting. Newer revisions cannot publish older output. Kubernetes rebuilds
reconcile the existing Ingress and Service instead of deleting them first,
which removes the missing-host TLS routing window; it does not promise
uninterrupted interactive previews during application/database replacement.

## Check Jobs, their input Secrets and the worker quota

A checks run creates a capture Job and a unit-suite Job in the worker namespace,
each with an input Secret the Job owns. Once the run's verdict is stored and
its `check_runs` manifest cleared, the run deletes its finished Jobs with
background propagation, which takes their Pods and Secrets too; a run
collected after a lost claim does the same once it settles. The Jobs' `ttlSecondsAfterFinished`
(3600 s) covers everything else: superseded or failed runs, the main-watch
suite, and whatever a crash leaves. Keep it at least that long, because it is
how late a retry can still read a run after a slow hand-over between processes.

`services/check-retention.js` removes what no owner will. As the `check-retention`
clock, every 15 minutes and at most 50 deletions a pass, it deletes:

- check input Secrets (`sv-capture-…-input`, `sv-unit-suite-…-input`) with no
  owner, older than two hours, that no Pod or Job in the namespace names;
- finished check Pods whose Job is gone, finished at least the Job TTL ago.

It never touches a worker's `-env` Secret or anything with an owner. It needs
`list` on Secrets and `delete` on Pods in the worker namespace, which nothing
else in the platform uses; the foundation owns those grants. Without them each
pass logs `Check leftover sweep stopped` and deletes nothing.

The namespace's ResourceQuota counts Secrets and Jobs as well as CPU. Size
`secrets` and `count/jobs.batch` for bursts of concurrent runs on top of the
worker env Secrets; they are object counts, so headroom costs nothing.

## Workflow governance machine

The governance-proposal machine in `src/workflow/` decides every governance proposal.
It has no flag: its old paths (the governance-apply ticker, the stale sweeper's
Pass 0b, the apply functions in `routes/issues.js`) are deleted.
`docs/workflows.md` explains the machine and where it runs.

- **Where it runs.** The machine runs on the conductor's replicas (see "Workflow
  runtime" below); the web Pods only append votes and wait for the outcome.
- **A runtime that fails to start ends the process.** With no other path for a
  governance proposal, a Pod without the workflow runtime exits at boot and
  Kubernetes restarts it, rather than serving without it.
- **A conductor whose workflow loops fail to start exits** and is restarted, as for the
  runtime itself.
- **Ownership is enforced.** A write to an enrolled governance proposal's status or audit
  keys from outside the machine is refused (`WF_OWNERSHIP_VIOLATION`). A row is enrolled
  when it is filed, or
  by the release machine's adoption if filing failed (`enrollGovernance`).
- **Rolling back past this release** is no longer possible: every release a rollback
  could reach postdates it, and the infra values no longer carry
  `platform.workflowGovernanceEnabled` (Usernode-Labs/infra 352b03d).
- **Verify after a release.** The Pod's log shows `Workflow runtime started` and, on
  the conductor that ran the release's adoptions, `Enrolled open governance proposals`
  when there were any; Admin → Workflows lists the enrolled proposals and its problems
  panel is empty.

## Workflow merge-followups machine

The merge-followups machine in `src/workflow/merge-followups/` runs what follows a merge
(the production deploy, preview teardown, included changes, closing requests, the
announcements) as durable work, and a change reads live only once production runs it. It
has no flag: the old merge tail (`finalizeMerge` and its follow-ups), the
`merge-followup-recovery` sweep and the boot resume of issue-close watches are deleted.
`docs/workflows.md` explains the machine.

- **A merge is only reported.** The proposal machine's merge attempt (`merge.attempt`)
  tells merge-followups `Merged` in the transition that records GitHub's answer. An
  answer that never came leaves the proposal `merging` (`unconfirmed`), and it asks
  GitHub again until GitHub says; the `merged-by-hand` clock also looks on GitHub for
  merges of promoted rows every six hours (`proposal-scans.js lookMergedByHand`), so a
  pull request merged by hand is recorded within six hours.
- **Ownership is enforced.** Only the machine moves a proposal into `merged`, and a write
  to a merged row's `merged_at`, `merge_commit_sha`, `included_in_session_id` or `live_at`
  from outside it is refused (`WF_OWNERSHIP_VIOLATION`).
- **Rolling back past this release** is no longer possible: every release a rollback
  could reach postdates it, and the infra values no longer carry
  `platform.workflowMergeFollowupsEnabled` (Usernode-Labs/infra#43).
- **Verify after a release.** The Pod's log shows `Workflow runtime started` with
  `merge-followups`; the next merge appears in Admin → Workflows as
  `merge-followups / session:<id>` and reaches `live`, and the proposal's thread says "is
  live" after the deploy, not before.

## Workflow app-delivery machine

The app-delivery machine in `src/workflow/app-delivery/` runs every production deploy of
an app, one at a time per app and at most four at a time across the conductors, for everyone who
asks (a merge, a secret change, a project's first deploy, main moving, Check for updates,
Redeploy, a rollover whose image is gone, a demo reset), and heals an app reported down,
never beside a deploy. It has no flag: each caller used to deploy itself, in its own
process, with "deploying" in that process's memory; now it records a request and the
machine deploys. `docs/workflows.md` explains the machine.

- **Where the deploys run.** `app.deploy` is a work item, run by whichever conductor
  replica claims it. Each deploy clones the app into that Pod's `/tmp` and builds there,
  as previews do.
- **"Deploying" is durable.** It is `apps.deploy_state`, read by every Pod and after a
  restart; a deploy whose process died is retried after its lease. A deploy that never
  answers (a hung build or lock) is ended by an admin in Admin → Workflows (`EndDeploy`).
- **Ownership is enforced.** A write to `apps.deploy_state`, `deploy_started_at` or
  `deploy_from_sha` from outside the machine is refused (`WF_OWNERSHIP_VIOLATION`).
- **During the rollout that brings it.** An old Pod still deploys the old way; the
  cross-process build lock keeps its deploy and the machine's from running on one app at
  once, and each reads the other's "deploying".
- **Rolling back past this release.** Older code deploys in each caller again. It still
  runs a deploy app delivery had under way (it registers the machine while one is), but a
  request left open after a failed deploy waits: the merge or secret change that asked is
  version 5, which older code leaves alone, so it is answered once the release comes back.
  Nothing in the infra values needs keeping for it.
- **Verify after a release.** The Pod's log shows `Workflow runtime started` with
  `app-delivery`; the next deploy appears in Admin → Workflows as
  `app-delivery / app:<id>`, `deploying`, then `idle`, and the version pill spins during
  the deploy after a page reload, too.

## Workflow preview machine

The preview machine in `src/workflow/preview/` builds, checks and retires every
proposal's preview, and the App bench studio's previews, as durable work, and records
who is working on a session. It has no flag: its old paths (the per-process build queue,
the preview lifecycle, the check harvest's sweep, the in-memory capture seat, the early
unit suite's module, the turn tails' own builds) are deleted. `docs/workflows.md`
explains the machine.

- **Where the work runs.** Its builds and checks runs are work items, run by whichever
  conductor replica claims them, at most ten of each at once across them all. Each build
  clones the proposal into that Pod's `/tmp` and follows its rollout there, so size
  `platform.conductor.resources` for the previews one Pod may build at once.
- **On the cluster.** A preview keeps its per-session Deployment, Service and Ingress
  (`sv-preview-<appId>-s<sessionId>`). Each attempt has its own env Secret
  (`<name>-env-a<n>`) and database (one per claim of its build, should a build be claimed
  again after a crash), and the Deployment carries the annotation
  `social.usernode.io/preview-attempt`: the newest attempt that wrote it and which claim
  of its build, as `n.k` (a bare `n` is claim 0). The attempt's Secret carries the same
  annotation, so an older claim never writes its database back into it. A failed rollout
  restores the template that served, so the older revision keeps serving. Each platform
  process also holds one more database connection, for its presence lock.
- **The sweeps only observe.** The boot heal and the sweeper's heal report a runtime
  that is gone or stale to the machine, the stuck-checks sweep hands it a row with no
  verdict, and the reapers ask it to retire; each leaves a session it is building,
  checking or retrying alone. The orphan-database sweep keeps every database of a
  session it holds.
- **Ownership is enforced.** A write to a held session's preview or checks columns from
  outside the machine is refused (`WF_OWNERSHIP_VIOLATION`). The staging seeds in
  `migrate.js` leave a row it holds alone.
- **Rolling back past this release** is no longer possible: every release a rollback
  could reach postdates it, and the infra values no longer carry
  `platform.workflowPreviewsEnabled` (Usernode-Labs/infra 352b03d).
- **Verify after a release.** The Pod's log shows `Workflow runtime started` listing
  `preview`; Admin → Workflows shows each new revision as `preview / session:<id>` going
  through `preparing` and `checking` to `settled`, with an empty problems panel; and
  `kubectl -n social-apps get secrets` shows `-env-a<n>` Secrets only for attempts that
  serve or are being prepared.

## Workflow runtime

The workflow (docs/workflows.md) runs on the conductor's replicas
(`platform.conductor.replicas`, two in production, set in the infra values): every
replica runs every machine's pipeline slots, timers and work. No process leads: what the
leader ran is workflow work or a clock (`src/workflow/clock/`), and a person's turn is the
`turn` machine's work item. The web Pods decide nothing; they append and wait.

- **Limits hold across the replicas.** A work kind's limit (four deploys, four shots
  copy builds, ten preview builds, ...) counts every replica's running items, a draining
  one's too. A second replica is failover, not more at once.
- **A node lost** with a conductor: its database sessions are reaped within about 40
  seconds and its work is claimed by the other replica after its lease (one to two
  minutes). The conductors spread across nodes (`topologySpreadConstraints`, best
  effort), and the PodDisruptionBudget lets a drain evict one at a time.
- **Its own database pool** is `platform.conductor.dbPoolMax` (30), beside the
  runtime's `WF_POOL_MAX` (10). A web Pod's runtime pool is 2.
- **What a release owes** an older one (the boot adoptions) runs once per release, as the
  `release` machine's work; Admin → Workflows shows `release / release:<sha>` and what each
  adoption did (an adoption that kept failing, its error; the others still ran).
- **Verify after a release.** Both conductors log `Workflow runtime started`; Admin →
  Workflows names them under "Needs a person" ("Run by …"), and `release:<sha>` reaches
  `done`.

### Workflow alerts

The conductors serve the workflow's metrics on `platform.conductor.metricsPort` (9464,
`GET /metrics`, not exposed by the Service), read from Postgres on each scrape, on one
connection with a 5-second limit. The chart's PodMonitor (`<fullname>-conductor-workflow`)
has Prometheus scrape them, admitted by the platform's network policy from
`monitoring.namespace`, and its PrometheusRule alerts. Both render only on a cluster with
the Prometheus Operator's kinds (`monitoring.coreos.com/v1`, which Argo CD passes to Helm):

| Alert | When | Severity |
|---|---|---|
| `SocialWorkflowNoConductor` | no conductor available for 2 minutes | critical |
| `SocialWorkflowConductorUnderStrength` | fewer available than asked for, 15 minutes | warning |
| `SocialWorkflowConductorRestarting` | more than three restarts in 30 minutes | warning |
| `SocialWorkflowWorkNobodyTakes` | work a conductor could take has waited over 5 minutes, for 5 minutes | critical |
| `SocialWorkflowEventsNotDecided` | an event has waited over 2 minutes to be decided, for 5 minutes | critical |
| `SocialWorkflowWorkKeepsLapsing` | one item's lease lapsed three times in an hour (its process died, hung or lost the database) | warning |
| `SocialWorkflowInstancesFlagged` | instances faulted or stalled for 15 minutes | warning |
| `SocialWorkflowDeadlinesOverdue` | deadlines passed without firing, 10 minutes | warning |
| `SocialWorkflowSlowDecisions` | people's events take over 5 s to be decided (p95), 15 minutes | warning |

Alertmanager here is default-deny: these reach Discord only once the infra repository's
route allowlist names them (`alertname =~ "SocialWorkflow.*"`, namespace
`social-platform`). Work waiting behind a kind's limit, or for a newer release's
process, is not "nobody takes it". Admin → Workflows shows the same signs under "Needs a
person".

**Rolling back past this release.** A rollback past roadmap item 3.2 (#5793) is not
supported: the release after it dropped what a release from before 3.2 still reads
(`process_holds`, `shots_eval_trials.proxy_cents`, the `apps.creating_owner` and
`starter_images.owner` columns), and 3.2 itself deleted what a release from before #5714
needed from the releases beside it (the holds it read, its conversations' claims renewed,
its Stop forward, the turn-spend mark). A rollback to #5793 itself needs one step (the
first item below): its migration Job recreates what it names, all empty, and sets
`apps.creating_owner`'s default again. What it does with the newer releases' state:

- The `turn` instances this release wrote are at version 3 (a person's turn on a change
  that did not end its own way owes `turn.repair`), which that release leaves alone: a person's
  turn on them waits. Once no process of this release is live (`platform_processes`), lower
  them; their data is the same shape, and their `turn.repair` work waits unclaimed (on a
  roll forward, one owed more than six hours earlier is skipped). Lower them before any
  older release's rollback step, whose SQL names version 2:

  ```sql
  BEGIN; SET LOCAL app.wf_writer = 'transition';
  UPDATE wf_instances SET machine_version = 2 WHERE machine = 'turn' AND machine_version = 3;
  COMMIT;
  ```
- Turns this release recorded carry no turn-spend mark, so it keeps none of their calls: a
  turn that ends without Claude Code's report is billed nothing for them.
- A ready-made app's image whose build a process of this release was cut in reads
  `building` until an admin presses Rebuild (Admin › Templates).

## State that decides, on the workflow (roadmap item 3)

This release moved what a process kept in memory and decided from onto the workflow and
Postgres: consequences owed by the transaction that decides them (`Voted`, `MailOwed`,
`PlanOwed`, `DiagramStored`, `ConflictResolved` from the measurement, a turn's stalled
notice and name), shared rate limits (`rate_limit_hits`), wallet challenges and the
waitlist's connect states in tables, the wallet-link poller as the `wallet-links` clock,
the Workshop's debounce on its row, the admin's fleet jobs as on-demand clocks,
report and dictation claims, and the hand-off's ordering under the proposal lock. `docs/workflows.md` explains each.

- **During the rollout.** Events an older conductor refuses as unknown are asked again
  once no older workflow process serves (the `reask-refused` clock). An admin's rollover
  or "reap previews now" is refused while an older workflow process serves ("a platform
  release is rolling out"). A wallet challenge, a waitlist connect round trip or an export
  ticket started on one build and finished on the other fails, and the person tries
  again. An older web Pod's rollover can run beside the new clock's: the build lock takes
  each app in turn.
- **Rolling back past this release.** Roll forward instead when you can. Older code
  leaves alone the instances this release wrote: `turn`, `bot-change` and `app-creation`
  at version 2, `proposal` at version 5 (their conversations, changes and projects stop
  moving). For a rollback that lasts, once no process of this release is live
  (`platform_processes`), lower them; their data is the same shape. A proposal with a
  diagram move under way or queued stays at version 5 (older code has no handler for
  `pr.diagram`, and its GitHub moves would wait behind it) and moves again on the roll
  forward:

  ```sql
  BEGIN; SET LOCAL app.wf_writer = 'transition';
  UPDATE wf_instances SET machine_version = 1
   WHERE machine IN ('turn', 'bot-change', 'app-creation') AND machine_version = 2;
  UPDATE wf_instances SET machine_version = 4
   WHERE machine = 'proposal' AND machine_version = 5
     AND COALESCE(data->'pr'->>'running', '') NOT LIKE 'diagram:%'
     AND NOT COALESCE(data->'pr'->'next' @> '[{"kind": "pr.diagram"}]'::jsonb, FALSE);
  DELETE FROM app_report_ai WHERE input_hash = '';
  COMMIT;
  ```

  The last line removes a report generation's claim row, which older code would show as
  an empty report. Work of this release's kinds (`dm.mail`, `bot.tellApproved`,
  `turn.stalled`, `turn.name`, `app.plan`, `app.earlyLook`, the new clocks' runs) waits
  unclaimed; on the roll forward a notice owed more than six hours earlier, and a fleet
  job asked more than six hours earlier, is skipped rather than said or run late.

## Read-only inventory and logs

These examples use the organization namespace and Deployment names. Substitute
the configured names for another installation. Resource names come from API
inventory; a Docker container ID or old single-server name is not a Pod name.

```sh
kubectl -n social-platform get deployment social-vibecoding
kubectl -n social-platform logs deployment/social-vibecoding -c platform --tail=200
kubectl -n social-apps get deployments,pods,services,ingresses
kubectl -n social-workers get deployments,pods,jobs,pvc
kubectl -n social-builds get builds.kpack.io,pods
kubectl -n social-builds get resourcequota
```

For one preview or worker, select `social.usernode.io/session-id=<session id>`.
For one application, select `social.usernode.io/app-id=<app id>`. For example:

```sh
kubectl -n social-workers get pods -l social.usernode.io/session-id=42
kubectl -n social-apps get pods -l social.usernode.io/session-id=42
```

Once the inventory gives the actual Pod name:

```sh
kubectl -n social-apps logs POD_NAME -c app --tail=200
kubectl -n social-apps logs POD_NAME -c app --previous --tail=200
kubectl -n social-workers logs WORKER_POD_NAME -c worker --tail=200
kubectl -n social-workers describe pod WORKER_POD_NAME
```

`--previous` reads the preceding container incarnation in that Pod; it cannot
recover an already deleted Pod. Inspect current and previous termination
reasons, restart counts, scheduling conditions and readiness together. An old
ready replica can still serve while the desired image is failing to start.
ResourceQuota reports reservations and object counts, not measured CPU or
memory consumption. Do not substitute Docker host statistics for cluster usage.

Capture Jobs default to an 8-CPU / 6Gi limit for sixteen concurrent browser
groups, with 4 CPUs / 3Gi requested. The foundation worker LimitRange must allow
at least 8 CPUs and 6Gi per container. `CAPTURE_CPUS`, `CAPTURE_MEMORY` and
`TEST_CONCURRENCY` override these settings on the platform. Memory is the bound
on the pool — budget roughly 150 MiB per concurrent page plus 1 GiB for the
browser — since the capture browser composites in software (Skia, not a
SwiftShader GPU process) and a page load costs well under a CPU-second. CPU
requests are scheduling reservations, so the larger limit allows bursts but
does not guarantee eight idle cores. Check historical CPU throttling as well as
completion: a successful Job can still produce timing-sensitive assertion
failures under CPU contention. Unit-suite Jobs default to 8 CPUs / 4Gi (the CPU
quota sets `node --test`'s process-pool size), requesting 4 CPUs / 1Gi.
Evidence replays share the capture reservation. A smaller explicit CPU limit
also caps the request; coding-worker resource settings are independent.

`CHECKS_MAX_CONCURRENT_RUNS` (default 4, chart `config.checksMaxConcurrentRuns`)
bounds how many proposal checks runs have Jobs in the worker namespace at once;
main-watch's run of main has one slot besides them. A run waits for its slot
after its preview is built and before it creates a Job, so the namespace
quota no longer queues Pods whose deadlines are already running. The slots are
the live `check_runs` rows: `admitted_at IS NULL` is a run waiting,
`queued_at` its place in line. Red check runs track check-Job CPU across the
cluster (9% under 10 cores, 24 to 29% above, October 2026), because every
preview under test loads the one shared Postgres primary; lower the cap
before raising quotas when proposals' checks go red together.

All three check kinds carry `social.usernode.io/workload=check`. A hostname
topology-spread preference counts that group across sessions in the worker
namespace, honoring node affinity and taints. It favors an even distribution
but permits imbalance when available node capacity requires it. CPU requests
control admission and CPU share under contention; burst limits are unchanged.
Existing Jobs keep their requests and placement until completion. Raise the
worker namespace CPU-request quota before deploying this runtime if its old
budget would prevent the intended check concurrency. Reserve platform CPU
separately through the installation's `platform.resources.requests.cpu`, with
namespace quota headroom for rolling-update overlap and migration.

`CHECK_NODE_POOL` (default empty, chart `config.checkNodePool`) replaces that
spread with a preference for a dedicated node pool, given as the pool nodes'
label `key=value`. The pool's nodes carry the label and the same pair as a
`NoSchedule` taint; check Pods tolerate the taint and prefer the label, and
fall back to the other nodes when the pool is full or down. The worker
namespace's CPU-request quota still bounds them wherever they run, so raise it
with the pool's capacity. To see where checks ran:
`kubectl -n social-workers get pods -l social.usernode.io/workload=check -o wide`.

Self-app previews (`USERNODE_ENV=staging`) do not build worker images, inspect
Docker or Kubernetes workloads, or read the parent's deployment status. Their
status API reports `runtimeKind: preview` and `runtimeAvailable: false`; fleet
counters are null and the UI labels runtime status unavailable. Cloned app and
session rows do not establish live workload readiness. Preview isolation does
not require forwarding runtime credentials or a Kubernetes service-account token.

The authorized `usernode-debug containers` and `usernode-debug logs <name>`
interfaces accept managed runtime names such as `sv-worker-s42` and
`sv-preview-7-s42`. Their inventory includes readiness but leaves CPU/memory
usage null when measured usage is unavailable.

### When a platform Pod was slow or failed its liveness probe

Every platform process writes, just after each minute ends, how busy it
was (`server_process_minutes`: CPU time, how much of the minute its event
loop was busy, the loop's delays, stalls, garbage collection and memory
peaks; services/process-health.js) and what each route cost it
(`server_route_minutes`: requests, total and longest time, bytes, by route
template, with the requests whose client gave up first counted as
`aborted`, and event streams and long polls as `streams`, their waiting
left out of the time; services/server-error-counts.js). Read the minutes
around the incident, by Pod, then the routes of the busiest minutes:

```sql
SELECT minute, pod, role, round(cpu_ms) AS cpu_ms, loop_utilization, loop_delay_max_ms,
       stalls, stall_max_ms, gc_ms, rss_mb
  FROM server_process_minutes
 WHERE minute BETWEEN '<from>' AND '<to>' ORDER BY minute, pod;

SELECT minute, pod, method, route, requests, aborted, round(total_ms) AS total_ms,
       round(max_ms) AS max_ms, bytes
  FROM server_route_minutes
 WHERE minute BETWEEN '<from>' AND '<to>' AND pod = '<pod>'
 ORDER BY minute, total_ms DESC;
```

A stall of a second or more is also logged as it ends ("The event loop
stalled": `stallMs` is the gap between the watcher's wake-ups,
`blockedAtLeastMs` the part of it the loop was surely held), with the
requests still in flight, the slow ones that finished across it and the
collection time inside it; a stopping process logs the requests it was
answering ("Draining in-flight requests and background work"). A process
killed outright mid-stall logs neither; its minutes up to the one it was in
are already written. Route costs are kept 7 days, process minutes 14.

## IP address retention

The platform keeps a person's IP address for `IP_RETENTION_DAYS` (default
180, six months; whole days from 1 to 3650; any other value keeps 180). The
privacy notice states the same period, so change the two together. The `ip-retention`
clock clears older addresses once a day (`src/services/ip-retention.js`
lists each column) and keeps the rows. A pass that cleared anything logs
`Cleared expired IP addresses` with a count per table.

The database is only one copy. The platform also writes a client address into a
few stdout lines (rate-limit refusals, internal-route refusals, patch-upload
refusals, database-export audit lines), and those live wherever container
output is kept. Nothing in this repository ships logs anywhere, so these steps
are the cluster's:

1. **Kubelet container logs.** Kubelet rotates by size only, so bound the
   size. On Talos, add to the machine config of every node and apply it:

   ```yaml
   machine:
     kubelet:
       extraConfig:
         containerLogMaxSize: 10Mi
         containerLogMaxFiles: 3
   ```

   (`talosctl -n NODE patch machineconfig --patch @kubelet-logs.yaml`). On
   the platform 30Mi is days of output, not months, and a container's logs
   also go when its Pod is deleted, which every release does. Check with
   `kubectl get --raw /api/v1/nodes/NODE/proxy/configz` that the two values
   took.
2. **Any log collector** (Loki, Vector, Fluent Bit, a hosted service) set up
   outside this repository must keep platform logs no longer than
   `IP_RETENTION_DAYS`. For Loki: `limits_config.retention_period: 4320h`
   with `compactor.retention_enabled: true`.
3. **Database backups** hold the addresses that were in the database on the
   day of the backup. Keep backups no longer than the period plus the backup
   rotation, or say so in the notice.

The in-memory log ring behind `/api/status` holds the last 200 lines and is
gone when the process restarts.

## Build and startup failures

Find the kpack lifecycle Pod through the Build's `status.podName`, then inspect
the init-container names and logs for the failing phase:

```sh
kubectl -n social-builds get build BUILD_NAME -o jsonpath='{.status.podName}{"\n"}'
kubectl -n social-builds get pod BUILD_POD_NAME -o jsonpath='{.spec.initContainers[*].name}{"\n"}'
kubectl -n social-builds logs BUILD_POD_NAME -c build --tail=200
```

The runtime captures bounded, redacted build and preview failure logs before
cleanup. Once the Pod is deleted, use the persisted build/check failure and
platform diagnostic log. Retention and its read-only preview are documented in
[kpack Build retention](kpack-build-retention.md). Build diagnostics need `get`
on `pods` and `pods/log` in `social-builds`; the foundation owns those grants.

Worker setup reports clone/checkout phases before readiness. A fatal setup
marker, scheduling problem or admission failure is a bootstrap failure, before
agent dispatch. Worker readiness requires the container-local bootstrap marker;
Deployment availability by itself is not enough. Turn OOM attribution uses Pod
termination evidence from the current turn, including a container restart.

Database connection exhaustion is an infrastructure error, not a failing app
diff. Check the configured database Service and namespace. The cluster runtime
uses networked PostgreSQL clients; do not run `docker exec usernode-db` on a
cluster node or assume the historical standby is the active writer.

## Platform deployment reporting

`/api/version` and admin status observe the platform Deployment. The chart
grants only `get` on that Deployment. Rollout, failed, paused and unavailable
states are distinct; API failure is not reported as an idle, healthy rollout.
The response's `scope: rollout` excludes image build and chart publication.
Use the source repository's `Build Kubernetes images` workflow for those stages
and Argo CD for chart sync/migration-hook failures before a Deployment update.

Self-app merges trigger the normal GitHub workflow. The cluster does not use
the host's `deploy-status.json`, deploy-nudge file, systemd poller, Caddy reload
or Compose blue/green scripts. Rollback is a reviewed GitOps/image revision
change; the single-server `rollback.sh` is not a cluster rollback mechanism.

## App-host gate

Cilium's Envoy has no forward-auth hook, so on this runtime nothing
platform-owned sat in front of app and preview hosts: a view-private app was
gated only by its own code, and an app opened at its own address could not
sign anyone in. `APP_GATE=on` (chart `config.appGate`, `"on"` by default since
2 Nov 2026) puts a small proxy in front of every managed app and preview
Ingress: the `usernode-app-gate`
Deployment in the app namespace (two replicas, `maxUnavailable: 0`, the
platform's own image running `scripts/app-gate.js`). It asks the platform's
`/__caddy/access` about each request, exactly as Caddy does on the standalone
deployment, and proxies what is allowed to the app's Service. The three asset
prefixes keep going straight to `usernode-platform-assets`.

The gate holds no keys and reads no database. It fails closed: if the platform
cannot be asked for 15 seconds, the visitor gets 503.

Every release replaces the gate's replicas (and the asset backend's), one at a
time. Kubernetes signals a replaced Pod at the moment it leaves the Service,
and Cilium's Envoy, which retries nothing, hears of it a moment later, so a
5-second `preStop` sleep keeps the Pod serving until Envoy has stopped sending
to it. On `SIGTERM` the gate then accepts nothing new, lets what it is
answering finish, and after 20 seconds (`DRAIN_MS`) ends what is still open
(a stream, a WebSocket), whose clients reconnect through the other replica.
Without the sleep, one app saw 17 requests answered 503 in two seconds when a
release rolled the gates (2 Dec 2026).

The Wasm runners are replaced one at a time too, but the gate reaches them by
their own addresses, which it reads from DNS and keeps for 5 seconds, not
through Envoy. A runner has no `SIGTERM` handler, and Kata stops such a
process at once, so its `preStop` sleep is 10 seconds: it keeps answering
until every gate's list has dropped it. A gate whose request fails on a runner
reads the list again and resends once, never to that same runner: with none
other listed, to the runner Service, which reaches only ready runners. Without
both, a rollout of the runners cost 9 of 12,000 requests at 50 a second
(2 Dec 2026).

The gate keeps its connections to the apps open between requests, and closes
one left idle for 4 seconds (`UPSTREAM_IDLE_MS`). An app closes an idle
connection too (on Node's default, after 5 seconds; see "HTTP keep-alive
ordering"), and a request sent on it just as it does is lost with a reset.
Node's connection pool shortens its own idle limit to an app's
`Keep-Alive: timeout` hint, but without a limit of its own it kept each
connection until the app closed it. A GET or HEAD with no body that still
fails with a reset on a reused connection is sent once more on a new one; a
write never is, since the app may have acted on it. Before this, the gate logs
of the 8 days up to 2 Dec 2026 hold 4 lone resets on apps, most likely this
race, each answered with the restarting page.

What it needs (the infra repository's foundation chart provides both in its
tenant network policy, `tenantNetworkPolicy.enabled`):

1. The app namespace's network policy (foundation repository) must allow the
   ingress controller to reach pods labelled
   `app.kubernetes.io/name=usernode-app-gate` on 3000, those pods to reach
   generated app and preview pods on 3000, and those pods to reach the
   platform Service (`PLATFORM_INTERNAL_URL`). The platform's own policy
   already admits the app namespace (`networkPolicy.internalCallerNamespaces`).
2. `PLATFORM_INTERNAL_URL` must be set (the chart sets it from
   `config.internalUrl`).

Turning it on (the default): `config.appGate: "on"` and sync. The app-gate clock (a
workflow job only the newest build runs, every ten minutes) brings the gate
up, waits for it to be ready, and only then repoints every managed Ingress's
catch-all path at it. If the gate does not come up, no Ingress is
touched. New deploys follow the same rule.

Check: `kubectl -n social-apps get deploy usernode-app-gate`, then open a
private app's own address signed out (expect the platform's view of the app)
and signed in (expect the app, signed in).

Turning it off, the fallback: set `config.appGate: "off"` and sync. Within
ten minutes of the new build serving, the app-gate clock repoints every
Ingress straight back to its own Service. An older build still running during
the rollout never routes them back through the gate, and a rollback is
applied the same way. In an incident, without waiting for a sync:

```sh
kubectl -n social-platform exec deploy/social-vibecoding -- node scripts/app-gate-switch.js off
```

This applies at once. Then set `config.appGate: "off"` too, or the clock's
next run, or an app deploy, routes through the gate again. `config.appHostSignin: "off"`
(`APP_HOST_SIGNIN`) separately turns off signing people in at an app's own
address, on both runtimes; the gate still keeps private apps members-only.

**Offline apps** (`config.appOfflineCache`, `APP_OFFLINE_CACHE`, `"on"` by
default; `src/services/offline-cache.js`). With the gate on, it makes the
gate give production app pages and files a 30-day fresh lifetime (never
`/api/`, never a preview, never over an app's own `no-store` or `private`),
serves the shared `/usernode-*` files stale-while-revalidate, and tells the
shell to open apps from the browser's cache when offline. `"off"` and a sync
turn it off; nothing in any app changes either way.
Check: an app page's response through the gate carries
`Cache-Control: max-age=2592000`.
