-- 4 Dec 2026: a preview can be asked to sleep, not only left to.
--
-- A person's live app drafts each run a preview, and a third one used to be
-- refused ("You can have 2 app previews open at once"), with nothing Homeroom
-- bot could do about it. A preview asleep keeps everything (its image, its
-- database clone, the draft's branch and edits) and wakes at whatever opens
-- it, so opening one more now pauses the one used longest ago instead
-- (services/live-drafts.js makeRoom).
--
-- The web process cannot scale a Deployment, so it records the ask here and
-- the preview-sleep pass (services/staging-reap.js sweepSleep) puts an asked
-- preview to sleep on its next round, without waiting for the idle window.
-- Cleared when it sleeps, when it wakes, and when its person opens it again.

ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS staging_sleep_asked_at TIMESTAMPTZ;

-- The asked previews, for the sleep pass.
CREATE INDEX IF NOT EXISTS chat_sessions_staging_sleep_asked_idx
  ON chat_sessions (staging_sleep_asked_at) WHERE staging_sleep_asked_at IS NOT NULL;
