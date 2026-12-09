-- #7526: the "Not read in full" admin alerts arrive as one email a day, and
-- each full admin can turn them off.
--
--   users.admin_alert_email   the Settings switch, on until the admin says
--                             otherwise. Only a full admin reads or writes it
--                             (services/contact-preferences.js).
--
--   release_notice_mail_items one row per (admin, change, version) that the
--                             admins were TOLD about without a hold. The daily
--                             digest (services/release-notice-digest.js)
--                             gathers each admin's pending rows into one mail
--                             and marks them mailed. The unique key is the
--                             "listed once, again only when the change has a
--                             new version" rule.
ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_alert_email BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS release_notice_mail_items (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id  INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  head_sha    TEXT NOT NULL,
  rules       TEXT[] NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mailed_at   TIMESTAMPTZ,
  skipped     BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (user_id, session_id, head_sha)
);
COMMENT ON TABLE release_notice_mail_items IS 'staging:private';

CREATE INDEX IF NOT EXISTS release_notice_mail_items_pending
  ON release_notice_mail_items (user_id) WHERE mailed_at IS NULL;
CREATE INDEX IF NOT EXISTS release_notice_mail_items_recent
  ON release_notice_mail_items (user_id, mailed_at DESC);
