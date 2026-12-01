'use strict';

const log = require('./logger');
const { visibleChangeSql } = require('./threads');

// ── Changes that outlive their request (1 Dec 2026) ─────────────────
//
// Request #7081 closed by vote ("done by another change") while PR #7082,
// started for it, stayed open in its thread. A change made for a request
// lives on the request's page (requestHome), so every address of the change
// opened a closed request whose rail still said Building, while the
// Workshop's list called it Started.
//
// So a change still open when the request it was for closes goes on in a
// thread of its own: however the request closed (a close vote, another
// change going live, a rival winning its ballot, an admin, by hand), every
// close is a write of `requests.state`, and this sweep finds what such a
// close left behind. It runs from the thread-moves clock (every minute),
// which makes the first run the backfill for the changes already left
// behind; it is idempotent by its predicates (only changes still in a
// closed request's thread move, and a spun-out thread is never one).
//
// A change moves when it is still in play (not merging or merged: the one
// that closed the request stays, as does every change already closed), the
// request leading its thread has been closed for SPIN_OUT_GRACE_MS (so the
// rivals a merge or a close vote closes are closed first, and stay on the
// request's page), and no request it is for is still open in that thread.
// Its replies go with it (chat_sessions_carry_thread_messages), its votes
// and shots are its own rows, both threads' states are worked out again,
// and the Notify me / Mute choices of its people are copied across. Nothing
// is written into any channel or discussion.
const SPIN_OUT_GRACE_MS = 5 * 60 * 1000;
const SPIN_OUT_BATCH = 50;

const LEFT_BEHIND_SQL = `
  SELECT s.id, s.thread_id, t.number AS request_number
    FROM chat_sessions s
    JOIN threads t ON t.id = s.thread_id
    JOIN requests r ON r.thread_id = t.id AND r.number = t.number AND r.app_id = s.app_id
   WHERE s.status IN ('active', 'paused', 'promoted')
     AND s.is_headless = FALSE
     AND t.merged_into IS NULL AND t.spun_out_of IS NULL
     AND r.state = 'closed'
     AND COALESCE(r.closed_at, r.updated_at) <= NOW() - ($1::int * INTERVAL '1 millisecond')
     AND ($2::int IS NULL OR s.app_id = $2)
     AND NOT EXISTS (
       SELECT 1 FROM requests o
        WHERE o.thread_id = t.id AND o.state = 'open'
          AND (o.number = ANY(COALESCE(s.linked_issues, '{}'::int[])) OR o.number = s.created_from_issue_number))
     AND NOT EXISTS (
       SELECT 1 FROM thread_moves m WHERE m.for_session_id = s.id AND m.state IN ('pending', 'voting'))
   ORDER BY s.id
   LIMIT $3`;

// One change, in its own transaction, checked again under its row lock.
async function spinOutOne(client, { sessionId, fromThreadId, requestNumber }) {
  const { rows: [cs] } = await client.query(
    `SELECT id, app_id, thread_id, status, pr_number, branch_name, pr_title
       FROM chat_sessions WHERE id = $1 FOR UPDATE`,
    [sessionId]
  );
  if (!cs || Number(cs.thread_id) !== Number(fromThreadId) || !['active', 'paused', 'promoted'].includes(cs.status)) return null;
  // Named by its own pull request where that number is free (no thread and
  // no request has it), as a change-led thread is; else no number at all,
  // as separateNumberCollisions leaves one.
  const pr = Number(cs.pr_number) > 0 ? Number(cs.pr_number) : null;
  let number = null;
  if (pr) {
    const { rows: taken } = await client.query(
      `SELECT 1 FROM threads WHERE app_id = $1 AND number = $2
       UNION ALL SELECT 1 FROM requests WHERE app_id = $1 AND number = $2 LIMIT 1`,
      [cs.app_id, pr]
    );
    if (!taken.length) number = pr;
  }
  const { rows: [made] } = await client.query(
    `INSERT INTO threads (app_id, number, kind, title, spun_out_of, spun_out_number, spun_out_at)
     SELECT $1, $2, k.kind, CASE WHEN k.kind = 'decision' THEN $4 END, $5, $6, NOW()
       FROM (SELECT thread_kind_for_branch($3) AS kind) k
     RETURNING id`,
    [cs.app_id, number, cs.branch_name, cs.pr_title, fromThreadId, requestNumber]
  );
  const to = Number(made.id);
  await client.query('UPDATE chat_sessions SET thread_id = $2 WHERE id = $1', [cs.id, to]);
  // The Notify me / Mute choices of the people who came with it: its
  // builder, its voters and whoever replied on it.
  await client.query(
    `INSERT INTO thread_followers (thread_id, user_id, muted_at)
     SELECT $2, f.user_id, f.muted_at FROM thread_followers f
      WHERE f.thread_id = $1 AND f.user_id IN (
        SELECT user_id FROM chat_sessions WHERE id = $3
        UNION SELECT user_id FROM pr_votes WHERE session_id = $3
        UNION SELECT user_id FROM chat_messages
               WHERE thread_type = 'session' AND thread_ref = $3 AND msg_type = 'message' AND deleted_at IS NULL)
     ON CONFLICT (thread_id, user_id) DO NOTHING`,
    [fromThreadId, to, cs.id]
  );
  return { sessionId: Number(cs.id), from: Number(fromThreadId), to, request: Number(requestNumber) };
}

/**
 * Move every change still open in a closed request's thread to a thread of
 * its own (see above). `appId` narrows it to one project; `graceMs` 0 moves
 * what a close left behind at once. Never throws: a change not moved now is
 * found again by the next sweep. Answers the moves it made.
 */
async function spinOutClosed(pool, { appId = null, graceMs = SPIN_OUT_GRACE_MS, batch = SPIN_OUT_BATCH } = {}) {
  let rows;
  try {
    ({ rows } = await pool.query(LEFT_BEHIND_SQL, [Math.max(0, Math.floor(graceMs)), appId || null, batch]));
  } catch (err) {
    log.warn('threads', 'Could not look for changes left in closed requests\' threads', { err: err.message });
    return [];
  }
  const moved = [];
  for (const row of rows) {
    const client = typeof pool.connect === 'function' ? await pool.connect() : pool;
    try {
      await client.query('BEGIN');
      const out = await spinOutOne(client, {
        sessionId: Number(row.id), fromThreadId: Number(row.thread_id), requestNumber: Number(row.request_number),
      });
      await client.query('COMMIT');
      if (out) moved.push(out);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      log.warn('threads', 'A change left in a closed request\'s thread was not moved', { sessionId: Number(row.id), err: err.message });
    } finally {
      if (client !== pool && typeof client.release === 'function') client.release();
    }
  }
  if (moved.length) log.info('threads', 'Changes went on in threads of their own after their requests closed', { moved });
  return moved;
}

// What the two pages say about a spin-out: on the change's thread, the
// request it was for (its number, title and when it closed, if it still
// is); on the request's thread, the changes that went on without it, which
// the viewer may read.
const SPUN_OUT_OF_SQL = `
  SELECT t.spun_out_number AS number, t.spun_out_at, r.title, r.state, r.closed_at
    FROM threads t
    LEFT JOIN requests r ON r.app_id = t.app_id AND r.number = t.spun_out_number
   WHERE t.id = $1 AND t.spun_out_of IS NOT NULL AND t.spun_out_number IS NOT NULL`;

const SPUN_OUT_SQL = `
  SELECT cs.id, cs.pr_number, t.id AS thread_id, t.spun_out_at,
         COALESCE(NULLIF(cs.pr_title, ''), NULLIF(cs.proposed_pr_title, ''), NULLIF(cs.session_title, '')) AS title
    FROM threads t
    JOIN chat_sessions cs ON cs.thread_id = t.id AND cs.is_headless = FALSE
   WHERE t.spun_out_of = $1 AND ${visibleChangeSql('cs', '$2')}
   ORDER BY t.spun_out_at, cs.id
   LIMIT 10`;

async function spinOutFacts(db, { thread, viewerId = null }) {
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  const { rows: [of] } = await db.query(SPUN_OUT_OF_SQL, [thread.id]);
  const { rows: out } = await db.query(SPUN_OUT_SQL, [thread.id, viewerId || 0]);
  return {
    spunOutOf: of ? {
      number: Number(of.number),
      title: of.title || null,
      closedAt: of.state === 'closed' ? iso(of.closed_at) : null,
      at: iso(of.spun_out_at),
    } : null,
    spunOut: out.map((row) => ({
      id: Number(row.id),
      number: row.pr_number == null ? null : Number(row.pr_number),
      title: row.title || null,
      at: iso(row.spun_out_at),
    })),
  };
}

module.exports = { SPIN_OUT_GRACE_MS, spinOutClosed, spinOutFacts, LEFT_BEHIND_SQL };
