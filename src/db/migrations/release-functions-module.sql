-- The server functions of an app made on the new framework (framework v2):
-- releases.module names the release's functions module by its SHA-256, as
-- wasm_modules stores it and as an `fn` pass carries it. NULL for a release
-- with no functions. The module's own row may be swept once no address
-- serves the release (services/wasm-runtime.js sweepModules), so this is not
-- a reference.
ALTER TABLE releases ADD COLUMN IF NOT EXISTS module TEXT;
ALTER TABLE releases ADD CONSTRAINT releases_module_is_sha256 CHECK (module ~ '^[0-9a-f]{64}$');
