-- Request #7503: an app may send pictures to an AI model and get pictures
-- back, under the same per-app grant its AI use already has. Sending a
-- person's own photos to an outside model is a new thing to agree to, so it
-- is remembered here rather than widening a grant made before it existed.
-- NULL means "not agreed yet": the proxy answers v1/images with
-- grant_required (reason 'pictures') until the consent dialog is shown and
-- the grant is saved again.
ALTER TABLE app_llm_grants ADD COLUMN IF NOT EXISTS pictures_allowed_at TIMESTAMPTZ;
COMMENT ON COLUMN app_llm_grants.pictures_allowed_at IS 'staging:private';
