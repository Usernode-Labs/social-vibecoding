-- Keep earlier plans and retries on their original writer. Independent of
-- guidance_version, which older workers use to recognize the React starter.
ALTER TABLE homeroom_bot_first_versions ADD COLUMN IF NOT EXISTS spec_format_version smallint;
