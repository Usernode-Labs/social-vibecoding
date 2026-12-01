-- 1 Dec 2026: ONE row picture per change. A change's row in the Workshop's
-- list and in the Homeroom bot tab (and so the shut cards' decks) leads with
-- a picture from its verified before & after shots. The two lists chose it
-- differently, and both drew a whole screen shrunk to 64 x 40 for a small
-- change. services/shots-row-picture.js now makes it once, on the server:
-- the after screen cut around the first declared change's own element (its
-- focus frame), padded, in the row's 1.6:1 shape, from the high-density
-- still, 192 x 120 px. It is one more size of that after screen's artifact,
-- served at ?size=row by the same route and rule as ?size=thumb.
--
--   row_*         the copy (WebP), like thumb_* and screen_*
--   row_rect      the part of the screen it shows, in CSS px {x, y, w, h}
--   row_made_at   when the pass looked at this still, whether or not it
--                 made a copy: the background pass (shots-row-pictures
--                 clock) never looks at the same still twice
--
-- Only published stills get one (shot_artifacts): the copy is chosen from
-- the run's own comparison, which exists once the run is verified. Every
-- column is nullable, so a still without one reads as it did.
ALTER TABLE shot_artifacts
  ADD COLUMN IF NOT EXISTS row_object_key TEXT REFERENCES media_objects(object_key),
  ADD COLUMN IF NOT EXISTS row_width INTEGER,
  ADD COLUMN IF NOT EXISTS row_height INTEGER,
  ADD COLUMN IF NOT EXISTS row_bytes INTEGER,
  ADD COLUMN IF NOT EXISTS row_sha256 VARCHAR(64),
  ADD COLUMN IF NOT EXISTS row_content_type VARCHAR(32),
  ADD COLUMN IF NOT EXISTS row_rect JSONB,
  ADD COLUMN IF NOT EXISTS row_made_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'shot_artifacts'::regclass AND conname = 'shot_artifacts_row_type_check'
  ) THEN
    ALTER TABLE shot_artifacts
      ADD CONSTRAINT shot_artifacts_row_type_check
      CHECK (row_content_type IS NULL OR row_content_type IN ('image/webp', 'image/jpeg'));
  END IF;
END $$;

-- What the pass looks for: a verified change's after screens it has not
-- looked at yet.
CREATE INDEX IF NOT EXISTS idx_shot_artifacts_row_pending
  ON shot_artifacts(run_id)
  WHERE row_made_at IS NULL AND side = 'head' AND variant = 'context' AND media = 'png';
