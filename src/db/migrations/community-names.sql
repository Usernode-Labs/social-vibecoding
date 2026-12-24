-- A community may have a name of its own (docs/plans/community-apps.md).
--
-- NULL, on every community made before this and every new one, is a
-- community called by its first app's name, as they all were. Written by a
-- yes to a `community_name` question (workflow/rules/community-name.ts).
ALTER TABLE communities ADD COLUMN IF NOT EXISTS name TEXT;

-- What the community an app is in is called: the name it set for itself,
-- else its first app's. Wherever a query names the community, it asks this.
CREATE OR REPLACE FUNCTION community_name(app INTEGER) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(c.name, home.name)
    FROM apps a
    JOIN apps home ON home.id = COALESCE(a.home_app_id, a.id)
    LEFT JOIN communities c ON c.id = home.community_id
   WHERE a.id = app
$$;

-- The fourth question a community votes on for itself, owned by the
-- governance-proposal machine once filed, as the others are.
DROP TRIGGER IF EXISTS issues_wf_governance_owned ON issues;
CREATE TRIGGER issues_wf_governance_owned
  BEFORE UPDATE ON issues
  FOR EACH ROW
  WHEN (OLD.kind IN ('secret_change', 'rename', 'close_issue', 'reopen_issue', 'maintenance_campaign', 'featured_illustration', 'thread_move', 'community_app', 'app_link', 'app_connection', 'community_name'))
  EXECUTE FUNCTION wf_guard_owned_columns('@enrolled=governance-proposal/issue:', 'status',
    'payload.appliedAt', 'payload.appliedBy', 'payload.withdrawnAt', 'payload.supersededAt');
