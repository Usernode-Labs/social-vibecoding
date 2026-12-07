-- 7 Dec 2026 (runtime/wasm/README.md, "Production"): Wasm in production, one
-- app at a time.
--
-- This table is the list: an admin adds the apps that serve from the shared
-- Wasm runners in production (Admin > Wasm runtime, services/wasm-production.js),
-- one row each, and removing a row puts that app back on Node. A row says what
-- the app serves from now, and what the switch last did.
--
--   runtime          'wasm' when its production address goes to the runners
--                    (its container asleep), else 'node'.
--   module, sha      the module that serves (wasm_modules), and the commit it
--                    was built from: production's (apps.main_sha) once its
--                    setup has run against the production database.
--   previous_module  the one that served before it, kept with it.
--   wasm_since       when it last went from Node to Wasm.
--   module_since     when its module last changed.
--   generation       moved on by each switch on and each "Try again": a
--                    commit is tried once per generation, so a failed one is
--                    not tried again until a release or the admin asks.
--   tried_sha, tried_generation, error, failed_at
--                    the last try, and why it left the app on Node.
--
-- The modules a row names are kept by the module sweep
-- (services/wasm-runtime.js sweepModules).

CREATE TABLE IF NOT EXISTS wasm_production (
  app_id            INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  runtime           TEXT NOT NULL DEFAULT 'node' CHECK (runtime IN ('node', 'wasm')),
  module            TEXT CHECK (module ~ '^[0-9a-f]{64}$'),
  sha               TEXT CHECK (sha ~ '^[0-9a-f]{40}$'),
  previous_module   TEXT CHECK (previous_module ~ '^[0-9a-f]{64}$'),
  wasm_since        TIMESTAMPTZ,
  module_since      TIMESTAMPTZ,
  generation        INTEGER NOT NULL DEFAULT 1,
  tried_sha         TEXT,
  tried_generation  INTEGER,
  error             TEXT,
  failed_at         TIMESTAMPTZ,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (runtime = 'node' OR (module IS NOT NULL AND sha IS NOT NULL))
);
