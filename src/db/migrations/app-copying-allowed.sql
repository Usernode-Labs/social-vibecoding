-- 14 Dec 2026 (#7801): only an app's maker may copy it unless they allow it.
--
-- Until now anyone who could see an app could make their own version of it.
-- This column is the maker's switch: when it is FALSE only the creator, the
-- app's declared admins and platform admins may copy (routes/apps.js fork
-- route). A constant default is metadata-only in PostgreSQL, so every
-- existing row reads FALSE with no UPDATE and nothing can fail on the way.

ALTER TABLE apps ADD COLUMN IF NOT EXISTS copying_allowed BOOLEAN NOT NULL DEFAULT FALSE;
