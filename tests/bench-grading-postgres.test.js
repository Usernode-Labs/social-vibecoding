'use strict';

// #3654: grading the benchmark against the FULL PostgreSQL schema and the
// real routes. The judge's doors refuse anybody but a full platform admin;
// an item is blind (no trial id, no run, no model, model names masked); the
// queue offers only what a rule could not settle and nobody judged yet (an
// edited pre-existing test among it, the judge's to weigh); a run graded
// again sends what the rules now leave to the judge to the queue; a grade
// needs its critique; a person's grade overrides the judge's and the two are
// compared; labelling a task grades its trials again, and a frozen suite's
// task cannot be labelled.
//
// Skips when no database is reachable, unless TEST_DATABASE_URL insists.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const { Pool } = require('pg');

const DSN = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('benchmark grading against the full PostgreSQL schema and its routes', { timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: DSN, connectionTimeoutMillis: 2000 });
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `bench_grade_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DSN); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 6 });
  const poolMod = require('../src/db/pool');
  const realGetPool = poolMod.getPool;
  poolMod.getPool = () => pool;
  let server;
  t.after(async () => {
    poolMod.getPool = realGetPool;
    if (server) await new Promise((r) => server.close(r));
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  });
  const schema = fs.readFileSync(require.resolve('../src/db/schema.sql'), 'utf8');
  await pool.query(schema);

  const suites = require('../src/services/bench/suites');
  const snapshots = require('../src/services/homeroom-bot-snapshots');
  const graders = require('../src/services/bench/graders');
  const grading = require('../src/services/bench/grading');
  const { homeroomBenchRoutes } = require('../src/routes/homeroom-bench');

  const { rows: [app] } = await pool.query(
    "INSERT INTO apps (name, slug, status, repo_url) VALUES ('Todo', 'todo', 'running', 'https://github.com/o/todo') RETURNING id",
  );
  const { rows: [evan] } = await pool.query("INSERT INTO users (username, password, is_admin) VALUES ('evan', 'x', TRUE) RETURNING id, username");
  const { suite } = await suites.createSuite(pool, { name: 'grading' });
  const task = async (stage, issue, reference = {}) => {
    const { rows: [r] } = await pool.query(
      "INSERT INTO homeroom_bot_runs (app_id, issue_number, mode, verdict) VALUES ($1, $2, 'shadow', 'ready') RETURNING id", [app.id, issue],
    );
    await snapshots.recordSnapshot(pool, {
      runId: r.id, stage: stage === 'spec' ? 'build' : stage, appId: app.id, issueNumber: issue,
      texts: { seed: `Please work on GitHub issue #${issue}: "Pins drift". Built with Claude in mind.`, prompt: 'p' },
    });
    const out = await suites.addTaskFromRun(pool, { suiteId: suite.id, runId: r.id, stage });
    if (Object.keys(reference).length) await suites.setReference(pool, { taskId: out.task.id, patch: reference, source: 'human' });
    return out.task.id;
  };
  const { rows: [run] } = await pool.query(
    `INSERT INTO bench_runs (suite_id, models, baseline_model, stages)
     VALUES ($1, ARRAY['z-ai/glm-5.3-flash','anthropic/claude-sonnet-5.5'], 'z-ai/glm-5.3-flash', ARRAY['triage','build']) RETURNING id`,
    [suite.id],
  );
  const trial = async (taskId, model, parsed, extra = {}) => {
    const { rows: [tr] } = await pool.query(
      `INSERT INTO bench_trials (run_id, task_id, model, attempt, status, item_token, parsed, build_commits, changed_files, diff)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10) RETURNING id, item_token`,
      [run.id, taskId, model, extra.attempt || 1, extra.status || 'ok', crypto.randomBytes(12).toString('base64url'),
        JSON.stringify(parsed), extra.commits ?? null, extra.files ? JSON.stringify({ files: extra.files }) : null, extra.diff || null],
    );
    await graders.gradeTrial(pool, tr.id);
    return tr;
  };

  const triageTask = await task('triage', 1, { verdict: 'question' });
  const buildTask = await task('build', 2);
  const unlabelled = await task('triage', 3);
  const right = await trial(triageTask, 'anthropic/claude-sonnet-5.5', {
    verdict: 'question', question: 'Which map? (Claude Sonnet 5.5 here)', questionAnswers: ['Route', 'City'], questionDefault: 'Route',
    routedModels: ['anthropic/claude-sonnet-5.5'],
  });
  const wrong = await trial(triageTask, 'z-ai/glm-5.3-flash', { verdict: 'ready', buildNote: 'GLM thinks: just pin them' });
  const built = await trial(buildTask, 'z-ai/glm-5.3-flash', { built: true, spec: '# Pins' }, {
    commits: 1, files: [{ filename: 'public/app.js', status: 'modified' }], diff: 'diff --git a/public/app.js\n+// written by glm-5.3-flash',
  });
  const scopeBreak = await trial(buildTask, 'anthropic/claude-sonnet-5.5', { built: true }, {
    commits: 1, files: [{ filename: 'tests/app.test.js', status: 'modified' }],
  });
  const waiting = await trial(unlabelled, 'z-ai/glm-5.3-flash', { verdict: 'person' });

  // An express app with the real routes, and a user picked per request.
  const appX = express();
  appX.use(express.json());
  appX.use((req, _res, next) => {
    const who = req.headers['x-test-user'];
    if (who === 'admin') req.user = { id: evan.id, username: 'evan', isAdmin: true, canAdminWrite: true };
    if (who === 'viewer') req.user = { id: evan.id, username: 'viewer', isAdmin: true, canAdminWrite: false };
    if (who === 'member') req.user = { id: evan.id, username: 'ann', isAdmin: false, canAdminWrite: false };
    if (req.headers['x-test-connector']) req.cliAuthenticated = true;
    next();
  });
  appX.use(homeroomBenchRoutes({}));
  server = http.createServer(appX);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { who = 'admin', connector = false, body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-user': who, ...(connector ? { 'x-test-connector': '1' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  await t.test('the judge\'s doors refuse anybody but a full platform admin', async () => {
    for (const who of ['member', 'viewer', 'nobody']) {
      for (const [method, path] of [
        ['GET', '/api/bot-bench/queue'], ['GET', `/api/bot-bench/items/${right.item_token}`],
        ['POST', `/api/bot-bench/items/${right.item_token}/grade`], ['POST', '/api/bot-bench/tasks/abcdefghijkl/label'],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const r = await call(method, path, { who, body: method === 'POST' ? { verdict: 'pass', critique: 'x'.repeat(30) } : undefined });
        assert.equal(r.status, 403, `${who} ${method} ${path}`);
      }
    }
    assert.equal((await call('GET', '/api/bot-bench/queue')).status, 200);
  });

  await t.test('rules settle what they can; the queue offers only what a judge must see', async () => {
    const det = async (id) => (await pool.query('SELECT deterministic FROM bench_trials WHERE id = $1', [id])).rows[0].deterministic;
    assert.equal((await det(wrong.id)).pass, false, 'the wrong verdict is failed by the rule');
    assert.equal((await det(right.id)).needsJudge, true);
    assert.equal((await det(built.id)).needsJudge, true);
    // Editing a pre-existing test is the judge's call, not the rule's: the
    // criterion and the note stay, and the item carries what it touched.
    const scoped = await det(scopeBreak.id);
    assert.deepEqual([scoped.pass, scoped.needsJudge, scoped.criteria.diff_scope], [null, true, false]);
    assert.deepEqual(scoped.scope.files, ['tests/app.test.js']);
    assert.equal((await det(waiting.id)).pass, null, 'no reference yet');
    const q = await call('GET', '/api/bot-bench/queue', { connector: true });
    assert.equal(q.status, 200);
    assert.deepEqual(q.body.items.map((i) => i.itemId).sort(), [right.item_token, built.item_token, scopeBreak.item_token].sort());
    assert.ok(q.body.items.every((i) => Object.keys(i).sort().join() === 'itemId,kind,stage'), 'opaque ids and stages only');
    // One run's items: every arm's, as opaque as the whole queue.
    const mine = await call('GET', `/api/bot-bench/queue?runId=${run.id}`, { connector: true });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.items.map((i) => i.itemId).sort(), [right.item_token, built.item_token, scopeBreak.item_token].sort());
    const scopeItem = (await call('GET', `/api/bot-bench/items/${scopeBreak.item_token}`, { connector: true })).body.item;
    assert.deepEqual(scopeItem.signals.diffScope, { ok: false, violations: ['modified tests/app.test.js'] });
    assert.deepEqual(scopeItem.signals.testEdits, { hunks: null, missing: ['tests/app.test.js'] }, 'a hunk the stored diff lacks is named');
    assert.equal((await call('GET', `/api/bot-bench/queue?runId=${run.id + 1000}`, { connector: true })).body.total, 0, 'another run waits on nothing');
    const bad = await call('GET', '/api/bot-bench/queue?runId=abc', { connector: true });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /runId/);
  });

  await t.test('a run graded again: what the rules now leave to the judge joins the queue, behind the full-admin gate', async () => {
    // As the old rule stored it: a fail no judge would see.
    await pool.query(
      `UPDATE bench_trials SET deterministic = '{"pass": false, "needsJudge": false, "criteria": {"diff_scope": false}}'::jsonb WHERE id = $1`,
      [scopeBreak.id],
    );
    const before = await call('GET', `/api/bot-bench/queue?runId=${run.id}`, { connector: true });
    assert.equal(before.body.total, 2);
    for (const who of ['member', 'viewer', 'nobody']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await call('POST', `/api/bot-bench/runs/${run.id}/regrade`, { who, connector: true })).status, 403, who);
    }
    assert.equal((await call('POST', `/api/bot-bench/runs/${run.id + 1000}/regrade`, { connector: true })).status, 404);
    const r = await call('POST', `/api/bot-bench/runs/${run.id}/regrade`, { connector: true });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.runId, r.body.trials, r.body.changed, r.body.waitingForJudge], [run.id, 5, 1, 3]);
    const after = await call('GET', `/api/bot-bench/queue?runId=${run.id}`, { connector: true });
    assert.deepEqual(after.body.items.map((i) => i.itemId).sort(), [right.item_token, built.item_token, scopeBreak.item_token].sort());
    const { rows: [w] } = await pool.query('SELECT deterministic FROM bench_trials WHERE id = $1', [wrong.id]);
    assert.equal(w.deterministic.pass, false, 'a wrong verdict stays failed');
  });

  await t.test('an item is blind: no trial id, no run, no model, model names masked in the candidate', async () => {
    for (const tr of [right, built]) {
      // eslint-disable-next-line no-await-in-loop
      const r = await call('GET', `/api/bot-bench/items/${tr.item_token}`, { connector: true });
      assert.equal(r.status, 200);
      const text = JSON.stringify(r.body.item);
      for (const leak of ['glm', 'claude-sonnet', 'z-ai', 'anthropic', 'sonnet', 'routedModels']) {
        assert.ok(!r.body.item.candidate || !JSON.stringify(r.body.item.candidate).toLowerCase().includes(leak), `${leak} is not in the candidate`);
      }
      assert.doesNotMatch(text, /z-ai\/glm|anthropic\/claude/, 'no model id anywhere in the item');
      assert.ok(!('trialId' in r.body.item) && !('runId' in r.body.item) && !('model' in r.body.item));
      assert.doesNotMatch(text, new RegExp(`"${tr.id}"|"run_id"|"task_id"`));
      assert.match(text, /Built with Claude in mind/, 'the request itself is the task and is not scrubbed');
    }
    const item = (await call('GET', `/api/bot-bench/items/${right.item_token}`, { connector: true })).body.item;
    assert.equal(item.kind, 'grade');
    assert.equal(item.candidate.verdict, 'question');
    assert.equal(item.candidate.question, 'Which map? ([model] here)');
    assert.deepEqual(item.reference, { verdict: 'question' });
    assert.ok(item.rubric.criteria.length >= 3);
  });

  await t.test('a build item with hidden checks says they are the reference\'s own, and one pinning a reference-only name fails nothing alone', async (st) => {
    const without = (await call('GET', `/api/bot-bench/items/${built.item_token}`, { connector: true })).body.item;
    assert.doesNotMatch(without.instructions, /hiddenChecksDeclared/, 'said only when the task lists a hidden check');
    const { rows: [was] } = await pool.query('SELECT reference FROM bench_tasks WHERE id = $1', [buildTask]);
    await pool.query('UPDATE bench_tasks SET reference = $2::jsonb WHERE id = $1',
      [buildTask, JSON.stringify({ ...(was.reference || {}), hidden_checks: [{ name: 'Pins list', path: '/', expectSelector: '.op-ref' }] })]);
    st.after(() => pool.query('UPDATE bench_tasks SET reference = $2::jsonb WHERE id = $1',
      [buildTask, was.reference == null ? null : JSON.stringify(was.reference)]));
    const item = (await call('GET', `/api/bot-bench/items/${built.item_token}`, { connector: true })).body.item;
    assert.equal(item.instructions.includes(grading.HIDDEN_CHECKS_INSTRUCTIONS), true);
    assert.match(item.instructions, /does not fail a candidate on its own: record would_pass_hidden_checks false/);
    const criterion = item.rubric.criteria.find((c) => c.id === 'would_pass_hidden_checks');
    assert.match(criterion.text, /pins a name only the reference uses makes this false without failing the build/);
  });

  await t.test('a large diff comes in parts, each as blind as the item, and what the stored diff left out is named', async (st) => {
    const file = (name) => `diff --git a/${name} b/${name}\n@@ -0,0 +1,900 @@\n${'+// written by glm-5.3-flash for the pins\n'.repeat(600)}`;
    const big = file('public/a.js') + file('public/b.js') + file('public/c.js');
    const { rows: [was] } = await pool.query('SELECT diff, changed_files FROM bench_trials WHERE id = $1', [built.id]);
    await pool.query('UPDATE bench_trials SET diff = $2, changed_files = $3::jsonb WHERE id = $1', [built.id, big, JSON.stringify({
      files: ['public/a.js', 'public/b.js', 'public/c.js', 'public/d.js'].map((filename) => ({ filename, status: 'added' })),
    })]);
    st.after(() => pool.query('UPDATE bench_trials SET diff = $2, changed_files = $3::jsonb WHERE id = $1', [built.id, was.diff, JSON.stringify(was.changed_files)]));

    const item = (await call('GET', `/api/bot-bench/items/${built.item_token}`, { connector: true })).body.item;
    assert.equal(item.candidate.diffParts, 3, 'one file a part');
    assert.deepEqual(item.candidate.diffLeftOut, ['public/d.js']);
    assert.match(item.candidate.diff, /^diff --git a\/public\/a\.js b\/public\/a\.js\n/);
    assert.doesNotMatch(item.candidate.diff, /public\/b\.js|\[truncated\]/);
    assert.match(item.instructions, /read every other part \(get_bench_item with this itemId and diffPart 2, 3 and on\)/);
    assert.match(item.instructions, /CANDIDATE\.diffLeftOut names changed files the stored diff does not hold/);

    const part = await call('GET', `/api/bot-bench/items/${built.item_token}?diffPart=2`, { connector: true });
    assert.equal(part.status, 200);
    assert.deepEqual(Object.keys(part.body.item).sort(), ['candidate', 'diffPart', 'diffParts', 'itemId', 'kind', 'stage']);
    assert.deepEqual([part.body.item.diffPart, part.body.item.diffParts, part.body.item.stage], [2, 3, 'build']);
    assert.match(part.body.item.candidate.diff, /^diff --git a\/public\/b\.js b\/public\/b\.js\n/);
    assert.doesNotMatch(JSON.stringify(part.body.item).toLowerCase(), /glm/, 'scrubbed as the item is');
    assert.match(part.body.item.candidate.diff, /written by \[model\] for the pins/);

    for (const [query, pattern] of [['diffPart=4', /has 3 parts/], ['diffPart=0', /from 1/], ['diffPart=two', /from 1/]]) {
      // eslint-disable-next-line no-await-in-loop
      const r = await call('GET', `/api/bot-bench/items/${built.item_token}?${query}`, { connector: true });
      assert.equal(r.status, 400, query);
      assert.match(r.body.error, pattern);
    }
    const label = await call('GET', `/api/bot-bench/items/${(await pool.query('SELECT label_token FROM bench_tasks WHERE id = $1', [unlabelled])).rows[0].label_token}?diffPart=2`, { connector: true });
    assert.equal(label.status, 400);
    assert.equal((await call('GET', '/api/bot-bench/items/zzzzzzzzzzzzzzzz?diffPart=2', { connector: true })).status, 404);
    assert.equal((await call('GET', `/api/bot-bench/items/${built.item_token}?diffPart=2`, { who: 'viewer' })).status, 403);
  });

  await t.test('a grade needs its critique; a person overrides the judge, and agreement is measured', async () => {
    const short = await call('POST', `/api/bot-bench/items/${right.item_token}/grade`, { connector: true, body: { verdict: 'pass', critique: 'ok' } });
    assert.equal(short.status, 400);
    assert.match(short.body.error, /critique first/);
    const g1 = await call('POST', `/api/bot-bench/items/${right.item_token}/grade`, {
      connector: true, body: { verdict: 'pass', critique: 'A real blocker, one question, sensible default.', criteria: { real_blocker: true, bogus: true } },
    });
    assert.equal(g1.status, 200);
    assert.equal(g1.body.grader, 'opus');
    const { rows: [stored] } = await pool.query('SELECT grader_label, criteria FROM bench_grades WHERE trial_id = $1', [right.id]);
    assert.equal(stored.grader_label, 'opus via connector (evan)');
    assert.deepEqual(stored.criteria, { real_blocker: true }, 'only the rubric\'s criteria');
    await call('POST', `/api/bot-bench/items/${built.item_token}/grade`, { connector: true, body: { verdict: 'pass', critique: 'Does what was asked and nothing else.' } });
    const q = await call('GET', '/api/bot-bench/queue', { connector: true });
    assert.deepEqual(q.body.items.map((i) => i.itemId), [scopeBreak.item_token], 'judged items leave the queue');

    const override = await call('POST', `/api/admin/homeroom-bot/bench/trials/${built.id}/grade`, { body: { verdict: 'fail', critique: 'It breaks the mobile layout.' } });
    assert.equal(override.status, 200);
    assert.equal(override.body.grade.grader, 'human');
    const { rows: grades } = await pool.query('SELECT grader, verdict, created_at, id FROM bench_grades WHERE trial_id = $1', [built.id]);
    const { rows: [b] } = await pool.query('SELECT status, deterministic FROM bench_trials WHERE id = $1', [built.id]);
    assert.equal(graders.finalVerdict({ ...b, grades }), 'fail', 'the person\'s grade decides');
    const review = await call('GET', `/api/admin/homeroom-bot/bench/runs/${run.id}/review`);
    assert.equal(review.status, 200);
    assert.equal(review.body.items.length, 2);
    assert.deepEqual(review.body.agreement, { n: 1, agreement: 0, tpr: null, tnr: 0, positives: 0, negatives: 1 });
    const viewer = await call('POST', `/api/admin/homeroom-bot/bench/trials/${built.id}/grade`, { who: 'viewer', body: { verdict: 'pass' } });
    assert.equal(viewer.status, 403, 'a view-only admin cannot override');
  });

  await t.test('labelling a task grades its trials again; a frozen suite\'s task cannot be labelled', async () => {
    const queue = await call('GET', '/api/bot-bench/queue?kind=label', { connector: true });
    const { rows: [unl] } = await pool.query('SELECT label_token FROM bench_tasks WHERE id = $1', [unlabelled]);
    assert.ok(queue.body.items.some((i) => i.itemId === unl.label_token));
    const item = await call('GET', `/api/bot-bench/items/${unl.label_token}`, { connector: true });
    assert.equal(item.body.item.kind, 'label');
    const noVerdict = await call('POST', `/api/bot-bench/tasks/${unl.label_token}/label`, { connector: true, body: { notes: 'x' } });
    assert.equal(noVerdict.status, 400, 'a triage label needs its verdict');
    const labelled = await call('POST', `/api/bot-bench/tasks/${unl.label_token}/label`, {
      connector: true, body: { verdict: 'person', notes: 'A pricing decision.', tags: { difficulty: 'easy' } },
    });
    assert.equal(labelled.status, 200);
    const { rows: [tk] } = await pool.query('SELECT reference, reference_source, tags FROM bench_tasks WHERE id = $1', [unlabelled]);
    assert.equal(tk.reference_source, 'opus');
    assert.equal(tk.tags.difficulty, 'easy');
    const { rows: [w] } = await pool.query('SELECT deterministic FROM bench_trials WHERE id = $1', [waiting.id]);
    assert.equal(w.deterministic.pass, true, 'the waiting trial is graded against the new reference');

    await suites.freezeSuite(pool, suite.id);
    const frozen = await call('POST', `/api/bot-bench/tasks/${unl.label_token}/label`, { connector: true, body: { verdict: 'empty' } });
    assert.equal(frozen.status, 409);
  });
});
