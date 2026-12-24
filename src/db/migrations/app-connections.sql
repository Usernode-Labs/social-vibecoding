-- What one app of a community may read from another
-- (docs/plans/community-apps.md, "Connected apps"; services/app-connections.js).
--
-- A row is one yes: `reader_app_id` may read the one thing `provider_app_id`
-- offers under `offer_key` in its dapp.json. It says nothing about what the
-- offer is: that is read from the provider's own manifest each time, so an
-- offer it stops making is an offer nobody can read. Turned off, the row
-- stays, and asking again is a new vote and a new row.
CREATE TABLE IF NOT EXISTS app_connections (
  id              SERIAL PRIMARY KEY,
  provider_app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  reader_app_id   INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  offer_key       VARCHAR(40) NOT NULL,
  issue_id        INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  turned_off_at   TIMESTAMPTZ,
  turned_off_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT app_connections_two_apps CHECK (provider_app_id <> reader_app_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_connections_live
  ON app_connections (provider_app_id, reader_app_id, offer_key) WHERE turned_off_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_app_connections_reader
  ON app_connections (reader_app_id) WHERE turned_off_at IS NULL;
