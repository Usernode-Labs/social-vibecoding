-- 9 Dec 2026 (app-reviews/STEP2-BUILD-CONTRACT.md section 1;
-- STEP2-BACKEND-DESIGN.md B14): which framework an app is made on.
--
-- apps.framework   1 for every app made before the new framework, which
--                  keeps today's paths byte for byte; 2 for an app made from
--                  the new framework's starter. Set only by the platform when
--                  it makes the project, never read from dapp.json, so a
--                  repository edit cannot move an app onto the new paths or
--                  off them. Every new-framework path checks framework = 2.
--
-- releases_declarations_hash
--                  a release's normalized declarations are fetched by their
--                  hash (GET /internal/declarations/<hash>,
--                  routes/wasm-internal.js), by the table service and the
--                  runners, on a miss of their own caches.

ALTER TABLE apps ADD COLUMN IF NOT EXISTS framework SMALLINT NOT NULL DEFAULT 1
  CONSTRAINT apps_framework_check CHECK (framework IN (1, 2));

CREATE INDEX IF NOT EXISTS releases_declarations_hash ON releases (declarations_hash);
