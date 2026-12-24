-- Email an app sends to the people who asked for it
-- (docs/plans/community-apps.md, "Email"; services/app-mail/). Kept apart
-- from Homeroom's own mail (mail_deliveries, mail_suppressions): another
-- provider, another sending address, another reputation. The app never sees
-- an address; it hands over an issue and is told how many it went to.

-- What a community sends as: the provider's own name for it, and whether its
-- sending is held. One row for a community, named by its first app.
CREATE TABLE IF NOT EXISTS app_mail_senders (
  app_id        INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  tenant_name   VARCHAR(64),
  paused_at     TIMESTAMPTZ,
  paused_reason VARCHAR(12) CHECK (paused_reason IN ('complaints', 'bounces', 'admin')),
  paused_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT app_mail_senders_reason_when_paused CHECK ((paused_at IS NULL) = (paused_reason IS NULL))
);

-- An app that has a list. `code` is its subscribe page's address, which says
-- the app's name to whoever opens it.
CREATE TABLE IF NOT EXISTS app_mail_lists (
  app_id     INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  code       VARCHAR(32) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Who gets it. Leaving deletes the row: nothing about them is kept.
-- `confirmed_at` is NULL until the address answered the one email it is sent
-- first (at once for an account's own confirmed address).
CREATE TABLE IF NOT EXISTS app_mail_subscribers (
  id           BIGSERIAL PRIMARY KEY,
  app_id       INTEGER NOT NULL REFERENCES app_mail_lists(app_id) ON DELETE CASCADE,
  email        VARCHAR(255) NOT NULL CHECK (email = LOWER(email)),
  user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
  token        VARCHAR(64) NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  asked_at     TIMESTAMPTZ,
  asks         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (app_id, email)
);
CREATE INDEX IF NOT EXISTS idx_app_mail_subscribers_user ON app_mail_subscribers (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_app_mail_subscribers_waiting ON app_mail_subscribers (created_at) WHERE confirmed_at IS NULL;

-- One thing an app sent. `key` is the app's own name for it: the same key
-- again is the same issue, so a press repeated sends nothing twice.
CREATE TABLE IF NOT EXISTS app_mail_issues (
  id          SERIAL PRIMARY KEY,
  app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  key         VARCHAR(64) NOT NULL,
  subject     VARCHAR(150) NOT NULL,
  body        TEXT NOT NULL,
  sent_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  recipients  INTEGER NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  UNIQUE (app_id, key)
);
CREATE INDEX IF NOT EXISTS idx_app_mail_issues_unfinished ON app_mail_issues (id) WHERE finished_at IS NULL;

-- One copy of an issue. `claimed_at` is written before it is sent, and a
-- claimed row is never sent again, whatever became of it.
CREATE TABLE IF NOT EXISTS app_mail_deliveries (
  id                  BIGSERIAL PRIMARY KEY,
  issue_id            INTEGER NOT NULL REFERENCES app_mail_issues(id) ON DELETE CASCADE,
  subscriber_id       BIGINT REFERENCES app_mail_subscribers(id) ON DELETE SET NULL,
  status              VARCHAR(12) NOT NULL DEFAULT 'owed'
                      CHECK (status IN ('owed', 'claimed', 'sent', 'failed', 'bounced', 'complained')),
  claimed_at          TIMESTAMPTZ,
  provider_message_id VARCHAR(128),
  UNIQUE (issue_id, subscriber_id)
);
CREATE INDEX IF NOT EXISTS idx_app_mail_deliveries_owed ON app_mail_deliveries (issue_id, id) WHERE status = 'owed';
CREATE INDEX IF NOT EXISTS idx_app_mail_deliveries_receipt ON app_mail_deliveries (provider_message_id) WHERE provider_message_id IS NOT NULL;

-- Addresses no app may be sent to: mail to them came back for good, or
-- their owner called it spam.
CREATE TABLE IF NOT EXISTS app_mail_suppressions (
  email      VARCHAR(255) PRIMARY KEY CHECK (email = LOWER(email)),
  reason     VARCHAR(12) NOT NULL CHECK (reason IN ('bounced', 'complained')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE app_mail_lists IS 'staging:private';
COMMENT ON TABLE app_mail_subscribers IS 'staging:private';
COMMENT ON TABLE app_mail_deliveries IS 'staging:private';
COMMENT ON TABLE app_mail_suppressions IS 'staging:private';
