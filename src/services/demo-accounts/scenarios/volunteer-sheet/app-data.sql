-- The sign-up sheet's own statements, run against a demo copy's APP database
-- (its tables are the starter's: app-templates/signup-sheet/api.js) by
-- ./app-data.js, never against the platform's. They live in this file, not
-- in the platform's code, because scripts/check-sql.js checks every query in
-- src/ against the platform's schema, which has none of these tables.
-- Each block is one statement, named by the line above it.

-- name: tables
SELECT to_regclass('signup_entries') AS t

-- name: count
SELECT COUNT(*)::int AS n FROM signup_events

-- name: event
INSERT INTO signup_events (kind, name, starts_at, place, created_by, created_by_name, created_at)
VALUES ('slots', $1, ($2::timestamp AT TIME ZONE $3), $4, $5, $6, NOW() - INTERVAL '6 days')
RETURNING id

-- name: slot
INSERT INTO signup_slots (event_id, name, size, created_by, created_by_name, created_at)
VALUES ($1, $2, $3, $4, $5, NOW() - INTERVAL '6 days')
RETURNING id

-- name: entry
INSERT INTO signup_entries (event_id, slot_id, user_id, username, at)
VALUES ($1, $2, $3, $4, NOW() - make_interval(hours => $5))
