-- Request #7525: the avatar creator in Edit profile. The drawn PNG is uploaded
-- through the existing POST /api/me/avatar, so the picture itself needs no new
-- storage; this row remembers the six parts a person chose, only so the
-- creator opens on the face they made last (GET /api/me/avatar-style).
--
-- The values are option ids from src/services/avatar-style.js, never markup.
-- Removed with the account by the cascade; "Remove photo" leaves it, so the
-- creator still reopens on it.
CREATE TABLE IF NOT EXISTS user_avatar_styles (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  style      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
