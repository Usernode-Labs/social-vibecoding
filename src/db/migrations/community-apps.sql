-- A community may own more than one app (docs/plans/community-apps.md).
--
-- The first app is the community's face and is unchanged: home_app_id stays
-- NULL on it, as on every app made before this. An app added later points at
-- it, shares its community_id and its creator (the community's; who asked
-- for the app is on the vote that added it), and has the same people and
-- audience. The triggers below hold that, so that none of the many paths
-- that write people or audience (invites, links, the dapp.json reconciles,
-- demo mode, the staging seeds) can forget it.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS home_app_id INTEGER REFERENCES apps(id);
-- The vote that added it. UNIQUE: one yes makes one app, however many times
-- the work that makes it runs.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS added_by_issue_id INTEGER
  REFERENCES issues(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_apps_added_by_issue
  ON apps (added_by_issue_id) WHERE added_by_issue_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apps_home_app
  ON apps (home_app_id) WHERE home_app_id IS NOT NULL;

-- An added app has its first app's community and audience, whatever the write
-- says. Set when the app is made and never after: a project that has a
-- community of its own does not move into another.
CREATE OR REPLACE FUNCTION apps_follow_home() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  home RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.home_app_id IS DISTINCT FROM OLD.home_app_id THEN
    RAISE EXCEPTION 'an app joins a community when it is made, not later'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.home_app_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT a.id, a.community_id, a.home_app_id, a.self_hosted, a.created_by,
         a.collab_visibility, a.view_visibility
    INTO home FROM apps a WHERE a.id = NEW.home_app_id;
  IF home.id IS NULL OR home.home_app_id IS NOT NULL OR home.self_hosted
     OR home.community_id IS NULL OR NEW.self_hosted OR home.id = NEW.id THEN
    RAISE EXCEPTION 'app % cannot be the first app of a community', NEW.home_app_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := home.created_by;
  END IF;
  NEW.community_id := home.community_id;
  NEW.collab_visibility := home.collab_visibility;
  NEW.view_visibility := home.view_visibility;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS apps_follow_home ON apps;
CREATE TRIGGER apps_follow_home
  BEFORE INSERT OR UPDATE OF home_app_id, community_id, collab_visibility, view_visibility, self_hosted ON apps
  FOR EACH ROW EXECUTE FUNCTION apps_follow_home();

-- The first app's audience changed: so did the community's.
CREATE OR REPLACE FUNCTION apps_home_audience() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE apps
     SET collab_visibility = NEW.collab_visibility, view_visibility = NEW.view_visibility
   WHERE home_app_id = NEW.id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS apps_home_audience ON apps;
CREATE TRIGGER apps_home_audience
  AFTER UPDATE OF collab_visibility, view_visibility ON apps
  FOR EACH ROW
  WHEN (NEW.home_app_id IS NULL
        AND (NEW.collab_visibility IS DISTINCT FROM OLD.collab_visibility
             OR NEW.view_visibility IS DISTINCT FROM OLD.view_visibility))
  EXECUTE FUNCTION apps_home_audience();

-- An added app opens for everybody the first one opens for, since the day
-- they joined the community: a new app must not make everybody a recent
-- arrival, whose votes a change would then wait for.
CREATE OR REPLACE FUNCTION apps_added_people() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO app_collaborators (app_id, user_id, status, accepted_at)
  SELECT NEW.id, c.user_id, 'member', c.accepted_at
    FROM app_collaborators c
   WHERE c.app_id = NEW.home_app_id AND c.status = 'member'
  ON CONFLICT (app_id, user_id) DO NOTHING;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS apps_added_people ON apps;
CREATE TRIGGER apps_added_people
  AFTER INSERT ON apps
  FOR EACH ROW WHEN (NEW.home_app_id IS NOT NULL)
  EXECUTE FUNCTION apps_added_people();

CREATE OR REPLACE FUNCTION app_collaborators_follow_home() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.status IS DISTINCT FROM 'member' THEN
    DELETE FROM app_collaborators c
     USING apps a
     WHERE a.home_app_id = OLD.app_id
       AND c.app_id = a.id AND c.user_id = OLD.user_id;
    RETURN NULL;
  END IF;
  INSERT INTO app_collaborators (app_id, user_id, status, accepted_at)
  SELECT a.id, NEW.user_id, 'member', NEW.accepted_at
    FROM apps a
   WHERE a.home_app_id = NEW.app_id
  ON CONFLICT (app_id, user_id) DO UPDATE
    SET status = 'member', accepted_at = EXCLUDED.accepted_at
    WHERE app_collaborators.status <> 'member';
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS app_collaborators_follow_home_in ON app_collaborators;
CREATE TRIGGER app_collaborators_follow_home_in
  AFTER INSERT ON app_collaborators
  FOR EACH ROW WHEN (NEW.status = 'member')
  EXECUTE FUNCTION app_collaborators_follow_home();
DROP TRIGGER IF EXISTS app_collaborators_follow_home_change ON app_collaborators;
CREATE TRIGGER app_collaborators_follow_home_change
  AFTER UPDATE OF status ON app_collaborators
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION app_collaborators_follow_home();
DROP TRIGGER IF EXISTS app_collaborators_follow_home_out ON app_collaborators;
CREATE TRIGGER app_collaborators_follow_home_out
  AFTER DELETE ON app_collaborators
  FOR EACH ROW WHEN (OLD.status = 'member')
  EXECUTE FUNCTION app_collaborators_follow_home();

-- Leaving an app's people leaves its community (0001-baseline). With several
-- apps that is the first app's list only: a row that goes from an added app,
-- by itself or with the app, is not somebody leaving. Otherwise unchanged.
CREATE OR REPLACE FUNCTION sync_collaborator_community_member() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM community_members m
     USING apps a
     WHERE a.id = OLD.app_id
       AND a.home_app_id IS NULL
       AND m.community_id = a.community_id
       AND m.user_id = OLD.user_id;
    RETURN NULL;
  END IF;
  INSERT INTO community_members (community_id, user_id, source)
    SELECT a.community_id, NEW.user_id,
           CASE WHEN a.created_by = NEW.user_id THEN 'creator' ELSE 'collaborator' END
      FROM apps a
     WHERE a.id = NEW.app_id AND a.community_id IS NOT NULL
  ON CONFLICT (community_id, user_id) DO NOTHING;
  RETURN NULL;
END;
$$;

-- The three questions a community votes on for its apps, owned by the
-- governance-proposal machine once filed, as the others are.
DROP TRIGGER IF EXISTS issues_wf_governance_owned ON issues;
CREATE TRIGGER issues_wf_governance_owned
  BEFORE UPDATE ON issues
  FOR EACH ROW
  WHEN (OLD.kind IN ('secret_change', 'rename', 'close_issue', 'reopen_issue', 'maintenance_campaign', 'featured_illustration', 'thread_move', 'community_app', 'app_link', 'app_connection'))
  EXECUTE FUNCTION wf_guard_owned_columns('@enrolled=governance-proposal/issue:', 'status',
    'payload.appliedAt', 'payload.appliedBy', 'payload.withdrawnAt', 'payload.supersededAt');
