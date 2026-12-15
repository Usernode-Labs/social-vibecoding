-- A third reason for marking an account invalid (user-invalid.sql):
-- 'duplicate' ("Duplicate account"), for somebody's second account. What the
-- mark does is unchanged: no mail and no phone alerts, and it still signs in.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_invalid_reason_check;
ALTER TABLE users ADD CONSTRAINT users_invalid_reason_check
  CHECK ((invalid_at IS NULL) = (invalid_reason IS NULL)
     AND (invalid_reason IS NULL OR invalid_reason IN ('invalid_email', 'duplicate', 'other')));
