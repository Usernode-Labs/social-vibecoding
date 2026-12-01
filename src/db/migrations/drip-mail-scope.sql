-- 1 Dec 2026: some emails of the drip go more than once to a person, each
-- time about something else (services/drip-mail.js): "Invite still waiting"
-- once a project, "Honest question" once a quiet spell. drip_mail_sends keys
-- each send by what it was about as well:
--
--   scope  '' for an email that goes once a person (the welcome, the change
--          emails: every row here today); the project's id for one that goes
--          once a project; the day a quiet spell began for one that goes
--          once a spell.
ALTER TABLE drip_mail_sends ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT '';
ALTER TABLE drip_mail_sends DROP CONSTRAINT IF EXISTS drip_mail_sends_pkey;
ALTER TABLE drip_mail_sends ADD CONSTRAINT drip_mail_sends_pkey PRIMARY KEY (user_id, kind, scope);
-- And the project an email was about, for the ones about a project.
ALTER TABLE drip_mail_sends ADD COLUMN IF NOT EXISTS app_id INTEGER REFERENCES apps(id) ON DELETE SET NULL;
