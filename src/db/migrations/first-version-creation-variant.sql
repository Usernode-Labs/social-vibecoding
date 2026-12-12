-- Assigned once at creation. Existing and unassigned first versions stay on their original path.
ALTER TABLE homeroom_bot_first_versions ADD COLUMN IF NOT EXISTS creation_variant text;
