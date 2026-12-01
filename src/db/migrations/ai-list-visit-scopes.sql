-- 1 Dec 2026: a person's visits are kept per PLACE, not once per person
-- (services/ai-visits.js). The Homeroom bot tab's list keeps its one visit
-- ('tab', every row there today), and each project's Workshop list gets a
-- visit of its own ('workshop:<app id>'), so the Workshop marks what is new
-- there since you last looked at THAT project's list, by the tab's rules and
-- with the tab's code.
--
--   scope   'tab', or 'workshop:<app id>'. Part of the key: one row a person
--           a place.
--   app_id  the project a Workshop scope names, so its visits go with it;
--           NULL for the tab.
--
-- Rows already here are the tab's (the default), so nothing is backfilled
-- and the tab's visits carry on as they were.
ALTER TABLE ai_list_visits ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'tab';
ALTER TABLE ai_list_visits ADD COLUMN IF NOT EXISTS app_id INTEGER REFERENCES apps(id) ON DELETE CASCADE;
ALTER TABLE ai_list_visits DROP CONSTRAINT IF EXISTS ai_list_visits_pkey;
ALTER TABLE ai_list_visits ADD CONSTRAINT ai_list_visits_pkey PRIMARY KEY (user_id, scope);
