-- 19 Dec 2026: an app can present itself as a template, something a group
-- starts its own from (docs/plans/versions.md, "Templates").
--
-- template_block: the app's dapp.json `template` block as the platform read
-- it (services/app-template.js normalize), written by the deploy reconcile
-- (app-manifest.reconcileAppTemplate). NULL on every app that is not a
-- template, which is every existing row. Named _block because apps.template
-- already holds the starter a project was scaffolded from.
--
-- template_setup: on a version made from a template, what its maker chose on
-- the make screen ({ picks, getIn, approval, organizers }), kept on the row
-- so the worker that copies the repository (app-creator.copyFork), and a
-- Retry of it, write the same files. NULL on everything else.
--
-- Two nullable columns with no default are metadata-only in PostgreSQL.

ALTER TABLE apps ADD COLUMN IF NOT EXISTS template_block JSONB;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS template_setup JSONB;
