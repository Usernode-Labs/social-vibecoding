-- #7430: a charter change decides something about the project (what it is
-- trying to do) rather than building a piece of it, so its `charter/...`
-- branch (services/rename-pr.js `createCharterPR`) makes a 'decision'
-- thread like rename, visibility, governance and admins do. The baseline's
-- function (0001-baseline, threads stage 1) named the branches that existed
-- then; this replaces it with the same list plus 'charter'.
CREATE OR REPLACE FUNCTION thread_kind_for_branch(p_branch TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN split_part(COALESCE(p_branch, ''), '/', 1)
              IN ('rename', 'visibility', 'governance', 'admins', 'secret-declare', 'topics', 'charter')
              THEN 'decision' ELSE 'work' END
$$;
