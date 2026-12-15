-- One immutable checkpoint per build session. Ownership must survive deletion
-- of the app, session and run until the separate preview server is cleaned.
-- Names never come from a worker or a slug. The two databases use the twin
-- grammar, with separate namespaces for the verifier and the creator.
CREATE TABLE first_build_drafts (
  session_id integer PRIMARY KEY CHECK (session_id > 0),
  app_id integer NOT NULL CHECK (app_id > 0),
  run_id integer NOT NULL CHECK (run_id > 0),
  creator_id integer REFERENCES users(id) ON DELETE SET NULL,
  sha text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}$'),
  draft_db text GENERATED ALWAYS AS
    ('app__d' || app_id::text || '_staging_s' || session_id::text || '_' || left(sha, 6) || '_w') STORED,
  verify_db text GENERATED ALWAYS AS
    ('app__v' || app_id::text || '_staging_s' || session_id::text || '_' || left(sha, 6) || '_w') STORED,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  release_seq integer CHECK (release_seq > 0),
  ready_at timestamptz,
  retired_at timestamptz,
  verify_dropped_at timestamptz,
  cleaned_at timestamptz,
  last_attempt_at timestamptz,
  CHECK ((ready_at IS NULL) = (release_seq IS NULL)),
  CHECK (cleaned_at IS NULL OR (retired_at IS NOT NULL AND verify_dropped_at IS NOT NULL))
);
CREATE UNIQUE INDEX first_build_drafts_ready ON first_build_drafts(app_id)
  WHERE ready_at IS NOT NULL AND retired_at IS NULL;
CREATE INDEX first_build_drafts_pending ON first_build_drafts(app_id) WHERE cleaned_at IS NULL;

-- Read current entitlement and the persisted checkpoint, independently of
-- telemetry. A newer attempt prevents promotion, but only a successful
-- replacement retires an otherwise eligible ready draft.
CREATE VIEW first_build_draft_sources AS
SELECT a.id AS app_id, u.id AS creator_id, r.id AS run_id, s.id AS session_id,
       candidate.sha, s.merged_at,
       candidate.active AND s.status IN ('active','promoted','merging') AND s.merged_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM homeroom_bot_runs n WHERE n.app_id = r.app_id
           AND n.issue_number = r.issue_number AND n.mode = 'live' AND n.id > r.id) AS current_build
  FROM homeroom_bot_runs r
  JOIN LATERAL (
    SELECT r.build_session_id AS session_id, r.plan #>> '{checkpoint,sha}' AS sha, true AS active
     WHERE r.plan #>> '{checkpoint,sessionId}' = r.build_session_id::text
       AND r.plan #>> '{checkpoint,runId}' = r.id::text
       AND r.plan #>> '{checkpoint,sha}' ~ '^[0-9a-f]{40}$'
    UNION ALL
    -- An automatic retry moves the run's session and replaces its checkpoint.
    -- Only an already verified prior revision may survive that transfer.
    SELECT old.session_id, old.sha, false FROM first_build_drafts old
     WHERE old.run_id = r.id AND old.app_id = r.app_id AND old.ready_at IS NOT NULL
       AND old.retired_at IS NULL AND old.session_id IS DISTINCT FROM r.build_session_id
       AND r.build_retry->>'session_id' = old.session_id::text
  ) candidate ON true
  JOIN chat_sessions s ON s.id = candidate.session_id AND s.app_id = r.app_id
  JOIN apps a ON a.id = r.app_id
  JOIN users u ON u.id = a.created_by
  JOIN homeroom_bot_first_versions f ON f.app_id = a.id AND f.user_id = u.id AND f.issue_number = r.issue_number
 WHERE a.framework = 2 AND a.tables_starter = 'react-vite' AND NOT a.self_hosted
   AND f.bot_builds AND f.status = 'filed' AND f.creation_contract_version = 2
   AND r.mode = 'live' AND r.build_ok IS NOT FALSE AND r.go_ahead_at IS NOT NULL
   AND s.created_from_issue_number = r.issue_number
   AND (s.status IN ('active','promoted','merging') OR (s.status = 'merged' AND s.merged_at IS NOT NULL))
   AND r.plan->>'accessDecision' = r.plan #>> '{questions,0,accessId}'
   AND r.plan->'access' @> '{"version":2,"preset":"members"}'::jsonb
   AND u.has_platform_access AND NOT u.is_synthetic AND u.anonymised_at IS NULL
   AND a.moderation_suspended_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM user_app_blocks WHERE user_id = u.id AND app_id = a.id)
   AND EXISTS (SELECT 1 FROM community_members WHERE community_id = a.community_id AND user_id = u.id)
   AND (a.view_visibility = 'public' OR EXISTS (
     SELECT 1 FROM app_collaborators WHERE app_id = a.id AND user_id = u.id AND status = 'member'));

-- Evaluate the deadline on every lookup, even when physical cleanup is late.
CREATE VIEW current_first_build_drafts AS
SELECT d.*, s.current_build, s.merged_at
  FROM first_build_drafts d JOIN first_build_draft_sources s
    USING (app_id, creator_id, session_id, run_id, sha)
 WHERE d.retired_at IS NULL AND d.cleaned_at IS NULL
   AND (s.merged_at IS NULL OR s.merged_at + interval '15 minutes' > now())
   AND ((d.ready_at IS NULL AND s.current_build AND d.reserved_at + interval '1 hour' > now())
     OR (d.ready_at + interval '1 hour' > now() AND EXISTS (
       SELECT 1 FROM releases l WHERE l.app_id = d.app_id AND l.seq = d.release_seq AND l.commit_sha = d.sha)));

COMMENT ON TABLE first_build_drafts IS 'staging:private';
