-- When a version of an email template last went live (services/drip-mail.js).
-- The monthly note is written by hand each month and goes out over the days
-- after it is put live, so its sending needs that moment; created_at is when
-- the draft was first saved, which can be weeks before. Every way a version
-- goes live (a save, Put live from a draft, a restore, the replacement when the
-- live one is deleted) flips `status` or `deleted_at`, so one trigger stamps
-- it. A version live before this migration has none, and the monthly note
-- never goes from it.
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS live_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION email_templates_stamp_live_at() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'live' AND NEW.deleted_at IS NULL
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'live' OR OLD.deleted_at IS NOT NULL) THEN
    NEW.live_at := NOW();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_templates_stamp_live_at ON email_templates;
CREATE TRIGGER email_templates_stamp_live_at
  BEFORE INSERT OR UPDATE OF status, deleted_at ON email_templates
  FOR EACH ROW EXECUTE FUNCTION email_templates_stamp_live_at();
