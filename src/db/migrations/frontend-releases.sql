-- 9 Dec 2026 (app-reviews/STEP2-FRONTEND-DESIGN.md, part A3 and A6; build
-- step 1): releases and the store for the frontends of apps made on the new
-- framework (framework v2, step 2). Nothing an existing app does reads or
-- writes these: an app gets a row here only once a build of the new
-- framework makes one, and the columns added to apps and chat_sessions stay
-- NULL for every other app.
--
-- frontend_files   each file of a built frontend once, named by the SHA-256 of
--                  its bytes, whichever app and release carry it. Stored here
--                  first (Bruno, 8 Dec 2026); object storage later replaces
--                  only framework2/frontend-store.js, which is the one module
--                  that reads or writes these tables.
-- frontend_lists   a built frontend: its files, each by path with its
--                  content hash, size and type ({ v, files: [...] }), named by
--                  the SHA-256 of that canonical list. Keyed by app as well as
--                  by hash, so a list is only ever read as one app's: the
--                  frontend server serves a path only from the list a pass
--                  names for the pass's own app. The type is the path's, not
--                  the bytes', which is why it is here and not on the file.
-- releases         one record per release of an app: the frontend (a list of
--                  that app's), the backend's declarations and their hash,
--                  the API version its frontend is built against and the
--                  oldest one its backend still serves (part A4), and the
--                  commit it was built from. Numbered per app; never unique on
--                  the commit, since a governance rename makes a new release
--                  from the same commit (governance-proposal/machine.ts).
-- apps.current_release
--                  the release an app's address serves, as its seq; NULL for
--                  every app not on the new framework. It must be one of the
--                  app's own releases, and the release it names cannot be
--                  deleted while it is current.
-- chat_sessions.release_seq
--                  a preview's release, NULL when it has none; it is let go
--                  (set NULL) if that release is ever deleted.

CREATE TABLE IF NOT EXISTS frontend_files (
  sha256      TEXT PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size        INTEGER NOT NULL CHECK (size >= 0),
  bytes       BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (octet_length(bytes) = size)
);

CREATE TABLE IF NOT EXISTS frontend_lists (
  app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  sha256      TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  files       JSONB NOT NULL CHECK (jsonb_typeof(files) = 'object'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, sha256)
);

CREATE TABLE IF NOT EXISTS releases (
  app_id              INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL CHECK (seq > 0),
  commit_sha          TEXT NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  frontend_hash       TEXT NOT NULL,
  declarations        JSONB NOT NULL DEFAULT '{}'::jsonb,
  declarations_hash   TEXT NOT NULL CHECK (declarations_hash ~ '^[0-9a-f]{64}$'),
  spa                 BOOLEAN NOT NULL DEFAULT false,
  api_version         INTEGER NOT NULL CHECK (api_version >= 1),
  oldest_api_version  INTEGER NOT NULL CHECK (oldest_api_version >= 1),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, seq),
  FOREIGN KEY (app_id, frontend_hash) REFERENCES frontend_lists (app_id, sha256),
  CHECK (oldest_api_version <= api_version)
);

CREATE INDEX IF NOT EXISTS releases_frontend ON releases (app_id, frontend_hash);

ALTER TABLE apps ADD COLUMN IF NOT EXISTS current_release INTEGER;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS release_seq INTEGER;

-- Deleting an app deletes its releases with it (the apps row goes in the same
-- statement, so this NO ACTION check passes); deleting the release an app
-- serves on its own is refused.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'apps'::regclass AND conname = 'apps_current_release_fkey') THEN
    ALTER TABLE apps ADD CONSTRAINT apps_current_release_fkey
      FOREIGN KEY (id, current_release) REFERENCES releases (app_id, seq);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'chat_sessions'::regclass AND conname = 'chat_sessions_release_fkey') THEN
    ALTER TABLE chat_sessions ADD CONSTRAINT chat_sessions_release_fkey
      FOREIGN KEY (app_id, release_seq) REFERENCES releases (app_id, seq) ON DELETE SET NULL (release_seq);
  END IF;
END $$;
