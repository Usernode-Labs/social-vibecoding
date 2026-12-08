-- Request 7506 (review): each live draft edit remembers the commit it was
-- made on (`parent_sha`). Undo puts an edit's files back as they were just
-- before that edit, never before an earlier edit whose files a catch-up has
-- since merged main's version into. A row written before this reads null,
-- and undo falls back to the previous edit's commit (the old behaviour).
ALTER TABLE live_draft_edits ADD COLUMN IF NOT EXISTS parent_sha VARCHAR(40);
