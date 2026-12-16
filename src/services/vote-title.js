'use strict';

// A vote to close or reopen a request is named by its data, not by the title
// stored when it was filed (15 Dec 2026). Votes filed before that day were
// stored as `Close issue #12: "…"`, later ones as `Close request #13: "…"`;
// both carry the request's number and title in their payload, so every
// place that shows one draws it from there and old and new read alike.
//
// The client draws it with the catalog (changes:governance.title.closeIssue
// and .reopenIssue, frontend/src/lib/vote-title.ts) from the `voteTitle`
// facts a row carries. A surface the server writes for itself, with no
// catalog to read (the weekly "what shipped" line, Homeroom bot's own
// reading of a list), writes the same words in English (`voteTitleText`).
// A vote whose payload lacks the number or the title keeps its stored one.

const KINDS = Object.freeze({ close_issue: 'close', reopen_issue: 'reopen' });
const TITLE_MAX = 300;

/**
 * `{ kind: 'close' | 'reopen', number, title }` for a vote to close or reopen
 * a request whose payload names both, else null.
 */
function voteTitleFacts(kind, payload) {
  const which = KINDS[kind];
  if (!which) return null;
  const p = payload && typeof payload === 'object' ? payload : {};
  const number = Number(p.issueNumber);
  const title = typeof p.issueTitle === 'string' ? p.issueTitle.trim().slice(0, TITLE_MAX) : '';
  if (!Number.isInteger(number) || number <= 0 || !title) return null;
  return { kind: which, number, title };
}

/** The row's `voteTitle` field, spread into a row shape: `{}` when it has none. */
function voteTitleField(kind, payload) {
  const facts = voteTitleFacts(kind, payload);
  return facts ? { voteTitle: facts } : {};
}

/**
 * The vote's title in English, from its data: the catalog's words
 * (changes:governance.title.closeIssue / reopenIssue). `stored` when the
 * payload lacks the number or the title, or the row is another kind.
 */
function voteTitleText(kind, payload, stored) {
  return voteTitleTextOf(voteTitleFacts(kind, payload), stored);
}

// The SQL below is written out as constants, not built by a function, so
// scripts/check-sql.js can follow each one into the queries that use it
// (`voteTitles.VOTE_TITLE_SQL`, as it follows `aiWork.VISIBLE_APP_WHERE`)
// and check them against the schema. Each reads the vote as `i` (an
// `issues` row); a query that names it otherwise reads it in a subselect.

/**
 * The `voteTitle` facts of the `issues` row `i`, as jsonb: `{ kind, number,
 * title }` for a vote to close or reopen a request whose payload names both,
 * else NULL. The same test as `voteTitleFacts`.
 */
const VOTE_TITLE_SQL = `(CASE WHEN i.kind IN ('close_issue', 'reopen_issue')
          AND (i.payload->>'issueNumber') ~ '^[1-9][0-9]{0,8}$'
          AND COALESCE(BTRIM(i.payload->>'issueTitle'), '') <> ''
     THEN jsonb_build_object(
            'kind', CASE i.kind WHEN 'close_issue' THEN 'close' ELSE 'reopen' END,
            'number', (i.payload->>'issueNumber')::int,
            'title', LEFT(BTRIM(i.payload->>'issueTitle'), ${TITLE_MAX}))
   END)`;

/**
 * The vote's title in English from its data, as `voteTitleText` writes it,
 * else its stored title: for a line the server writes itself (the
 * Workshop's weekly "what shipped" line).
 */
const VOTE_TITLE_TEXT_SQL = `(CASE WHEN i.kind IN ('close_issue', 'reopen_issue')
          AND (i.payload->>'issueNumber') ~ '^[1-9][0-9]{0,8}$'
          AND COALESCE(BTRIM(i.payload->>'issueTitle'), '') <> ''
     THEN CASE i.kind WHEN 'close_issue' THEN 'Close' ELSE 'Reopen' END
          || ' request #' || ((i.payload->>'issueNumber')::int)::text
          || ': "' || LEFT(BTRIM(i.payload->>'issueTitle'), ${TITLE_MAX}) || '"'
     ELSE i.title::text END)`;

/**
 * The `voteTitle` facts of the vote a decision thread `t` (a `threads` row)
 * holds, as jsonb, or NULL. A vote to reopen has a thread of its own (schema
 * `issue_thread_id`), whose title is a copy of the vote's stored one; a vote
 * to close joins its request's thread and names nothing there.
 */
const THREAD_VOTE_TITLE_SQL = `(SELECT ${VOTE_TITLE_SQL}
     FROM issues i
    WHERE t.kind = 'decision' AND i.thread_id = t.id
      AND i.kind IN ('close_issue', 'reopen_issue')
    ORDER BY i.id LIMIT 1)`;

/**
 * A thread row's `voteTitle` field, from the `vote_title` column
 * `THREAD_VOTE_TITLE_SQL` reads: only when the row is named by its thread's own
 * title (no request or change of its own names it), else `{}`.
 */
function threadVoteTitleField(row) {
  if (!row || row.request_title || row.change_title) return {};
  return sqlVoteTitleField(row.vote_title);
}

/** `{ voteTitle }` from the jsonb `VOTE_TITLE_SQL` read, or `{}`. */
function sqlVoteTitleField(v) {
  if (!v || typeof v !== 'object') return {};
  const facts = voteTitleFacts(v.kind === 'close' ? 'close_issue' : v.kind === 'reopen' ? 'reopen_issue' : null,
    { issueNumber: v.number, issueTitle: v.title });
  return facts ? { voteTitle: facts } : {};
}

/** English words for `facts` (a row's `voteTitle`), else `stored`, unchanged. */
function voteTitleTextOf(facts, stored) {
  const f = facts && typeof facts === 'object'
    ? voteTitleFacts(facts.kind === 'close' ? 'close_issue' : facts.kind === 'reopen' ? 'reopen_issue' : null,
      { issueNumber: facts.number, issueTitle: facts.title })
    : null;
  if (!f) return stored;
  return `${f.kind === 'close' ? 'Close' : 'Reopen'} request #${f.number}: "${f.title}"`;
}

module.exports = {
  voteTitleFacts,
  voteTitleField,
  voteTitleText,
  voteTitleTextOf,
  threadVoteTitleField,
  sqlVoteTitleField,
  // Spelled out, not shorthand: scripts/check-sql.js follows each into the
  // queries that read it.
  VOTE_TITLE_SQL: VOTE_TITLE_SQL,
  VOTE_TITLE_TEXT_SQL: VOTE_TITLE_TEXT_SQL,
  THREAD_VOTE_TITLE_SQL: THREAD_VOTE_TITLE_SQL,
};
