'use strict';

// The admin connector's tools are admin-only three times over: registered
// only for a full admin, refused in the handler before any call, and refused
// by every route (tests/mcp-connector-policy.test.js pins the routes' gates).
// This contract holds the first two for every group of admin-only tools in
// src/services/mcp-tools.js (its scopes from
// src/services/mcp-connect-constants.js), the same assertions over each
// target, so a new group joins the list instead of copying the test:
//
//   1. Registration: neither a member nor a view-only admin is offered any of
//      the group's tools, and both keep everything else (list_apps); a full
//      admin is offered every one, each read with readOnlyHint true and out
//      of ACTING_TOOLS, each write with readOnlyHint false and in
//      ACTING_TOOLS, every description opening "Admin only." (and, for a group
//      with a maxDescription, fitting in it), and no write borrowing a
//      read-only get_/list_ name.
//   2. Refusal: a handler registered for a full admin who is no longer one
//      answers admin_only; a write without the write scope, and a read
//      without the read scope, answer insufficient_scope; and nothing reaches
//      the platform.
//
// Targets (each with the tests that used to carry their own copy):
//   bench studio      tests/mcp-bench-studio-tools.test.js
//   bot configs       tests/mcp-bot-config-tools.test.js
//   challenges        tests/mcp-challenge-tools.test.js
//   shots evals       tests/mcp-shots-eval-tools.test.js
//   bench grading     tests/mcp-bench-tools.test.js
//   bench runs        tests/mcp-bench-tools.test.js
//   test accounts     tests/mcp-test-account-tools.test.js
// What is particular to a group (its schemas, its descriptions' warnings,
// what its handlers send) stays in that group's own file.
//
// Run with: node --test tests/mcp-admin-tools-contract.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const tools = require('../src/services/mcp-tools');
const { READ_SCOPE, WRITE_SCOPE } = require('../src/services/mcp-connect-constants');

const ADMIN = { id: 1, username: 'evan', isAdmin: true, canAdminWrite: true };
const RECIPE = {
  models: { triage: 'z-ai/glm-5.3-flash', spec: 'anthropic/claude-opus-5.5', build: 'z-ai/glm-5.3-flash' },
  reviewer: { model: 'anthropic/claude-opus-5.5', maxRounds: 3, budgetMinutes: 25 },
  pack: null,
};

const TARGETS = [
  {
    name: 'bench studio',
    reads: [
      'get_bench_studio', 'get_bench_studio_run', 'get_bench_reference_order', 'get_bench_gallery',
      'list_bench_context_packs', 'get_bench_context_pack', 'list_bench_suites', 'get_bench_suite',
      'list_bench_trials', 'get_bench_trial', 'get_bench_trial_transcript', 'get_homeroom_bot', 'list_recent_shots', 'get_recent_shots',
      'get_browser_languages',
    ],
    writes: [
      'launch_bench_studio', 'submit_bench_reference', 'rerun_bench_trial', 'cancel_bench_trial', 'keep_bench_trial',
      'deploy_bench_preview', 'create_bench_context_pack', 'add_bench_task', 'edit_bench_task', 'rate_homeroom_bot_run',
      'set_homeroom_bot_settings',
    ],
    args: {
      runId: 4, taskId: 5, trialId: 6, packId: 7, suiteId: 8, sessionId: 9, capUsd: 10, label: 'ref-v1', patch: 'x',
      name: 'theme', guidance: 'g', kind: 'first_version', rating: 'yes',
    },
  },
  {
    name: 'bot configs',
    reads: ['list_bot_configs', 'get_bot_config_pair'],
    writes: ['save_bot_config', 'set_bot_config_role', 'set_bot_config_budget', 'submit_bot_config_pick'],
    args: { recipe: RECIPE, role: 'side', label: 'x', versionId: 3, pairId: 'abcdefgh12', pick: 'left', weeklyUsd: 50 },
  },
  {
    name: 'challenges',
    reads: [
      'list_challenge_events', 'get_challenge_event', 'list_challenge_templates', 'get_challenge_template', 'get_challenge_scoring',
    ],
    writes: [
      'save_challenge_event', 'add_challenge', 'edit_challenge', 'reorder_challenges', 'move_challenge', 'remove_challenge',
      'save_challenge_template', 'delete_challenge_template', 'save_challenge_scoring_rule', 'delete_challenge_scoring_rule',
      'run_challenge_scoring',
    ],
    args: {
      eventId: 7, challengeId: 41, templateId: 12, ruleId: 3, targetEventId: 8, challengeIds: [41],
      fields: { goal: 'g' }, confirm: 'REMOVE', dryRun: true,
    },
  },
  {
    name: 'shots evals',
    reads: ['list_shots_configs', 'list_shots_evals', 'get_shots_eval', 'get_shots_eval_shots', 'get_shots_eval_pair'],
    writes: ['save_shots_config', 'launch_shots_eval', 'cancel_shots_eval', 'submit_shots_eval_pick'],
    args: { recipe: { guidance: 'x' }, evalId: 4, sessionId: 9, sessionIds: [9], capUsd: 5, pairId: 'abcdefgh12', pick: 'left' },
    // Its prompts and recipes are long; its descriptions are held to what a client shows.
    maxDescription: 1800,
  },
  {
    name: 'bench grading',
    reads: ['list_bench_grading_queue', 'get_bench_item'],
    writes: ['submit_bench_grade', 'label_bench_task'],
    args: { itemId: 'abcdefgh12345678', verdict: 'pass', critique: 'x'.repeat(30) },
  },
  {
    name: 'bench runs',
    reads: ['list_bench_runs', 'get_bench_run'],
    writes: ['launch_bench_run', 'cancel_bench_run', 'regrade_bench_run'],
    args: { runId: 4, suiteId: 3, models: ['z-ai/glm-5.3-flash'], stages: ['triage'], repeats: 2, capUsd: 20 },
  },
  {
    name: 'test accounts',
    reads: ['list_test_accounts', 'get_run_report'],
    writes: ['create_test_account', 'create_test_phone_sign_in', 'send_test_release_email', 'retire_test_account', 'send_test_notifications'],
    args: { userId: 5, confirm: 'RETIRE' },
  },
];

function register({ user, scopes = [READ_SCOPE, WRITE_SCOPE] }) {
  const specs = new Map();
  const handlers = new Map();
  tools.registerTools({
    registerTool(name, spec, handler) { specs.set(name, spec); handlers.set(name, handler); },
  }, {
    accessToken: 'svmcp_test', scopes, user, clientName: 'Claude Code', clientId: 'c1',
    origin: 'https://homeroom.example', baseUrl: 'http://platform.internal',
    pool: null, config: {}, tokenId: 1, grantId: null, delegation: null,
  });
  return { specs, handlers };
}

function stubFetch(t) {
  const calls = [];
  const real = global.fetch;
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method });
    return { ok: true, status: 200, text: async () => '{}' };
  };
  t.after(() => { global.fetch = real; });
  return calls;
}

test('the targets are disjoint, so each tool is held to one group\'s list', () => {
  const seen = new Map();
  for (const { name, reads, writes } of TARGETS) {
    for (const tool of [...reads, ...writes]) {
      assert.ok(!seen.has(tool), `${tool} is in ${seen.get(tool)} and ${name}`);
      seen.set(tool, name);
    }
  }
});

for (const { name, reads, writes, args, maxDescription } of TARGETS) {
  test(`${name}: only a full admin's connector has them; reads are read-only, writes act`, () => {
    for (const user of [{ id: 2, username: 'ann' }, { id: 3, username: 'viewer', isAdmin: true, canAdminWrite: false }]) {
      const { specs } = register({ user });
      for (const tool of [...reads, ...writes]) assert.ok(!specs.has(tool), `${tool} is not offered to ${user.username}`);
      assert.ok(specs.has('list_apps'), 'everything else is as it was');
    }
    const { specs } = register({ user: { ...ADMIN } });
    for (const tool of reads) {
      assert.ok(specs.has(tool), `${tool} is offered to a full admin`);
      assert.equal(specs.get(tool).annotations.readOnlyHint, true, `${tool} is a read`);
      assert.ok(!tools.ACTING_TOOLS.includes(tool), `${tool} does not act`);
    }
    for (const tool of writes) {
      assert.ok(specs.has(tool), `${tool} is offered to a full admin`);
      assert.equal(specs.get(tool).annotations.readOnlyHint, false, `${tool} is a write`);
      assert.ok(tools.ACTING_TOOLS.includes(tool), `${tool} acts`);
      // The shipped read-only allow rules cover get_ and list_ by name.
      assert.doesNotMatch(tool, /^(get|list)_/, `${tool} must not borrow a read-only prefix`);
    }
    for (const tool of [...reads, ...writes]) {
      assert.match(specs.get(tool).description, /^Admin only\./, `${tool} says it is an admin's`);
      if (maxDescription) assert.ok(specs.get(tool).description.length <= maxDescription, `${tool}'s description fits`);
    }
  });

  test(`${name}: every handler refuses before any call when the user is no longer a full admin, or the scope is missing`, async (t) => {
    const calls = stubFetch(t);
    const user = { ...ADMIN };
    const { handlers } = register({ user });
    user.canAdminWrite = false;
    for (const tool of [...reads, ...writes]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await handlers.get(tool)(args)).structuredContent.code, 'admin_only', tool);
    }
    const readOnly = register({ user: { ...ADMIN }, scopes: [READ_SCOPE] });
    for (const tool of writes) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await readOnly.handlers.get(tool)(args)).structuredContent.code, 'insufficient_scope', `${tool} needs the write scope`);
    }
    const noRead = register({ user: { ...ADMIN }, scopes: [] });
    for (const tool of reads) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await noRead.handlers.get(tool)(args)).structuredContent.code, 'insufficient_scope', `${tool} needs the read scope`);
    }
    assert.equal(calls.length, 0, 'nothing reached the platform');
  });
}
