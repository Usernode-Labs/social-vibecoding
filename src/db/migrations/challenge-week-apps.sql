-- #7329: the two or three community apps a week features for the "Try this
-- week's apps" challenge.
--
-- One platform-wide list per Monday 00:00 UTC, the same week boundary every
-- other weekly challenge counts by (services/topochain/challenge-rules.js
-- weekStartMs). An admin picks the apps on the programme console's Challenge
-- scoring screen, for this week or next week ahead of time; the scorer reads
-- the row an app_activity day falls in, so a try is always weighed against
-- the list that was up during that week.
--
-- No foreign key to a challenge on purpose: a rule can bind a challenge
-- template and so several challenges, and the week's picks are one list for
-- the whole platform whoever asks.
--
-- `week_start` must be a Monday, and a position is 1 to 3, so a week can hold
-- at most three apps and never the same app twice.

CREATE TABLE IF NOT EXISTS challenge_week_apps (
  week_start DATE NOT NULL CHECK (EXTRACT(ISODOW FROM week_start) = 1),
  position   SMALLINT NOT NULL CHECK (position BETWEEN 1 AND 3),
  app_id     INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  set_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  set_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (week_start, position),
  UNIQUE (week_start, app_id)
);
