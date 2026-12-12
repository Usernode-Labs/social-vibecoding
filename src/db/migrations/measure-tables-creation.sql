ALTER TABLE users ADD COLUMN measure_tables_creation BOOLEAN NOT NULL DEFAULT FALSE;

-- One receipt per project and one milestone per build session, run and revision.
CREATE UNIQUE INDEX events_tables_creation_once ON events
  (app_id, COALESCE(session_id, 0), (metadata->>'key'))
  WHERE event_type = 'tables_creation';
