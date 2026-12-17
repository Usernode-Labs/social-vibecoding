-- Visits to an app's own address, counted at the app-host gate
-- (src/services/direct-visits.js): one number per app, day and key.
--   kind 'visit'  key ''         people who arrived that day
--   kind 'page'   key the path   how many opened that page
--   kind 'from'   key the host   how many came from that site
-- Totals only: no row says who. The once-a-day mark behind 'visit' is a row
-- of app_visitor_play_marks, deleted two days on like a play's.
CREATE TABLE IF NOT EXISTS app_direct_visits (
  app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  day    DATE NOT NULL,
  kind   TEXT NOT NULL CHECK (kind IN ('visit', 'page', 'from')),
  key    TEXT NOT NULL DEFAULT '',
  visits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app_id, day, kind, key)
);
