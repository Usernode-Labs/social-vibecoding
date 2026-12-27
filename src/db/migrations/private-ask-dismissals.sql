-- 28 Dec 2026: a question or an offer of Homeroom bot's in a private chat is
-- a card in its person's Needs you (services/private-asks.js). This is
-- Dismiss: one row per person and message, so it is gone on all their
-- devices, and Undo deletes it. Nothing in the chat reads it: the question
-- stays there to answer, and the bot's next one is another message.
--
-- staging:private for the reason thread_mention_dismissals is: what a person
-- does in their own private chat.
CREATE TABLE IF NOT EXISTS private_ask_dismissals (
  user_id      INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id   INTEGER     NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, message_id)
);
COMMENT ON TABLE private_ask_dismissals IS 'staging:private';
