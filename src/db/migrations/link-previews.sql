-- #6041: link previews. A page linked from a channel message is read once by
-- this server (services/link-previews.js), and what it said is kept here: its
-- title, description, site name, and a small picture served from this app's
-- own address. A page that could not be read is kept too, as "no card", so it
-- is not hammered. Expired rows are refetched on demand and pruned when a new
-- one is written (24 hours for a card, 1 hour for a failure).

CREATE TABLE IF NOT EXISTS link_previews (
  url_digest   text PRIMARY KEY,
  url          text NOT NULL,
  ok           boolean NOT NULL DEFAULT FALSE,
  title        text,
  description  text,
  site_name    text,
  image_type   text CHECK (image_type IS NULL OR image_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  image_bytes  bytea,
  fetched_at   timestamptz NOT NULL DEFAULT NOW(),
  expires_at   timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS link_previews_expires_at ON link_previews (expires_at);
