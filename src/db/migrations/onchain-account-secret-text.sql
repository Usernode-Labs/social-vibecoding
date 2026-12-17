-- #6049 item 9: an on-chain account's secret key is kept encrypted, as the
-- other stored keys are (services/topochain/account-secret.js). The envelope
-- is longer than the 64 characters the plain key was held to; the import
-- still holds a plain key to them. Widening a VARCHAR to TEXT rewrites
-- nothing and no index or constraint reads the column.
--
-- This file's receipt is also the clock the encryption waits on: keys are
-- written encrypted from a day after it was applied, when no process of a
-- build that cannot read one is left.
ALTER TABLE onchain_accounts ALTER COLUMN secret_key TYPE TEXT;
