-- 7 Dec 2026 (app-reviews/wasm-bench/RUNTIME-UPDATES-PLAN.md): a runner
-- change reaches every app on Wasm in production without its next release.
--
-- A module is made by one runtime (the runner's engines, guest runtime,
-- adapters and bundler, named by a 16-hex runtime id). A runner of another
-- runtime makes it again from the app's own files the module carries. In
-- production that is done ahead of time: before production's runners take a
-- new runner image, a check runner of that image makes every switched app's
-- module again and starts it once (services/wasm-rolls.js), and the platform
-- keeps what it made, which production's runners then fetch.
--
--   wasm_modules.runtime    the runtime id that made the module, read from
--                           the module's own `usernode.meta` section
--                           (version 2), never from a header; NULL for a
--                           version 1 module, made before runtimes had ids.
--   wasm_modules.made_from  for a module made again, the module it was made
--                           from.
--   wasm_made               (module, runtime) -> the module made from it for
--                           that runtime: what a runner of that runtime is
--                           sent when it asks for the module
--                           (routes/wasm-internal.js `?runtime=`). It goes
--                           with the made module. A module the runner
--                           answered unchanged names itself. check_result
--                           says how its one start went: `started`, or
--                           `inconclusive` (made and linked, but the app's
--                           own start threw only for want of a database,
--                           check_reason saying how), which the admins see.
--   wasm_production_runtime one row: the runner image production's runners
--                           may run (ready_image, its runtime id, and the
--                           one before it, kept for a rollback), the roll
--                           under way (rolling_image, rolling_runtime,
--                           rolling_since: while it is set no app is
--                           switched or moved to a new module), and a roll
--                           held for a runtime problem (held_reason,
--                           held_at, for rolling_image; held_key names the
--                           kind of failure and the failing apps, so the
--                           admins are told once per hold, not once per
--                           retry), and a roll that stopped with no
--                           decision for a failure that may pass
--                           (stopped_reason, stopped_at: the next run tries
--                           again; stopped_count counts such runs in a row
--                           for stopped_image, so the admins are told when
--                           one image keeps stopping).
--   wasm_production.runtime_tried_at
--                           when the switch's clock job last tried to make
--                           the app's module for the ready runtime: it takes
--                           the app tried longest ago, so one module whose
--                           making keeps failing does not block the rest.
--
-- The module sweep (services/wasm-runtime.js sweepModules) keeps a made
-- module while the module it was made from is named by an app's production
-- or a serving twin, and its runtime is the ready one, the one before it or
-- the one being rolled to.

ALTER TABLE wasm_modules ADD COLUMN IF NOT EXISTS runtime TEXT CHECK (runtime ~ '^[0-9a-f]{16}$');
ALTER TABLE wasm_modules ADD COLUMN IF NOT EXISTS made_from TEXT CHECK (made_from ~ '^[0-9a-f]{64}$');

CREATE TABLE IF NOT EXISTS wasm_made (
  from_sha    TEXT NOT NULL CHECK (from_sha ~ '^[0-9a-f]{64}$'),
  runtime     TEXT NOT NULL CHECK (runtime ~ '^[0-9a-f]{16}$'),
  made_sha    TEXT NOT NULL REFERENCES wasm_modules(sha256) ON DELETE CASCADE,
  check_result TEXT NOT NULL DEFAULT 'started' CHECK (check_result IN ('started', 'inconclusive')),
  check_reason TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (from_sha, runtime)
);

CREATE INDEX IF NOT EXISTS wasm_made_made_sha ON wasm_made (made_sha);

CREATE TABLE IF NOT EXISTS wasm_production_runtime (
  id                SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ready_image       TEXT,
  ready_runtime     TEXT CHECK (ready_runtime ~ '^[0-9a-f]{16}$'),
  ready_at          TIMESTAMPTZ,
  previous_runtime  TEXT CHECK (previous_runtime ~ '^[0-9a-f]{16}$'),
  rolling_image     TEXT,
  rolling_runtime   TEXT CHECK (rolling_runtime ~ '^[0-9a-f]{16}$'),
  rolling_since     TIMESTAMPTZ,
  held_reason       TEXT,
  held_at           TIMESTAMPTZ,
  held_key          TEXT,
  stopped_reason    TEXT,
  stopped_at        TIMESTAMPTZ,
  stopped_image     TEXT,
  stopped_count     INTEGER NOT NULL DEFAULT 0,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE wasm_production ADD COLUMN IF NOT EXISTS runtime_tried_at TIMESTAMPTZ;
