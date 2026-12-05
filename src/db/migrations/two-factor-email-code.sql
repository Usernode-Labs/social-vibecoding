-- Two-factor sign-in by emailed code (request #7283).
--
-- The person chooses the second step when they sign in: a six-digit code sent
-- to the account's confirmed email address, after the password. Nothing is
-- stored in the clear: a challenge holds the ticket the browser keeps, a
-- bcrypt hash of the code, how many guesses it has had, and when it dies.
--
-- `two_factor_enabled_at` is the switch itself. NULL is off, as every account
-- starts. An account can only turn it on once its address is confirmed, so
-- there is always somewhere for a code to go.
--
-- Additive only: no existing column changes shape, and an account that never
-- turns it on is untouched.
ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_enabled_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS two_factor_login_challenges (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_hash CHAR(64) NOT NULL UNIQUE,
  code_hash   TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_two_factor_login_challenges_user
  ON two_factor_login_challenges (user_id, created_at DESC);

-- A sign-in challenge is the account's own private state, never copied into
-- staging with the account it belongs to.
COMMENT ON TABLE two_factor_login_challenges IS 'staging:private';
