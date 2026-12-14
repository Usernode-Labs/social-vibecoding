-- #7758: an app's own server tells members of its project about something
-- happening in it now, such as an invite to a game
-- (POST /api/app-platform/v1/notify, services/app-alerts.js). The bell row
-- is an ordinary `notifications` row of kind 'app_alert'; this side table
-- holds what the app wrote, because notifications.detail is VARCHAR(32),
-- and how long the alert stays worth pushing. The words are the app's own,
-- shown as written. Deleting the app or the notification takes the row.
CREATE TABLE IF NOT EXISTS app_alerts (
  notification_id INTEGER PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  app_id          INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  title           VARCHAR(80) NOT NULL,
  body            VARCHAR(140),
  path            VARCHAR(512),
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE app_alerts IS 'staging:private';

-- The per-app daily cap counts an app's alerts over the last 24 hours.
CREATE INDEX IF NOT EXISTS app_alerts_app_recent
  ON app_alerts (app_id, created_at DESC);

-- An app's alert reaches a phone as an App alert, beside a new issue and an
-- app that stopped working (services/mobile-push-preferences.js). A kind
-- with no row here pushes nothing.
INSERT INTO mobile_push_kind_categories (kind, category, default_enabled) VALUES
  ('app_alert', 'app_alerts', TRUE)
ON CONFLICT (kind) DO UPDATE SET
  category = EXCLUDED.category,
  default_enabled = EXCLUDED.default_enabled;
