-- Media storage, step 5: the review loop's screenshots
-- (bot_capture_artifacts), a bench trial's (bench_trial_artifacts) and a
-- request's pictures (issue_screenshots) move to the platform media store
-- (services/media-store.js), as the shots and check visuals did.
--
-- A row moves at once: the workflow backfill uploads its bytes, then sets
-- its key and clears `data` in one transaction. Until then a reader uses
-- the row's key when it has one and its bytes when it does not
-- (media-store.js rowBytes). Exactly one of the two is set.
--
-- Adding a column without a default touches no row. Its foreign key and
-- the CHECK each scan the heap once (18k, 3k and 1k rows on 9 Dec 2026);
-- `data IS NOT NULL` reads the row's null bitmap, never its TOAST.
ALTER TABLE bot_capture_artifacts ADD COLUMN IF NOT EXISTS object_key TEXT REFERENCES media_objects(object_key);
ALTER TABLE bot_capture_artifacts ALTER COLUMN data DROP NOT NULL;
ALTER TABLE bench_trial_artifacts ADD COLUMN IF NOT EXISTS object_key TEXT REFERENCES media_objects(object_key);
ALTER TABLE bench_trial_artifacts ALTER COLUMN data DROP NOT NULL;
ALTER TABLE issue_screenshots ADD COLUMN IF NOT EXISTS object_key TEXT REFERENCES media_objects(object_key);
ALTER TABLE issue_screenshots ALTER COLUMN data DROP NOT NULL;
-- The media store's cleanup deletes a registry row only when no row names
-- it: the foreign key's check looks the key up through these.
CREATE INDEX IF NOT EXISTS bot_capture_artifacts_object_key_idx
  ON bot_capture_artifacts(object_key) WHERE object_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS bench_trial_artifacts_object_key_idx
  ON bench_trial_artifacts(object_key) WHERE object_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS issue_screenshots_object_key_idx
  ON issue_screenshots(object_key) WHERE object_key IS NOT NULL;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bot_capture_artifacts', 'bench_trial_artifacts', 'issue_screenshots'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = t::regclass AND conname = t || '_storage_check') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK ((object_key IS NOT NULL) <> (data IS NOT NULL))',
        t, t || '_storage_check');
    END IF;
  END LOOP;
END $$;
