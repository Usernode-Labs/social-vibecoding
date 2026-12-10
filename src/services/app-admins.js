'use strict';

// Per-app admins (issue #788) — the shared layer between the
// dapp.json-declared `admins` block (reconciled by
// services/app-manifest.js reconcileAppAdmins into the app_admins
// table) and every consumer: the management gates in routes/apps.js,
// routes/collaborators.js and routes/approvers.js, the force-merge
// escape hatches in routes/votes.js and routes/issues.js, and the
// explicit-approval detection that keeps an app admin from quietly
// promoting a friend.
//
// Two ideas live here, deliberately together because they are two
// halves of one rule:
//
//   1. WHO. An app admin is treated as a second app CREATOR for that
//      one app (canManageApp), plus the power to force-merge that
//      app's proposals (canForceMerge). They get nothing on any other
//      app and nothing platform-wide. Full platform admins
//      (canAdminWrite) keep every power on every app regardless of
//      what a manifest says — the platform owner is never demotable by
//      a repo edit.
//
//      Deliberately NOT granted, and left on canAdminWrite alone:
//      reading/writing app secrets, deleting the app, forcing a
//      redeploy, toggling the app lock, and satisfying a locked app's
//      admin-yes requirement (services/admin-approval.js). Letting an
//      app admin satisfy the lock would let them neutralise a
//      platform-imposed lock, which is the opposite of its purpose.
//
//   2. WHEN A PROPOSAL IS RISKY. detectExplicitApprovalChange diffs
//      the manifest's protected blocks (admins, governance, visibility,
//      platform_env, secrets; services/explicit-approval.js) between
//      the merge base and a proposal's head. A proposal that changes
//      one is flagged chat_sessions.requires_explicit_approval, with the
//      primary block in explicit_approval_reason, which (a) switches
//      off the time-based merge paths for it and (b) adds the member
//      floor: a Yes from someone other than its author whenever the
//      community has more than one member (both in
//      services/governance.js), and (c) withdraws the app-admin
//      force-merge, so none of these changes can land on one person's
//      say-so.

const log = require('./logger');
const explicitApproval = require('./explicit-approval');
const repoRef = require('./repo-ref');

// Short in-process TTL cache, mirroring the governance cache in
// services/governance.js: reads happen on every management gate and
// every force-merge check, changes only land on a production deploy
// (and always call invalidateAppAdmins).
const ADMIN_CACHE_TTL_MS = 10 * 1000;
const adminCache = new Map(); // appId -> { at, ids: number[] }

function invalidateAppAdminsHere(appId) {
  if (appId != null) adminCache.delete(Number(appId));
  else adminCache.clear();
}

// Here and in every other process (access-change.js).
function invalidateAppAdmins(appId) {
  invalidateAppAdminsHere(appId);
  require('./access-change').shareAccessChange(appId ?? null);
}

// Resolved app-admin user ids for one app. TTL-cached.
async function getAppAdminIds(pool, appId) {
  const id = Number(appId);
  if (!Number.isFinite(id)) return [];
  const hit = adminCache.get(id);
  if (hit && Date.now() - hit.at < ADMIN_CACHE_TTL_MS) return hit.ids;
  const { rows } = await pool.query(
    'SELECT user_id FROM app_admins WHERE app_id = $1', [id]
  );
  const ids = rows.map((r) => r.user_id);
  adminCache.set(id, { at: Date.now(), ids });
  return ids;
}

async function isAppAdmin(pool, appId, userId) {
  if (!Number.isInteger(userId) || appId == null) return false;
  const ids = await getAppAdminIds(pool, appId);
  return ids.includes(userId);
}

// The single "may this user manage this app?" predicate. Every
// creator-tier gate should call THIS rather than re-deriving the rule,
// so the three-way condition can't drift across call sites.
// `app` must carry `id` and `created_by`.
async function canManageApp(pool, app, user) {
  if (!app || !user) return false;
  if (user.canAdminWrite) return true;
  if (user.id != null && app.created_by === user.id) return true;
  return isAppAdmin(pool, app.id, user.id);
}

// Force-merge eligibility. Full platform admins always; app admins on
// their own app UNLESS the proposal is flagged as needing explicit
// approval: an app admin force-merging a change to the admins, the
// approval rules, who can see the app or its keys would be a unilateral
// decision about exactly what the flag exists to put to another member.
// A full platform admin can still force-merge those.
async function canForceMerge(pool, app, user, { explicitApproval = false } = {}) {
  if (!user) return false;
  if (user.canAdminWrite) return true;
  if (explicitApproval) return false;
  if (!app) return false;
  return isAppAdmin(pool, app.id, user.id);
}

// Batch lookup for list serializers: the set of app ids this user is an
// app admin of. One query instead of one per row (routes/apps.js
// spreads accessFlags across every app in the home feed).
async function getAdminAppIdsForUser(pool, userId) {
  if (!Number.isInteger(userId)) return new Set();
  const { rows } = await pool.query(
    'SELECT app_id FROM app_admins WHERE user_id = $1', [userId]
  );
  return new Set(rows.map((r) => r.app_id));
}

// ── Explicit-approval detection ───────────────────────────────────────

// Canonical form for storing + diffing an admins list: trimmed,
// lowercased, deduped, sorted. Reordering, recasing or reformatting the
// manifest therefore does NOT read as a change — only real membership
// movement does.
function normalizeAdmins(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const name = entry.trim().toLowerCase();
    if (name) seen.add(name);
  }
  return [...seen].sort();
}

// Parse a raw dapp.json string into its normalized admins list. A
// missing file, unparseable JSON, or an absent/invalid block all
// resolve to [] — matching the deploy reader's leniency, and making
// "no block on either side" a non-change.
function adminsFromManifestSource(raw) {
  return explicitApprovalBlocks(raw).admins;
}

// Parse a raw dapp.json source into a manifest object, or {} for a
// missing file / unparseable JSON / a non-object top level. Every block
// then resolves to its reader's "absent" value, so garbage on one side
// and an empty manifest on the other compare equal.
function parseManifestSource(raw) {
  if (raw == null) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// A rules value (governance-rules.js) in a form that differs only when what
// it decides differs: people case-folded and sorted, groups by name.
function canonicalRules(value) {
  return {
    preset: value.preset || null,
    groups: (value.groups || [])
      .map((g) => ({ name: String(g.name).toLowerCase(), people: (g.people || []).map((p) => String(p).toLowerCase()).sort() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    rules: (value.rules || []).map((r) => `${r.group}:${r.kind}:${r.n ?? ''}${r.min != null ? `:min${r.min}` : ''}`).sort(),
  };
}

// The five protected blocks of one dapp.json source, each in a canonical
// form so only a change that MEANS something reads as one: through the
// same readers the deploy uses (app-manifest.js), with ordering, casing
// of admin names and documentation-only fields (descriptions, the
// platform_env display group) left out. What stays in is what decides
// power or carries a value: the admin roster, the approval rules, both
// visibility axes, and per variable its key, required, private and its
// defaults.
//
// A new-framework app's source (`framework: 2`, apps.framework) adds one
// more block, `declarations`: its tables, functions and drop, normalized
// (framework2/declarations.js), or { ok: false } when they do not read. An
// older app's blocks are the five, as they always were.
function explicitApprovalBlocks(raw, { framework = 1 } = {}) {
  // eslint-disable-next-line global-require
  const appManifest = require('./app-manifest');
  const parsed = parseManifestSource(raw);
  const visibility = appManifest.readVisibility(parsed);
  const governance = appManifest.readGovernance(parsed);
  const platformEnv = appManifest.readPlatformEnv(parsed);
  const secrets = appManifest.readSecrets(parsed, { platformEnv });
  const blocks = {
    admins: normalizeAdmins(appManifest.readAdmins(parsed) || []),
    // #4666: the rules a block sets, canonical, so a change to a group's
    // people or to a rule reads as a change to how changes are approved.
    governance: governance
      ? {
        approvers: governance.approvers,
        approvals: governance.approvals,
        ...(governance.rules ? { rules: canonicalRules(governance.rules) } : {}),
      } : null,
    visibility: visibility ? { build: visibility.build, view: visibility.view } : null,
    platform_env: platformEnv
      .map((e) => ({ key: e.key, required: e.required, private: e.private, default: e.default }))
      .sort(byKey),
    secrets: secrets
      .map((e) => ({
        key: e.key, required: e.required, private: e.private,
        default: e.default, staging_default: e.staging_default,
      }))
      .sort(byKey),
  };
  if (framework === 2) blocks.declarations = declarationsBlock(parsed);
  return blocks;
}

function declarationsBlock(parsed) {
  // eslint-disable-next-line global-require
  const got = require('../framework2/declarations').checkDeclarations(parsed);
  return got.ok ? { ok: true, declarations: got.declarations } : { ok: false };
}

// The data reasons (explicit-approval.js DATA_REASONS) of a new-framework
// app's change, compared by direction rather than by difference: a rule made
// narrower flags nothing, one opened wider for any audience does, through
// the `was` chain (framework2/declarations.js compareDeclarations). Head
// declarations that do not read flag nothing here: the release build refuses
// them, so they cannot merge. `addedMigrations` are the change's new or
// changed files under migrations/. { reasons, details: { reason: [message] } }
function dataReasons(from, to, addedMigrations = []) {
  // eslint-disable-next-line global-require
  const declarations = require('../framework2/declarations');
  const head = to && to.declarations;
  const base = from && from.declarations;
  const compared = declarations.compareDeclarations(
    head && head.ok ? (base && base.ok ? base.declarations : declarations.emptyDeclarations()) : null,
    head && head.ok ? head.declarations : null,
    { addedMigrations }
  );
  const details = {};
  for (const s of compared.secondYes) (details[s.reason] = details[s.reason] || []).push(s.message);
  return { reasons: compared.reasons, details };
}

// Which protected blocks differ between two explicitApprovalBlocks()
// snapshots, in REASONS order (the first is the primary reason). An older
// app's are the blocks that differ at all, as ever; a new-framework app's
// (`framework: 2`) add the data reasons above.
function changedReasons(from, to, { framework = 1, addedMigrations = [] } = {}) {
  const changed = explicitApproval.REASONS.filter(
    (r) => !explicitApproval.DATA_REASONS.includes(r) && JSON.stringify(from[r]) !== JSON.stringify(to[r])
  );
  if (framework !== 2) return changed;
  const data = dataReasons(from, to, addedMigrations).reasons;
  return explicitApproval.REASONS.filter((r) => changed.includes(r) || data.includes(r));
}

function pickBlocks(blocks, reasons) {
  const out = {};
  for (const r of reasons) out[r] = blocks[r];
  return out;
}

// Does this proposal's OWN diff change a protected dapp.json block?
// Returns { changed, reasons, reason, from, to, determinate, mergeBaseSha }:
// `reasons` every changed block in services/explicit-approval.js REASONS
// order, `reason` the primary one (what explicit_approval_reason stores),
// and `from` / `to` only the changed blocks, as compared, for the logs.
//
// Three-dot semantics: the head is compared against the MERGE BASE of
// main and the head (the point the branch was cut from), not main's
// current tip. Comparing against a moving main tip mis-flagged any
// proposal whose branch simply predated an admins change that landed
// on main afterwards (the 2648 regression): main gained a name, the
// old branch had none, and the diff read as "removes the admins list".
// Against the merge base, only edits the branch itself made count —
// which still catches every escalation (adding a name → differs
// from base; removing a base name → differs from base), while main
// moving underneath is a non-change (a three-way merge keeps main's
// version; if both sides edited the block the merge conflicts and
// never reaches the gate anyway).
//
// `determinate: false` means we could not look at all (no head ref, no
// GitHub, no parseable repo, no merge base) — which is NOT the same as
// "unchanged". Callers must not overwrite a stored `true` with an
// indeterminate `false`, or a thin session row would silently un-flag
// a proposal and hand back both the merge timers and the app-admin
// force-merge.
//
// A GitHub TRANSPORT failure throws instead, so the caller can pick its
// own fallback explicitly (evaluateMergeGate keeps the stored column).
//
// A new-framework app (apps.framework = 2) is also flagged for its data
// (explicit-approval.js DATA_REASONS): its dapp.json's declarations compared
// by direction, and a new or changed file under migrations/. Which framework
// is read from `opts.framework`, else the row's own `framework`, else
// apps.framework through `opts.pool` or the process's shared pool
// (db/pool.js, made at every process's start), and only when the diff
// touches dapp.json or migrations/. With no pool at all (a unit test's
// process) the app is taken as an older one.
async function detectExplicitApprovalChange(app, { headRef, pool = null, framework = null } = {}) {
  // eslint-disable-next-line global-require
  const github = require('./github');
  // eslint-disable-next-line global-require
  const appManifest = require('./app-manifest');
  const none = (determinate, mergeBaseSha) => ({
    changed: false, reasons: [], reason: null, from: {}, to: {}, determinate, mergeBaseSha,
  });
  if (!headRef) return none(false, null);
  if (!github.isEnabled()) return none(false, null);
  const { owner, repo } = repoRef.ownerRepo(app?.repo_url) || {};
  if (!owner || !repo) return none(false, null);

  const { mergeBaseSha, files, filesComplete } =
    await github.compareRefs(owner, repo, `main...${headRef}`);
  // No merge base (unrelated histories, vanished ref) — can't attribute
  // a diff to the branch, so keep the stored flag.
  if (!mergeBaseSha) return none(false, null);
  const touchesManifest = !filesComplete || files.includes(appManifest.MANIFEST_FILENAME);
  // eslint-disable-next-line global-require
  const declarations = require('../framework2/declarations');
  const touchesMigrations = !filesComplete || files.some(declarations.isMigrationPath);
  // Common case, one API call total: the proposal doesn't touch the
  // manifest at all. Only trust the file list when it's exhaustive —
  // the compare endpoint caps it, and a capped list missing dapp.json
  // proves nothing.
  if (!touchesManifest && !touchesMigrations) return none(true, mergeBaseSha);
  const fw = await frameworkOf(app, { pool, framework });
  if (fw !== 2 && !touchesManifest) return none(true, mergeBaseSha);

  const [baseRaw, headRaw] = touchesManifest ? await Promise.all([
    github.getFileContent(owner, repo, appManifest.MANIFEST_FILENAME, mergeBaseSha),
    github.getFileContent(owner, repo, appManifest.MANIFEST_FILENAME, headRef),
  ]) : [null, null];
  if (fw !== 2) {
    const fromBlocks = explicitApprovalBlocks(baseRaw);
    const toBlocks = explicitApprovalBlocks(headRaw);
    const reasons = changedReasons(fromBlocks, toBlocks);
    return {
      changed: reasons.length > 0,
      reasons,
      reason: explicitApproval.primaryReason(reasons),
      from: pickBlocks(fromBlocks, reasons),
      to: pickBlocks(toBlocks, reasons),
      determinate: true,
      mergeBaseSha,
    };
  }

  const addedMigrations = touchesMigrations
    ? await changedMigrations(github, owner, repo, { files, filesComplete, mergeBaseSha, headRef })
    : [];
  const fromBlocks = touchesManifest ? explicitApprovalBlocks(baseRaw, { framework: 2 }) : {};
  const toBlocks = touchesManifest ? explicitApprovalBlocks(headRaw, { framework: 2 }) : {};
  const data = dataReasons(fromBlocks, toBlocks, addedMigrations);
  const reasons = changedReasons(fromBlocks, toBlocks, { framework: 2, addedMigrations });
  const from = pickBlocks(fromBlocks, reasons.filter((r) => !explicitApproval.DATA_REASONS.includes(r)));
  const to = pickBlocks(toBlocks, reasons.filter((r) => !explicitApproval.DATA_REASONS.includes(r)));
  for (const r of reasons) {
    if (!explicitApproval.DATA_REASONS.includes(r)) continue;
    from[r] = null;
    to[r] = data.details[r] || [];
  }
  return {
    changed: reasons.length > 0,
    reasons,
    reason: explicitApproval.primaryReason(reasons),
    from,
    to,
    determinate: true,
    mergeBaseSha,
  };
}

// apps.framework for the app a row is about: a session row names it by
// app_id, an app row by id.
async function frameworkOf(app, { pool = null, framework = null } = {}) {
  if (framework === 1 || framework === 2) return framework;
  if (app && (app.framework === 1 || app.framework === 2)) return app.framework;
  const appId = Number(app?.app_id ?? app?.id);
  if (!Number.isInteger(appId)) return 1;
  let db = pool;
  if (!db) {
    // eslint-disable-next-line global-require
    try { db = require('../db/pool').getPool(); } catch { db = null; }
  }
  if (!db) return 1;
  const { rows } = await db.query('SELECT framework FROM apps WHERE id = $1', [appId]);
  return rows[0] && Number(rows[0].framework) === 2 ? 2 : 1;
}

// A new-framework app's change: the files under migrations/ it adds or
// changes (an applied one that changes fails the build; either way it is new
// code that rewrites data at release). From the compare's own list when it
// is whole, each looked up at the head (a file it removed is not one); else
// from both trees. A tree that cannot be read whole counts as a migration,
// so a change too large to list is never let through on that account.
async function changedMigrations(github, owner, repo, { files, filesComplete, mergeBaseSha, headRef }) {
  // eslint-disable-next-line global-require
  const declarations = require('../framework2/declarations');
  if (filesComplete) {
    const touched = files.filter(declarations.isMigrationPath);
    const present = await Promise.all(touched.map((f) => github.getFileContent(owner, repo, f, headRef)));
    return touched.filter((f, i) => present[i] != null);
  }
  const [base, head] = await Promise.all([
    github.listRepoFiles(owner, repo, mergeBaseSha),
    github.listRepoFiles(owner, repo, headRef),
  ]);
  if (!base || !head || base.truncated || head.truncated) return ['migrations/'];
  const shas = (list) => Object.fromEntries(list.files.map((f) => [f.path, f.sha]));
  const { added, changed } = declarations.migrationChanges(shas(base), shas(head));
  return [...added, ...changed];
}

// Persist the flag and its primary reason on a session row. Best-effort
// at every stamping point except evaluateMergeGate's authoritative
// re-verify — a failure to record it must never break a promote or a
// push. An unknown reason is stored as NULL rather than invented; every
// surface then says the generic sentence.
async function stampExplicitApproval(pool, sessionId, changed, reason = null) {
  try {
    await pool.query(
      `UPDATE chat_sessions
          SET requires_explicit_approval = $2,
              explicit_approval_reason = $3
        WHERE id = $1`,
      [sessionId, !!changed, changed && explicitApproval.isReason(reason) ? reason : null]
    );
  } catch (err) {
    log.warn('app-admins', 'Explicit-approval stamp failed', { sessionId, err: err.message });
  }
}

// The ref detectExplicitApprovalChange should diff for a given session row: the
// imported-PR head sha for imported proposals, the branch name for
// native ones. Shared by refreshExplicitApproval, evaluateMergeGate's live
// re-verify, and the sweeper's stale-flag re-check.
function headRefForSession(session) {
  return session?.source === 'imported'
    ? (session.imported_pr_head_sha || session.branch_name || null)
    : (session?.branch_name || null);
}

// Resolve + persist in one call, swallowing GitHub failures: used by
// the promote / head-change / sync-push / sweeper-backfill paths, none
// of which should fail because GitHub hiccupped. Returns the boolean
// actually stamped, or null when it could not be determined (left
// untouched).
async function refreshExplicitApproval(pool, app, session) {
  const headRef = headRefForSession(session);
  try {
    const { changed, reason, determinate } = await detectExplicitApprovalChange(app, { headRef });
    if (!determinate) return null;
    await stampExplicitApproval(pool, session.id, changed, reason);
    return changed;
  } catch (err) {
    // A head that is not on the git host: the proposal's code did not come
    // across from GitHub (services/code-missing.js). Nothing to diff, and
    // the same every time until it is pushed back, so not a warning.
    if (!require('./code-missing').isError(err)) {
      log.warn('app-admins', 'Explicit-approval detection failed (leaving flag as-is)', {
        sessionId: session?.id, err: err.message,
      });
    }
    return null;
  }
}

// The stale-PR sweeper's re-verify (server.js Pass 0). Re-detects rows
// whose stored flag is NULL (never classified — the original backfill)
// or TRUE (may have gone stale: main moved, a sync rewrote the branch —
// a below-threshold flagged row never reaches evaluateMergeGate's live
// re-check, so without this it stays flagged forever). FALSE rows are
// skipped with no GitHub call: they're the bulk of a sweep page, and a
// head change re-stamps them on its own paths — this keeps the
// per-sweep GitHub call count bounded.
//
// Returns the row's effective flag after the sweep (the fresh verdict,
// or the stored value when detection was indeterminate / threw).
// Clearing a stored TRUE is logged with the rosters so a flag flip is
// traceable in the platform logs.
async function sweepExplicitApproval(pool, session) {
  const stored = session?.requires_explicit_approval;
  if (stored === false) return false;
  const wasFlagged = stored === true;
  try {
    const detected = await detectExplicitApprovalChange(session, {
      headRef: headRefForSession(session),
    });
    if (!detected.determinate) return stored ?? null;
    await stampExplicitApproval(pool, session.id, detected.changed, detected.reason);
    if (wasFlagged && !detected.changed) {
      log.info('app-admins', 'Stale explicit-approval flag cleared by sweeper', {
        sessionId: session.id, appId: session.app_id,
        from: detected.from, to: detected.to, mergeBaseSha: detected.mergeBaseSha,
      });
    }
    return detected.changed;
  } catch (err) {
    // The sweep's "Cannot compare main...<branch>" every pass, for a
    // proposal whose code did not come across from GitHub
    // (services/code-missing.js): the stored flag stands, quietly.
    if (!require('./code-missing').isError(err)) {
      log.warn('app-admins', 'Explicit-approval re-verify failed (keeping stored flag)', {
        sessionId: session?.id, err: err.message,
      });
    }
    return stored ?? null;
  }
}

module.exports = {
  invalidateAppAdmins,
  invalidateAppAdminsHere,
  getAppAdminIds,
  isAppAdmin,
  canManageApp,
  canForceMerge,
  getAdminAppIdsForUser,
  normalizeAdmins,
  adminsFromManifestSource,
  explicitApprovalBlocks,
  changedReasons,
  detectExplicitApprovalChange,
  headRefForSession,
  stampExplicitApproval,
  refreshExplicitApproval,
  sweepExplicitApproval,
};
