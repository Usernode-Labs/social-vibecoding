-- An unmarked activity saved at exactly midnight UTC only names its calendar
-- day: the writing path never recorded an hour, and the activity list printed
-- it as "12:00 AM" (or the evening before, west of UTC). Mark it day-only.
--
-- Forward-only and metadata-only: `activity_at` never moves, so week caps,
-- window checks and every total stay as they were. A row that already says
-- when it happened (explicit 'instant', an admin edit at midnight included)
-- is left exactly as it is, and non-object metadata is skipped so the
-- concatenation cannot append to an array. The boot's markBareDateActivities
-- keeps covering the writers it knows between releases; this covers the rest,
-- including rows copied by scripts/topochain-load.js.
UPDATE user_activities
   SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"timestamp_precision":"day"}'::jsonb
 WHERE activity_at = (date_trunc('day', activity_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
   AND (metadata IS NULL OR jsonb_typeof(metadata) = 'object')
   AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'timestamp_precision');
