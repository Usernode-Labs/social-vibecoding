'use strict';

// A suggestion a visitor sends from an app's own page.
//
// An app opened at its own address (its Homeroom link or a custom domain)
// gets a footer from the hosted bridge (public/usernode-bridge.js,
// __USERNODE_PLATFORM_LINK__). Its "Suggest an improvement" opens a text box
// there, and what the visitor writes is posted to
// POST /api/public/apps/:slug/suggestions (routes/public-api.js), with no
// account and no session: the one thing that page sends to Homeroom.
//
// It is filed as an ordinary request on the project, with nobody behind it:
//
//   - `requests.created_by` and `issues.created_by` are NULL, and its body
//     opens with a "**Source:**" line saying a visitor sent it. That line is
//     ours and comes first, so one typed into the suggestion is never read
//     as who filed it (routes/issues.js creatorFromSourceLine reads the
//     first).
//   - Its hold (bot_request_holds, user_id NULL) is written in the same
//     transaction as the request, so there is never one without the other.
//     While it stands the bot neither reads nor builds the request
//     (bot-loop.ts postedHoldSql). A member of the project lifts it from the
//     request's page ("Let the bot build it now", POST
//     …/issues/:number/bot-go) or by posting a plan on it, and is recorded
//     as the person the bot works for (homeroom_bot_requesters), so its
//     plan, its questions and its cost are somebody's who has an account.
//     Nothing else lifts it (private-threads.js liftPostedHold leaves a hold
//     with no person alone), so it is never built for nobody.
//   - Nobody it names with @ is told (no text is handed to the notices), and
//     no model reads it before that member's go: it is left out of the board
//     Homeroom bot is shown while it reads another request
//     (homeroom-bot-overlap.js), out of what a build's agent can list or
//     open (routes/internal.js), and out of the signed-out project page's
//     list (public-project.js), all through withoutWaiting / waiting below.
//
// What keeps a script from filling a board: an address's own limit
// (rate-limits.js publicSuggestionLimiter), a project's limits below (how
// many may wait for a member at once, and how many a day), the length
// limits, no links, and a field people never see that only a script fills
// in. Public projects only: the rule the public directory lists by
// (public-app-directory.js isPublicDirectoryApp), and only one anyone may
// take part in (collab_visibility 'public'): a project that keeps requests
// to the people it invited takes none from a stranger. One row in
// platform_settings switches the whole thing off (KEY_SWITCH = 'off').

const log = require('./logger');
const publicDirectory = require('./public-app-directory');

const KEY_SWITCH = 'visitor_suggestions';
const MIN_CHARS = 10;
const MAX_CHARS = 2000;
const TITLE_CHARS = 80;
/** A project's suggestions waiting for a member, at most. */
const MAX_WAITING = 20;
/** A project's suggestions in a day, at most, waiting or not. */
const MAX_A_DAY = 30;

/** The first line of a visitor's request, which says where it came from. */
const SOURCE_LINE = '**Source:** a visitor on the app\'s own page, with no Homeroom account';

const APP_COLUMNS = `a.id, a.slug, a.name, a.repo_url, a.self_hosted, a.moderation_suspended_at,
       a.view_visibility, a.collab_visibility, a.status`;

const REFUSALS = Object.freeze({
  too_short: { status: 400, error: `Say a little more: at least ${MIN_CHARS} characters.` },
  too_long: { status: 400, error: `Keep it under ${MAX_CHARS} characters.` },
  links: { status: 400, error: 'Links can\'t be sent from here. Describe it in words.' },
  not_found: { status: 404, error: 'App not found' },
  elsewhere: { status: 403, error: 'Suggestions are sent from the app\'s own page.' },
  full: { status: 429, error: 'This project has enough suggestions waiting for now. Try again another day.' },
  unavailable: { status: 503, error: 'That didn\'t work just now. Try again in a minute.' },
});

function refusal(code) {
  return { ok: false, code, ...REFUSALS[code] };
}

/**
 * What a visitor typed, as it is stored: line ends made one kind, control
 * characters gone, no more than two line breaks in a row, trimmed. Not a
 * string: ''.
 */
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// What counts as a link, read off the text as a renderer or a reader would
// take it (LINK_SHAPES, below). The request's page draws its words as
// markdown, so the markdown and HTML that make a link or a picture count,
// not only an address written out.
const LINK_SHAPES = [
  /[a-z][a-z0-9+.-]*:\/{1,2}/i, // a scheme: https://, ftp://, http:/
  /\b(?:mailto|javascript|vbscript|data|tel|sms|file|blob):\S/i, // a scheme with no slashes
  /(?:^|[\s("'[<])\/\/[a-z0-9]/i, // //name: the page's own scheme
  /\bwww\./i,
  /\b[a-z0-9-]+\.[a-z]{2,}\//i, // a bare name with a path
  /\b\d{1,3}(?:\.\d{1,3}){3}[:/]\S/, // a numbered address with a port or a path
  /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i, // an email address, which markdown links
  /\]\s*[([]/, // markdown: [words](address), ![picture](address), [words][ref]
  /^\s{0,3}\[[^\]\n]+\]:/m, // markdown: a reference's address
  /<\/?[a-z!][^<>]*>/i, // HTML, and <address> written as markdown links one
];

/**
 * Whether the text carries a link. Read three ways, so a link dressed up is
 * still one: as typed, with look-alike letters made plain and unseen
 * characters gone (full-width "ｈｔｔｐ：／／", a zero-width space inside a
 * name), and with percent signs decoded.
 */
function hasLink(text) {
  const typed = String(text);
  const plain = typed.normalize('NFKC').replace(/[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g, '');
  let decoded = plain;
  try { decoded = decodeURIComponent(plain); } catch { /* a stray percent sign: nothing to decode */ }
  return [typed, plain, decoded].some((read) => LINK_SHAPES.some((shape) => shape.test(read)));
}

/** The request's title: the suggestion's first line, cut at a word within TITLE_CHARS. */
function titleOf(text) {
  const first = String(text).split('\n')[0].replace(/\s+/g, ' ').trim();
  if (first.length <= TITLE_CHARS) return first;
  const cut = first.slice(0, TITLE_CHARS - 1);
  const atWord = cut.lastIndexOf(' ');
  return `${(atWord > TITLE_CHARS / 2 ? cut.slice(0, atWord) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}

function bodyOf(text) {
  return `${SOURCE_LINE}\n\n${text}`;
}

/** The text of `value` or the code of why it cannot be sent. */
function readText(value) {
  const text = cleanText(value);
  if (text.length < MIN_CHARS) return { code: 'too_short' };
  if (text.length > MAX_CHARS) return { code: 'too_long' };
  if (hasLink(text)) return { code: 'links' };
  return { text };
}

/** Whether suggestions are switched off for the whole platform. An unreadable switch is on. */
async function switchedOff(pool) {
  try {
    const { rows: [row] } = await pool.query('SELECT value FROM platform_settings WHERE key = $1', [KEY_SWITCH]);
    return String(row?.value || '').trim().toLowerCase() === 'off';
  } catch {
    return false;
  }
}

/** The project's row when it takes a visitor's suggestion, with its repository; else null. */
async function openApp(pool, slug, deps = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(String(slug || ''))) return null;
  if (await switchedOff(pool)) return null;
  const { rows: [app] } = await pool.query(`SELECT ${APP_COLUMNS} FROM apps a WHERE a.slug = $1`, [slug]);
  const github = deps.github || require('./github');
  const repo = app ? require('./repo-ref').ownerRepo(app.repo_url) : null;
  // A project that takes no requests answers as one that is not there.
  if (!publicDirectory.isPublicDirectoryApp(app) || app.collab_visibility !== 'public') return null;
  if (!repo || !github.isEnabled()) return null;
  return { app, repo, github };
}

/**
 * Whether the footer's box may send for `slug`: the same answer, false, for
 * a project that is private, unknown or takes none. Never throws.
 */
async function isOpen(pool, slug, deps = {}) {
  try {
    return !!(await openApp(pool, slug, deps));
  } catch (err) {
    log.warn('visitor-suggestions', 'Could not read whether a project takes suggestions', { err: err.message });
    return false;
  }
}

/**
 * Whether `origin` (a request's Origin header) is the app's own page: its
 * address on one of `appsDomains` (the apps domain, and the one apps are
 * moving off), or a custom domain of its own that is live.
 * No header at all is a client that is not a browser, which the limits
 * alone meet; a browser page elsewhere is refused, so no other site can
 * put this form on its own pages.
 */
async function fromOwnPage(pool, app, origin, { appsDomains = [] } = {}) {
  if (origin == null || origin === '') return true;
  let host;
  try {
    const url = new URL(String(origin));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  for (const domain of appsDomains) {
    const apps = String(domain || '').trim().toLowerCase();
    if (apps && host === `${app.slug}.${apps}`) return true;
  }
  const { rows } = await pool.query(
    'SELECT 1 FROM app_domains WHERE app_id = $1 AND hostname = $2 AND status = \'live\' LIMIT 1',
    [app.id, host],
  );
  return rows.length > 0;
}

/** Whether the project has room for one more: { waiting, today }. */
async function roomFor(pool, appId) {
  const { rows: [row] } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE h.lifted_at IS NULL AND r.state = 'open')::int AS waiting,
            COUNT(*) FILTER (WHERE h.created_at > NOW() - INTERVAL '1 day')::int AS today
       FROM bot_request_holds h
       JOIN requests r ON r.app_id = h.app_id AND r.number = h.issue_number
      WHERE h.app_id = $1 AND h.user_id IS NULL`,
    [appId],
  );
  return { waiting: Number(row?.waiting) || 0, today: Number(row?.today) || 0 };
}

/**
 * File what a visitor wrote on the app's own page as a request on `slug`.
 * Resolves { ok: true, number } or { ok: false, status, error, code }.
 * `origin`: the request's Origin header. Never throws.
 */
async function file(pool, { slug, text: raw, origin = null, appsDomains = [], deps = {} }) {
  try {
    const found = await openApp(pool, slug, deps);
    if (!found) return refusal('not_found');
    const { app, repo, github } = found;
    if (!(await fromOwnPage(pool, app, origin, { appsDomains }))) return refusal('elsewhere');
    const read = readText(raw);
    if (!read.text) return refusal(read.code);

    const title = titleOf(read.text);
    const body = bodyOf(read.text);
    // One transaction: the request, its hold and its row are stored together
    // or not at all, so there is never an open request from nobody that
    // nothing holds. One filing a project at a time, so two that arrive
    // together cannot both take the last place.
    const client = await pool.connect();
    let number = null;
    let issue = null;
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('visitor-suggestions:' || $1::text, 0))", [String(app.id)]);
      const room = await roomFor(client, app.id);
      if (room.waiting >= MAX_WAITING || room.today >= MAX_A_DAY) {
        await client.query('ROLLBACK');
        return refusal('full');
      }
      const created = await github.createIssue(repo.owner, repo.repo, { title, body, createdBy: null, db: client });
      number = Number(created?.number);
      if (!Number.isInteger(number) || number <= 0) throw new Error('invalid request number');
      const { rows: [held] } = await client.query(
        `INSERT INTO bot_request_holds (app_id, issue_number, user_id, root_message_id)
         VALUES ($1, $2, NULL, NULL)
         ON CONFLICT (app_id, issue_number) DO NOTHING
         RETURNING id`,
        [app.id, number],
      );
      if (!held) throw new Error('the request could not be held');
      ({ rows: [issue = null] } = await client.query(
        `INSERT INTO issues (app_id, github_issue_number, title, description, kind, payload, created_by)
         VALUES ($1, $2, $3, $4, 'general', $5, NULL) RETURNING id`,
        [app.id, number, title, read.text, JSON.stringify({ visitor: true })],
      ));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    await afterFiling(pool, { app, number, issueId: issue?.id || null, deps });
    log.info('visitor-suggestions', 'A visitor\'s suggestion was filed', { app: app.slug, number });
    return { ok: true, number, slug: app.slug };
  } catch (err) {
    log.error('visitor-suggestions', 'Could not file a visitor\'s suggestion', { slug: String(slug || '').slice(0, 100), err: err.message });
    return refusal('unavailable');
  }
}

/** Where it stands, who follows new requests, and the open screens. Never throws. */
async function afterFiling(pool, { app, number, issueId, deps = {} }) {
  try {
    await (deps.workState || require('./work-state')).touched(pool, [{ appId: app.id, issueNumber: number }]);
  } catch (err) {
    log.warn('visitor-suggestions', 'Could not record where a suggestion stands', { app: app.slug, number, err: err.message });
  }
  try {
    // No text: nobody a visitor names with @ is told.
    const notifications = deps.notifications || require('./notifications');
    Promise.resolve(notifications.notifyIssueFiled?.(pool, { appId: app.id, issueNumber: number, authorId: null, text: '' }))
      .catch(() => {});
  } catch { /* the request is on the board either way */ }
  try {
    (deps.ws || require('./ws')).pushIssueUpdate?.({ action: 'created', appSlug: app.slug, appId: app.id, issueId, kind: 'general' });
  } catch { /* an open screen reads it on its next refresh */ }
}

/**
 * The requests among `numbers` on `appId` a visitor sent:
 * Map(number → { held }), `held` while a member's go is still awaited.
 * Never throws: a failed read is none.
 */
async function among(pool, { appId, numbers }) {
  const list = [...new Set((numbers || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const out = new Map();
  if (!appId || !list.length) return out;
  try {
    const { rows } = await pool.query(
      `SELECT issue_number, lifted_at IS NULL AS held FROM bot_request_holds
        WHERE app_id = $1 AND user_id IS NULL AND issue_number = ANY($2::int[])`,
      [Number(appId), list],
    );
    for (const r of rows) out.set(Number(r.issue_number), { held: r.held === true });
  } catch (err) {
    log.warn('visitor-suggestions', 'Could not read which requests a visitor sent', { appId: Number(appId), err: err.message });
  }
  return out;
}

/**
 * The numbers of `appId`'s requests a visitor sent that no member has
 * started: a Set. Throws when it cannot be read, so a caller that keeps
 * their words from somebody decides what a failed read means.
 */
async function waiting(pool, appId) {
  const id = Number(appId);
  if (!Number.isSafeInteger(id) || id <= 0) return new Set();
  const { rows } = await pool.query(
    'SELECT issue_number FROM bot_request_holds WHERE app_id = $1 AND user_id IS NULL AND lifted_at IS NULL',
    [id],
  );
  return new Set(rows.map((r) => Number(r.issue_number)));
}

/**
 * `issues` (each with a `number`) less the ones a visitor sent that no
 * member has started. What Homeroom bot and every build's agent are handed
 * of a project's board goes through here (homeroom-bot-overlap.js,
 * routes/internal.js), and so does the signed-out project page's list
 * (public-project.js): a stranger's words reach a model, or a page anyone
 * can open, only after a member has read them. Throws when it cannot be
 * read.
 */
async function withoutWaiting(pool, appId, issues) {
  const list = Array.isArray(issues) ? issues : [];
  if (!list.length) return list;
  const held = await waiting(pool, appId);
  return held.size ? list.filter((issue) => !held.has(Number(issue?.number))) : list;
}

/**
 * Whether Homeroom bot builds on `app` at all: a project it is not paused
 * on (homeroom-bot-live.js appsScope, the same answer whether the bot is
 * switched on this minute, and on a staging copy, where it never runs: the
 * hold then simply waits for it). Never throws: false.
 */
async function botBuildsOn(pool, app, deps = {}) {
  try {
    const settings = await (deps.botSvc || require('./homeroom-bot')).readSettings(pool);
    const live = deps.live || require('./homeroom-bot-live');
    return live.inScope(live.appsScope(settings), app?.slug) === true;
  } catch (err) {
    log.warn('visitor-suggestions', 'Could not read whether the bot builds here', { err: err.message });
    return false;
  }
}

/**
 * Whether `user` is offered "Let the bot build it now" on a visitor's
 * suggestion on `app`: they may start one (mayStart) and Homeroom bot
 * builds on the project. Never throws.
 */
async function mayOffer(pool, app, user, deps = {}) {
  return (await mayStart(pool, app, user)) && botBuildsOn(pool, app, deps);
}

/**
 * Whether `user` may tell Homeroom bot to build a visitor's suggestion on
 * `app`: a member of the project, its creator, or an admin. Never throws.
 */
async function mayStart(pool, app, user) {
  if (!app?.id || !user?.id) return false;
  if (user.isAdmin) return true;
  try {
    const { rows: [row] } = await pool.query(
      `SELECT (a.created_by = $2
               OR EXISTS (SELECT 1 FROM community_members m
                           WHERE m.community_id = a.community_id AND m.user_id = $2)) AS may
         FROM apps a WHERE a.id = $1`,
      [Number(app.id), Number(user.id)],
    );
    return row?.may === true;
  } catch (err) {
    log.warn('visitor-suggestions', 'Could not read who may start a suggestion', { appId: Number(app.id), err: err.message });
    return false;
  }
}

/**
 * "Let the bot build it now" on a visitor's suggestion, by a member: its
 * hold is lifted, once (a second tap finds none), `user` becomes the person
 * Homeroom bot works for on it, and the bot is asked to look again.
 * Resolves { lifted: 0 | 1 }, with `refused` (the bot's own refusal:
 * status, error, code) when the bot is kept from them. Never throws.
 */
async function start(pool, { app, issueNumber, user, deps = {} }) {
  const n = Number(issueNumber);
  if (!app?.id || !user?.id || !Number.isSafeInteger(n) || n <= 0) return { lifted: 0 };
  let held = null;
  try {
    // Most requests are nobody's suggestion: one small read says so.
    if (!(await waiting(pool, app.id)).has(n)) return { lifted: 0 };
    if (!(await mayOffer(pool, app, user, deps))) return { lifted: 0 };
    // The door every start of the bot's work asks first (a new thread,
    // Build it): a person the bot is kept from starts nothing here either,
    // and is told why.
    const locked = await (deps.verified || require('./homeroom-bot-verified')).refusalFor(pool, user, { botSvc: deps.botSvc });
    if (locked) return { lifted: 0, refused: locked };
    ({ rows: [held = null] } = await pool.query(
      `UPDATE bot_request_holds SET lifted_at = NOW(), lifted_by = 'go'
        WHERE app_id = $1 AND issue_number = $2 AND user_id IS NULL AND lifted_at IS NULL
        RETURNING id`,
      [Number(app.id), n],
    ));
    if (!held) return { lifted: 0 };
    // Theirs from here: the bot's plan and questions go to them. A request
    // somebody is already recorded for keeps that person.
    await pool.query(
      `INSERT INTO homeroom_bot_requesters (app_id, issue_number, user_id, issue_title, asked_text)
       SELECT $1, $2, $3, LEFT(r.title, 300),
              (SELECT LEFT(NULLIF(BTRIM(i.description), ''), 2000) FROM issues i
                WHERE i.app_id = $1 AND i.github_issue_number = $2 ORDER BY i.id DESC LIMIT 1)
         FROM requests r WHERE r.app_id = $1 AND r.number = $2
       ON CONFLICT (app_id, issue_number) DO NOTHING`,
      [Number(app.id), n, Number(user.id)],
    );
  } catch (err) {
    // Not started: the hold stands again, so the button still works.
    if (held) await pool.query('UPDATE bot_request_holds SET lifted_at = NULL, lifted_by = NULL WHERE id = $1', [held.id]).catch(() => {});
    log.warn('visitor-suggestions', 'Could not start a visitor\'s suggestion', { appId: Number(app.id), issueNumber: n, err: err.message });
    return { lifted: 0 };
  }
  log.info('visitor-suggestions', 'A member started a visitor\'s suggestion', { appId: Number(app.id), issueNumber: n, userId: Number(user.id) });
  try {
    await (deps.workState || require('./work-state')).touched(pool, [{ appId: Number(app.id), issueNumber: n }]);
  } catch { /* the sweep corrects the row */ }
  try {
    await (deps.lane || require('../workflow/platform.ts')).botRefresh(Number(app.id));
  } catch (err) {
    log.warn('visitor-suggestions', 'Could not ask the bot to look again', { err: err.message });
  }
  return { lifted: 1 };
}

module.exports = {
  file, isOpen, start, among, mayStart, mayOffer, waiting, withoutWaiting, fromOwnPage, roomFor,
  cleanText, hasLink, titleOf, bodyOf, readText,
  KEY_SWITCH, MIN_CHARS, MAX_CHARS, TITLE_CHARS, MAX_WAITING, MAX_A_DAY, SOURCE_LINE, REFUSALS,
};
