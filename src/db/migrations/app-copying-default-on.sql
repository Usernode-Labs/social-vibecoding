-- 16 Dec 2026 (#7801): copying is allowed by default, after snait asked for
-- every app to be remixable unless its maker switches copying off.
--
-- The column was added with FALSE in app-copying-allowed.sql. New apps now
-- start with copying allowed, and every app that existed before this change
-- has not chosen yet, so it starts with copying allowed too. The maker (or
-- the app's admins) can still switch it off at any time.

ALTER TABLE apps ALTER COLUMN copying_allowed SET DEFAULT TRUE;
UPDATE apps SET copying_allowed = TRUE WHERE copying_allowed = FALSE;
