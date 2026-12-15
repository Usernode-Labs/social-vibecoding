-- "Duplicate account" joins the reasons an admin may mark an account invalid
-- with (15 Dec 2026): the same person is on the platform twice, so one of the
-- accounts should get no mail and no phone alerts. Everything else about the
-- mark is unchanged (migration user-invalid.sql): it still signs in, and it is
-- cleared the same way.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_invalid_reason_check;
ALTER TABLE users ADD CONSTRAINT users_invalid_reason_check
  CHECK ((invalid_at IS NULL) = (invalid_reason IS NULL)
     AND (invalid_reason IS NULL OR invalid_reason IN ('invalid_email', 'duplicate_account', 'other')));
