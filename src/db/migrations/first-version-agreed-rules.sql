-- A first version whose creator agreed to other rules than shared data
-- (framework2/agreed-rules.js) has working drafts too. Only the access line
-- of the view differs from verified-first-build-drafts.sql.
CREATE OR REPLACE VIEW first_build_draft_sources AS
SELECT a.id AS app_id, u.id AS creator_id, r.id AS run_id, s.id AS session_id,
       candidate.sha, COALESCE(s.merged_at, replacement.merged_at) AS merged_at,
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
     WHERE old.run_id = r.id AND old.app_id = r.app_id AND old.verified_at IS NOT NULL
       AND old.retired_at IS NULL AND old.session_id IS DISTINCT FROM r.build_session_id
       AND r.build_retry->>'session_id' = old.session_id::text
  ) candidate ON true
  JOIN chat_sessions s ON s.id = candidate.session_id AND s.app_id = r.app_id
  LEFT JOIN chat_sessions replacement ON NOT candidate.active AND replacement.id = r.build_session_id
    AND replacement.app_id = r.app_id
  JOIN apps a ON a.id = r.app_id
  JOIN users u ON u.id = a.created_by
  JOIN homeroom_bot_first_versions f ON f.app_id = a.id AND f.user_id = u.id AND f.issue_number = r.issue_number
 WHERE a.framework = 2 AND a.tables_starter = 'react-vite' AND NOT a.self_hosted
   AND f.bot_builds AND f.status = 'filed' AND f.creation_contract_version = 2
   AND r.mode = 'live' AND r.build_ok IS NOT FALSE AND r.go_ahead_at IS NOT NULL
   AND s.created_from_issue_number = r.issue_number
   AND (s.status IN ('active','promoted','merging') OR (s.status = 'merged' AND s.merged_at IS NOT NULL)
     -- Retain a verified database between the bot closing its failed turn
     -- and claiming its retry. The verified read below requires the claim.
     OR (s.status = 'archived' AND s.close_reason = 'bot-failed'
       AND EXISTS (SELECT 1 FROM first_build_drafts held WHERE held.session_id = s.id
         AND held.run_id = r.id AND held.verified_at IS NOT NULL AND held.retired_at IS NULL)))
   AND (candidate.active OR r.build_session_id IS NULL OR replacement.status IN ('active','promoted','merging')
        OR (replacement.status = 'merged' AND replacement.merged_at IS NOT NULL))
   AND r.plan->>'accessDecision' = r.plan #>> '{questions,0,accessId}'
   -- Shared data, or the rules the creator ticked on the card, unchanged.
   AND (r.plan->'access' @> '{"version":2,"preset":"members"}'::jsonb
     OR (r.plan->'access' @> '{"version":2,"preset":"rules"}'::jsonb
       AND r.plan #>> '{questions,0,preset}' = 'rules'
       AND r.plan #> '{access,data}' = r.plan #> '{questions,0,data}'))
   AND u.has_platform_access AND NOT u.is_synthetic AND u.anonymised_at IS NULL
   AND a.moderation_suspended_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM user_app_blocks WHERE user_id = u.id AND app_id = a.id)
   AND EXISTS (SELECT 1 FROM community_members WHERE community_id = a.community_id AND user_id = u.id)
   AND (a.view_visibility = 'public' OR EXISTS (
     SELECT 1 FROM app_collaborators WHERE app_id = a.id AND user_id = u.id AND status = 'member'));
