-- What a release of a new-framework app was compared with, so a change's page
-- and its voting card can say what it does to who sees and changes the data
-- (src/framework2-platform/change-access.js), also after it merged and while
-- other changes merge around it.
--
-- base_seq: the release that served when this one was made, 0 when it was the
-- app's first. NULL when nobody compared it (a before or after copy) or it was
-- made before this was recorded.
-- function_code: each server function's name with a short hash of its code
-- (src/framework2/server-functions.js codeHashes). NULL when made before this.
ALTER TABLE releases ADD COLUMN IF NOT EXISTS base_seq INTEGER CHECK (base_seq >= 0);
ALTER TABLE releases ADD COLUMN IF NOT EXISTS function_code JSONB CHECK (jsonb_typeof(function_code) = 'object');
