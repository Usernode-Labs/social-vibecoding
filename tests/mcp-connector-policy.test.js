// Hosted MCP connector — what a connector token may reach.
//
// The CLI's `api:access` is a DENYLIST: everything under /api/ except a
// handful of prefixes. That is the right shape for a credential a developer
// holds in a checkout they control. It is the wrong shape for a token held
// on the user's behalf by a third-party chat product, because every new
// platform endpoint would silently widen it.
//
// So connector tokens get an exhaustive ALLOWLIST, and this file is the
// proof that it is exhaustive and fail-closed: a route that nobody thought
// about is refused, not permitted.
//
// Run with: node --test tests/mcp-connector-policy.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const policy = require('../src/services/cli-api-policy');

const CLI_AUTH_SRC = fs.readFileSync(
  path.join(__dirname, '../src/routes/cli-auth.js'), 'utf8'
);
const ISSUES_SRC = fs.readFileSync(
  path.join(__dirname, '../src/routes/issues.js'), 'utf8'
);
const TOOLS_SRC = fs.readFileSync(
  path.join(__dirname, '../src/services/mcp-tools.js'), 'utf8'
);
const VOTES_SRC = fs.readFileSync(
  path.join(__dirname, '../src/routes/votes.js'), 'utf8'
);

test('the allowlist permits exactly the routes the tools need', () => {
  const allowed = [
    ['GET', '/api/apps'],
    // #6026 — create_app: a new project for the caller. The route narrows a
    // connector token to four fields; the test below pins that.
    ['POST', '/api/apps'],
    // Demo mode (routes/demo-mode.js): creator-only and demo-mode-only; the
    // gate test at the end of this file is what earns these their entries.
    ['POST', '/api/apps/recipe-box/demo-mode'],
    ['GET', '/api/apps/recipe-box/demo'],
    ['POST', '/api/apps/recipe-box/demo/propose'],
    ['POST', '/api/apps/recipe-box/demo/promote'],
    ['POST', '/api/apps/recipe-box/demo/vote'],
    ['POST', '/api/apps/recipe-box/demo/reset'],
    ['GET', '/api/apps/recipe-box'],
    ['GET', '/api/apps/recipe-box/github-issues'],
    // A request's GitHub comments — the half of its discussion that does not
    // live in the platform's own thread. prepare_work reads it so the work
    // order carries the requirements raised in the replies.
    ['GET', '/api/apps/recipe-box/github-issues/12/comments'],
    // #1225 — saying somebody is working on a request, and handing it back.
    // A local CLI session has reached both through the denylist since claims
    // existed; a connector session could not, so the same agent was visible
    // on the board from a checkout and invisible from a chat.
    ['POST', '/api/apps/recipe-box/github-issues/12/claim'],
    ['DELETE', '/api/apps/recipe-box/github-issues/12/claim'],
    ['GET', '/api/apps/recipe-box/promoted'],
    ['GET', '/api/apps/recipe-box/messages'],
    ['POST', '/api/apps/recipe-box/messages'],
    ['POST', '/api/apps/recipe-box/issues'],
    // create_request's screenshots: one upload of the caller's own image,
    // which only the issues route above can put on the board
    // (tests/mcp-create-request-images.test.js).
    ['POST', '/api/feedback/screenshot'],
    // Specs on a request: post_spec, its list, and the spec card's own
    // version read (tests/mcp-request-specs.test.js).
    ['POST', '/api/apps/recipe-box/issues/12/spec'],
    ['GET', '/api/apps/recipe-box/issues/12/specs'],
    ['GET', '/api/sessions/412/specs/2'],
    ['GET', '/api/sessions/412'],
    ['GET', '/api/sessions/412/status'],
    ['GET', '/api/sessions/412/spec'],
    // #2028 — metadata-only deltas on the caller's own proposal. The route
    // (not this matcher) enforces ownership and the 50-issue cap.
    ['PATCH', '/api/sessions/412/linked-issues'],
    ['GET', '/api/sessions/412/description'],
    ['PATCH', '/api/sessions/412/description'],
    ['GET', '/api/me/active-sessions'],
    // #967 pass 2 — the proposal pipeline. Each of these is owner-scoped or
    // access-checked by its own handler; the allowlist only decides whether
    // a connector token may knock on the door at all.
    ['GET', '/api/apps/recipe-box/pr-import/preview'],
    ['POST', '/api/apps/recipe-box/pr-import'],
    // #1054 — advancing a proposal that is already up for a vote, from a
    // branch in its author's own fork. On the list because the agent that
    // wrote the code lives behind the connector, and a failing check gates
    // merge; the route refuses anything that is not the caller's own open
    // proposal.
    ['POST', '/api/apps/recipe-box/proposals/412/update-from-fork'],
    ['GET', '/api/apps/recipe-box/proposals/412/shots/diagnostics'],
    ['POST', '/api/sessions/412/promote'],
    // #2779 — recheck_change: the "Re-run checks" button, on the commit the
    // proposal already has. The handler refuses anyone but the owner or a
    // write-admin; no code or vote moves.
    ['POST', '/api/sessions/412/recheck'],
    // #4666 — get_who_decides and propose_who_decides: the community read
    // and the "Who can see & change it" sheet's own proposal, which opens a
    // vote behind the route's gates (tests/mcp-who-decides.test.js).
    ['GET', '/api/apps/recipe-box/community'],
    ['POST', '/api/apps/recipe-box/who-decides-pr'],
  ];
  for (const [method, target] of allowed) {
    assert.equal(
      policy.isConnectorApiRequest(method, target), true,
      `${method} ${target} is allowed`
    );
  }
});

test('fail-closed: anything not listed is refused', () => {
  // A representative sweep of the platform's real surface. None of these
  // are on the connector allowlist, and none may become reachable by
  // accident.
  const refused = [
    ['GET', '/api/admin/users'],
    ['POST', '/api/admin/merge'],
    ['GET', '/api/cli/token/status'],
    ['DELETE', '/api/cli/token/current'],
    ['GET', '/api/me/cli-tokens'],
    ['DELETE', '/api/me/cli-tokens/7'],
    ['GET', '/api/debug/state'],
    ['GET', '/api/internal/whatever'],
    ['POST', '/api/iframe-token'],
    ['GET', '/api/node-status'],
    ['GET', '/api/v4/anything'],
    ['GET', '/api/apps/recipe-box/secrets'],
    ['POST', '/api/apps/recipe-box/secrets'],
    ['GET', '/api/me/llm-grants'],
    ['POST', '/api/auth/password'],
    // Voting, merging and withdrawal stay off the list. A connector may put
    // the caller's own work up for a vote; it may never cast one, settle
    // one, or take somebody's proposal down.
    ['POST', '/api/sessions/412/vote'],
    ['POST', '/api/sessions/412/admin-merge'],
    ['POST', '/api/sessions/412/archive'],
    ['POST', '/api/sessions/412/chat'],
    ['DELETE', '/api/apps/recipe-box'],
    // Uploading a screenshot is not filing feedback: the feedback route
    // itself, and the caller's list of it, stay off.
    ['POST', '/api/feedback'],
    ['GET', '/api/feedback/mine'],
    ['GET', '/api/feedback/screenshot'],
    // Right path, wrong method.
    ['DELETE', '/api/apps/recipe-box/issues'],
    ['PUT', '/api/apps'],
    ['DELETE', '/api/apps'],
    ['PATCH', '/api/apps'],
    // Making a project is the collection's POST alone: nothing under an app
    // (its settings, members or visibility) comes with it.
    ['POST', '/api/apps/recipe-box'],
    ['PATCH', '/api/apps/recipe-box'],
    ['POST', '/api/apps/recipe-box/collaborators'],
    ['POST', '/api/apps/recipe-box/visibility-pr'],
    // Who decides goes through the one sheet route alone: the single-block
    // proposal it replaced, and anything else under the community read.
    ['POST', '/api/apps/recipe-box/governance-pr'],
    ['GET', '/api/apps/recipe-box/who-decides-pr'],
    ['POST', '/api/apps/recipe-box/community'],
    ['POST', '/api/apps/recipe-box/community/join'],
    ['POST', '/api/sessions/412'],
    ['GET', '/api/sessions/412/linked-issues'],
    ['POST', '/api/sessions/412/linked-issues'],
    ['PATCH', '/api/sessions/412/linked-issues/extra'],
    ['PATCH', '/api/sessions//linked-issues'],
    ['GET', '/api/apps/recipe-box/pr-import'],
    ['POST', '/api/apps/recipe-box/pr-import/preview'],
    // Reading an issue's comments does not imply writing one, and the
    // allowlisted pattern is exactly one level deep.
    ['POST', '/api/apps/recipe-box/github-issues/12/comments'],
    ['GET', '/api/apps/recipe-box/github-issues/12/comments/3'],
    ['GET', '/api/apps/recipe-box/github-issues//comments'],
    // A claim is one exact shape too. Reading the board is a different
    // route, and nothing else under an issue becomes reachable with it.
    ['GET', '/api/apps/recipe-box/github-issues/12/claim'],
    ['POST', '/api/apps/recipe-box/github-issues//claim'],
    ['POST', '/api/apps/recipe-box/github-issues/12/claim/extra'],
    ['POST', '/api/apps/recipe-box/github-issues/12/bounty'],
    // Path-shape games. (The single-request read itself is now allowed, so
    // get_request can read a CLOSED request — #7160; the shapes below it are
    // still refused.)
    ['GET', '/api/apps/recipe-box/github-issues/12/comments/3'],
    ['GET', '/api/apps'.concat('/')],
    ['GET', '/api/sessions'],
    ['GET', '/api/sessions/412/status/extra'],
    // The connector starts no build on Homeroom.
    ['POST', '/api/apps/recipe-box/issues/12/headless-session'],
    ['POST', '/api/sessions/412/clone-headless'],
    // The update route is one exact shape. Nothing else under /proposals/ is
    // reachable, and the update itself is a POST only.
    ['GET', '/api/apps/recipe-box/proposals/412/update-from-fork'],
    ['POST', '/api/apps/recipe-box/proposals/412'],
    ['POST', '/api/apps/recipe-box/proposals'],
    ['POST', '/api/apps/recipe-box/proposals//update-from-fork'],
    ['POST', '/api/apps/recipe-box/proposals/412/update-from-fork/extra'],
    // Author replay plans were retired with the replay pipeline.
    ['POST', '/api/apps/recipe-box/proposals/412/shots/plan'],
    ['GET', '/api/apps/recipe-box/proposals/412/shots/plan'],
    ['GET', '/api/apps/recipe-box/proposals/412/shots'],
    ['GET', '/api/apps/recipe-box/proposals/412/shots/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    ['POST', '/api/apps/recipe-box/proposals/412/shots/plan/extra'],
    ['POST', '/api/apps/recipe-box/proposals/412/shots/diagnostics'],
    ['GET', '/api/apps/recipe-box/proposals/412/shots/diagnostics/extra'],
  ];
  for (const [method, target] of refused) {
    assert.equal(
      policy.isConnectorApiRequest(method, target), false,
      `${method} ${target} is refused`
    );
  }
});

test('the shared canonical-target wall still applies underneath', () => {
  // The allowlist is checked AFTER canonicalApiTarget, so traversal,
  // encoding tricks and control characters never reach the matcher.
  for (const target of [
    '/api/apps/../admin/users',
    '//api/apps',
    '/api/apps%2F..%2Fadmin',
    '/api/apps\u0000',
    'https://evil.example/api/apps',
    'api/apps',
    '',
  ]) {
    assert.equal(
      policy.isConnectorApiRequest('GET', target), false,
      `${JSON.stringify(target)} is refused`
    );
  }
  // Denied prefixes/segments are refused even when a pattern would match.
  assert.equal(policy.isConnectorApiRequest('GET', '/api/apps/recipe-box/api-key'), false);
});

test('a query string does not change the decision', () => {
  // Route matching is on the path; Express hands `req.path` in, so a query
  // must neither enable nor disable a route.
  assert.equal(policy.isConnectorApiRequest('GET', '/api/apps'), true);
  assert.equal(policy.isConnectorApiRequest('GET', '/api/apps?demo=1'), false,
    'a full target with a query is not a path and is refused');
});

test('the method comparison is case-insensitive but exact', () => {
  assert.equal(policy.isConnectorApiRequest('get', '/api/apps'), true);
  assert.equal(policy.isConnectorApiRequest('GET', '/api/apps'), true);
  assert.equal(policy.isConnectorApiRequest('PATCH', '/api/apps'), false);
  assert.equal(policy.isConnectorApiRequest(null, '/api/apps'), false);
  assert.equal(policy.isConnectorApiRequest('GET', null), false);
});

test('connector tokens route to the allowlist, never to the CLI denylist', () => {
  // The entry point must pick the chain from the token's SHAPE, and the
  // connector chain must consult isConnectorApiRequest.
  assert.match(CLI_AUTH_SRC, /function looksLikeConnectorBearer/);
  assert.match(CLI_AUTH_SRC, /\/\^Bearer svmcp_\/i/);
  assert.match(
    CLI_AUTH_SRC,
    /looksLikeConnectorBearer\(req\) \? connectorChain : chain/,
    'the chain is selected by token shape'
  );
  assert.match(
    CLI_AUTH_SRC,
    /if \(!isConnectorApiRequest\(req\.method, req\.path\)\)[\s\S]{0,120}insufficient_scope/,
    'the connector chain refuses anything off the allowlist'
  );
});

test('a connector inherits the automated-caller guards', () => {
  // req.cliAuthenticated means "not a browser", which is exactly true of a
  // connector — so the existing refusals keyed on it must keep binding.
  assert.match(CLI_AUTH_SRC, /req\.cliAuthenticated = true;[\s\S]{0,300}req\.connectorClientId/);
  // The load-bearing one: governance proposals carrying a secret value.
  assert.match(
    ISSUES_SRC,
    /req\.cliAuthenticated && kind === 'secret_change'[\s\S]{0,160}403/,
    'credential management stays refused for automated callers'
  );
});

test('writes need the write scope; reads need only the read scope', () => {
  assert.match(
    CLI_AUTH_SRC,
    /const needsWrite = req\.method !== 'GET';/,
    'the write scope is required for every mutation'
  );
  assert.match(CLI_AUTH_SRC, /needsWrite && !auth\.scopes\.includes\(CONNECTOR_WRITE_SCOPE\)/);
  assert.match(CLI_AUTH_SRC, /!needsWrite && !auth\.scopes\.includes\(CONNECTOR_READ_SCOPE\)/);
});

test('create_request can only ever file an ordinary request', () => {
  // The issues route multiplexes ordinary requests and governance
  // proposals; the tool must pin the kind rather than pass one through.
  assert.match(TOOLS_SRC, /kind: 'general'/);
  assert.doesNotMatch(TOOLS_SRC, /kind:\s*(?:kind|args\.kind|input\.kind)/,
    'kind is never taken from tool input');
});

test('propose_close_request can only ever file a close-issue vote', () => {
  // The same multiplexed route, and the same rule: the tool pins its one
  // kind. A close proposal decides nothing — the group votes on it — which
  // is what puts it on the connector beside create_request.
  const start = TOOLS_SRC.indexOf("server.registerTool('propose_close_request'");
  assert.ok(start > 0, 'propose_close_request is registered');
  const end = TOOLS_SRC.indexOf('server.registerTool(', start + 10);
  const body = TOOLS_SRC.slice(start, end > 0 ? end : undefined);
  assert.match(body, /kind: 'close_issue'/);
  assert.equal([...body.matchAll(/kind:/g)].length, 1, 'one kind, and only that one');
  // No connector tool files any of the other governance kinds.
  for (const other of ['secret_change', 'maintenance_campaign', 'featured_illustration', 'rename']) {
    assert.doesNotMatch(TOOLS_SRC, new RegExp(`kind: '${other}'`), `no tool files ${other}`);
  }
});

test('every route the tools call is on the allowlist', () => {
  // The two lists are maintained separately, so drift between them would
  // show up as a tool that 403s in production. Extract the literal paths
  // the tool module calls and check each one.
  const calls = [...TOOLS_SRC.matchAll(/callPlatform\(\s*baseUrl,\s*accessToken,\s*'([A-Z]+)',\s*[`']([^`']*)[`']/g)];
  assert.ok(calls.length >= 6, 'found the tool call sites');
  for (const match of calls) {
    const [, method, rawPath] = match;
    // Template literals interpolate the slug / proposal id; substitute a
    // concrete segment so the pattern matcher sees a real path. The query
    // string is dropped for the same reason the middleware never sees one:
    // routes/cli-auth.js matches on `req.path`, which express has already
    // stripped it from (#1196 added `?include_imported=1` to one call).
    const target = rawPath.replace(/\$\{[^}]*\}/g, 'x').split('?')[0];
    assert.equal(
      policy.isConnectorApiRequest(method, target), true,
      `${method} ${target} (called by a tool) is on the allowlist`
    );
  }
});

test('#6384: Homeroom bot may read a plan, and may never post or change one', () => {
  // get_spec calls these two GETs; both are plain reads, and the routes check
  // the caller may see the request.
  assert.equal(policy.isDelegatedApiRequest('agent_mayor', 'GET', '/api/apps/recipe-box/issues/12/specs'), true);
  assert.equal(policy.isDelegatedApiRequest('agent_mayor', 'GET', '/api/sessions/412/specs/2'), true);
  // post_spec edits a plan, so its route stays off Homeroom bot's list.
  assert.equal(policy.isDelegatedApiRequest('agent_mayor', 'POST', '/api/apps/recipe-box/issues/12/spec'), false);
  // The worker's six reads still include no plan.
  assert.equal(policy.isDelegatedApiRequest('worker_read', 'GET', '/api/apps/recipe-box/issues/12/specs'), false);
});

// ── #967 pass 2: the write half ────────────────────────────────────────

test('promote is on the list only because the route is owner-scoped', () => {
  // A connector may put the CALLER'S OWN finished build up for a vote. The
  // reason that is safe is not the allowlist — it is that the handler loads
  // the session by (id, user_id) and refuses anything else with a 404. If
  // that WHERE clause ever loosens, this entry has to come back off.
  assert.match(
    VOTES_SRC,
    /router\.post\('\/api\/sessions\/:id\/promote'[\s\S]{0,600}WHERE cs\.id = \$1 AND cs\.user_id = \$2/,
    'the promote handler is scoped to the calling user'
  );
});

test('resume is on the list only because the route is owner-scoped', () => {
  // Same reasoning again: submit_work's `propose: true` reopens a paused
  // session before promoting it (an external update usually lands on one).
  // What makes the entry safe is the handler — its ownership probe answers
  // before any platform-wide bookkeeping runs, and the resume itself (the
  // proposal machine's Resume) is guarded on the owner and on 'paused'. If
  // either loosens, this entry has to come back off.
  const SESSIONS_SRC = fs.readFileSync(
    path.join(__dirname, '../src/routes/sessions.js'), 'utf8'
  );
  // The route's body is resumePausedSession now (a message to a paused
  // session resumes it too), and the route hands it the caller.
  const route = SESSIONS_SRC.slice(SESSIONS_SRC.indexOf("router.post('/api/sessions/:id/resume'"));
  assert.match(route.slice(0, 600), /resumePausedSession\(\{ pool, config, user: req\.user, sessionId \}\)/);
  const handler = SESSIONS_SRC.slice(
    SESSIONS_SRC.indexOf('async function resumePausedSession(')
  );
  assert.ok(handler.length > 0, 'the resume handler exists');
  assert.match(
    handler.slice(0, 1200),
    /WHERE id = \$1 AND user_id = \$2/,
    'the ownership probe answers first'
  );
  // The resume itself is the proposal machine's: asked for the caller, from
  // the paused status the probe read, and its guard refuses anyone but the
  // owner (and anything no longer paused) under the proposal's lock.
  assert.match(
    handler.slice(0, 4200),
    /platform\.resumeProposal\(\{\s*sessionId: Number\(sessionId\), appId: own\.app_id, from: 'paused', userId: user\.id,/,
    'the resume is asked for the caller, from what the probe read'
  );
  const MACHINE_SRC = fs.readFileSync(path.join(__dirname, '../src/workflow/proposal/machine.ts'), 'utf8');
  const guard = MACHINE_SRC.slice(MACHINE_SRC.indexOf("['Resume', (s, e, f) => all("));
  assert.match(guard.slice(0, guard.indexOf(')],')), /\(\) => read\(s, e\),\s*\(\) => owner\(e, f\),/,
    'the resuming move is owner-scoped too');
});

test('the promoted-session cap the import route lacks is applied by the connector', () => {
  // POST /api/apps/:slug/pr-import predates this and does not enforce the
  // promoted-session cap — importing used to be a one-at-a-time human
  // action. submit_work reaches it from a loop a model can run, so the cap
  // is reproduced with the SAME bound and the same wording as the promote
  // path, and applied before the pull request is opened.
  const limits = require('../src/services/connector-limits');
  assert.equal(typeof limits.checkPromotedCap, 'function');
  const LIMITS_SRC = fs.readFileSync(
    path.join(__dirname, '../src/services/connector-limits.js'), 'utf8'
  );
  // B10a: "waiting for approval", the browser's words and the connector's.
  const wording = /You already have \$\{caps\.promotedSessions\} changes waiting for approval\./;
  assert.match(LIMITS_SRC, wording, 'the connector says what the browser says');
  // The promote path's words are the proposal machine's refusal now
  // (platform.ts), quoting the cap the route handed it.
  const PLATFORM_SRC = fs.readFileSync(path.join(__dirname, '../src/workflow/platform.ts'), 'utf8');
  assert.match(PLATFORM_SRC, /You already have \$\{cap\} changes waiting for approval\./);
  // Both count the same rows: promoted + merging, headless excluded (the
  // machine also counts one of the owner's going up for a vote right now).
  assert.match(
    LIMITS_SRC,
    /status IN \('promoted', 'merging'\) AND is_headless = FALSE/
  );
  const FACTS_SRC = fs.readFileSync(path.join(__dirname, '../src/workflow/proposal/facts.ts'), 'utf8');
  assert.match(FACTS_SRC, /cs\.user_id = \$1 AND cs\.is_headless = FALSE\s+AND \(cs\.status IN \('promoted', 'merging'\)/);
  // A limiter that cannot run refuses rather than waving the write through.
  assert.match(LIMITS_SRC, /if \(count === null\) return UNAVAILABLE;/);
});

// ── #1054: updating a proposal already up for a vote ───────────────────

test('the update route is on the list only because it refuses anything but the caller’s own proposal', () => {
  // Same reasoning as promote above: the allowlist decides whether a
  // connector token may knock, and what makes THIS door safe is the pair of
  // gates behind it. The route loads the proposal by (id, app_id) and the
  // service refuses it unless the row's user_id is the caller's — twice, the
  // second time under the lock against a freshly re-read row.
  const HANDOFF_SRC = fs.readFileSync(
    path.join(__dirname, '../src/routes/proposal-handoff.js'), 'utf8'
  );
  const handler = HANDOFF_SRC.slice(
    HANDOFF_SRC.indexOf("router.post('/api/apps/:slug/proposals/:id/update-from-fork'")
  ).slice(0, 3000);
  assert.match(handler, /getAppForUser\(pool, req\.params\.slug, req\.user, 'collab'/,
    'the app is access-checked at the same bar the browser\'s proposal paths use');
  assert.match(handler, /forkOperations\.loadProposal\(pool, sessionId, app\.id\)/,
    'the handler loads the proposal on the named app, not any proposal by id');
  const OPS_SRC = fs.readFileSync(path.join(__dirname, '../src/services/fork-operations.js'), 'utf8');
  assert.match(OPS_SRC.slice(OPS_SRC.indexOf('async function loadProposal')), /^[\s\S]*?WHERE cs\.id = \$1 AND cs\.app_id = \$2/,
    'by (id, app_id), as the conductor that runs the update loads it again');
  const UPDATE_SRC = fs.readFileSync(
    path.join(__dirname, '../src/services/proposal-update.js'), 'utf8'
  );
  assert.match(UPDATE_SRC, /Number\(session\.user_id\) !== Number\(user\.id\)/,
    'and the service refuses a proposal that is not the caller\'s');
  assert.equal((UPDATE_SRC.match(/ownershipGate\(/g) || []).length, 3,
    'defined once, applied twice — before the queue and again under the lock');
  // Nothing on this path votes, merges or withdraws. Checked against the CODE
  // with its prose stripped: the predicate that decides what a push may land
  // on names the archived status in a comment to say a push must NOT reopen
  // one (#1071), and reading that as a write would be exactly backwards.
  const code = UPDATE_SRC
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  assert.doesNotMatch(code, /admin-merge|INSERT INTO pr_votes|archive/);
});

test('the connector cannot reach GitHub except through the app’s own repo plumbing', () => {
  // mcp-tools talks only to the platform over loopback. The one module that
  // holds a user's GitHub token is external-agent-tasks, and it is reached
  // through that module, never inlined into a tool.
  assert.doesNotMatch(TOOLS_SRC, /api\.github\.com/);
  assert.doesNotMatch(TOOLS_SRC, /github_oauth_token/);
  assert.match(TOOLS_SRC, /require\('\.\/external-agent-tasks'\)/);
});

// ── #1219 follow-up: the setup hint's own writes and reads ─────────────
//
// Arming the in-band setup tip is the first thing on this transport that
// WRITES a row from the request body rather than from an authenticated
// identity alone. Two properties keep that safe, and both are positional —
// they are true because of where the code sits, so a refactor that moves it
// breaks them without changing a single expression.

test('the hint is armed only after the caller is authenticated and audited', () => {
  const REMOTE_SRC = fs.readFileSync(
    path.join(__dirname, '../src/routes/mcp-remote.js'), 'utf8'
  );
  const authAt = REMOTE_SRC.indexOf('auth = await authenticateConnector(pool, bearer.token)');
  const auditAt = REMOTE_SRC.indexOf("eventType: 'token_used'");
  const armAt = REMOTE_SRC.indexOf('isInitializeRequest(req.body)');
  const dispatchAt = REMOTE_SRC.indexOf('mcpTools.registerTools(server');
  assert.ok(authAt > 0 && auditAt > 0 && armAt > 0 && dispatchAt > 0);
  // An unauthenticated body must never reach a write. `armHint` takes the
  // grant id and the user id off `auth`, so this is not merely tidy: before
  // that point there is no grant to key the row on, and an anonymous POST
  // could otherwise insert one row per made-up value.
  assert.ok(armAt > authAt, 'the arm is after authentication');
  // And after the audit insert, so the log records the call in the order it
  // happened even when the arm is the thing that fails.
  assert.ok(armAt > auditAt, 'the arm is after the token_used audit row');
  assert.ok(armAt < dispatchAt, 'the arm precedes tool dispatch, so a read in the same request can claim it');
  // Fire-and-forget: an advisory tip must not be able to fail a tools/call.
  const armBlock = REMOTE_SRC.slice(armAt, dispatchAt);
  assert.match(armBlock, /\.armHint\(/);
  assert.match(armBlock, /\.catch\(/, 'a rejected arm is swallowed, not surfaced');
  assert.doesNotMatch(armBlock, /await\s+require\('\.\.\/services\/mcp-hint-throttle'\)/,
    'the request does not wait on the arm');
});

test('the tip’s throttle state is readable by the browser, never by the connector', () => {
  // The status line rides on GET /api/me/connectors, which is cookie-
  // authenticated. That route is deliberately NOT on the connector
  // allowlist, so the thing being throttled cannot read — or infer — its own
  // remaining budget, and a model cannot be talked into checking whether it
  // has a slot left before deciding what to say.
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal(
      policy.isConnectorApiRequest(method, '/api/me/connectors'), false,
      `${method} /api/me/connectors is off the connector allowlist`
    );
  }
  assert.equal(policy.isConnectorApiRequest('DELETE', '/api/me/connectors/g_1'), false);

  const REMOTE_SRC = fs.readFileSync(
    path.join(__dirname, '../src/routes/mcp-remote.js'), 'utf8'
  );
  const handler = REMOTE_SRC.slice(
    REMOTE_SRC.indexOf("router.get('/api/me/connectors'")
  ).slice(0, 4000);
  assert.match(handler, /if \(!req\.user\) return res\.status\(401\)/,
    'the cookie half refuses an unauthenticated caller');
  assert.match(handler, /getHintStatus\(pool, \{ userId: req\.user\.id \}\)/,
    'and reads the status for the signed-in user only');
  // Read-only in both directions: this router exposes no write path for the
  // throttle. A "show it again" control is a control for making the
  // connector nag, so there is deliberately none to route to.
  assert.doesNotMatch(REMOTE_SRC, /resetHint|clearHint|hint\/reset/);
});

// ── Demo mode: on the list only because every route is gated on demo mode and the creator ──

test('the demo routes are on the list only because every one of them is gated on demo mode, the creator, and full platform admin', () => {
  const DEMO_SRC = fs.readFileSync(path.join(__dirname, '../src/routes/demo-mode.js'), 'utf8');
  // The gate, in one place (services/demo-operation.js fenceOf, which the
  // routes' loadDemoApp runs and the conductor runs again before demo mode's
  // repository writes): the platform app, anyone but the creator, and an app
  // not in demo mode are each refused before a handler does anything. If any
  // of these loosens — an admin override, say — these entries have to come
  // back off the list.
  const FENCE_SRC = fs.readFileSync(path.join(__dirname, '../src/services/demo-operation.js'), 'utf8');
  assert.match(FENCE_SRC, /if \(app\.self_hosted\) return \{ status: 403,/, 'the platform app is refused');
  assert.match(FENCE_SRC,
    /if \(user\?\.id == null \|\| app\.created_by !== user\.id\) return \{ status: 403,/,
    'anyone but the creator is refused');
  assert.match(FENCE_SRC, /if \(requireDemoMode && !app\.demo_mode\) \{\s*return \{ status: 403,/,
    'an app not in demo mode is refused');
  // …and the admin half is required on top of the creator half, never
  // instead of it: the creator check comes first, this comes after it.
  const creatorAt = FENCE_SRC.indexOf('app.created_by !== user.id');
  const adminAt = FENCE_SRC.indexOf('if (!user.canAdminWrite) return { status: 403,');
  assert.ok(creatorAt > 0 && adminAt > creatorAt, 'a creator who is not a full platform admin is refused, after the creator check');
  assert.match(DEMO_SRC, /const fenced = demo\.fenceOf\(app, req\.user, \{ requireDemoMode \}\);\s*if \(fenced\) \{\s*res\.status\(fenced\.status\)/,
    'every route runs the fences');
  assert.match(FENCE_SRC, /const fenced = fenceOf\(app, user\);\s*if \(fenced\) return/, 'and the conductor runs them again');
  // …and every route goes through it.
  const routes = [...DEMO_SRC.matchAll(/router\.(?:get|post)\('(\/api\/apps\/:slug\/demo[^']*)'/g)].map((m) => m[1]);
  assert.deepEqual(routes.sort(), [
    '/api/apps/:slug/demo', '/api/apps/:slug/demo-mode', '/api/apps/:slug/demo/promote',
    '/api/apps/:slug/demo/propose', '/api/apps/:slug/demo/reset', '/api/apps/:slug/demo/vote',
  ]);
  assert.equal((DEMO_SRC.match(/await loadDemoApp\(req, res/g) || []).length, routes.length,
    'every handler loads the app through the gate');
  // Only the switch and the status may answer for an app NOT in demo mode.
  assert.equal((DEMO_SRC.match(/requireDemoMode: false/g) || []).length, 2);
  // The general vote stays off the list; only the partner's demo vote is on it.
  assert.equal(policy.isConnectorApiRequest('POST', '/api/sessions/9/vote'), false);
  assert.equal(policy.isConnectorApiRequest('POST', '/api/apps/recipe-box/demo/vote'), true);
  assert.equal(policy.isConnectorApiRequest('POST', '/api/apps/recipe-box/demo/promote'), true);
  assert.equal(policy.isConnectorApiRequest('POST', '/api/apps/recipe-box/demo/reset'), true);
});

// #3654: the Homeroom bot benchmark's judge, and its runs. Nine routes
// outside /api/admin (which a connector can never reach), allowed because
// every handler refuses anybody who is not a full platform admin before it
// reads a thing: the judge's hand out tasks from every app, private ones
// included, and a launch spends the platform's money.
test('the benchmark\'s nine connector routes are allowed, and every one is full-admin gated', () => {
  for (const [method, target] of [
    ['GET', '/api/bot-bench/queue'],
    ['GET', '/api/bot-bench/items/abcdefgh12345678'],
    ['POST', '/api/bot-bench/items/abcdefgh12345678/grade'],
    ['POST', '/api/bot-bench/tasks/abcdefgh12345678/label'],
    ['GET', '/api/bot-bench/runs'],
    ['GET', '/api/bot-bench/runs/12'],
    ['POST', '/api/bot-bench/runs'],
    ['POST', '/api/bot-bench/runs/12/cancel'],
    ['POST', '/api/bot-bench/runs/12/regrade'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), true, `${method} ${target}`);
  }
  for (const [method, target] of [
    ['POST', '/api/bot-bench/queue'],
    ['DELETE', '/api/bot-bench/items/abcdefgh12345678'],
    ['POST', '/api/bot-bench/items/abcdefgh12345678'],
    ['DELETE', '/api/bot-bench/runs/12'],
    ['POST', '/api/bot-bench/runs/12'],
    ['GET', '/api/bot-bench/runs/12/trials.csv'],
    ['GET', '/api/bot-bench/runs/12/review'],
    ['GET', '/api/bot-bench/runs/12/regrade'],
    ['GET', '/api/admin/homeroom-bot/bench/runs'],
    ['POST', '/api/admin/homeroom-bot/bench/trials/1/grade'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), false, `${method} ${target} is refused`);
  }
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/homeroom-bench.js'), 'utf8');
  const routes = [...src.matchAll(/router\.(get|post)\('(\/api\/bot-bench\/[^']+)', ([a-zA-Z]+)/g)];
  assert.equal(routes.length, 9);
  for (const [, method, route, gate] of routes) {
    assert.equal(gate, 'requireAdminWrite', `${method.toUpperCase()} ${route} is full-admin gated first`);
  }
  // Every write is rate-limited per user (admins are not exempt: only
  // admins can call them at all), and guarded after the limiter.
  const writes = [...src.matchAll(/router\.post\('(\/api\/bot-bench\/[^']+)', ([^(]+)handler\(/g)];
  assert.equal(writes.length, 5);
  for (const [, route, chain] of writes) {
    const limiter = route.startsWith('/api/bot-bench/runs') ? 'benchRunLimiter' : 'benchGradingLimiter';
    assert.match(chain, new RegExp(`requireAdminWrite, ${limiter}, sameOriginBrowserOnly,`), `${route} is limited, then guarded`);
  }
});

// The App bench studio, the benchmark's suites and trials, the live Homeroom
// bot and the recent before/after screenshots (routes/bench-studio.js):
// twenty-five routes outside /api/admin, allowed because every handler
// refuses anybody who is not a full platform admin before it reads a thing.
// They read builds, tasks and screenshots of every app, private ones
// included, and a launch spends the platform's money.
test('the studio\'s twenty-five connector routes are allowed, and every one is full-admin gated first', () => {
  for (const [method, target] of [
    ['GET', '/api/bot-studio'],
    ['GET', '/api/bot-studio/gallery'],
    ['GET', '/api/bot-studio/runs/12/watch'],
    ['GET', '/api/bot-studio/runs/12/reference-order'],
    ['POST', '/api/bot-studio/launch'],
    ['POST', '/api/bot-studio/runs/12/references'],
    ['POST', '/api/bot-studio/trials/3/rerun'],
    ['POST', '/api/bot-studio/trials/3/cancel'],
    ['POST', '/api/bot-studio/trials/3/keep'],
    ['POST', '/api/bot-studio/trials/3/preview'],
    ['GET', '/api/bot-studio/packs'],
    ['GET', '/api/bot-studio/packs/4'],
    ['POST', '/api/bot-studio/packs'],
    ['GET', '/api/bot-studio/suites'],
    ['GET', '/api/bot-studio/suites/2'],
    ['POST', '/api/bot-studio/suites/2/tasks'],
    ['POST', '/api/bot-studio/tasks/9/taste'],
    ['GET', '/api/bot-studio/runs/12/trials'],
    ['GET', '/api/bot-studio/trials/3'],
    ['GET', '/api/bot-studio/trials/3/transcript'],
    ['GET', '/api/bot-studio/bot'],
    ['POST', '/api/bot-studio/bot/runs/5/rating'],
    ['POST', '/api/bot-studio/bot/settings'],
    ['GET', '/api/bot-studio/shots'],
    ['GET', '/api/bot-studio/shots/77'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), true, `${method} ${target}`);
  }
  for (const [method, target] of [
    ['DELETE', '/api/bot-studio/packs/4'],
    ['POST', '/api/bot-studio/packs/4'],
    ['DELETE', '/api/bot-studio/trials/3'],
    ['POST', '/api/bot-studio/trials/3'],
    ['GET', '/api/bot-studio/trials/3/preview'],
    ['POST', '/api/bot-studio/bot'],
    ['GET', '/api/bot-studio/bot/settings'],
    ['PUT', '/api/bot-studio/bot/settings'],
    ['PUT', '/api/admin/homeroom-bot/settings'],
    ['POST', '/api/bot-studio/shots/77'],
    ['GET', '/api/bot-studio/launch'],
    ['GET', '/api/admin/homeroom-bot/bench/studio'],
    ['POST', '/api/admin/homeroom-bot/bench/studio/launch'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), false, `${method} ${target} is refused`);
  }
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/bench-studio.js'), 'utf8');
  const routes = [...src.matchAll(/router\.(get|post)\('(\/api\/bot-studio[^']*)', ([a-zA-Z]+)/g)];
  assert.equal(routes.length, 25);
  for (const [, method, route, gate] of routes) {
    assert.equal(gate, 'requireAdminWrite', `${method.toUpperCase()} ${route} is full-admin gated first`);
  }
  // Every write is rate-limited per person and guarded after the limiter. A
  // launch shares the benchmark's launch limiter, since both spend money.
  const writes = [...src.matchAll(/router\.post\('(\/api\/bot-studio[^']*)', ([^(]+)handler\(/g)];
  assert.equal(writes.length, 11);
  for (const [, route, chain] of writes) {
    const limiter = route === '/api/bot-studio/launch' ? 'benchRunLimiter' : 'benchStudioLimiter';
    assert.match(chain, new RegExp(`requireAdminWrite, ${limiter}, sameOriginBrowserOnly,`), `${route} is limited, then guarded`);
  }
});

// Test accounts for first-run testing (routes/test-accounts.js). Seven routes
// outside /api/admin and /api/auth (which a connector can never reach),
// allowed because every handler refuses anybody who is not a full platform
// admin before anything else runs: they mint a new sign-in, send the
// waitlist's release mail to a test address, list accounts, delete one
// with the apps it made, read a test project's run report, and send one a
// notification of every kind. The gate comes first, then the per-admin limiter,
// then the same-origin browser guard, on all of them; and no path carries a
// `password` segment, which the canonical-target wall would refuse anyway.
test('the seven test-account routes are allowed, full-admin gated first, limited, and never under /password', () => {
  for (const [method, target] of [
    ['POST', '/api/test-accounts'],
    ['GET', '/api/test-accounts'],
    ['POST', '/api/test-accounts/12/retire'],
    ['POST', '/api/test-accounts/phone-sign-ins'],
    ['POST', '/api/test-accounts/release-emails'],
    ['GET', '/api/test-accounts/run-report'],
    ['POST', '/api/test-accounts/12/notifications'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), true, `${method} ${target}`);
  }
  for (const [method, target] of [
    ['DELETE', '/api/test-accounts'],
    ['GET', '/api/test-accounts/12'],
    ['DELETE', '/api/test-accounts/12'],
    ['POST', '/api/test-accounts/12'],
    ['GET', '/api/test-accounts/12/retire'],
    ['POST', '/api/test-accounts//retire'],
    ['POST', '/api/test-accounts/12/retire/extra'],
    ['POST', '/api/test-accounts/12/password'],
    ['GET', '/api/test-accounts/password'],
    ['GET', '/api/test-accounts/phone-sign-ins'],
    ['DELETE', '/api/test-accounts/phone-sign-ins'],
    ['GET', '/api/test-accounts/release-emails'],
    ['POST', '/api/test-accounts/release-emails/12'],
    ['POST', '/api/test-accounts/run-report'],
    ['GET', '/api/test-accounts/run-report/12'],
    ['GET', '/api/test-accounts/12/notifications'],
    ['POST', '/api/test-accounts/12/notifications/extra'],
    // The admin console's own user routes stay out of reach.
    ['POST', '/api/admin/users'],
    ['POST', '/api/v4/admin/users'],
    ['POST', '/api/auth/register'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), false, `${method} ${target} is refused`);
  }
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/test-accounts.js'), 'utf8');
  const routes = [...src.matchAll(/router\.(get|post|put|patch|delete)\('(\/api\/test-accounts[^']*)', ([^(]+)handler\(/g)];
  assert.deepEqual(routes.map(([, method, route]) => `${method.toUpperCase()} ${route}`).sort(), [
    'GET /api/test-accounts',
    'GET /api/test-accounts/run-report',
    'POST /api/test-accounts',
    'POST /api/test-accounts/:id/notifications',
    'POST /api/test-accounts/:id/retire',
    'POST /api/test-accounts/phone-sign-ins',
    'POST /api/test-accounts/release-emails',
  ]);
  for (const [, method, route, chain] of routes) {
    assert.equal(chain, 'requireAdminWrite, testAccountLimiter, sameOriginBrowserOnly, ',
      `${method.toUpperCase()} ${route} is full-admin gated, then limited, then guarded`);
    assert.doesNotMatch(route, /password|credentials|secrets/, `${route} carries no credential segment`);
  }
  // Nothing else in the file registers a route.
  assert.equal((src.match(/router\.(get|post|put|patch|delete|use|all)\(/g) || []).length, 7);
});

// The programme's challenges (routes/challenge-admin.js). Twenty-two doors
// outside /api/v4 (which a connector can never reach), allowed because every
// one refuses anybody who is not a full platform admin before anything else
// runs, reads included; every write is then limited per person and refused to
// a browser on another origin. Each door hands the request to the console's
// own route at the same path under /api/v4/admin, and only the doors listed:
// deleting a whole event, the CSV export, users and the SQL console stay out.
test('the challenge doors are allowed, full-admin gated first, and each opens onto the console route at the same path', () => {
  const doors = [
    ['GET', '/api/challenge-admin/season-events'],
    ['POST', '/api/challenge-admin/season-events'],
    ['GET', '/api/challenge-admin/season-events/7'],
    ['PATCH', '/api/challenge-admin/season-events/7'],
    ['GET', '/api/challenge-admin/season-events/7/challenges'],
    ['POST', '/api/challenge-admin/season-events/7/challenges'],
    ['GET', '/api/challenge-admin/season-events/7/challenges/available-activity-types'],
    ['PATCH', '/api/challenge-admin/season-events/7/challenges/update-display-orders'],
    ['PUT', '/api/challenge-admin/season-events/7/challenges/41'],
    ['DELETE', '/api/challenge-admin/season-events/7/challenges/41'],
    ['PATCH', '/api/challenge-admin/season-events/7/challenges/41/move'],
    ['GET', '/api/challenge-admin/challenge-templates'],
    ['POST', '/api/challenge-admin/challenge-templates'],
    ['GET', '/api/challenge-admin/challenge-templates/categories'],
    ['GET', '/api/challenge-admin/challenge-templates/12'],
    ['PATCH', '/api/challenge-admin/challenge-templates/12'],
    ['DELETE', '/api/challenge-admin/challenge-templates/12'],
    ['GET', '/api/challenge-admin/challenge-scoring'],
    ['POST', '/api/challenge-admin/challenge-scoring/rules'],
    ['PUT', '/api/challenge-admin/challenge-scoring/rules/3'],
    ['DELETE', '/api/challenge-admin/challenge-scoring/rules/3'],
    ['POST', '/api/challenge-admin/challenge-scoring/run'],
  ];
  for (const [method, target] of doors) {
    assert.equal(policy.isConnectorApiRequest(method, target), true, `${method} ${target}`);
  }
  for (const [method, target] of [
    // A whole event, and everything in it, is deleted only in the console.
    ['DELETE', '/api/challenge-admin/season-events/7'],
    ['PUT', '/api/challenge-admin/season-events/7'],
    ['PATCH', '/api/challenge-admin/season-events/7/challenges/41/toggle-enabled'],
    ['PATCH', '/api/challenge-admin/season-events/7/challenges/41'],
    ['GET', '/api/challenge-admin/season-events/7/challenges/41'],
    ['PUT', '/api/challenge-admin/challenge-templates/12'],
    ['GET', '/api/challenge-admin/challenge-scoring/anatomy'],
    ['GET', '/api/challenge-admin/challenge-scoring/rules'],
    ['GET', '/api/challenge-admin/programme/export.csv'],
    ['GET', '/api/challenge-admin/users'],
    ['POST', '/api/challenge-admin/sql-query/execute'],
    ['POST', '/api/challenge-admin/challenge-illustrations'],
    // The console's own routes stay out of reach.
    ['GET', '/api/v4/admin/season-events'],
    ['POST', '/api/v4/admin/challenge-templates'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), false, `${method} ${target} is refused`);
  }

  const src = fs.readFileSync(path.join(__dirname, '../src/routes/challenge-admin.js'), 'utf8');
  const routes = [...src.matchAll(/router\.(get|post|put|patch|delete)\('(\/api\/challenge-admin[^']*)', ([^)]*?)toConsole\)/g)];
  assert.equal(routes.length, 22);
  assert.equal((src.match(/router\.(get|post|put|patch|delete|use|all)\(/g) || []).length, 22, 'nothing else in the file is a route');
  // The doors and the allowlist agree both ways: every door is allowed, and
  // every allowed pattern is a door (GET .../categories rides on .../:id).
  const shape = (p) => p.split('/').map((seg) => (seg.startsWith(':') ? ':x' : seg)).join('/');
  const doorShapes = new Set(routes.map(([, m, route]) => `${m.toUpperCase()} ${shape(route)}`));
  for (const [, m, route] of routes) {
    assert.equal(policy.isConnectorApiRequest(m, route.replace(/:[a-zA-Z]+/g, '7')), true, `${m.toUpperCase()} ${route} is allowed`);
  }
  for (const r of policy.CONNECTOR_ALLOWED_ROUTES.filter((x) => x.pattern.startsWith('/api/challenge-admin/'))) {
    assert.ok(doorShapes.has(`${r.method} ${shape(r.pattern)}`), `${r.method} ${r.pattern} is a door`);
  }

  const consoleSrc = ['season-events', 'challenge-templates', 'challenges', 'challenge-scoring']
    .map((f) => fs.readFileSync(path.join(__dirname, `../src/routes/topochain/admin/${f}.js`), 'utf8')).join('\n');
  const consoleRoutes = new Set([...consoleSrc.matchAll(/router\.(get|post|put|patch|delete)\('(\/api\/v4\/admin\/[^']+)'/g)]
    .map(([, m, route]) => `${m.toUpperCase()} ${shape(route)}`));
  for (const [, method, route, chain] of routes) {
    const name = `${method.toUpperCase()} ${route}`;
    const onto = `${method.toUpperCase()} ${shape(route.replace('/api/challenge-admin/', '/api/v4/admin/'))}`;
    assert.ok(consoleRoutes.has(onto), `${name} opens onto the console's ${onto}`);
    assert.doesNotMatch(route, /password|credentials|secrets/, `${route} carries no credential segment`);
    if (method === 'get') {
      assert.equal(chain, 'requireAdminWrite, ', `${name} is full-admin gated`);
    } else {
      assert.equal(chain, 'requireAdminWrite, challengeAdminLimiter, sameOriginBrowserOnly, ',
        `${name} is full-admin gated, then limited, then guarded`);
    }
  }
});

// Featured apps (routes/featured-admin.js). Three doors outside /api/admin
// (which a connector can never reach), allowed because every one refuses
// anybody who is not a full platform admin before anything else runs, the
// read included; both writes are then limited per person and refused to a
// browser on another origin. Each hands the request to the console's own
// handler (routes/admin-featured-apps.js) at the same path under /api/admin.
test('the featured-apps doors are allowed, full-admin gated first, and each opens onto the console route at the same path', () => {
  for (const [method, target] of [
    ['GET', '/api/featured-admin/featured-apps'],
    ['PUT', '/api/featured-admin/featured-apps'],
    ['PUT', '/api/featured-admin/apps/patch-741877/discover-flag'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), true, `${method} ${target}`);
  }
  for (const [method, target] of [
    ['DELETE', '/api/featured-admin/featured-apps'],
    ['POST', '/api/featured-admin/featured-apps'],
    ['GET', '/api/featured-admin/apps/patch-741877/discover-flag'],
    // The retired review route is not a door any more.
    ['PUT', '/api/featured-admin/apps/patch-741877/directory-review'],
    // The console's own routes stay out of reach.
    ['GET', '/api/admin/featured-apps'],
    ['PUT', '/api/admin/featured-apps'],
    ['PUT', '/api/admin/apps/patch-741877/discover-flag'],
  ]) {
    assert.equal(policy.isConnectorApiRequest(method, target), false, `${method} ${target} is refused`);
  }

  const src = fs.readFileSync(path.join(__dirname, '../src/routes/featured-admin.js'), 'utf8');
  const routes = [...src.matchAll(/router\.(get|post|put|patch|delete)\('(\/api\/featured-admin[^']*)', ([^)]*?)toConsole\)/g)];
  assert.equal(routes.length, 3);
  assert.equal((src.match(/router\.(get|post|put|patch|delete|use|all)\(/g) || []).length, 3, 'nothing else in the file is a route');
  const shape = (p) => p.split('/').map((seg) => (seg.startsWith(':') ? ':x' : seg)).join('/');
  const doorShapes = new Set(routes.map(([, m, route]) => `${m.toUpperCase()} ${shape(route)}`));
  for (const r of policy.CONNECTOR_ALLOWED_ROUTES.filter((x) => x.pattern.startsWith('/api/featured-admin/'))) {
    assert.ok(doorShapes.has(`${r.method} ${shape(r.pattern)}`), `${r.method} ${r.pattern} is a door`);
  }
  const consoleSrc = fs.readFileSync(path.join(__dirname, '../src/routes/admin-featured-apps.js'), 'utf8');
  const consoleRoutes = new Set([...consoleSrc.matchAll(/router\.(get|post|put|patch|delete)\('(\/api\/admin\/[^']+)'/g)]
    .map(([, m, route]) => `${m.toUpperCase()} ${shape(route)}`));
  for (const [, method, route, chain] of routes) {
    const name = `${method.toUpperCase()} ${route}`;
    const onto = `${method.toUpperCase()} ${shape(route.replace('/api/featured-admin/', '/api/admin/'))}`;
    assert.ok(consoleRoutes.has(onto), `${name} opens onto the console's ${onto}`);
    if (method === 'get') {
      assert.equal(chain, 'requireAdminWrite, ', `${name} is full-admin gated`);
    } else {
      assert.equal(chain, 'requireAdminWrite, featuredAdminLimiter, sameOriginBrowserOnly, ',
        `${name} is full-admin gated, then limited, then guarded`);
    }
  }
});

// #6026 — create_app. Making a project decides something for the caller
// alone, so the route earns its entry by narrowing a connector token to a
// project for the person who connected it and nothing more.
test('create is on the list only because the route narrows a connector to its own project', () => {
  const appsSrc = fs.readFileSync(path.join(__dirname, '../src/routes/apps.js'), 'utf8');
  const start = appsSrc.indexOf("router.post('/api/apps',");
  assert.ok(start > 0, 'the create route exists');
  const handler = appsSrc.slice(start, appsSrc.indexOf('router.', start + 30));
  assert.match(handler, /if \(req\.connectorClientId\) \{\s*const refused = createOptions\.connectorCreateRefusal\(req\.body\);/,
    'a connector token is refused anything but its four fields');
  const createOptions = require('../src/services/create-options');
  assert.deepEqual([...createOptions.CONNECTOR_CREATE_FIELDS], ['name', 'audience', 'description', 'brief']);
  for (const reach of ['invitees', 'inviteEmails', 'repoUrl', 'governance', 'template']) {
    assert.ok(createOptions.connectorCreateRefusal({ name: 'x', [reach]: 'anything' }), `${reach} is refused from a connector`);
  }

  // And the tool sends exactly those fields, so the narrow door is the one
  // it uses.
  const toolStart = TOOLS_SRC.indexOf("server.registerTool('create_app'");
  assert.ok(toolStart > 0, 'create_app is registered');
  const toolEnd = TOOLS_SRC.indexOf('server.registerTool(', toolStart + 10);
  const tool = TOOLS_SRC.slice(toolStart, toolEnd);
  const call = tool.slice(tool.indexOf("callPlatform(baseUrl, accessToken, 'POST', '/api/apps'"));
  const body = call.slice(0, call.indexOf('});') + 3);
  for (const reach of ['invitees', 'inviteEmails', 'repoUrl', 'governance', 'template', 'from:']) {
    assert.ok(!body.includes(reach), `create_app never sends ${reach}`);
  }

  // The delegated kinds still cannot make a project.
  for (const kind of ['agent_mayor', 'worker_read']) {
    assert.equal(policy.isDelegatedApiRequest(kind, 'POST', '/api/apps'), false, `${kind} cannot create`);
  }
  const audiences = require('../src/services/mcp-audiences');
  assert.equal(audiences.toolVisibleTo('agent_mayor', 'create_app'), false);
  assert.equal(audiences.toolVisibleTo('worker_read', 'create_app'), false);
  assert.equal(audiences.toolVisibleTo('external', 'create_app'), true);
});

// #7160: get_request reads a CLOSED request on its own route, a number the
// open board does not carry. One exact shape, and a read.
test('#7160: one request by number is a read every kind may make', () => {
  assert.equal(policy.isConnectorApiRequest('GET', '/api/apps/recipe-box/github-issues/12'), true);
  for (const kind of ['agent_mayor', 'worker_read']) {
    assert.equal(policy.isDelegatedApiRequest(kind, 'GET', '/api/apps/recipe-box/github-issues/12'), true, kind);
  }
  // Reading it writes nothing, and nothing deeper is reachable through it.
  assert.equal(policy.isConnectorApiRequest('POST', '/api/apps/recipe-box/github-issues/12'), false);
  assert.equal(policy.isConnectorApiRequest('GET', '/api/apps/recipe-box/github-issues/12/claim'), false);
});
