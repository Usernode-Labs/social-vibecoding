-- A reserved draft is its own durable preparation request. Only new
-- checkpoint transactions opt in. Preparation never grants read access.
ALTER TABLE first_build_drafts
  ADD COLUMN preparation_requested_at timestamptz,
  ADD COLUMN prepared_release integer CHECK (prepared_release > 0),
  ADD COLUMN prepared_at timestamptz,
  ADD CHECK (prepared_at IS NULL OR prepared_release IS NOT NULL),
  ADD CHECK (preparation_requested_at IS NULL OR ready_at IS NULL OR
    (prepared_at IS NOT NULL AND prepared_release = release_seq));
