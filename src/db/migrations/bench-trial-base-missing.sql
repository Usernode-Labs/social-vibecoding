-- A benchmark trial that could not start because the commit its task is
-- pinned to is not in its app's repository: 'base_missing'
-- (services/bench/runner.js baseMissingOf).
--
-- Runs 346 and 347 on Core (Dec 2026) recorded half of Core as platform
-- faults: every task on an app whose repository was rebuilt on Homeroom's
-- git host when GitHub suspended the account that held it (git_host_moves,
-- 'recovered') failed in seconds with "Commit <sha> not found", because the
-- task's commit is from before the move and that history did not come
-- across. That is not a fault of the platform that a retry fixes, and not
-- the model's: it is a task that cannot start. Like a platform fault it is
-- kept out of accuracy, pass^k, the paired differences and cost per
-- attempt (graders.finalVerdict, report.summarize); unlike one, the
-- results count it apart and say the comparison rests on the tasks that
-- started. Widening a CHECK never rejects a row already stored.
ALTER TABLE bench_trials DROP CONSTRAINT IF EXISTS bench_trials_status_check;
ALTER TABLE bench_trials ADD CONSTRAINT bench_trials_status_check
  CHECK (status IN ('pending', 'running', 'ok', 'model_fail', 'infra_fail', 'timeout',
                    'not_applicable', 'skipped_cap', 'cancelled', 'awaiting', 'base_missing'));

-- Each task's latest finished trials, for what a launch reports of the
-- tasks that will not start (services/bench/lane.js cannotStartOf): one
-- read per launch or estimate, over the tasks it selects.
CREATE INDEX IF NOT EXISTS idx_bench_trials_task_finished
  ON bench_trials (task_id, finished_at DESC) WHERE finished_at IS NOT NULL;

-- The trials recorded as platform faults for this before the outcome
-- existed, said again as the runner says it now: the error is exactly the
-- git host's answer for the task's own commit (the snapshot's base, or a
-- capture's commit), never a first version's, whose commit a run makes.
-- The sentences are runner.js baseMissingReason's.
UPDATE bench_trials tr
   SET status = 'base_missing',
       error = CASE
         WHEN m.app_id IS NOT NULL THEN format(
           'Could not start: the commit this task is pinned to (%s) is not in %s''s repository on Homeroom''s git host. %s moved off GitHub, and this commit did not come across.',
           lower(left(substring(tr.error FROM 'Commit ([0-9a-fA-F]{40}) not found'), 12)),
           COALESCE(a.slug, 'the app'), COALESCE(a.slug, 'the app'))
         ELSE format(
           'Could not start: the commit this task is pinned to (%s) is not in %s''s repository.',
           lower(left(substring(tr.error FROM 'Commit ([0-9a-fA-F]{40}) not found'), 12)),
           COALESCE(a.slug, 'the app'))
       END
  FROM bench_tasks tk
  JOIN homeroom_bot_run_snapshots sn ON sn.id = tk.snapshot_id
  LEFT JOIN apps a ON a.id = tk.app_id
  LEFT JOIN git_host_moves m ON m.app_id = tk.app_id AND m.applied_at IS NOT NULL
 WHERE tk.id = tr.task_id
   AND tr.status = 'infra_fail'
   AND tk.stage <> 'first_version'
   AND tr.error ~ '^(branch|could not create its branch): Commit [0-9a-fA-F]{40} not found$'
   AND lower(substring(tr.error FROM 'Commit ([0-9a-fA-F]{40}) not found'))
       = lower(CASE WHEN tk.stage = 'capture' THEN COALESCE(sn.extra->>'sha', sn.base_sha) ELSE sn.base_sha END);
