-- #7367: the band a person picked for the head of their profile, one key of
-- the fixed set in src/services/profile-banners.js. NULL is the default sky.
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_banner TEXT;
