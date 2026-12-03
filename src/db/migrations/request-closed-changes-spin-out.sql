-- 1 Dec 2026: a change still open when the request it was made for closes
-- goes on in a thread of its own. Request #7081 closed by vote ("done by
-- another change") while PR #7082, started for it, stayed open in #7081's
-- thread, so every address of the change opened the closed request
-- (services/threads.js requestHome): the list said Started, the page said
-- Closed. services/thread-spin-out.js spinOutClosed moves each such change to a new
-- thread, its replies carried by the chat_sessions_carry_thread_messages
-- trigger, its votes and shots with it (they are the change's rows).
--
-- The new thread remembers where it came from, so the change's page says it
-- was for the request, and the request's page names the change that went on
-- (services/threads.js threadPage: `spunOutOf` and `spunOut`).
ALTER TABLE threads ADD COLUMN IF NOT EXISTS spun_out_of BIGINT REFERENCES threads(id) ON DELETE SET NULL;
ALTER TABLE threads ADD COLUMN IF NOT EXISTS spun_out_number INTEGER CHECK (spun_out_number IS NULL OR spun_out_number > 0);
ALTER TABLE threads ADD COLUMN IF NOT EXISTS spun_out_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS threads_spun_out_of_idx ON threads (spun_out_of) WHERE spun_out_of IS NOT NULL;

-- A spun-out change is at home in its own thread whatever it still links:
-- relinking it (chat_sessions_follow_links) must not carry it back into the
-- closed request's thread. Otherwise as change-thread-follows-links.sql.
CREATE OR REPLACE FUNCTION session_thread_is_home(p_session chat_sessions) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE AS $$
DECLARE
  linked INTEGER[] := COALESCE(p_session.linked_issues, '{}'::int[]);
BEGIN
  IF p_session.thread_id IS NULL THEN
    RETURN FALSE;
  END IF;
  IF EXISTS (SELECT 1 FROM threads t WHERE t.id = p_session.thread_id AND t.spun_out_of IS NOT NULL) THEN
    RETURN TRUE;
  END IF;
  IF cardinality(linked) > 0 THEN
    RETURN EXISTS (
      SELECT 1 FROM requests r
       WHERE r.app_id = p_session.app_id
         AND r.number = ANY(linked)
         AND r.thread_id = p_session.thread_id
    );
  END IF;
  IF p_session.created_from_issue_number IS NOT NULL AND p_session.created_from_issue_number > 0 THEN
    RETURN EXISTS (
      SELECT 1 FROM requests r
       WHERE r.app_id = p_session.app_id
         AND r.number = p_session.created_from_issue_number
         AND r.thread_id = p_session.thread_id
    );
  END IF;
  -- Its own thread: no request leads it (a request leads a thread when its
  -- number is the thread's number, wherever a merge took that thread).
  RETURN NOT EXISTS (
    SELECT 1 FROM requests r
      JOIN threads t ON t.id = r.thread_id
     WHERE r.thread_id = p_session.thread_id
       AND r.number = t.number
  );
END;
$$;
