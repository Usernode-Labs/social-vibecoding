-- 18 Dec 2026: a suggestion a visitor sent from an app's own page (the
-- footer's "Suggest an improvement", POST /api/public/apps/:slug/suggestions,
-- services/visitor-suggestions.js) is filed as a request with nobody behind
-- it, and held the way a request posted without a build is: Homeroom bot
-- neither reads nor builds it until a member of the project says so on its
-- page. Its hold has no person: user_id IS NULL is that suggestion, for as
-- long as the row is kept (lifted or not), and is what its page reads to say
-- a visitor sent it. Nothing else changes: bot-loop.ts postedHoldSql never
-- read user_id.
ALTER TABLE bot_request_holds ALTER COLUMN user_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS bot_request_holds_visitor_idx
  ON bot_request_holds (app_id) WHERE user_id IS NULL AND lifted_at IS NULL;
