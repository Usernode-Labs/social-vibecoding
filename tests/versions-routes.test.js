'use strict';

// Versions, as the payloads and routes say them (docs/plans/versions.md,
// "API shapes"):
//
//   src/services/version-links.js   upstream_link / versions on the app,
//                                   made_from / versions on the community,
//                                   and the original's hub
//   src/routes/versions.js          GET /versions, POST /follow-pr
//   src/services/follow-pr.js       the proposal that sets followOriginal
//   src/services/app-manifest.js    followOriginal, reconciled on deploy
//
// And templates ("Templates" there), which ride on the same reads and the
// same kind of proposal:
//
//   src/services/version-links.js   template / template_communities
//   src/routes/versions.js          POST /template-pr
//   src/services/template-pr.js     the proposal that sets template.enabled
//
// Run with: node --test tests/versions-routes.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const versionLinks = require('../src/services/version-links');
const followPr = require('../src/services/follow-pr');
const templatePr = require('../src/services/template-pr');
const appTemplate = require('../src/services/app-template');
const appManifest = require('../src/services/app-manifest');

const ORIGINAL_ROW = {
  original_id: 3, original_slug: 'tier-list', original_name: 'Tier list', original_created_by: 1,
  original_self_hosted: false, original_collab_visibility: 'public', original_view_visibility: 'public',
  original_moderation_suspended_at: null,
};

function linksPool(row) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      if (/FROM apps a\s+LEFT JOIN apps o/.test(sql)) return { rows: row ? [row] : [] };
      // checkAppAccess: no block, not a collaborator.
      return { rows: [] };
    },
  };
}

// ── The app and community payloads ────────────────────────────────────

test('a version says what it was made from and whether it gets its updates', async () => {
  const pool = linksPool({ upstream: { appId: 3, slug: 'tier-list', following: true }, versions: 0, following: 0, ...ORIGINAL_ROW });
  assert.deepEqual(await versionLinks.appFields(pool, { id: 12 }, { id: 5 }), {
    upstream_link: { slug: 'tier-list', name: 'Tier list', following: true, linkable: true },
    versions: null,
    template: null,
    template_communities: 0,
  });
  assert.deepEqual(await versionLinks.communityFields(pool, { id: 12 }), {
    made_from: { slug: 'tier-list', name: 'Tier list', following: true },
    versions: null,
    template: null,
    template_communities: 0,
  });
  const read1 = pool.queries[0];
  assert.match(read1.sql, /o\.id = \(a\.upstream->>'appId'\)::int/);
  assert.match(read1.sql, /WHERE v\.upstream IS NOT NULL AND \(v\.upstream->>'appId'\)::int = a\.id/,
    'counted by the expression index the schema keeps');
  assert.deepEqual(read1.params, [12]);
});

test('an original says how many versions it has, and how many get its updates', async () => {
  const pool = linksPool({ upstream: null, versions: 5, following: 3 });
  assert.deepEqual(await versionLinks.appFields(pool, { id: 3 }, null),
    { upstream_link: null, versions: { count: 5, following: 3 }, template: null, template_communities: 5 });
  assert.deepEqual(await versionLinks.communityFields(pool, { id: 3 }),
    { made_from: null, versions: { count: 5, following: 3 }, template: null, template_communities: 5 });
});

// Templates: the block an app that offers itself as one declares, and how
// many were made from it, on both payloads.
const TEMPLATE_BLOCK = appTemplate.normalize({
  enabled: true,
  options: [{ id: 'look', label: 'Look', pick: 'one', choices: [{ id: 'porch', label: 'Porch' }] }],
  asks: { getIn: true, approval: true },
});

test('a template says what its make screen asks, and how many were made from it', async () => {
  let pool = linksPool({ upstream: null, template_block: TEMPLATE_BLOCK, versions: 7, following: 6 });
  const app = await versionLinks.appFields(pool, { id: 3 }, null);
  assert.deepEqual(app.template, TEMPLATE_BLOCK);
  assert.equal(app.template_communities, 7);
  assert.deepEqual(app.versions, { count: 7, following: 6 }, 'the versions line is as it was');
  const community = await versionLinks.communityFields(pool, { id: 3 });
  assert.deepEqual([community.template, community.template_communities], [TEMPLATE_BLOCK, 7]);
  assert.match(pool.queries[0].sql, /SELECT a\.upstream, a\.template_block,/, 'read with the links, in the one query');
  assert.equal(pool.queries.filter((q) => /FROM apps a\s+LEFT JOIN apps o/.test(q.sql)).length, 2, 'one read per payload');

  // A template nobody has made one from yet, and the column as its text.
  pool = linksPool({ upstream: null, template_block: JSON.stringify(TEMPLATE_BLOCK), versions: 0, following: 0 });
  assert.deepEqual(await versionLinks.appFields(pool, { id: 3 }, null),
    { upstream_link: null, versions: null, template: TEMPLATE_BLOCK, template_communities: 0 });
  // An app that is gone answers nothing, not a throw.
  pool = linksPool(null);
  assert.deepEqual(await versionLinks.appFields(pool, { id: 404 }, null),
    { upstream_link: null, versions: null, template: null, template_communities: 0 });
});

test('an original the viewer cannot open is named but not linkable; a deleted one is neither', async () => {
  const privateOriginal = { ...ORIGINAL_ROW, original_view_visibility: 'private' };
  let pool = linksPool({ upstream: { appId: 3, slug: 'tier-list', following: false }, versions: 0, following: 0, ...privateOriginal });
  assert.deepEqual((await versionLinks.appFields(pool, { id: 12 }, { id: 5 })).upstream_link,
    { slug: 'tier-list', name: 'Tier list', following: false, linkable: false });
  pool = linksPool({ upstream: { appId: 3, slug: 'tier-list', following: false }, versions: 0, following: 0, original_id: null });
  assert.deepEqual((await versionLinks.appFields(pool, { id: 12 }, { id: 5 })).upstream_link,
    { slug: 'tier-list', name: null, following: false, linkable: false });
  assert.equal((await versionLinks.communityFields(pool, { id: 12 })).made_from, null);
  // Demo mode keeps the lineage quiet, as forked_from does.
  pool = linksPool({ upstream: { appId: 3, following: true }, versions: 0, following: 0, ...ORIGINAL_ROW });
  assert.equal((await versionLinks.appFields(pool, { id: 12, demo_mode: true }, { id: 5 })).upstream_link, null);
});

test('GET /api/apps/:slug and the community read carry the fields, best-effort', () => {
  const apps = read('src/routes/apps.js');
  assert.match(apps, /await attachForkLineage\(pool, appPayload\);\s+\/\/ Versions[\s\S]{0,400}Object\.assign\(appPayload, await versionLinks\.appFields\(pool, appRow, req\.user\)\.catch\(/);
  // `template` is answered even when the read fails: the app payload's row
  // has a `template` of its own (the starter it was scaffolded from, a
  // string), which must never be read as a template's block.
  assert.match(apps, /return \{ upstream_link: null, versions: null, template: null, template_communities: 0 \};/);
  // The make screen reads the app with `?manifest=summary`, so the fields are
  // attached whatever that flag says: the flag chooses only how much of
  // `manifest_snapshot` is answered, and the versions read sits outside it,
  // at the handler's own level.
  const handler = apps.slice(apps.indexOf("router.get('/api/apps/:slug',"), apps.indexOf('Object.assign(appPayload, await versionLinks.appFields('));
  assert.equal(handler.split('req.query.manifest').length - 1, 1, 'summary mode is read once, for the snapshot');
  assert.match(handler, /\.\.\.\(req\.query\.manifest === 'summary'\s+\? \{ manifest_snapshot: appAccess\.summarizeManifestSnapshot\(appRow\.manifest_snapshot\) \}\s+: \{\}\),/);
  assert.match(apps, /\n      Object\.assign\(appPayload, await versionLinks\.appFields\(pool, appRow, req\.user\)/);
  assert.match(apps, /const versionFields = await versionLinks\.communityFields\(pool, app\)\.catch\(/);
  assert.match(apps, /return \{ made_from: null, versions: null, template: null, template_communities: 0 \};/);
  assert.match(apps, /made_from: versionFields\.made_from,\s+versions: versionFields\.versions,/);
  assert.match(apps, /template: versionFields\.template,\s+template_communities: versionFields\.template_communities,/);
});

// ── The hub ───────────────────────────────────────────────────────────

function hubPool() {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      const text = String(sql);
      queries.push({ sql: text, params });
      if (/SELECT COUNT\(\*\)::int AS count,/.test(text)) return { rows: [{ count: 4, following: 2 }] };
      if (/FROM chat_sessions cs\s+LEFT JOIN apps v ON v\.id = cs\.suggested_from_app_id/.test(text)) {
        return {
          rows: [
            { id: 70, pr_number: 9, pr_title: 'Suggested by Cities: Sort', from_slug: 'cities', from_name: 'Cities', from_view: 'public' },
            { id: 71, pr_number: null, pr_title: 'Suggested by Mine: Dark', from_slug: 'mine', from_name: 'Mine', from_view: 'private' },
          ],
        };
      }
      if (/COUNT\(DISTINCT v\.id\)::int AS versions/.test(text)) return { rows: [{ versions: 2, changes: 3 }] };
      if (/SELECT cs\.pr_title, cs\.merged_at, v\.slug, v\.name/.test(text)) {
        return { rows: [{ pr_title: 'Add a timer', merged_at: new Date('2026-10-20T10:00:00Z'), slug: 'cities', name: 'Cities' }] };
      }
      if (/FROM upstream_offers/.test(text)) return { rows: [{ from_sha: 'a'.repeat(40), offered: 4, took: 1, skipped: 1, deciding: 2 }] };
      return { rows: [] };
    },
  };
}

test('the hub: counts, suggestions (a private version unnamed), lately, and the last update', async () => {
  const pool = hubPool();
  const out = await versionLinks.hub(pool, { id: 3, slug: 'tier-list', main_sha: 'a'.repeat(40) });
  assert.deepEqual(out, {
    count: 4,
    following: 2,
    suggestions: [
      { sessionId: 70, href: '#app/tier-list/dev/changes/9/70', title: 'Suggested by Cities: Sort', from: { slug: 'cities', name: 'Cities' } },
      { sessionId: 71, href: '#app/tier-list/dev/proposals/71', title: 'Suggested by Mine: Dark', from: null },
    ],
    lately: { versions: 2, changes: 3, rows: [{ title: 'Add a timer', from: { slug: 'cities', name: 'Cities' }, at: '2026-10-20T10:00:00.000Z' }] },
    lastUpdate: { offered: 4, took: 1, skipped: 1, deciding: 2 },
  });
  const lately = pool.queries.find((q) => /SELECT cs\.pr_title, cs\.merged_at/.test(q.sql));
  assert.match(lately.sql, /v\.view_visibility = 'public' OR v\.upstream->>'share' = 'true'/, 'public versions, or those that share');
  assert.match(lately.sql, /cs\.upstream_from_app_id IS NULL/, 'not the updates they took from here');
  assert.deepEqual(lately.params, [3, 30, 10]);
  const offers = pool.queries.find((q) => /FROM upstream_offers/.test(q.sql));
  assert.match(offers.sql, /FILTER \(WHERE state IN \('open', 'available', 'needs_fit'\)\)/);
  assert.deepEqual(offers.params, [3, 'a'.repeat(40)]);
});

test('the hub of an original that never offered an update has no last update', async () => {
  const pool = { async query(sql) { return /COUNT\(\*\)::int AS count,/.test(sql) ? { rows: [{ count: 0, following: 0 }] } : { rows: [] }; } };
  const out = await versionLinks.hub(pool, { id: 3, slug: 'x' });
  assert.equal(out.lastUpdate, null);
  assert.deepEqual(out.lately, { versions: 0, changes: 0, rows: [] });
});

// ── following, as a line of dapp.json ─────────────────────────────────

test('followOriginal reads as a boolean, or nothing', () => {
  assert.equal(appManifest.readFollowOriginal({ followOriginal: true }), true);
  assert.equal(appManifest.readFollowOriginal({ followOriginal: false }), false);
  assert.equal(appManifest.readFollowOriginal({}), null);
  assert.equal(appManifest.readFollowOriginal({ followOriginal: 'yes' }), null);
});

test('the deploy reconciles followOriginal into the version\'s link, and never makes one', async () => {
  const calls = [];
  const pool = { async query(sql, params) { calls.push({ sql: String(sql), params }); return { rows: [{ id: 12 }] }; } };
  assert.equal(await appManifest.reconcileAppFollow(pool, { id: 12, slug: 'v' }, { followOriginal: false }), true);
  assert.match(calls[0].sql, /UPDATE apps SET upstream = upstream \|\| jsonb_build_object\('following', \$2::boolean\)/);
  assert.match(calls[0].sql, /WHERE id = \$1 AND upstream IS NOT NULL/, 'a project that is not a version is left alone');
  assert.match(calls[0].sql, /upstream->'following' IS DISTINCT FROM to_jsonb\(\$2::boolean\)/);
  assert.deepEqual(calls[0].params, [12, false]);
  assert.equal(await appManifest.reconcileAppFollow(pool, { id: 12 }, { followOriginal: null }), false);
  assert.equal(calls.length, 1, 'an absent line is a no-op');
  const staging = read('src/services/staging.js');
  assert.match(staging, /await appManifest\.reconcileAppFollow\(prodPool, app, manifest\)\s+\.catch\(/);
});

test('the proposal sets followOriginal, titled in the words people read', async () => {
  assert.equal(followPr.followPrTitle(true, 'Tier list'), 'Get Tier list\'s updates');
  assert.equal(followPr.followPrTitle(false, 'Tier list'), 'Stop getting Tier list\'s updates');
  const renamePr = require('../src/services/rename-pr');
  const saved = renamePr.createManifestPR;
  let opts = null;
  renamePr.createManifestPR = async (_c, _p, _a, _actor, o) => { opts = o; return { sessionId: 1, prNumber: 2 }; };
  try {
    await followPr.createFollowPR({}, {}, { name: 'Cities' }, { follow: true, originalName: 'Tier list' }, { id: 5, username: 'sam' });
  } finally {
    renamePr.createManifestPR = saved;
  }
  const manifest = { name: 'Cities', followOriginal: false };
  opts.mutate(manifest);
  assert.deepEqual(manifest, { name: 'Cities', followOriginal: true });
  assert.equal(opts.branchPrefix, 'follow');
  assert.equal(opts.prTitle, 'Get Tier list\'s updates');
  assert.ok(!opts.explicitApproval, 'no protected block: the ordinary vote decides it');
  for (const text of [opts.prBody, opts.chatText({ number: 2 }, 1, 1)]) {
    assert.doesNotMatch(text, /remix|upstream|fork|template|—/i);
  }
  const op = require('../src/services/manifest-proposal-operation');
  const flavor = op.FLAVORS.get('follow');
  assert.equal(flavor.access, 'collab');
  assert.equal(flavor.member, true);
  assert.equal(flavor.selfHosted, false);
});

// ── The routes ────────────────────────────────────────────────────────

function routeApp({ app, open = null, openTemplate = null, collab = true, operation, user = { id: 5, username: 'sam' } }) {
  const ids = {
    platformOps: require.resolve('../src/services/platform-operations'),
    github: require.resolve('../src/services/github'),
    route: require.resolve('../src/routes/versions'),
  };
  const github = require(ids.github);
  const savedEnabled = github.isEnabled, savedWrite = github.hasWriteAccess;
  github.isEnabled = () => true;
  github.hasWriteAccess = () => false; // Web can admit a conductor operation.
  const platformOps = require(ids.platformOps);
  const savedRequest = platformOps.request;
  const asked = [];
  platformOps.request = async (p) => { asked.push(p); return operation ? operation(p) : { ok: true, sessionId: 81, prNumber: 14 }; };
  delete require.cache[ids.route];
  const { versionsRoutes } = require(ids.route);
  const pool = {
    async query(sql, params) {
      const text = String(sql);
      if (/SELECT \* FROM apps WHERE slug = \$1/.test(text)) return { rows: app && params[0] === app.slug ? [app] : [] };
      if (/FROM app_collaborators WHERE app_id = \$1 AND user_id = \$2/.test(text)) return { rows: collab ? [{ ok: 1 }] : [] };
      if (/branch_name LIKE 'follow\/%'/.test(text)) return { rows: open ? [open] : [] };
      if (/branch_name LIKE 'template\/%'/.test(text)) return { rows: openTemplate ? [openTemplate] : [] };
      if (/SELECT name FROM apps WHERE id = \$1/.test(text)) return { rows: [{ name: 'Tier list' }] };
      // The membership gate's read: a member.
      if (/FROM apps a WHERE a\.slug = \$1/.test(text)) return { rows: [{ ...app, is_member: true }] };
      if (/FROM community_members/.test(text)) return { rows: [{ ok: 1 }] };
      return { rows: [] };
    },
  };
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => { req.user = user; next(); });
  server.use(versionsRoutes({}, { pool }));
  const restore = () => { github.isEnabled = savedEnabled; github.hasWriteAccess = savedWrite; platformOps.request = savedRequest; };
  return { server, asked, restore };
}

async function listen(server) {
  return new Promise((resolve) => { const s = server.listen(0, () => resolve(s)); });
}

const VERSION = {
  id: 12, slug: 'cities', name: 'Cities', created_by: 5, self_hosted: false,
  collab_visibility: 'private', view_visibility: 'private', community_id: null,
  repo_url: 'https://github.com/usernode-bot/cities',
  upstream: { appId: 3, slug: 'tier-list', following: false },
};

test('POST follow-pr opens the proposal on a conductor and answers where it is', async () => {
  const { server, asked, restore } = routeApp({ app: VERSION });
  const s = await listen(server);
  const base = `http://127.0.0.1:${s.address().port}/api/apps`;
  const post = (slug, body) => fetch(`${base}/${slug}/follow-pr`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    let res = await post('cities', { follow: 'yes' });
    assert.equal(res.status, 400);
    res = await post('nope', { follow: true });
    assert.equal(res.status, 404);
    res = await post('cities', { follow: false });
    assert.equal(res.status, 400, 'that is how it is already');
    res = await post('cities', { follow: true });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { ok: true, sessionId: 81, prNumber: 14, href: '#app/cities/dev/changes/14/81' });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].op, 'manifest.propose');
    assert.deepEqual(asked[0].input, { flavor: 'follow', args: { follow: true, originalName: 'Tier list' }, repoUrl: VERSION.repo_url });
  } finally {
    s.close();
    restore();
  }
});

test('POST follow-pr: one in flight, named; not on a project that is not a version', async () => {
  let fx = routeApp({ app: VERSION, open: { id: 60, pr_number: 7, pr_title: 'Get Tier list\'s updates' } });
  let s = await listen(fx.server);
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/apps/cities/follow-pr`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ follow: true }),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'already_open');
    assert.deepEqual([body.sessionId, body.prNumber, body.href], [60, 7, '#app/cities/dev/changes/7/60']);
    assert.equal(fx.asked.length, 0);
  } finally {
    s.close();
    fx.restore();
  }

  fx = routeApp({ app: { ...VERSION, upstream: null } });
  s = await listen(fx.server);
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/apps/cities/follow-pr`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ follow: true }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'not_a_version');
  } finally {
    s.close();
    fx.restore();
  }

  // The conductor found one opened in between: named the same way.
  fx = routeApp({ app: VERSION, operation: () => ({ ok: false, status: 409, error: 'x', sessionId: 61, prNumber: 8 }) });
  s = await listen(fx.server);
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/apps/cities/follow-pr`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ follow: true }),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.deepEqual([body.code, body.sessionId, body.href], ['already_open', 61, '#app/cities/dev/changes/8/61']);
  } finally {
    s.close();
    fx.restore();
  }
});

test('the routes are mounted, membership-gated where they write', () => {
  assert.match(read('server.js'), /app\.use\(require\('\.\/src\/routes\/versions'\)\.versionsRoutes\(config\)\);/);
  assert.match(read('src/routes/versions.js'),
    /router\.post\('\/api\/apps\/:slug\/follow-pr', drainGuard, issueCreateLimiter, requireAppMembership,/);
  assert.match(read('src/routes/versions.js'),
    /router\.post\('\/api\/apps\/:slug\/template-pr', drainGuard, issueCreateLimiter, requireAppMembership,/);
});

// ── Offering an app as a template, as a line of dapp.json ─────────────

test('the proposal sets template.enabled, keeping the rest of the block, titled in the words people read', async () => {
  assert.equal(templatePr.templatePrTitle(true, 'Community Organizer'), 'Offer Community Organizer as a template');
  assert.equal(templatePr.templatePrTitle(false, 'Community Organizer'), 'Stop offering Community Organizer as a template');
  const renamePr = require('../src/services/rename-pr');
  const saved = renamePr.createManifestPR;
  const seen = [];
  renamePr.createManifestPR = async (_c, _p, _a, _actor, o) => { seen.push(o); return { sessionId: 1, prNumber: 2 }; };
  try {
    await templatePr.createTemplatePR({}, {}, { name: 'Community Organizer' }, { enabled: true }, { id: 5, username: 'sam' });
    await templatePr.createTemplatePR({}, {}, { name: 'Community Organizer' }, { enabled: false }, { id: 5, username: 'sam' });
  } finally {
    renamePr.createManifestPR = saved;
  }
  const [on, off] = seen;
  // On: the block is made when there is none, and switched back on when
  // there is one, with everything it holds kept.
  let manifest = { name: 'Community Organizer', tests: [] };
  on.mutate(manifest);
  assert.deepEqual(manifest, { name: 'Community Organizer', tests: [], template: { enabled: true } });
  manifest = { name: 'X', template: { enabled: false, options: [{ id: 'look' }], asks: { getIn: true }, organizers: 'Hosts' } };
  on.mutate(manifest);
  assert.deepEqual(manifest.template, { enabled: true, options: [{ id: 'look' }], asks: { getIn: true }, organizers: 'Hosts' });
  for (const broken of ['yes', ['x'], 3]) {
    manifest = { name: 'X', template: broken };
    on.mutate(manifest);
    assert.deepEqual(manifest.template, { enabled: true }, 'a block that was never an object is replaced');
  }
  // Off: the line is written and the rest of the block stays, so what the
  // make screen asks is still there if the group offers it again.
  manifest = { name: 'X', template: { enabled: true, options: [{ id: 'look' }], organizers: 'Hosts' } };
  off.mutate(manifest);
  assert.deepEqual(manifest.template, { enabled: false, options: [{ id: 'look' }], organizers: 'Hosts' });
  assert.equal(appTemplate.normalize(manifest.template), null, 'which the deploy reads as not a template');

  assert.equal(on.branchPrefix, 'template');
  assert.equal(on.prTitle, 'Offer Community Organizer as a template');
  assert.equal(off.prTitle, 'Stop offering Community Organizer as a template');
  assert.equal(on.commitMessage, on.prTitle);
  assert.deepEqual([on.eventMetadata, off.eventMetadata], [{ templateEnabled: true }, { templateEnabled: false }]);
  assert.ok(!on.explicitApproval && !off.explicitApproval, 'no protected block: the ordinary vote decides it');
  for (const text of [on.prBody, off.prBody, on.chatText({ number: 2 }, 1, 1), off.chatText({ number: 2 }, 1, 1)]) {
    assert.doesNotMatch(text, /remix|upstream|fork|\bcop(y|ies)\b|—/i);
  }
  assert.match(on.prBody, /sam \(via Homeroom\) proposed offering "Community Organizer" as a template\./);

  const op = require('../src/services/manifest-proposal-operation');
  const flavor = op.FLAVORS.get('template');
  assert.equal(flavor.access, 'collab');
  assert.equal(flavor.member, true);
  assert.equal(flavor.selfHosted, false);
  assert.doesNotMatch(flavor.existingError(), /—/);
  // The conductor builds what the route asked for, and reads the open one
  // by its branch.
  const queries = [];
  const pool = { async query(sql, params) { queries.push({ sql: String(sql), params }); return { rows: [{ id: 9, pr_number: 4 }] }; } };
  assert.deepEqual(await flavor.existing(pool, { id: 3 }), { id: 9, pr_number: 4 });
  assert.match(queries[0].sql, /status IN \('promoted', 'merging'\)\s+AND branch_name LIKE 'template\/%'/);
  assert.deepEqual(queries[0].params, [3]);
});

const ORIGINAL = {
  id: 3, slug: 'organizer', name: 'Community Organizer', created_by: 5, self_hosted: false,
  collab_visibility: 'public', view_visibility: 'public', community_id: null,
  repo_url: 'https://github.com/usernode-bot/organizer',
  upstream: null, template_block: null,
};

async function templatePost(fx, slug, body) {
  const s = await listen(fx.server);
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/apps/${slug}/template-pr`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    s.close();
    fx.restore();
  }
}

test('POST template-pr opens the proposal on a conductor and answers where it is', async () => {
  let fx = routeApp({ app: ORIGINAL });
  let out = await templatePost(fx, 'organizer', { enabled: true });
  assert.equal(out.status, 201, JSON.stringify(out.body));
  assert.deepEqual(out.body, { ok: true, sessionId: 81, prNumber: 14, href: '#app/organizer/dev/changes/14/81' });
  assert.equal(fx.asked.length, 1);
  assert.equal(fx.asked[0].op, 'manifest.propose');
  assert.deepEqual([fx.asked[0].appId, fx.asked[0].userId], [3, 5]);
  assert.deepEqual(fx.asked[0].input, { flavor: 'template', args: { enabled: true }, repoUrl: ORIGINAL.repo_url });

  // Switching it off again, on an app that is one.
  fx = routeApp({ app: { ...ORIGINAL, template_block: TEMPLATE_BLOCK } });
  out = await templatePost(fx, 'organizer', { enabled: false });
  assert.equal(out.status, 201, JSON.stringify(out.body));
  assert.deepEqual(fx.asked[0].input.args, { enabled: false });
});

test('POST template-pr refuses what it cannot do, in words, before asking a conductor', async () => {
  const refused = async (fixture, slug, body, status, code) => {
    const fx = routeApp(fixture);
    const out = await templatePost(fx, slug, body);
    assert.equal(out.status, status, JSON.stringify(out.body));
    if (code !== undefined) assert.equal(out.body.code, code);
    assert.ok(out.body.error && !/—|remix|fork|upstream/i.test(out.body.error), out.body.error);
    assert.equal(fx.asked.length, 0);
    return out.body;
  };
  for (const enabled of [undefined, 'yes', 1, null]) await refused({ app: ORIGINAL }, 'organizer', { enabled }, 400);
  await refused({ app: ORIGINAL }, 'nope', { enabled: true }, 404);
  await refused({ app: { ...ORIGINAL, created_by: 9, collab_visibility: 'private' }, collab: false }, 'organizer', { enabled: true }, 403);
  // That is how it is already, read off the block the last deploy kept.
  await refused({ app: ORIGINAL }, 'organizer', { enabled: false }, 400, 'unchanged');
  await refused({ app: { ...ORIGINAL, template_block: TEMPLATE_BLOCK } }, 'organizer', { enabled: true }, 400, 'unchanged');
  // Homeroom itself, and a version of another app, are never templates.
  // (Homeroom's own row is hidden from everyone but an admin to begin with.)
  await refused({ app: { ...ORIGINAL, self_hosted: true } }, 'organizer', { enabled: true }, 404);
  await refused({ app: { ...ORIGINAL, self_hosted: true }, user: { id: 5, username: 'sam', isAdmin: true } },
    'organizer', { enabled: true }, 403, 'self_hosted');
  await refused({ app: { ...ORIGINAL, upstream: { appId: 1, slug: 'tier-list', following: true } } },
    'organizer', { enabled: true }, 409, 'is_a_version');
  await refused({ app: { ...ORIGINAL, repo_url: null } }, 'organizer', { enabled: true }, 400);
});

test('POST template-pr: one in flight, named', async () => {
  let fx = routeApp({ app: ORIGINAL, openTemplate: { id: 60, pr_number: 7, pr_title: 'Offer Community Organizer as a template' } });
  let out = await templatePost(fx, 'organizer', { enabled: true });
  assert.equal(out.status, 409);
  assert.equal(out.body.code, 'already_open');
  assert.deepEqual([out.body.sessionId, out.body.prNumber, out.body.href, out.body.title],
    [60, 7, '#app/organizer/dev/changes/7/60', 'Offer Community Organizer as a template']);
  assert.match(out.body.error, /offered as a template is already waiting for a vote/);
  assert.equal(fx.asked.length, 0);
  // An open change to following is another kind: it does not block this one.
  fx = routeApp({ app: ORIGINAL, open: { id: 61, pr_number: 8 } });
  out = await templatePost(fx, 'organizer', { enabled: true });
  assert.equal(out.status, 201);
  // The conductor found one opened in between: named the same way.
  fx = routeApp({ app: ORIGINAL, operation: () => ({ ok: false, status: 409, error: 'x', sessionId: 62, prNumber: 9 }) });
  out = await templatePost(fx, 'organizer', { enabled: true });
  assert.equal(out.status, 409);
  assert.deepEqual([out.body.code, out.body.sessionId, out.body.href], ['already_open', 62, '#app/organizer/dev/changes/9/62']);
  assert.match(out.body.error, /offered as a template/);
  // Any other refusal of the conductor's is answered as it says.
  fx = routeApp({ app: ORIGINAL, operation: () => ({ ok: false, status: 403, error: 'Join first', code: 'join_required' }) });
  out = await templatePost(fx, 'organizer', { enabled: true });
  assert.deepEqual([out.status, out.body.code], [403, 'join_required']);
});
