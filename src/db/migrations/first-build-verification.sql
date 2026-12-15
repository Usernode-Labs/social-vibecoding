-- Fresh bearer credentials for each browser job. Only digests are stored.
ALTER TABLE first_build_drafts
  ADD COLUMN probe_writer text,
  ADD COLUMN probe_reader text,
  ADD COLUMN probe_until timestamptz,
  ADD COLUMN probe_started_at timestamptz,
  ADD COLUMN probe_finished_at timestamptz;
