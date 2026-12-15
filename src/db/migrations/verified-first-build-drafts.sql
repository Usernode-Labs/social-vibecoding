-- Existing reservations and worker checkpoints convey no verification.
ALTER TABLE first_build_drafts ADD COLUMN verified_at timestamptz
  CHECK (verified_at IS NULL OR (ready_at IS NOT NULL AND release_seq IS NOT NULL));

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
   AND r.plan->'access' @> '{"version":2,"preset":"members"}'::jsonb
   AND u.has_platform_access AND NOT u.is_synthetic AND u.anonymised_at IS NULL
   AND a.moderation_suspended_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM user_app_blocks WHERE user_id = u.id AND app_id = a.id)
   AND EXISTS (SELECT 1 FROM community_members WHERE community_id = a.community_id AND user_id = u.id)
   AND (a.view_visibility = 'public' OR EXISTS (
     SELECT 1 FROM app_collaborators WHERE app_id = a.id AND user_id = u.id AND status = 'member'));

-- Lifecycle inventory includes pending work. Only this narrower projection
-- is a candidate for the future gate, which must also authenticate the user.
CREATE VIEW verified_first_build_drafts AS
SELECT d.app_id, d.creator_id, d.run_id, d.session_id, d.sha, d.release_seq,
       d.draft_db, owned.verified_at
  FROM current_first_build_drafts d
  JOIN first_build_drafts owned ON owned.session_id = d.session_id
  JOIN chat_sessions cs ON cs.id = d.session_id
  JOIN homeroom_bot_runs r ON r.id = d.run_id
 WHERE d.ready_at IS NOT NULL AND owned.verified_at IS NOT NULL
   AND (cs.status <> 'archived' OR (cs.close_reason = 'bot-failed'
     AND r.build_retry->>'session_id' = cs.id::text AND r.build_session_id IS DISTINCT FROM cs.id));

CREATE INDEX first_build_drafts_creator ON first_build_drafts(creator_id)
  WHERE retired_at IS NULL AND cleaned_at IS NULL;

-- Revoke in the access-changing transaction. Restoring membership, unblocking
-- or reopening before the cleanup pass must never re-enable that reservation.
CREATE FUNCTION retire_ineligible_first_build_drafts() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  project integer;
  person integer;
  session_key integer;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    person := OLD.id;
  ELSIF TG_TABLE_NAME = 'apps' THEN
    project := OLD.id;
  ELSIF TG_TABLE_NAME = 'community_members' THEN
    person := OLD.user_id;
  ELSIF TG_TABLE_NAME = 'user_app_blocks' THEN
    project := NEW.app_id;
    person := NEW.user_id;
  ELSIF TG_TABLE_NAME = 'app_collaborators' THEN
    project := OLD.app_id;
    person := OLD.user_id;
  ELSE
    project := OLD.app_id;
  END IF;
  FOR session_key IN
    SELECT d.session_id FROM first_build_drafts d
     WHERE d.retired_at IS NULL AND d.cleaned_at IS NULL
       AND (project IS NULL OR d.app_id = project)
       AND (person IS NULL OR d.creator_id = person)
     ORDER BY d.session_id
  LOOP
    UPDATE first_build_drafts d SET retired_at = now()
     WHERE d.session_id = session_key AND d.retired_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM current_first_build_drafts c WHERE c.session_id = d.session_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER draft_account AFTER UPDATE OF has_platform_access, anonymised_at, is_synthetic ON users
  FOR EACH ROW WHEN (NOT NEW.has_platform_access OR NEW.anonymised_at IS NOT NULL OR NEW.is_synthetic)
  EXECUTE FUNCTION retire_ineligible_first_build_drafts();
CREATE TRIGGER draft_project AFTER UPDATE OF created_by, community_id, moderation_suspended_at, view_visibility,
  framework, tables_starter, self_hosted ON apps FOR EACH ROW EXECUTE FUNCTION retire_ineligible_first_build_drafts();
CREATE TRIGGER draft_block AFTER INSERT OR UPDATE ON user_app_blocks
  FOR EACH ROW EXECUTE FUNCTION retire_ineligible_first_build_drafts();
CREATE TRIGGER draft_membership AFTER DELETE OR UPDATE OF user_id, community_id ON community_members
  FOR EACH ROW EXECUTE FUNCTION retire_ineligible_first_build_drafts();
CREATE TRIGGER draft_collaboration AFTER DELETE OR UPDATE OF user_id, app_id, status ON app_collaborators
  FOR EACH ROW EXECUTE FUNCTION retire_ineligible_first_build_drafts();
CREATE TRIGGER draft_assignment AFTER DELETE OR UPDATE OF bot_builds, status, creation_contract_version, user_id, issue_number
  ON homeroom_bot_first_versions FOR EACH ROW EXECUTE FUNCTION retire_ineligible_first_build_drafts();
CREATE TRIGGER draft_failed AFTER UPDATE OF build_ok ON homeroom_bot_runs
  FOR EACH ROW WHEN (NEW.build_ok IS FALSE) EXECUTE FUNCTION retire_ineligible_first_build_drafts();
-- The proposal writes the status and close reason separately in one transaction.
CREATE CONSTRAINT TRIGGER draft_archive AFTER UPDATE OF status, close_reason ON chat_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'archived')
  EXECUTE FUNCTION retire_ineligible_first_build_drafts();
