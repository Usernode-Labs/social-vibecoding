-- A core benchmark run that builds from RECORDED plans (services/bench/lane.js
-- validateLaunch `recordedPlans`): each of its build trials whose arm plans as
-- the recorded build did builds from the plan that build really built from
-- (bot-configs.js recordedPlanFor), instead of having a new one written. So
-- two runs launched weeks apart build the same tasks from the same plans, and
-- neither pays for a plan that already exists. Off unless a launch asks.
ALTER TABLE bench_runs ADD COLUMN IF NOT EXISTS recorded_plans BOOLEAN NOT NULL DEFAULT FALSE;
