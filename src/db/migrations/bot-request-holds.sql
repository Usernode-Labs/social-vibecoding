-- 4 Dec 2026 (one thread, every step): a request the person posted from
-- their private thread with Homeroom bot WITHOUT asking for it to be built
-- (the plan card's "Just post it", homeroom-bot-mayor.js settleOffer). On a
-- project the bot builds on, a filed request is read and built by itself, so
-- "posted, nobody is building it" needs a row that says so: while one stands
-- (lifted_at IS NULL) the bot neither reads nor builds the request
-- (workflow/rules/bot-loop.ts planHoldSql).
--
--   user_id          who posted it and may start it ("Build it" on the card
--                    it was posted from, or on the request's own page)
--   root_message_id  the private thread it was posted from, for the request
--                    page's way back; NULL once that thread is gone
--   lifted_at / lifted_by
--                    when it stopped holding, and how: 'go' (they asked for
--                    it to be built) or 'plan' (a plan was posted on it)
--
-- One hold per request. A new table only: a build from before reads and
-- writes nothing here.
CREATE TABLE IF NOT EXISTS bot_request_holds (
  id              BIGSERIAL PRIMARY KEY,
  app_id          INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  issue_number    INTEGER NOT NULL,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  root_message_id INTEGER REFERENCES conversation_messages(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lifted_at       TIMESTAMPTZ,
  lifted_by       VARCHAR(8) CHECK (lifted_by IS NULL OR lifted_by IN ('go', 'plan')),
  UNIQUE (app_id, issue_number)
);
CREATE INDEX IF NOT EXISTS bot_request_holds_user_idx ON bot_request_holds (user_id) WHERE lifted_at IS NULL;
COMMENT ON TABLE bot_request_holds IS 'staging:private';
