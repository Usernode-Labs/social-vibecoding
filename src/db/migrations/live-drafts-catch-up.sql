-- Live drafts that keep up with the project (request 7506). A draft started
-- from main remembers what main's head was when it last looked (`main_sha`,
-- read at most once a minute: `main_checked_at`), when its base was last set
-- (`based_at`, null reads as created_at), and the files of the last catch-up
-- that could not be merged (`catch_up_conflicts`, with the main commit they
-- were for in `catch_up_conflicts_sha`).
ALTER TABLE live_drafts ADD COLUMN IF NOT EXISTS main_sha VARCHAR(40);
ALTER TABLE live_drafts ADD COLUMN IF NOT EXISTS main_checked_at TIMESTAMPTZ;
ALTER TABLE live_drafts ADD COLUMN IF NOT EXISTS based_at TIMESTAMPTZ;
ALTER TABLE live_drafts ADD COLUMN IF NOT EXISTS catch_up_conflicts TEXT[];
ALTER TABLE live_drafts ADD COLUMN IF NOT EXISTS catch_up_conflicts_sha VARCHAR(40);
