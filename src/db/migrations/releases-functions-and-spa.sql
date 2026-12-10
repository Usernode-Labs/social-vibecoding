-- 9 Dec 2026 (app-reviews/STEP2-BUILD-CONTRACT.md section 9): what a
-- release of a new-framework app runs besides its frontend and tables.
--
-- releases.module  the SHA-256 of the functions module the runners made
--                  from the release's functions/ (lowercase hex), or NULL
--                  for a release with no functions, which needs no runner.
--                  The decision signs `fn` passes naming it
--                  (framework2/decision.js); a function call on a release
--                  without one is a 404.
-- releases.spa     the frontend declares itself a single-page app
--                  (dapp.json "frontend": { "spa": true }): a path that is
--                  neither a file nor an API prefix gets index.html, not a
--                  404 (STEP2-FRONTEND-DESIGN.md A2).

ALTER TABLE releases ADD COLUMN IF NOT EXISTS module TEXT
  CONSTRAINT releases_module_check CHECK (module ~ '^[0-9a-f]{64}$');
ALTER TABLE releases ADD COLUMN IF NOT EXISTS spa BOOLEAN NOT NULL DEFAULT false;
