-- #7465: Clear ended in the Invite pane. A link that ended (expired, used up,
-- or turned off) can be swept off its maker's list in one tap: this marks it
-- cleared. The row is kept, so opening the link still says how it ended. The
-- list leaves cleared ended links out (services/community-invites.js
-- listInvites); nothing else reads the column.

ALTER TABLE community_invites ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ;
