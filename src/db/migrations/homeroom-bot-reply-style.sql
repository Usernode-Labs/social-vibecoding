-- 10 Dec 2026: Settings › Experimental, "Short, simple answers from
-- Homeroom bot" (admins only while it is tried).
--
-- How Homeroom bot writes to this person: NULL is today's answers, the
-- default; 'simple' is a few plain sentences about what to do next, with no
-- words about AI or software (services/homeroom-bot-style.js). It is read
-- per turn, for the person the bot answers, and honoured only while the
-- account is an admin. The application validates the value: no CHECK, so
-- adding the column never scans users.
ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_reply_style VARCHAR(16);
