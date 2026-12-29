'use strict';

// What each change of a new-framework app does to who can see and change its
// data, for the voting card and the change's page: the declared rules of the
// exact version up for a decision, compared with the version it was made
// from (framework2/access-changes.js). It is worked out from what was built,
// for every change whoever wrote it, so it never says more or less than the
// version does. It informs only: no vote and no merge reads it.

const { accessChanges } = require('../framework2/access-changes');
const { visualHeadForSession } = require('../workflow/rules/bot-readiness.ts');
const log = require('../services/logger');

const OPEN = new Set(['active', 'paused', 'promoted', 'merging']);

// A commit can be built more than once (a preview made again, a before or
// after copy). The first one that was compared says what the change itself
// does: a later one is compared with whatever went live meanwhile.
const SQL = `
  SELECT w.id, a.current_release, h.seq, h.declarations, h.function_code, h.module, h.base_seq,
         b.seq AS from_seq, b.declarations AS from_declarations, b.function_code AS from_function_code, b.module AS from_module
    FROM UNNEST($1::int[], $2::int[], $3::text[], $4::boolean[]) AS w(id, app_id, head, open)
    JOIN apps a ON a.id = w.app_id AND a.framework = 2
    LEFT JOIN LATERAL (
      SELECT r.seq, r.declarations, r.function_code, r.module, r.base_seq
        FROM releases r WHERE r.app_id = w.app_id AND r.commit_sha = w.head
       ORDER BY r.base_seq IS NULL, r.seq LIMIT 1) h ON TRUE
    LEFT JOIN releases b ON b.app_id = w.app_id
     AND b.seq = COALESCE(h.base_seq, CASE WHEN w.open THEN a.current_release END)`;

/** Whether a function both versions have does something else now: 'changed', null, or 'maybe' for a version made before its code was recorded. */
function codeOf(row) {
  return (name) => {
    const [was, now] = [row.from_function_code?.[name], row.function_code?.[name]];
    if (was && now) return was === now ? null : 'changed';
    return row.from_module === row.module ? null : 'maybe';
  };
}

/** One row of SQL, as { state, first, items }; null when nothing can be said of a decided change. */
function shape(row, open) {
  if (!row.seq) return open ? { state: 'unknown', first: false, items: [] } : null;
  const recorded = row.base_seq != null;
  if (!recorded && !open) return null;
  const first = recorded ? row.base_seq === 0 : row.current_release == null;
  if (!first && !row.from_seq) return null;
  const items = accessChanges(first ? null : row.from_declarations, row.declarations, { codeOf: codeOf(row) });
  return { state: items.length ? 'changes' : 'same', first, items };
}

/**
 * `sessions` are changes as the lists hold them: { id, app_id, status } and
 * the columns their head is read from. Answers a Map of id to
 *   { state: 'changes' | 'same' | 'unknown', first, items }
 * with no entry for a change of any other kind of app. `unknown` is an open
 * change whose version is not built yet. Never throws.
 */
async function forSessions(pool, sessions) {
  const out = new Map();
  if (!sessions.length) return out;
  const open = sessions.map((s) => OPEN.has(s.status));
  try {
    const { rows } = await pool.query(SQL, [
      sessions.map((s) => Number(s.id)), sessions.map((s) => Number(s.app_id)), sessions.map((s) => visualHeadForSession(s)), open,
    ]);
    const isOpen = new Map(sessions.map((s, i) => [Number(s.id), open[i]]));
    for (const row of rows) {
      const access = shape(row, isOpen.get(Number(row.id)));
      if (access) out.set(Number(row.id), access);
    }
  } catch (err) {
    log.warn('change-access', 'Could not read what changes do to access', { message: err.message });
  }
  return out;
}

/** The same for one change; null when there is nothing to say. */
async function forSession(pool, session) {
  return (await forSessions(pool, [session])).get(Number(session.id)) || null;
}

module.exports = { SQL, shape, forSessions, forSession };
