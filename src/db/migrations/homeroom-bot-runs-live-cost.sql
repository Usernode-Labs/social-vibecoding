-- #7484: a live build's spend so far, while its build runs.
--
-- build_cost_usd is written only when a build ends (or when a plan is
-- recorded), so Settings' "Homeroom bot building time" card showed the old
-- figure until the page was opened again after the build. The running total
-- otherwise lived only in memory (services/homeroom-bot-live.js
-- buildAndPropose). This column is what an open page reads and what the
-- push to the payer carries.
ALTER TABLE homeroom_bot_runs ADD COLUMN IF NOT EXISTS live_cost_usd NUMERIC(18,8);
