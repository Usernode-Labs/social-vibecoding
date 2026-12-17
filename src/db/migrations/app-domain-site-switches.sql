-- #7876: admins can turn Homeroom's companion (the floating button and its
-- panel) or the page footer off on a custom-domain site. Both are on unless
-- an admin turns one off, so existing rows and newly claimed domains start
-- with both on.
ALTER TABLE app_domains ADD COLUMN IF NOT EXISTS show_companion BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE app_domains ADD COLUMN IF NOT EXISTS show_footer BOOLEAN NOT NULL DEFAULT TRUE;
