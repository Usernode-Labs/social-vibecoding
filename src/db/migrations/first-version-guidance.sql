-- Null keeps the original prompt set on projects already in progress.
ALTER TABLE homeroom_bot_first_versions ADD COLUMN IF NOT EXISTS guidance_version smallint;
