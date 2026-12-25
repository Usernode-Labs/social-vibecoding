-- An issue may wear the community's own look (services/app-mail/look.js): its
-- header, colours and type, as they were when Send was pressed. NULL is
-- Homeroom's own frame.
ALTER TABLE app_mail_issues ADD COLUMN IF NOT EXISTS look JSONB;
