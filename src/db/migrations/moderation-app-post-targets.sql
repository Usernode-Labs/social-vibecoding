-- #7788: a post somebody made inside an app can be reported. Homeroom does
-- not hold the post: the app names it by its own id, so this table gives
-- each reported one a number for moderation_cases.target_id. The words
-- reported are the report's evidence, cleared by its retention purge.
CREATE TABLE IF NOT EXISTS moderation_app_posts (
  id          BIGSERIAL PRIMARY KEY,
  app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  post_ref    VARCHAR(200) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (app_id, post_ref)
);
COMMENT ON TABLE moderation_app_posts IS 'staging:private';

-- The table is small (one row per reported thing), so the constraint is
-- replaced and validated in place, as for requests and changes.
ALTER TABLE moderation_cases DROP CONSTRAINT IF EXISTS moderation_cases_target_type_check;
ALTER TABLE moderation_cases ADD CONSTRAINT moderation_cases_target_type_check
  CHECK (target_type IN ('app','user','app_message','conversation_message','request','change','app_post'));
