-- #6049: a request and a change (a proposal) can be reported too.
--
-- moderation_cases.target_type was limited to apps, users and the two kinds
-- of message by the baseline's inline CHECK. The table is small (one row per
-- reported thing), so the constraint is replaced and validated in place.
ALTER TABLE moderation_cases DROP CONSTRAINT IF EXISTS moderation_cases_target_type_check;
ALTER TABLE moderation_cases ADD CONSTRAINT moderation_cases_target_type_check
  CHECK (target_type IN ('app','user','app_message','conversation_message','request','change'));
