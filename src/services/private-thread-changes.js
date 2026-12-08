'use strict';

// 4 Dec 2026 (one thread, every step): the changes still going in one of a
// person's private threads with Homeroom bot, for the lines at the thread's
// head and for the bot's own turn there.
//
// A private thread used to stand for one thing: where it went (filed as
// request #N, posted on one), read off `private_threads.result_ref`, the
// first request filed from it. A thread can hold several changes, and each
// goes its own way, so its head now has one line for each change that is
// still going:
//
//   a plan waiting for them   the bot's card "Here is what I would build",
//                             not answered yet (an open `file_request` card
//                             said in the thread). Nothing is public yet.
//   a request                 one posted from the thread (a decided card with
//                             its request's number), or the request the
//                             thread was opened about. Where it stands is its
//                             stored work state, read as its track
//                             (homeroom-bot-track.js).
//   the thread's live draft   being changed in the editor, or up for a vote
//                             once they put it up (live-drafts.js).
//
// Each line says the step it is at (plan, build, vote, live: the head draws
// "Ask" before them, always done, since a line only exists once something
// was asked for) and whose turn it is. A change that went live keeps its line
// until the person next writes in the thread, then it goes.
//
// Nothing here is stored: every read derives the lines from the cards, the
// work states and the draft, so a line can never disagree with the request's
// own page.
//
// 8 Dec 2026 (#7529, a change's card in its part of the thread): each line
// also says where its part of the thread begins (`startId`, the message of
// its plan card, or the thread's root for the request it was opened about),
// so the thread draws the change's card there and holds it under its head
// while the reader is in that part. A change the bot is building says when
// this try began (`startedAt`) and, for the thread's own read, how long the
// bot's builds usually take (`typicalMinutes`, homeroom-bot-dm.js
// typicalMinutes: the median of its last 30 days), for the building card at
// the thread's foot.

const log = require('./logger');

// Lines one thread's head is given at most: the head folds past three, and a
// thread with more than this going is told about the newest.
const MAX_CHANGES = 12;
// A change that went live keeps its line until the person next writes in the
// thread: a message of theirs later than this after it went live, and the
// line goes (one written as it went live is not "after"). The bot's own news
// of it, said a moment later, is what the line stands beside.
const LIVE_GRACE_MS = 2 * 60 * 1000;
// And never longer than this: a thread nobody writes in again does not say
// "Live" for ever.
const LIVE_LINE_DAYS = 7;
// A plan nobody answered stops being a line once its card is this old: the
// card itself stays answerable until it expires (bot_cards.expires_at).
const PLAN_LINE_DAYS = 3;

/** The request's own page, the public thread a posted change has. */
function requestHref(slug, number) {
  return `#app/${encodeURIComponent(slug)}/dev/issues/${Number(number)}`;
}

/** The change's own page: the public thread of a draft put up for a vote. */
function proposalHref(slug, sessionId) {
  return `#app/${encodeURIComponent(slug)}/dev/proposals/${Number(sessionId)}`;
}

/**
 * Pure: the step a request is at and whose turn it is, from its track
 * (homeroom-bot-track.js trackOf), or from having none: a request the bot
 * has neither read nor queued is posted and not started. `held`: they posted
 * it without asking for it to be built (bot_request_holds).
 *
 *   step  'plan' | 'build' | 'vote' | 'live'
 *   turn  'you'       it waits for the person: a question, a plan to agree,
 *                     their approval, or a build that stopped
 *         'planning'  the bot is reading it or writing its plan
 *         'building'  the bot is building it, or its checks are running
 *         'waiting'   it waits for other people's votes
 *         'line'      it waits its turn (the queue, the project's limits)
 *         'paused'    their building time for the week is used up
 *         'posted'    posted, and nobody is building it
 *         'live'      it is live
 */
function standOf(track, { held = false } = {}) {
  // No track: the bot has neither read nor queued it (homeroom-bot-track.js
  // tracksForRequests answers only for those). It is posted, and nobody is
  // building it: held for its person's word, or on a project the bot does
  // not build on.
  if (!track) return { step: 'plan', turn: 'posted', busy: false };
  const stage = track.work?.stage || 'reading';
  const code = track.work?.line?.code || null;
  if (stage === 'live' || stage === 'going_live') return { step: 'live', turn: 'live', busy: stage === 'going_live' };
  if (stage === 'up_for_vote') return { step: 'vote', turn: track.waitingOn === 'you' ? 'you' : 'waiting', busy: false };
  if (stage === 'checking') return { step: 'build', turn: 'building', busy: true };
  if (stage === 'building') {
    if (track.held?.limit === 'allowance') return { step: 'build', turn: 'paused', busy: false };
    if (track.held || code === 'queued') return { step: 'build', turn: 'line', busy: false };
    // A person took it on (a claim, a change of their own): not the bot's.
    if (code === 'claimed') return { step: 'build', turn: 'waiting', busy: false };
    return { step: 'build', turn: 'building', busy: !!track.busy };
  }
  if (stage === 'waiting_for_you') return { step: 'plan', turn: 'you', busy: false };
  if (stage === 'stopped') return { step: track.proposalId || track.sessionId ? 'build' : 'plan', turn: 'you', busy: false };
  // reading, planning. Posted and held for their word comes first: the
  // stored state of a held request reads as "planning with you"
  // (work-state.js, the plan hold), which here is "posted, not started".
  if (held) return { step: 'plan', turn: 'posted', busy: false };
  if (track.held?.limit === 'allowance' || code === 'on_hold') return { step: 'plan', turn: 'paused', busy: false };
  // The bot waits for the plan they are working out in a thread about it.
  if (code === 'planning_with_you') return { step: 'plan', turn: 'you', busy: false };
  if (track.busy) return { step: 'plan', turn: 'planning', busy: true };
  // Not started and not in line (its line says "Not started yet"): nobody
  // is building it. Anything else waits its turn.
  if (stage === 'reading' && code === 'waiting' && !track.queue && !track.held) return { step: 'plan', turn: 'posted', busy: false };
  return { step: 'plan', turn: 'line', busy: false };
}

/**
 * Pure: whether a live change's line has gone. `since`: when it went live;
 * `theirNewest`: when the person last wrote in the thread (ms, 0 for never).
 * It goes once they write after it went live, and after LIVE_LINE_DAYS
 * whatever they did; one with no time to go by has none.
 */
function liveLineGone(since, theirNewest, now = Date.now()) {
  const at = since ? new Date(since).getTime() : NaN;
  if (!Number.isFinite(at)) return true;
  if (now - at > LIVE_LINE_DAYS * 24 * 60 * 60 * 1000) return true;
  return Number(theirNewest) > at + LIVE_GRACE_MS;
}

/** Pure: whether a request's track says it is over without going live. */
function ended(track) {
  return track?.work?.stage === 'closed';
}

// The thread's own cards that are a change: a plan still waiting for its
// answer, and one answered by posting its request. `$1` the person, `$2` the
// thread's root.
const CARDS_SQL = `
  SELECT c.id, c.status, c.title, c.issue_number, c.app_id, c.created_at, c.expires_at,
         c.message_id, a.slug, a.name
    FROM bot_cards c
    JOIN conversation_messages m ON m.id = c.message_id AND m.deleted_at IS NULL
    JOIN apps a ON a.id = c.app_id
   WHERE c.place = 'dm' AND c.user_id = $1 AND c.kind = 'file_request'
     AND (m.thread_root_id = $2 OR m.id = $2)
     AND ((c.status = 'open' AND c.expires_at > NOW()
           AND c.created_at > NOW() - make_interval(days => ${PLAN_LINE_DAYS}))
       OR (c.status = 'done' AND c.issue_number IS NOT NULL))
   ORDER BY c.id`;

// What the thread is: the project it is for and the request it was opened
// about, when `changesFor` is not handed them. `$1` its root, `$2` the person.
const THREAD_SQL = `
  SELECT p.about_kind, p.about_number, p.app_id, a.slug, a.name
    FROM private_threads p LEFT JOIN apps a ON a.id = p.app_id
   WHERE p.root_message_id = $1 AND p.user_id = $2`;

// Each request's title and whether it is still open: the platform's own
// record of it, else the row it was filed with. `$1` the project, `$2` the
// numbers.
const REQUESTS_SQL = `
  SELECT k.n, COALESCE(rq.title, i.title) AS title, COALESCE(rq.state, i.status) AS state
    FROM unnest($2::int[]) AS k(n)
    LEFT JOIN requests rq ON rq.app_id = $1 AND rq.number = k.n
    LEFT JOIN LATERAL (
      SELECT title, status FROM issues
       WHERE app_id = $1 AND github_issue_number = k.n ORDER BY id LIMIT 1
    ) i ON TRUE`;

/**
 * Where approval of the change `sessionId` stands for the person
 * (homeroom-bot-dm.js readyApproval): { waitingOn, more, needed, missing,
 * approved, last }, or null when it cannot be read. Never throws.
 */
async function approvalOf(pool, { sessionId, userId, deps = {} }) {
  try {
    const dm = deps.dm || require('./homeroom-bot-dm');
    if (typeof dm.readyApproval !== 'function') return null;
    const read = await dm.readyApproval(pool, sessionId, userId).catch(() => null);
    const a = read?.approval;
    if (!a) return null;
    return {
      waitingOn: (Array.isArray(a.waitingOn) ? a.waitingOn : []).map(String).slice(0, 3),
      more: Math.max(0, Number(a.more) || 0),
      needed: Math.max(0, Number(a.needed) || 0),
      missing: Math.max(0, Number(a.missing) || 0),
      approved: !!a.approved,
      last: !!a.last,
      against: !!a.against,
    };
  } catch {
    return null;
  }
}

/**
 * Pure (#7529): what a request the bot is building says of its clock, from
 * its track: when this try began (`startedAt`, ISO) and whether it is its
 * checks that run (`checking`). Nothing for a line that is not being built.
 */
function buildClockOf(track, stand) {
  if (!track || stand?.turn !== 'building') return {};
  const at = track.tryStartedAt || track.work?.since || track.since || null;
  const ms = at ? new Date(at).getTime() : NaN;
  return {
    ...(Number.isFinite(ms) ? { startedAt: new Date(ms).toISOString() } : {}),
    ...(track.work?.stage === 'checking' ? { checking: true } : {}),
  };
}

/**
 * The changes still going in `rootId`, the person's private thread, oldest
 * first: [{ key, kind: 'plan' | 'request' | 'draft', title, app: { slug,
 * name }, step, turn, busy, number?, href?, actionId?, sessionId?,
 * waitingOn?, more?, needed?, missing?, draftId?, changes?, pending?,
 * startId?, startedAt?, checking?, typicalMinutes? }].
 * `href` is the change's public thread, there only once it has one.
 * `startId` is the message its part of the thread begins at (#7529).
 * `thread` is the thread's own row when the caller has read it
 * ({ about_kind, about_number, app_id, slug, name }); else it is read here.
 * `timing`: also say how long the bot's builds usually take, on each line
 * it is building (the thread's own read; the lists and the bot's prompt do
 * without it). Never throws: a thread whose changes cannot be read has none,
 * and its head falls back to saying where the thread went.
 */
async function changesFor(pool, { user, rootId, thread = null, timing = false, deps = {} }) {
  const userId = Number(user?.id);
  const root = Number(rootId);
  if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(root) || root <= 0) return [];
  try {
    const out = [];
    const about = thread || (await pool.query(THREAD_SQL, [root, userId])).rows[0] || null;
    const { rows: cards } = await pool.query(CARDS_SQL, [userId, root]);
    // The requests the thread stands for, by project: its posted cards', and
    // the one it was opened about (the person works on it with the bot here).
    const requests = new Map();
    const note = (appId, slug, name, number, extra = {}) => {
      const n = Number(number);
      if (!appId || !slug || !Number.isInteger(n) || n <= 0) return;
      const key = `${slug}#${n}`;
      if (!requests.has(key)) requests.set(key, { appId: Number(appId), slug, name: name || slug, number: n, ...extra });
    };
    // Where each part of the thread begins: its plan card's message, or the
    // root for the request the thread was opened about.
    const startOf = (card) => (Number(card?.message_id) > 0 ? { startId: Number(card.message_id) } : {});
    if (about?.about_kind === 'request' && about.about_number && about.app_id && about.slug) {
      note(about.app_id, about.slug, about.name, about.about_number, { about: true, startId: root });
    }
    for (const card of cards) {
      if (card.status === 'done') note(card.app_id, card.slug, card.name, card.issue_number, { title: card.title || null, actionId: Number(card.id), ...startOf(card) });
    }
    for (const card of cards) {
      if (card.status !== 'open') continue;
      out.push({
        key: `plan:${Number(card.id)}`, kind: 'plan', title: card.title || '', app: { slug: card.slug, name: card.name || card.slug },
        step: 'plan', turn: 'you', busy: false, actionId: Number(card.id), ...startOf(card),
      });
    }
    if (requests.size) {
      const trackSvc = deps.track || require('./homeroom-bot-track');
      const byApp = new Map();
      for (const r of requests.values()) {
        if (!byApp.has(r.appId)) byApp.set(r.appId, []);
        byApp.get(r.appId).push(r);
      }
      // When they last wrote in the thread: a change that went live keeps
      // its line until they do.
      const { rows: [last] = [] } = await pool.query(
        `SELECT MAX(created_at) AS at FROM conversation_messages
          WHERE (thread_root_id = $1 OR id = $1) AND sender_id = $2 AND deleted_at IS NULL`, [root, userId],
      );
      const newest = last?.at ? new Date(last.at).getTime() : 0;
      for (const [appId, list] of byApp) {
        const numbers = list.map((r) => r.number);
        // One at a time: a single request is read whether or not the bot has
        // touched it yet (tracksForRequests), and a thread holds a handful.
        const tracks = new Map();
        for (const n of numbers) {
          const one = await trackSvc.tracksForRequests(pool, { appId, numbers: [n], deps });
          if (one.get(n)) tracks.set(n, one.get(n));
        }
        const [{ rows: known }, { rows: holds }] = await Promise.all([
          pool.query(REQUESTS_SQL, [appId, numbers]),
          pool.query(
            `SELECT issue_number FROM bot_request_holds
              WHERE app_id = $1 AND issue_number = ANY($2::int[]) AND lifted_at IS NULL`, [appId, numbers],
          ).catch(() => ({ rows: [] })),
        ]);
        const knownOf = new Map(known.map((i) => [Number(i.n), i]));
        const held = new Set(holds.map((h) => Number(h.issue_number)));
        for (const r of list) {
          const track = tracks.get(r.number) || null;
          const request = knownOf.get(r.number) || null;
          // Over without going live (closed, or its track says so): no line.
          const stand = standOf(track, { held: held.has(r.number) });
          if (ended(track) || (request?.state === 'closed' && stand.step !== 'live')) continue;
          if (stand.step === 'live' && !stand.busy && liveLineGone(track?.work?.since, newest)) continue;
          const line = {
            key: `request:${r.slug}#${r.number}`, kind: 'request',
            title: r.title || track?.title || request?.title || '',
            app: { slug: r.slug, name: r.name }, ...stand,
            number: r.number, href: requestHref(r.slug, r.number),
            ...(r.actionId ? { actionId: r.actionId } : {}),
            ...(r.startId ? { startId: r.startId } : {}),
            ...buildClockOf(track, stand),
          };
          // Up for a vote: who it still waits on, and how many approvals.
          const sessionId = Number(track?.proposalId) || null;
          if (stand.step === 'vote' && sessionId) {
            line.sessionId = sessionId;
            const approval = await approvalOf(pool, { sessionId, userId, deps });
            if (approval) {
              Object.assign(line, {
                waitingOn: approval.waitingOn, more: approval.more, needed: approval.needed, missing: approval.missing,
              });
              // Their own approval is still wanted: their turn. Given, it
              // waits on the others, unless somebody voted against it: then
              // it is theirs to answer or change.
              if (approval.missing > 0) line.turn = approval.approved && !approval.against ? 'waiting' : 'you';
            }
          }
          out.push(line);
        }
      }
    }
    // Oldest first: in the order their plan cards were made (a card's id),
    // the request the thread was opened about before them, the draft last.
    out.sort((a, b) => (Number(a.actionId) || 0) - (Number(b.actionId) || 0));
    const draftLine = await draftChange(pool, { userId, root, deps });
    if (draftLine) out.push(draftLine);
    const lines = out.slice(-MAX_CHANGES);
    // #7529: how long the bot's builds usually take, for the building card's
    // "About N minutes left", read once and only with something building.
    if (timing && lines.some((c) => c.turn === 'building' && c.startedAt)) {
      const minutes = await typicalBuildMinutes(pool, deps);
      if (minutes) for (const c of lines) if (c.turn === 'building' && c.startedAt) c.typicalMinutes = minutes;
    }
    return lines;
  } catch (err) {
    log.warn('private-thread-changes', 'Could not read a thread\'s changes', { rootId: root, err: err.message });
    return [];
  }
}

/**
 * #7529: about how many minutes the bot takes to build a change, as its DM
 * says it (homeroom-bot-dm.js typicalMinutes), or null when that cannot be
 * read. Never throws.
 */
async function typicalBuildMinutes(pool, deps = {}) {
  try {
    const dm = deps.dm || require('./homeroom-bot-dm');
    if (typeof dm.typicalMinutes !== 'function') return null;
    const n = Number(await dm.typicalMinutes(pool));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  } catch {
    return null;
  }
}

/**
 * The thread's live draft as a change, or null: being edited (step build,
 * nothing public), or up for a vote once they put it up (its proposal is its
 * public thread). A draft with nothing changed yet is no change, unless it
 * was opened for a plan (it has a title: the plan card's "Work on it in the
 * editor first").
 */
async function draftChange(pool, { userId, root, deps = {} }) {
  const liveDrafts = deps.liveDrafts || require('./live-drafts');
  const draft = await liveDrafts.forThread(pool, { userId, rootId: root, deps }).catch(() => null);
  if (!draft || !liveDrafts.editable(draft)) return null;
  const edits = Number(draft.edits) || 0;
  const proposed = !!draft.proposal_session_id && liveDrafts.proposalOpen(draft);
  const named = typeof draft.title === 'string' ? draft.title.trim() : '';
  if (!edits && !proposed && !named) return null;
  const list = edits && !named && typeof liveDrafts.editsOf === 'function'
    ? await liveDrafts.editsOf(pool, draft.id).catch(() => []) : [];
  const app = { slug: draft.app_slug, name: draft.app_name || draft.app_slug };
  const title = named || String(list[0]?.summary || '').trim() || `Changes to ${app.name}`;
  const line = {
    key: `draft:${Number(draft.id)}`, kind: 'draft', title, app, draftId: Number(draft.id), changes: edits,
    step: 'build', turn: 'editing', busy: false,
  };
  if (!proposed) return line;
  const sessionId = Number(draft.proposal_session_id);
  Object.assign(line, { step: 'vote', turn: 'waiting', sessionId, href: proposalHref(app.slug, sessionId), pending: Math.max(0, Number(draft.pending_edits) || 0) });
  const approval = await approvalOf(pool, { sessionId, userId, deps });
  if (approval) {
    Object.assign(line, {
      waitingOn: approval.waitingOn, more: approval.more, needed: approval.needed, missing: approval.missing,
    });
    if (approval.missing > 0 && (!approval.approved || approval.against)) line.turn = 'you';
  }
  return line;
}

// 4 Dec 2026: the list of every thread (All workshop threads, and a project's
// Workshop) placed each open private thread under Needs you, with Read, even
// when its head said it waited on somebody's vote or was being built. Each
// open thread now carries where its head stands (`head`, below), so the list
// places it by the one set of rules (frontend/src/features/ai/model.ts
// privateTask). The heads of the newest HEAD_MAX threads that hold a change
// are read; an older one keeps its row as it was.
const HEAD_MAX = 12;
// How many threads' heads are read at once.
const HEAD_BATCH = 4;

// Which of the person's threads `$2` hold anything a head line is made of: a
// plan card waiting or answered by posting, the request the thread was
// opened about, or a draft still worked on (CARDS_SQL, THREAD_SQL and
// live-drafts.js EDITABLE_SQL, loosened: changesFor decides the lines).
// `$1` the person.
const HEADS_SQL = `
  SELECT k.root
    FROM unnest($2::bigint[]) AS k(root)
   WHERE EXISTS (SELECT 1 FROM private_threads p
                  WHERE p.root_message_id = k.root AND p.user_id = $1 AND p.app_id IS NOT NULL
                    AND p.about_kind = 'request' AND p.about_number > 0)
      OR EXISTS (SELECT 1 FROM bot_cards c
                   JOIN conversation_messages m ON m.id = c.message_id AND m.deleted_at IS NULL
                  WHERE c.place = 'dm' AND c.user_id = $1 AND c.kind = 'file_request'
                    AND (m.thread_root_id = k.root OR m.id = k.root)
                    AND (c.status = 'open' OR (c.status = 'done' AND c.issue_number IS NOT NULL)))
      OR EXISTS (SELECT 1 FROM live_drafts d
                  WHERE d.user_id = $1 AND d.root_message_id = k.root
                    AND (d.state = 'open' OR (d.state = 'proposed' AND d.proposal_session_id IS NOT NULL)))`;

/** Pure: a head line as the list reads it: where it stands, never its title or links. */
function headLine(c) {
  const needed = Number(c?.needed) || 0;
  const names = Array.isArray(c?.waitingOn) ? c.waitingOn.filter(Boolean).map(String) : [];
  return {
    kind: c.kind,
    step: c.step,
    turn: c.turn,
    ...(c.busy ? { busy: true } : {}),
    ...(needed > 0 ? { needed, missing: Math.max(0, Number(c.missing) || 0) } : {}),
    ...(names.length ? { waitingOn: names } : {}),
    ...(Number(c?.more) > 0 ? { more: Number(c.more) } : {}),
  };
}

/**
 * The heads of the person's threads `rootIds` (newest first, as the list
 * reads them), as a Map of root id to its lines ([{ kind, step, turn, busy?,
 * needed?, missing?, waitingOn?, more? }], the head's order: oldest first).
 * A thread with no change going has no entry. Never throws: a head that
 * cannot be read is left out, and its row stays as it was.
 */
async function headsFor(pool, { user, rootIds, deps = {} }) {
  const out = new Map();
  const userId = Number(user?.id);
  const roots = [...new Set((rootIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!Number.isInteger(userId) || userId <= 0 || !roots.length) return out;
  try {
    const { rows } = await pool.query(HEADS_SQL, [userId, roots]);
    const some = new Set(rows.map((r) => Number(r.root)));
    const chosen = roots.filter((root) => some.has(root)).slice(0, HEAD_MAX);
    const read = deps.changesFor || changesFor;
    for (let i = 0; i < chosen.length; i += HEAD_BATCH) {
      const batch = chosen.slice(i, i + HEAD_BATCH);
      const lists = await Promise.all(batch.map((root) => read(pool, { user, rootId: root, deps })));
      batch.forEach((root, j) => {
        const lines = (lists[j] || []).map(headLine);
        if (lines.length) out.set(root, lines);
      });
    }
  } catch (err) {
    log.warn('private-thread-changes', 'Could not read the threads\' heads', { err: err.message });
  }
  return out;
}

/**
 * Pure: whether a thread with this head asks the person for something, as
 * the list decides it (model.ts privateTask): it has no change going, or one
 * is their turn, went live (news to read), or was posted and nobody started
 * it (theirs, rule 2b). Else it is under way: building, in line, or waiting
 * on other people's votes.
 */
function headAsks(head) {
  if (!Array.isArray(head) || !head.length) return true;
  return head.some((c) => c.turn === 'you' || c.turn === 'live' || c.turn === 'posted');
}

// The words each turn is said with to the model (the head's own are the
// client's: messages.json privateThread.turn.*).
const TURN_WORDS = Object.freeze({
  you: 'waiting for them',
  planning: 'you are planning it',
  building: 'being built',
  waiting: 'waiting for other people\'s votes',
  line: 'waiting its turn',
  paused: 'paused: their building time for the week is used up',
  posted: 'posted, and nobody is building it',
  editing: 'being changed in the editor',
  live: 'live',
});

/**
 * Pure: the changes going in the thread, as lines for the bot's turn there,
 * or [] with none. With more than one, a message that could be about any of
 * them is asked about rather than guessed.
 */
function promptLines(changes) {
  const list = (changes || []).filter((c) => c && c.title);
  if (!list.length) return [];
  const lines = list.map((c) => {
    const what = c.kind === 'plan' ? 'a plan you showed, not answered yet'
      : c.kind === 'draft' ? (c.step === 'vote' ? 'this thread\'s draft, up for a vote' : 'this thread\'s draft in the editor')
      : `request #${c.number}`;
    return `- "${String(c.title).slice(0, 120)}" on ${c.app?.name || 'its project'} (${what}): at the ${c.step} step, ${TURN_WORDS[c.turn] || c.turn}.`;
  });
  return [
    list.length === 1 ? 'One change is going in this thread:' : `${list.length} changes are going in this thread:`,
    ...lines,
    ...(list.length > 1 ? [
      'When their message could be about more than one of these and does not say which, do not guess: ask "Which change is that for?" with ask_questions, one answer for each change by its title and one more, "Something new".',
    ] : []),
  ];
}

/**
 * Pure: where a thread's head stands, for Homeroom bot's my_work answer
 * (ai-work.js privateSays), or null with nothing going: each turn once, in
 * the head's order.
 */
function headSays(head) {
  if (!Array.isArray(head) || !head.length) return null;
  return [...new Set(head.map((c) => TURN_WORDS[c.turn] || c.turn))].join('; ');
}

module.exports = {
  MAX_CHANGES,
  LIVE_GRACE_MS,
  LIVE_LINE_DAYS,
  PLAN_LINE_DAYS,
  standOf,
  liveLineGone,
  buildClockOf,
  typicalBuildMinutes,
  approvalOf,
  changesFor,
  draftChange,
  headsFor,
  headLine,
  headAsks,
  headSays,
  HEAD_MAX,
  promptLines,
  requestHref,
  proposalHref,
};
