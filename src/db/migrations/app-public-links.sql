-- Public links for a private app (docs/plans/community-apps.md, "Public
-- links"; services/app-links.js). A link lets somebody with no account look
-- at one app. The app itself stays private: only the gate at its address
-- reads this table.
--
-- `code` is what a 'code' link's address carries, kept as it is because a
-- member copies the link again later; an 'address' link has none. The table
-- never reaches a staging copy: a preview has no use for production's links,
-- and a code opens a private app.
CREATE TABLE IF NOT EXISTS app_public_links (
  id            SERIAL PRIMARY KEY,
  app_id        INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  kind          VARCHAR(8) NOT NULL CHECK (kind IN ('code', 'address')),
  code          VARCHAR(32) UNIQUE,
  issue_id      INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  replaced_at   TIMESTAMPTZ,
  turned_off_at TIMESTAMPTZ,
  turned_off_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT app_public_links_code_by_kind CHECK ((kind = 'code') = (code IS NOT NULL))
);
-- One live link of each kind for an app.
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_public_links_live
  ON app_public_links (app_id, kind) WHERE turned_off_at IS NULL;
COMMENT ON TABLE app_public_links IS 'staging:private';
