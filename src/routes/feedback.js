const crypto = require('crypto');
const express = require('express');
const { Router } = require('express');
const log = require('../services/logger');
const llm = require('../services/llm');
const limits = require('../services/limits');
const github = require('../services/github');
const { announceIssueCreated, findAppByRepo } = require('../services/issue-announce');
const appAccess = require('../services/app-access');
const communities = require('../services/communities');
const { placeBounty } = require('../services/bounties');
const { kudosParked } = require('../services/kudos-parked');
const { getPool } = require('../db/pool');
const { sniffImageType, sniffVideoType } = require('../services/attachments');
const { feedbackTitleLimiter, feedbackSubmitLimiter, issueScreenshotLimiter, feedbackVideoLimiter } = require('../middleware/rate-limits');
const challengeScorer = require('../services/topochain/challenge-scorer');
const { SELF_APP_SQL: MY_FEEDBACK_SELF_APP_SQL, repoMatches } = require('../services/topochain/feedback-links');
const repoRef = require('../services/repo-ref');
// #11 (WP3): the platform issue and its receipt, shared with the Homeroom
// bot's report_problem, which files through the service rather than here.
const { parseGitHubRepo, createPlatformIssue, recordFeedbackReport } = require('../services/feedback-reports');
// #4194: the description may be as long as a GitHub issue body allows, less
// the room the lines this route adds around it need.
const { GITHUB_ISSUE_BODY_MAX, FEEDBACK_DESCRIPTION_MAX } = require('../services/issue-body-limit');
const { editInfo, readEditInfo, saveFeedbackEdit } = require('../services/feedback-edit');
const { pushIssueUpdate } = require('../services/ws');
const { snippet } = require('../services/app-chat');

const IS_STAGING = process.env.USERNODE_ENV === 'staging';

// #683: feedback-modal screenshot attachments. Uploads are raw bytes
// (application/octet-stream — deliberately sidesteps the global 100 KB
// express.json() parser, same reasoning as conversation attachments), sniffed
// to PNG/JPEG by magic bytes, capped at 4 MB, and stored bytea-in-Postgres
// (issue_screenshots). At filing time POST /api/feedback links the row to
// the created issue and appends the public embed line the coding agents
// and GitHub's camo proxy can fetch (GET /issue-images/:id).
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const SCREENSHOT_ID_RE = /^[a-f0-9]{32}$/;
// #7215: the slug of the project whose page the person was on. The client
// sends it for platform feedback too; anything else is ignored silently.
const ABOUT_APP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

// Pure (exported for tests): validate an uploaded screenshot body.
// Returns { ok: true, contentType } or { ok: false, error }.
function validateScreenshotUpload(data) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    return { ok: false, error: 'Empty upload' };
  }
  if (data.length > MAX_SCREENSHOT_BYTES) {
    return {
      ok: false,
      error: `Screenshot too large (max ${Math.round(MAX_SCREENSHOT_BYTES / 1024 / 1024)} MB)`,
    };
  }
  const contentType = sniffImageType(data);
  if (contentType !== 'image/png' && contentType !== 'image/jpeg') {
    return { ok: false, error: 'Screenshot must be a PNG or JPEG image' };
  }
  return { ok: true, contentType };
}

// Pure (exported for tests): the exact markdown suffix appended to the
// issue body for an attached screenshot. `fragment` is its pin's (#4482,
// pinFragment below), or nothing.
function buildScreenshotEmbed(id, domain, fragment = '') {
  return `\n\n**Screenshot:**\n![Screenshot](https://${domain}/issue-images/${id}${fragment})`;
}

// #3027: how many images one feedback submit may carry ("one before saving
// and one after saving", with room for a third). Enforced here, on the ids
// the server itself validates; the dialog's own limit is only a courtesy.
// Each image is still its own ≤4 MB upload under issueScreenshotLimiter, so
// this bounds the issue body and the per-submit lookup, not upload volume.
const MAX_SCREENSHOTS_PER_ISSUE = 3;

// Pure (exported for tests): the image ids a POST /api/feedback body asks to
// attach. `screenshotIds` is the array the dialog sends; `screenshotId` is
// the single id every client sent before #3027, which an outbox entry queued
// back then still carries — both are accepted and merged, and both count
// toward the one limit. The count is taken from the raw array BEFORE dedupe,
// so padding with repeats cannot slip a long array through, and no element
// is examined once the array is known to be too long.
// Returns { ok: true, ids } (deduped, in order) or { ok: false, error }.
function parseScreenshotIds(body) {
  const b = body || {};
  const ids = [];
  const tooMany = { ok: false, error: `You can attach at most ${MAX_SCREENSHOTS_PER_ISSUE} images` };
  if (b.screenshotIds !== undefined && b.screenshotIds !== null) {
    if (!Array.isArray(b.screenshotIds)) return { ok: false, error: 'screenshotIds must be an array' };
    if (b.screenshotIds.length > MAX_SCREENSHOTS_PER_ISSUE) return tooMany;
    for (const sid of b.screenshotIds) {
      if (typeof sid !== 'string' || !SCREENSHOT_ID_RE.test(sid)) {
        return { ok: false, error: 'Invalid screenshotId' };
      }
      ids.push(sid);
    }
  }
  if (b.screenshotId !== undefined && b.screenshotId !== null && b.screenshotId !== '') {
    if (typeof b.screenshotId !== 'string' || !SCREENSHOT_ID_RE.test(b.screenshotId)) {
      return { ok: false, error: 'Invalid screenshotId' };
    }
    ids.push(b.screenshotId);
  }
  const unique = [...new Set(ids)];
  if (unique.length > MAX_SCREENSHOTS_PER_ISSUE) return tooMany;
  return { ok: true, ids: unique };
}

// Pure (exported for tests): the issue-body suffix for every attached image.
// One image keeps the exact pre-#3027 line, so an issue with one screenshot
// reads as it always has; several are numbered under one heading, in the
// order they were attached. `pins` (#4482) maps an id to its pins; that
// image's link carries them as its fragment, each note with its share of the
// budget among all of the request's pins.
function buildScreenshotsEmbed(ids, domain, pins = null) {
  if (!Array.isArray(ids) || ids.length === 0) return '';
  let total = 0;
  if (pins) for (const list of pins.values()) total += list.length;
  const budget = Math.floor(PIN_NOTE_ENCODED_MAX / Math.max(1, total));
  const fragment = (id) => (pins && pins.has(id) ? pinsFragment(pins.get(id), budget) : '');
  if (ids.length === 1) return buildScreenshotEmbed(ids[0], domain, fragment(ids[0]));
  const lines = ids.map((id, i) => `![Screenshot ${i + 1}](https://${domain}/issue-images/${id}${fragment(id)})`);
  return `\n\n**Screenshots:**\n${lines.join('\n')}`;
}

// #4482: a C comment's pin, kept as data on its screenshot instead of drawn
// into it, so the request's page can show the page clean or with the comment
// on it. It rides on the image's link as the URL's fragment,
//
//   ![Screenshot](https://<domain>/issue-images/<id>#pin=0.4213,0.318&note=Make%20it%20bigger)
//
// which never reaches a server: GitHub's image proxy, the coding agents and
// GET /issue-images/:id all see the plain picture, and the comment's words
// are in the body for them. The same rule as
// frontend/src/features/comment-pin/pin-data.ts `pinsFragment`, which reads
// it back; tests/comment-pin.test.js holds the two together. A request made
// of several comments numbers them, and a picture with several of their pins
// carries each in turn: `#pin=x,y&n=1&note=…&pin=x,y&n=2&note=…`.
//
// A post carries `screenshotPins: [{ id, x, y, n?, note? }]`, up to
// MAX_PINS_PER_ISSUE: `id` one of the attached screenshotIds (several pins
// may share one), `x` and `y` fractions of the picture, `n` the comment's
// number when there are several, `note` its words. The notes share what the
// body's reserve has room for (FEEDBACK_BODY_RESERVE), PIN_NOTE_ENCODED_MAX
// in all; eight pins keep the whole fragment, with every other line the
// route adds, inside it.
const MAX_PINS_PER_ISSUE = 8;
const PIN_NOTE_MAX = 280;
const PIN_NOTE_ENCODED_MAX = 600;

function encodePinNote(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function fitPinNote(text, budget = PIN_NOTE_ENCODED_MAX) {
  const chars = Array.from(String(text || '').replace(/\s+/g, ' ').trim());
  let note = chars.length > PIN_NOTE_MAX ? `${chars.slice(0, PIN_NOTE_MAX - 1).join('').trimEnd()}\u2026` : chars.join('');
  while (note && encodePinNote(note).length > budget) {
    note = `${Array.from(note).slice(0, -2).join('').trimEnd()}\u2026`;
  }
  return note;
}

// Pure (exported for tests): the fragment for a picture's pins, `#`
// included; `budget` is each note's encoded length.
function pinsFragment(pins, budget = Math.floor(PIN_NOTE_ENCODED_MAX / Math.max(1, pins.length))) {
  if (!pins.length) return '';
  const round4 = (v) => Math.round(Math.max(0, Math.min(1, v)) * 10000) / 10000;
  return `#${pins.map((pin) => {
    const note = fitPinNote(pin.note, budget);
    const n = Number.isInteger(pin.n) && pin.n > 0 ? `&n=${pin.n}` : '';
    return `pin=${round4(pin.x)},${round4(pin.y)}${n}${note ? `&note=${encodePinNote(note)}` : ''}`;
  }).join('&')}`;
}

// Pure (exported for tests): the fragment for one pin, `#` included.
function pinFragment(pin) {
  return pinsFragment([pin]);
}

// Pure (exported for tests): the pins a POST /api/feedback body puts on its
// screenshots. Returns { ok: true, pins } (a Map of id to its pins, each
// { x, y, n, note }, in the order sent; empty when there are none) or
// { ok: false, error }.
function parseScreenshotPins(body, screenshotIds) {
  const raw = (body || {}).screenshotPins;
  const pins = new Map();
  if (raw === undefined || raw === null) return { ok: true, pins };
  if (!Array.isArray(raw)) return { ok: false, error: 'screenshotPins must be an array' };
  if (raw.length > MAX_PINS_PER_ISSUE) return { ok: false, error: `A request carries at most ${MAX_PINS_PER_ISSUE} pins` };
  const ids = new Set(screenshotIds || []);
  for (const p of raw) {
    if (!p || typeof p !== 'object' || !ids.has(p.id)) {
      return { ok: false, error: 'A pin must be on an attached screenshot' };
    }
    const inside = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
    if (!inside(p.x) || !inside(p.y)) return { ok: false, error: 'A pin must be on the picture' };
    if (p.note !== undefined && p.note !== null && typeof p.note !== 'string') {
      return { ok: false, error: 'A pin note must be text' };
    }
    if (typeof p.note === 'string' && p.note.length > FEEDBACK_DESCRIPTION_MAX) {
      return { ok: false, error: 'A pin note is too long' };
    }
    if (p.n !== undefined && p.n !== null && !(Number.isInteger(p.n) && p.n > 0 && p.n <= 99)) {
      return { ok: false, error: 'A pin number must be a small whole number' };
    }
    if (!pins.has(p.id)) pins.set(p.id, []);
    pins.get(p.id).push({ x: p.x, y: p.y, n: p.n || null, note: p.note || '' });
  }
  return { ok: true, pins };
}

// #3940: feedback-modal video attachments. Same shape as the screenshots
// above, with three differences the medium forces: the cap is 50 MB
// (a screen recording has no reasonable smaller ceiling), the types are
// sniffed to MP4/WebM/MOV by magic bytes, and the issue-body embed is a
// plain markdown LINK, not an image — GitHub renders external <video> as
// an anchor anyway, and the in-app topic view turns the link into an
// inline player (PlatformMarkdown.render). One clip per issue; the client
// picks at most one and the server accepts exactly one.
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_ID_RE = SCREENSHOT_ID_RE;

// Pure (exported for tests): validate an uploaded clip's bytes. Returns
// { ok: true, contentType } or { ok: false, error }.
function validateVideoUpload(data) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    return { ok: false, error: 'Empty upload' };
  }
  if (data.length > MAX_VIDEO_BYTES) {
    return {
      ok: false,
      error: `Video too large (max ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)} MB)`,
    };
  }
  const contentType = sniffVideoType(data);
  if (!contentType) {
    return { ok: false, error: 'Video must be an MP4, WebM or MOV clip' };
  }
  return { ok: true, contentType };
}

// Pure (exported for tests): the exact markdown suffix appended to the
// issue body for an attached clip. Empty when there is none, like the
// screenshots' suffix.
function buildVideoEmbed(id, domain) {
  if (!id) return '';
  return `\n\n**Video:**\n[Video recording](https://${domain}/issue-videos/${id})`;
}

// Pure (exported for tests): the clip id a POST /api/feedback body asks to
// attach — a single id, or none. Returns { ok: true, id: string|null }
// or { ok: false, error }.
function parseVideoId(body) {
  const id = (body || {}).videoId;
  if (id === undefined || id === null || id === '') return { ok: true, id: null };
  if (typeof id !== 'string' || !VIDEO_ID_RE.test(id)) {
    return { ok: false, error: 'Invalid videoId' };
  }
  return { ok: true, id };
}

// #685: app-provided state snapshots ("Include app state" checkbox).
// The bridge caps the serialized snapshot at 32,768 chars client-side;
// 40,000 is a defensive server ceiling on what the request may carry. Since
// #4194 the description may use most of GitHub's 65,536-char body by itself,
// so the snapshot is fitted into whatever is left (fitPageState below)
// rather than assumed to fit.
const MAX_PAGE_STATE_CHARS = 40000;

// #4194: the title is named from the start of the description. A long report
// says what it is about in its first paragraphs, and the naming call is
// billable, so neither the live preview nor the submit-time call sends more.
// The dialog's preview sends at most this much (feedback-controller.js).
const TITLE_SOURCE_MAX = 2000;

// Smallest snapshot worth keeping once it has to be cut to fit: below this
// it says nothing, and the snapshot is left out instead.
const MIN_PAGE_STATE_CHARS = 200;

// Pure (exported for tests): the snapshot embed that fits beside `fixedBody`
// within GitHub's body limit. Returns '' when there is no snapshot or no
// useful room for one; a snapshot that had to be cut says so in its summary.
function fitPageState(fixedBody, pageState, truncated, max = GITHUB_ISSUE_BODY_MAX) {
  if (!pageState) return '';
  const whole = buildPageStateEmbed(pageState, truncated);
  if (fixedBody.length + whole.length <= max) return whole;
  const overhead = buildPageStateEmbed('', true).length;
  const room = max - fixedBody.length - overhead;
  if (room < MIN_PAGE_STATE_CHARS) return '';
  return buildPageStateEmbed(pageState.slice(0, room), true);
}

// The 400 for a body that would still be over GitHub's limit. The
// description cap leaves room for the lines this route adds, so this is a
// backstop; it names the numbers rather than trimming the report.
function bodyTooLong(res, body) {
  return res.status(400).json({
    error: `This report comes to ${body.length} characters with its attachments, over GitHub's `
      + `${GITHUB_ISSUE_BODY_MAX}-character limit. Shorten it by at least `
      + `${body.length - GITHUB_ISSUE_BODY_MAX} characters.`,
  });
}

// The issue is already filed. Losing the optional edit metadata must never
// turn a successful submission into an error that invites a duplicate.
async function filedEditInfo(pool, report, userId) {
  try { return await readEditInfo(pool, report?.id, userId); }
  catch (err) {
    log.warn('feedback', 'Filed request edit metadata unavailable', { message: err.message });
    return null;
  }
}

// Pure (exported for tests): the collapsed <details> suffix appended to
// the issue body for an app-provided state snapshot. Four-backtick fence
// so snapshot content containing ``` can't break out of the block.
function buildPageStateEmbed(pageState, truncated) {
  const summary = `App state snapshot (provided by the app${truncated ? ', truncated' : ''})`;
  return `\n\n<details>\n<summary>${summary}</summary>\n\n\`\`\`\`json\n${pageState}\n\`\`\`\`\n</details>`;
}

// #1054: an offline-queued submit says when it was written. The client's
// outbox (public/js/feedback-queue.js) may hold a message for minutes or
// days, so "opened 3 minutes ago" on the GitHub issue would be a lie about
// when the bug was seen — and a maintainer reading a report about a screen
// that has since changed needs to know that.
//
// Client-asserted and therefore never trusted as data: it only ever adds one
// cosmetic body line, and anything implausible is SILENTLY dropped rather
// than failing the request. Losing the line costs a nicety; rejecting the
// request would lose the feedback the queue exists to protect.
//
// Pure (exported for tests). Returns the ISO-8601 UTC string to print, or
// null to print nothing:
//   * not a short string / unparseable    → null (garbage)
//   * in the future                       → null (clock skew ahead)
//   * less than a minute old              → null (a live submit; the issue's
//                                           own timestamp already says this)
//   * older than 90 days                  → null (a clock stuck in 1970, or a
//                                           queue nobody can still act on)
const MAX_QUEUED_AT_CHARS = 40;
const MIN_QUEUED_AT_AGE_MS = 60 * 1000;
const MAX_QUEUED_AT_AGE_MS = 90 * 24 * 60 * 60 * 1000;

function normalizeQueuedAt(raw, nowMs) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_QUEUED_AT_CHARS) return null;
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const age = now - t;
  if (age < MIN_QUEUED_AT_AGE_MS) return null;
  if (age > MAX_QUEUED_AT_AGE_MS) return null;
  return new Date(t).toISOString();
}

// parseGitHubRepo lives in services/feedback-reports.js: the route parses
// the platform repo at route-factory load, so a malformed
// USERNODE_PLATFORM_REPO fails the platform fast at startup.

// #125 announce (cache seed + issue_update broadcast) lives in
// services/issue-announce.js — shared with services/feedback-reports.js.

// #964: attach a kudos bounty to the issue this request just filed.
//
// Never throws and never rejects: the GitHub issue already exists by the time
// this runs, so a bounty problem must cost the user their pledge, never their
// written feedback. Every failure mode comes back as `{ placed: false, error }`
// for the modal to show beside the "Thanks! Filed against…" line.
//
// Deliberately skips the open-issue re-verification the standalone bounty
// route performs (routes/issues.js): the platform created this issue
// microseconds ago, so it is open by construction — asking GitHub again would
// only add a round-trip and a failure mode.
//
// `app` is the resolved target row for app-targeted feedback, or null for
// platform-targeted feedback (looked up by repo here, exactly as
// announceIssueCreated does, so the bounty and the issue_update address the
// same app).
async function attachBounty(pool, { app, owner, repo, issueNumber, user }) {
  try {
    const target = app || await findAppByRepo(pool, owner, repo);
    if (!target) {
      return { placed: false, issueNumber, error: "this repository isn't an app on this platform" };
    }
    // Bounties are a build-surface action, so they carry the same collab gate
    // the standalone route applies. Feedback itself has no such gate — a
    // collab-private app still accepts your issue, it just won't take your
    // pledge. checkAppAccess throws if the visibility columns are missing,
    // hence the ACCESS_COLUMNS re-select below/above at both call sites.
    const allowed = await appAccess.checkAppAccess(pool, target, user, 'collab');
    if (!allowed) {
      return { placed: false, issueNumber, error: 'you need collaborator access on this app to place a bounty' };
    }
    const result = await placeBounty(pool, { app: target, user, issueNumber });
    if (!result.ok) {
      return {
        placed: false,
        issueNumber,
        error: result.code === 'quota'
          ? 'weekly kudos allowance is spent'
          : result.error,
        remaining: result.remaining,
        limit: result.limit,
      };
    }
    return {
      placed: true,
      issueNumber,
      remaining: result.remaining,
      limit: result.limit,
    };
  } catch (err) {
    log.warn('feedback', 'Bounty attach failed', { issueNumber, message: err.message });
    return { placed: false, issueNumber, error: "couldn't place the bounty just now" };
  }
}

// recordFeedbackReport (services/feedback-reports.js) writes the local
// receipt for a report that reached GitHub: who on this platform wrote it,
// which the issue, filed by the platform's bot account, cannot say.
//

// ── "Your feedback" (#3186) ─────────────────────────────────────────────
//
// GET /api/feedback/mine reads the caller's own feedback_reports back to
// them, newest first, with the status the Me screen's list shows. Scoped to
// `req.user.id` in the WHERE clause and nowhere else: there is no parameter
// that could ask for somebody else's rows.
//
// Two statuses, not three. "Received" is the row itself, which exists only
// once the GitHub issue was filed. "Counted" is a challenge credit the
// automatic scorer wrote for it: USEFUL_FEEDBACK names every credit
// `feedback:<report id>` in `metadata.source_key`
// (services/topochain/challenge-scorer.js), so the join below is exact.
// A "reviewed" state between them would need to know whether a maintainer
// closed or acted on the issue, and the platform keeps no durable record of
// that: an issue's open/closed state lives on GitHub and in a five-minute
// in-memory cache whose open list is truncated on a busy repo, so "missing
// from the open list" is not "closed". A status that is sometimes wrong is
// worse than one fewer status, so this says only what it can prove.
//
// The totals are window counts over the whole set, taken before the LIMIT,
// so the Me row's "4 sent · 1 counted" is true even when the list is capped.
const MY_FEEDBACK_LIMIT = 50;

const MY_FEEDBACK_SQL = `
  SELECT fr.id, fr.target, fr.title, fr.issue_owner, fr.issue_repo, fr.issue_number,
         fr.created_at, fr.description, fr.source, fr.edit_version,
         (fr.body_prefix IS NOT NULL AND fr.body_suffix IS NOT NULL) AS has_body,
         GREATEST(0, EXTRACT(EPOCH FROM fr.created_at + INTERVAL '5 minutes' - clock_timestamp())) AS seconds_left,
         a.slug AS app_slug, a.name AS app_name,
         cr.points AS credited_points,
         rep.id AS reply_id, rep.content AS reply_content,
         rep.created_at AS reply_created_at, rep.username AS reply_username,
         COUNT(*) OVER () AS total_sent,
         COUNT(cr.source_key) OVER () AS total_counted,
         COUNT(rep.id) OVER () AS total_replied
    FROM feedback_reports fr
    LEFT JOIN apps a ON a.id = fr.app_id
    LEFT JOIN (
      SELECT ua.metadata->>'source_key' AS source_key, SUM(ua.points) AS points
        FROM user_activities ua
       WHERE ua.user_id = $1
         AND ua.metadata->>'source_key' LIKE 'feedback:%'
       GROUP BY ua.metadata->>'source_key'
    ) cr ON cr.source_key = 'feedback:' || fr.id
    LEFT JOIN LATERAL (
      SELECT m.id, m.content, m.created_at, u.username
        FROM chat_messages m
        JOIN users u ON u.id = m.user_id
       WHERE m.app_id = CASE
               WHEN fr.target = 'platform'
                AND $4::int IS NOT NULL
                AND $5::text IS NOT NULL AND $6::text IS NOT NULL
                AND fr.issue_owner IS NOT NULL AND fr.issue_repo IS NOT NULL
                AND lower(regexp_replace(fr.issue_owner, '[.]git$', '', 'i')) = lower(regexp_replace($5::text, '[.]git$', '', 'i'))
                AND lower(regexp_replace(fr.issue_repo, '[.]git$', '', 'i')) = lower(regexp_replace($6::text, '[.]git$', '', 'i'))
               THEN $4::int
               ELSE fr.app_id
             END
         AND m.app_id = ANY($3::int[])
         AND m.thread_type = 'issue'
         AND m.thread_ref = fr.issue_number
         AND m.msg_type = 'message'
         AND m.deleted_at IS NULL
         AND m.moderation_hidden_at IS NULL
         AND m.user_id IS NOT NULL
         AND m.user_id <> $1
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks ub
            WHERE (ub.blocker_id = $1 AND ub.blocked_user_id = m.user_id)
               OR (ub.blocker_id = m.user_id AND ub.blocked_user_id = $1)
         )
       ORDER BY m.id DESC
       LIMIT 1
    ) rep ON TRUE
   WHERE fr.user_id = $1
   ORDER BY GREATEST(fr.created_at, rep.created_at) DESC, fr.id DESC
   LIMIT $2
`;

// Platform feedback files into the platform repo, which is the self-hosted
// app's own repository, so its requests live on that app's board. The read
// itself lives in services/topochain/feedback-links.js, shared with the
// challenge page's itemized report list.

// Pure (exported for tests): whether `repoUrl` is <owner>/<repo>'s address.
// `repoMatches` is imported from services/topochain/feedback-links.js above
// and re-exported below for tests/feedback-mine.test.js.

// Pure (exported for tests): the rows → the response body.
function shapeMyFeedback(rows, selfApp) {
  const list = Array.isArray(rows) ? rows : [];
  const first = list[0] || {};
  const reports = list.map((r) => {
    const platform = r.target === 'platform';
    const onSelf = platform && !!selfApp && repoMatches(selfApp.repo_url, r.issue_owner, r.issue_repo);
    const n = Number(r.issue_number);
    const counted = r.credited_points != null;
    const reply = r.reply_id != null ? {
      id: Number(r.reply_id),
      username: r.reply_username ? String(r.reply_username) : null,
      excerpt: snippet(r.reply_content),
      createdAt: r.reply_created_at ? new Date(r.reply_created_at).toISOString() : null,
    } : null;
    return {
      id: Number(r.id),
      title: r.title ? String(r.title) : null,
      target: platform ? 'platform' : 'app',
      appSlug: platform ? (onSelf ? selfApp.slug : null) : (r.app_slug || null),
      appName: platform ? 'Homeroom' : (r.app_name || r.app_slug || null),
      issueNumber: Number.isSafeInteger(n) && n > 0 ? n : null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
      status: counted ? 'counted' : 'received',
      points: counted ? Number(r.credited_points) || 0 : null,
      edit: editInfo(r),
      reply,
    };
  });
  const sent = Number(first.total_sent) || 0;
  return {
    sent,
    counted: Number(first.total_counted) || 0,
    replied: Number(first.total_replied) || 0,
    reports,
    ...(sent > reports.length ? { truncated: true } : {}),
  };
}

// Staging-only ?demo=1 rows. `feedback_reports` is staging:private, so a
// prod-cloned preview has none and the list could only ever show its empty
// state. These are four of the mock requests routes/issues.js serves on
// staging (stagingMockIssues), by number and title, so each row opens the
// very request it names; one is counted, so both statuses are on screen.
// REAL DATA WINS: a staging viewer who filed feedback sees their own rows.
const DEMO_FEEDBACK = [
  {
    issueNumber: 900006, days: 1, points: null,
    title: '[Mock] Voting buttons need a clearer disabled state',
    reply: {
      id: 900006, hours: 2, username: 'maya_b',
      excerpt: 'Thanks, I see it too. Does it also happen on wifi?',
    },
  },
  { issueNumber: 900003, days: 2, points: 180, title: '[Mock] Topic cards overflow on narrow phones' },
  { issueNumber: 900002, days: 9, points: null, title: '[Mock] Add a keyboard shortcut for voting' },
  { issueNumber: 900001, days: 20, points: null, title: '[Mock] Dark mode toggle resets after refresh' },
];

// Pure (exported for tests): the ?demo=1 overlay.
function withDemoFeedback(body, selfApp, now = Date.now()) {
  if (!selfApp || body.sent > 0 || body.reports.length > 0) return body;
  const reports = DEMO_FEEDBACK.map((d, i) => ({
    id: -(i + 1),
    title: d.title,
    target: 'platform',
    appSlug: selfApp.slug,
    appName: 'Homeroom',
    issueNumber: d.issueNumber,
    createdAt: new Date(now - d.days * 86400000).toISOString(),
    status: d.points ? 'counted' : 'received',
    points: d.points,
    reply: d.reply ? {
      id: d.reply.id,
      username: d.reply.username,
      excerpt: d.reply.excerpt,
      createdAt: new Date(now - d.reply.hours * 3600000).toISOString(),
    } : null,
  }));
  return {
    sent: reports.length,
    counted: reports.filter((r) => r.status === 'counted').length,
    replied: reports.filter((r) => r.reply).length,
    reports,
    demo: true,
  };
}

// The issue already exists. A failed acknowledgement must never turn a
// successful submission into an error (and encourage a duplicate report).
async function firstFeedbackMoment(pool, { user, app, owner, repo, issueNumber }) {
  if (!user?.id || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) return null;
  try {
    const { rows } = await pool.query(
      `UPDATE users SET first_feedback_at = NOW()
        WHERE id = $1 AND first_feedback_at IS NULL
        RETURNING id`,
      [user.id]
    );
    if (!rows.length) return null;
    const moment = { userId: user.id, issueNumber, appSlug: null, canFix: false };
    // Use the repository that received the feedback, including platform
    // feedback sent while the user was looking at a different app.
    try {
      const target = app
        ? await appAccess.getAppForUser(pool, app.slug, user, 'view', appAccess.ACCESS_COLUMNS)
        : await findAppByRepo(pool, owner, repo);
      if (target && await appAccess.checkAppAccess(pool, target, user, 'view')) {
        moment.appSlug = target.slug;
        moment.canFix = await appAccess.checkAppAccess(pool, target, user, 'collab');
      }
    } catch (err) {
      log.warn('feedback', 'First-feedback destination unavailable', { message: err.message });
    }
    return moment;
  } catch (err) {
    log.warn('feedback', 'First-feedback acknowledgement failed', { message: err.message });
    return null;
  }
}

function feedbackRoutes(config) {
  const router = Router();
  const pool = getPool(config);
  const { owner: feedbackOwner, repo: feedbackRepo } = parseGitHubRepo(config.platformRepoUrl);
  // #5249: a submit asking for a kudos bounty files without one while kudos
  // is parked (services/kudos-parked.js).
  const bountiesParked = kudosParked(config);

  // Feedback titles are small calls, but they are still billable. Resolve
  // the payer before every generation so neither the preview endpoint nor
  // repeated issue filing becomes a zero-credit platform-spend bypass.
  // Callers deliberately soft-degrade when this returns an error: feedback
  // submission itself must never depend on AI availability.
  const resolveTitleBilling = async (userId) => {
    if (!userId) return { error: 'credits' };
    const billing = await limits.resolveBillingPath(
      pool,
      config.dataEncryptionKey,
      userId
    );
    if (billing.error) return { error: 'credits' };
    return billing;
  };

  // #556: live title preview for the feedback modal. The FE debounces
  // calls while the user types the description and fills the editable
  // Title field with the result; whatever ends up in that field is what
  // POST /api/feedback below receives. Soft-degrades on every failure
  // mode — LLM unavailable or a failed generation is a 200 with
  // `title: null`, because an empty Title field is a fully working
  // state (the server names the issue at submit time as before).
  router.post('/api/feedback/title', feedbackTitleLimiter, async (req, res) => {
    const { description } = req.body || {};
    if (!description || typeof description !== 'string' || description.trim().length === 0) {
      return res.status(400).json({ error: 'Description is required' });
    }
    if (description.length > TITLE_SOURCE_MAX) {
      return res.status(400).json({ error: `Description too long (max ${TITLE_SOURCE_MAX} chars)` });
    }
    try {
      const billing = await resolveTitleBilling(req.user?.id);
      if (billing.error) return res.json({ title: null, note: billing.error });
      if (!llm.isEnabled()) {
        return res.json({ title: null, note: 'unavailable' });
      }
      const gen = await llm.generateIssueTitle({ description });
      if (gen.usage && req.user?.id) {
        const costCents = llm.estimateCostCents(gen.usage, gen.model);
        await limits.recordSpend(pool, req.user.id, costCents, { byok: false });
      }
      // Defensive clip to the Title field's maxlength; Haiku's 5-10-word
      // titles never approach it.
      res.json({ title: gen.title.slice(0, 200) });
    } catch (err) {
      log.warn('feedback', 'Title preview generation failed', { message: err.message });
      res.json({ title: null, note: 'failed' });
    }
  });

  // #683: screenshot upload for the feedback modal. Upload happens
  // BEFORE submit: the client POSTs the captured image's raw bytes here,
  // gets back an id, and passes it in `screenshotIds` to /api/feedback
  // below, which links the row to the filed issue. Rows never linked are
  // GC'd by the server.js orphan sweeper after 24h.
  router.post(
    '/api/feedback/screenshot',
    issueScreenshotLimiter,
    // Limit must exceed the 4 MB screenshot cap so over-cap uploads get
    // the friendly 400 from validateScreenshotUpload, not a parser 413.
    express.raw({ type: 'application/octet-stream', limit: '5mb' }),
    async (req, res) => {
      try {
        const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const verdict = validateScreenshotUpload(data);
        if (!verdict.ok) return res.status(400).json({ error: verdict.error });

        const id = await require('../services/issue-screenshots').saveIssueScreenshot(pool, {
          userId: req.user.id, contentType: verdict.contentType, data,
        });
        return res.json({ id });
      } catch (err) {
        log.error('feedback', 'Screenshot upload failed', { message: err.message });
        return res.status(500).json({ error: 'Upload failed' });
      }
    }
  );

  // #3940: video upload for the feedback modal. Same flow as the
  // screenshot route above: raw bytes in, 32-hex id out, row linked by
  // /api/feedback at filing time, orphans swept after 24h. The limit must
  // exceed the 50 MB clip cap so an over-cap upload gets the friendly 400
  // from validateVideoUpload, not a parser 413.
  router.post(
    '/api/feedback/video',
    feedbackVideoLimiter,
    express.raw({ type: 'application/octet-stream', limit: '55mb' }),
    async (req, res) => {
      try {
        const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const verdict = validateVideoUpload(data);
        if (!verdict.ok) return res.status(400).json({ error: verdict.error });

        const id = crypto.randomBytes(16).toString('hex');
        await pool.query(
          `INSERT INTO issue_videos (id, user_id, content_type, size_bytes, data)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, req.user.id, verdict.contentType, data.length, data]
        );
        return res.json({ id });
      } catch (err) {
        log.error('feedback', 'Video upload failed', { message: err.message });
        return res.status(500).json({ error: 'Upload failed' });
      }
    }
  );

  // #2520: the submission route files a real GitHub issue and may spend a
  // Haiku call naming it, so it carries a limiter like both of its
  // siblings above (feedbackTitleLimiter, issueScreenshotLimiter). 10 per
  // hour per user, sized in rate-limits.js. Authorization is unchanged and
  // deliberately open: filing against a collab-private repo is by design
  // and nothing private is read back, so this bounds the outbound cost
  // only.
  router.post('/api/feedback', feedbackSubmitLimiter, async (req, res) => {
    const { description, appSlug } = req.body;
    if (!description || typeof description !== 'string' || description.trim().length === 0) {
      return res.status(400).json({ error: 'Description is required' });
    }
    if (description.length > FEEDBACK_DESCRIPTION_MAX) {
      return res.status(400).json({ error: `Description too long (max ${FEEDBACK_DESCRIPTION_MAX} chars)` });
    }

    // #556: optional user-chosen title. When present (non-empty after
    // trim) it is used verbatim and the Haiku naming call is skipped
    // entirely; when absent/blank the title is auto-generated as before.
    // Over-long titles are rejected rather than silently clipped.
    let customTitle = null;
    if (req.body.title !== undefined && req.body.title !== null && req.body.title !== '') {
      if (typeof req.body.title !== 'string') {
        return res.status(400).json({ error: 'title must be a string' });
      }
      if (req.body.title.length > 200) {
        return res.status(400).json({ error: 'Title too long (max 200 chars)' });
      }
      customTitle = req.body.title.trim() || null;
    }

    // #683: optional attached screenshots. #3027 made it up to
    // MAX_SCREENSHOTS_PER_ISSUE of them. Each must be a 32-hex id
    // referencing an existing, not-yet-linked upload owned by this user —
    // ALL of them, verified before any GitHub call, so one bad id fails fast
    // and files nothing.
    const parsedShots = parseScreenshotIds(req.body);
    if (!parsedShots.ok) return res.status(400).json({ error: parsedShots.error });
    const screenshotIds = parsedShots.ids;
    // #4482: and the pin a C comment keeps on its screenshot, as data.
    const parsedPins = parseScreenshotPins(req.body, screenshotIds);
    if (!parsedPins.ok) return res.status(400).json({ error: parsedPins.error });
    if (screenshotIds.length) {
      try {
        const { rows } = await pool.query(
          `SELECT id FROM issue_screenshots
            WHERE id = ANY($1::varchar[]) AND user_id = $2 AND issue_number IS NULL`,
          [screenshotIds, req.user?.id]
        );
        if (rows.length !== screenshotIds.length) {
          return res.status(400).json({ error: 'Unknown or already-used screenshot' });
        }
      } catch (err) {
        log.error('feedback', 'Screenshot lookup failed', { message: err.message });
        return res.status(500).json({ error: 'Internal server error' });
      }
    }

    // #3940: optional attached video. One clip, same ownership conditions
    // as the screenshots above, verified before any GitHub call.
    const parsedVideo = parseVideoId(req.body);
    if (!parsedVideo.ok) return res.status(400).json({ error: parsedVideo.error });
    const videoId = parsedVideo.id;
    if (videoId) {
      try {
        const { rows } = await pool.query(
          `SELECT id FROM issue_videos
            WHERE id = $1::varchar AND user_id = $2 AND issue_number IS NULL`,
          [videoId, req.user?.id]
        );
        if (!rows.length) {
          return res.status(400).json({ error: 'Unknown or already-used video' });
        }
      } catch (err) {
        log.error('feedback', 'Video lookup failed', { message: err.message });
        return res.status(500).json({ error: 'Internal server error' });
      }
    }

    // #685: optional app-provided state snapshot. Validated whenever
    // present (a bad payload fails fast, before any GitHub call), but
    // only honored for app-targeted feedback below — the shell itself
    // has no provider, so it's silently ignored for platform feedback.
    let pageState = null;
    let pageStateTruncated = false;
    if (req.body.pageState !== undefined && req.body.pageState !== null && req.body.pageState !== '') {
      if (typeof req.body.pageState !== 'string') {
        return res.status(400).json({ error: 'pageState must be a string' });
      }
      if (req.body.pageState.length > MAX_PAGE_STATE_CHARS) {
        return res.status(400).json({ error: 'pageState too large' });
      }
      pageState = req.body.pageState;
      // Client-asserted, cosmetic only (drives the "truncated" label in
      // the <summary> line).
      pageStateTruncated = req.body.pageStateTruncated === true;
    }

    // #1054: when an offline-queued message was actually written. Never a
    // 400 — see normalizeQueuedAt: an unusable value just prints nothing.
    const queuedAt = normalizeQueuedAt(req.body.queuedAt, Date.now());

    // #964: optional kudos bounty on the issue about to be filed. Validated
    // up front (like title / screenshotIds / pageState) so a malformed flag
    // fails fast rather than after an issue exists. Strict boolean: a
    // truthy string would make "false" pledge, which is exactly the kind of
    // accident that spends someone's allowance without their say-so.
    if (req.body.bounty !== undefined && typeof req.body.bounty !== 'boolean') {
      return res.status(400).json({ error: 'bounty must be a boolean' });
    }
    // #5249: while kudos is parked the flag is accepted and ignored: the
    // feedback is filed as usual, with no bounty and no `bounty` field in the
    // answer. A request saved offline before parking still carries it.
    const wantsBounty = req.body.bounty === true && !bountiesParked;

    // Normalise the feedback target. Anything other than the explicit
    // 'app' opt-in falls back to platform feedback (today's behaviour).
    const target = req.body.target === 'app' ? 'app' : 'platform';


    // Resolve the destination repo up front so we fail fast (before
    // spending a Haiku call on title generation) when the app target is
    // unusable. `appContext` is non-null only for app-targeted feedback.
    let issueOwner = feedbackOwner;
    let issueRepo = feedbackRepo;
    let appContext = null;
    // The app row a bounty would attach to, carrying appAccess.ACCESS_COLUMNS.
    // Non-null only for app-targeted feedback that asked for a bounty; the
    // platform target resolves its app by repo at placement time instead.
    let bountyApp = null;
    if (target === 'app') {
      if (!appSlug || typeof appSlug !== 'string') {
        return res.status(400).json({ error: 'appSlug is required for app feedback' });
      }
      let appRow;
      try {
        // The visibility columns always ride along: feedback is filed only on
        // an app the reporter can view, and checkAppAccess throws on a row
        // whose access columns were projected away. `name` / `repo_url` are
        // not in ACCESS_COLUMNS, so both sets are selected together.
        const { rows } = await pool.query(
          `SELECT name, repo_url, ${appAccess.ACCESS_COLUMNS} FROM apps WHERE slug = $1`,
          [appSlug]
        );
        appRow = rows[0];
        // A private, suspended or blocked app answers exactly like a missing
        // one, before anything about it (its repository included) is revealed.
        if (appRow && !(await appAccess.checkAppAccess(pool, appRow, req.user, 'view'))) {
          appRow = null;
        }
      } catch (err) {
        log.error('feedback', 'App lookup failed', { message: err.message });
        return res.status(500).json({ error: 'Internal server error' });
      }
      if (!appRow) {
        return res.status(404).json({ error: 'App not found' });
      }
      // B8: a request on a project is filed by its members, as every other
      // way of filing one is (communities.js). A non-member is asked to join
      // first (lib/join-required.ts), and nothing is filed until they do.
      try {
        const join = await communities.appNeedsJoin(pool, appSlug, req.user);
        if (join) return res.status(403).json(join);
      } catch (err) {
        log.error('feedback', 'Membership check failed', { message: err.message });
        return res.status(500).json({ error: 'Internal server error' });
      }
      const { owner, repo } = repoRef.ownerRepo(appRow.repo_url) || {};
      if (!owner || !repo) {
        return res.status(409).json({ error: 'This app has no repository yet. Try platform feedback instead' });
      }
      issueOwner = owner;
      issueRepo = repo;
      appContext = { id: appRow.id, slug: appRow.slug, name: appRow.name };
      // Keep the full row (access columns included) for the bounty's collab
      // check; appContext stays the narrow shape announceIssueCreated and
      // the issue body already expect.
      bountyApp = wantsBounty ? appRow : null;
    }

    // #140: include the admin's actual username so the issues panel can show
    // who filed it instead of a bare "admin" (mirrors the user form).
    // #3132: the product is Homeroom; issues filed before that read
    // "usernode user (name)", which creatorFromSourceLine still accepts.
    const source = req.user?.isAdmin
      ? `Homeroom admin (${req.user?.username || 'unknown'})`
      : `Homeroom user (${req.user?.username || 'unknown'})`;

    try {
      // Title via the shared Haiku helper (services/llm.js) — unless the
      // user supplied one themselves (#556), in which case their exact
      // title is used and no LLM call is made. On any generation failure
      // (LLM disabled, credits exhausted, API error) the issue is still
      // filed with the fallback template — feedback must never block on
      // LLM availability — and `titleFallback` drives a title_heal_queue
      // row below so the sweeper regenerates the title later. Feedback the
      // model finds nothing to title in ("Lfg") is not a failure: it comes
      // back as the reporter's own words with `actionable: false` (#3193),
      // files as-is, and queues no heal, since a retry gets the same answer.
      let title = llm.FEEDBACK_FALLBACK_TITLE;
      let titleFallback = true;
      if (customTitle) {
        title = customTitle;
        titleFallback = false;
      } else {
        try {
          const billing = await resolveTitleBilling(req.user?.id);
          if (billing.error) throw new Error(`title billing unavailable: ${billing.error}`);
          const gen = await llm.generateIssueTitle({
            description: description.slice(0, TITLE_SOURCE_MAX),
          });
          title = gen.title;
          titleFallback = false;
          if (gen.usage && req.user?.id) {
            const costCents = llm.estimateCostCents(gen.usage, gen.model);
            await limits.recordSpend(pool, req.user.id, costCents, { byok: false });
          }
        } catch (err) {
          log.warn('feedback', 'Title generation failed; filing with fallback title', { message: err.message });
        }
      }

      // Queue the filed issue for title regeneration (services/title-heal.js).
      // Best-effort: a queue failure must never fail the request — the
      // issue is already on GitHub by the time this runs.
      const queueTitleHeal = async (owner, repo, issueNumber) => {
        if (!titleFallback) return;
        try {
          await pool.query(
            `INSERT INTO title_heal_queue (user_id, owner, repo, issue_number, description)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (owner, repo, issue_number) DO NOTHING`,
            [req.user?.id || null, owner, repo, issueNumber, description.trim().slice(0, TITLE_SOURCE_MAX)]
          );
        } catch (err) {
          log.warn('feedback', 'Failed to queue title heal', { repo: `${owner}/${repo}`, issueNumber, message: err.message });
        }
      };

      // #683: server-appended embed line for the attached screenshot —
      // the public /issue-images/:id URL GitHub's camo proxy, the in-app
      // topic view, and the coding agents can all fetch. Appended after
      // the description-length validation, so it never eats user budget.
      const screenshotSuffix = buildScreenshotsEmbed(screenshotIds, require('../services/caddy').USERNODE_DOMAIN, parsedPins.pins);
      // #3940: the clip's embed link, after the screenshots (the body's
      // reading order: what happened, then the stills, then the moving
      // picture).
      const videoSuffix = buildVideoEmbed(videoId, require('../services/caddy').USERNODE_DOMAIN);
      // #1054: one header line for an offline-queued message, empty for a
      // live submit (whose filing time IS its writing time).
      const queuedLine = queuedAt ? `**Saved offline:** ${queuedAt}\n` : '';
      // Stamp the row with the filed issue so the orphan GC skips it.
      // Best-effort: the issue is already on GitHub by the time this
      // runs, so a failure only risks the image 404ing after the 24h
      // sweep — never a failed request.
      // #3027: every attached row, still bound to its uploader and to rows
      // nobody has linked yet — the same conditions the lookup above checked.
      const linkScreenshot = async (owner, repo, issueNumber) => {
        if (!screenshotIds.length) return;
        try {
          await pool.query(
            `UPDATE issue_screenshots
                SET issue_owner = $2, issue_repo = $3, issue_number = $4
              WHERE id = ANY($1::varchar[]) AND user_id = $5 AND issue_number IS NULL`,
            [screenshotIds, owner, repo, issueNumber, req.user?.id]
          );
        } catch (err) {
          log.warn('feedback', 'Screenshot link failed', { screenshotIds, message: err.message });
        }
      };
      // #3940: same stamping for the clip row.
      const linkVideo = async (owner, repo, issueNumber) => {
        if (!videoId) return;
        try {
          await pool.query(
            `UPDATE issue_videos
                SET issue_owner = $2, issue_repo = $3, issue_number = $4
              WHERE id = $1::varchar AND user_id = $5 AND issue_number IS NULL`,
            [videoId, owner, repo, issueNumber, req.user?.id]
          );
        } catch (err) {
          log.warn('feedback', 'Video link failed', { videoId, message: err.message });
        }
      };

      // App-targeted feedback files into the app's own repo, which the
      // bot reaches through the GitHub App installation (same path as
      // routes/issues.js) rather than the platform PAT — the PAT isn't
      // guaranteed to have access to every app repo.
      if (target === 'app') {
        // #685: the collapsed state-snapshot block goes last, after the
        // screenshot embed, so it never buries the description.
        // #1054: the "written while offline" line sits with the other header
        // lines, above the description — it is context for reading the report,
        // not part of it.
        const bodyPrefix = `**Source:** ${source}\n**App:** ${appContext.name} (${appContext.slug})\n${queuedLine}\n`;
        const fixedBody = `${bodyPrefix}${description.trim()}${screenshotSuffix}${videoSuffix}`;
        // #4194: the snapshot gets whatever room the report leaves it.
        const body = fixedBody + fitPageState(fixedBody, pageState, pageStateTruncated);
        if (body.length > GITHUB_ISSUE_BODY_MAX) return bodyTooLong(res, body);
        let issue;
        try {
          issue = await github.createIssue(issueOwner, issueRepo, { title, body, createdBy: req.user.id });
        } catch (err) {
          log.error('feedback', 'App request filing failed', {
            repo: `${issueOwner}/${issueRepo}`,
            message: err.message,
          });
          // Never silently reroute to the platform's board: the user
          // explicitly chose this app.
          return res.status(502).json({
            error: "Failed to file the request on this app's board",
          });
        }
        await queueTitleHeal(issueOwner, issueRepo, issue.number);
        await linkScreenshot(issueOwner, issueRepo, issue.number);
        await linkVideo(issueOwner, issueRepo, issue.number);
        await announceIssueCreated(pool, issueOwner, issueRepo, issue, appContext);
        // #3952: the people the report names with @. Never rejects.
        require('../services/notifications').notifyIssueMentions?.(pool, {
          appId: appContext.id, issueNumber: issue.number, authorId: req.user?.id,
          text: `${title}\n\n${description}`,
        });
        // #964: the pledge goes last — after the issue exists and after the
        // announce — and can only ever add a `bounty` field to the response.
        // The filed issue is never at risk from it.
        const bounty = wantsBounty
          ? await attachBounty(pool, {
            app: bountyApp, owner: issueOwner, repo: issueRepo,
            issueNumber: issue.number, user: req.user,
          })
          : null;
        const report = await recordFeedbackReport(pool, {
          user: req.user, app: appContext, owner: issueOwner, repo: issueRepo,
          issueNumber: issue.number, title, description: description.trim(),
          bodyPrefix, bodySuffix: body.slice(bodyPrefix.length + description.trim().length),
        });
        // "Suggest an improvement" counts the report just recorded, now
        // rather than on the rule's next pass: #3568 was this step still
        // reading "Not started" after somebody had sent one
        // (challengeScorer.scoreOnFeedback). After the receipt, which is
        // what it reads; never throws, so the answer is the same either way.
        await challengeScorer.scoreOnFeedback(pool, config);
        const firstFeedback = await firstFeedbackMoment(pool, {
          user: req.user, app: appContext, owner: issueOwner, repo: issueRepo, issueNumber: issue.number,
        });
        // B8: Homeroom bot takes it from here where it builds, and the
        // confirmation says so (dialogs/feedback-controller.js).
        const homeroomBot = await require('../services/homeroom-bot-dm').noteRequestFiled(pool, {
          app: appContext, user: req.user, issueNumber: issue.number, title, askedText: description.trim(),
        });
        // Its confirmation's small "Build it now" link, for somebody who
        // could start a change here (the first-request moment's canFix rule).
        if (homeroomBot?.botWillBuild) {
          let canFix = false;
          try {
            const fixApp = await appAccess.getAppForUser(pool, appContext.slug, req.user, 'view', appAccess.ACCESS_COLUMNS);
            canFix = !!fixApp && await appAccess.checkAppAccess(pool, fixApp, req.user, 'collab');
          } catch { canFix = false; }
          Object.assign(homeroomBot, { canFix, appSlug: appContext.slug, issueNumber: issue.number });
        }
        return res.json({
          url: issue.html_url, title, titleFallback,
          edit: await filedEditInfo(pool, report, req.user?.id),
          // 1 Nov 2026: the request just filed, for the confirmation's
          // "Work on it with Homeroom bot" (a private thread about it).
          filed: { appSlug: appContext.slug, issueNumber: issue.number },
          ...(bounty ? { bounty } : {}),
          ...(firstFeedback ? { firstFeedback } : {}),
          ...(homeroomBot ? { homeroomBot } : {}),
        });
      }

      // The platform's own board (services/feedback-reports.js
      // createPlatformIssue): a request row, like an app's.
      //
      // #7215: a report sent from another project's page remembers which
      // project it was about. The platform's board is public and the project
      // may be private, so only its app id is written, and only when the
      // reporter can still see it. Anything unviewable or unknown is
      // ignored, exactly as if the page had sent nothing.
      let aboutApp = null;
      const aboutAppSlug = req.body.aboutAppSlug;
      if (typeof aboutAppSlug === 'string' && ABOUT_APP_SLUG_RE.test(aboutAppSlug)) {
        try {
          const { rows } = await pool.query(
            `SELECT ${appAccess.ACCESS_COLUMNS}, repo_url FROM apps WHERE slug = $1`,
            [aboutAppSlug]
          );
          const row = rows[0];
          // The platform's own repository is never "about" a project: filing
          // from Homeroom's own pages records nothing.
          if (row && !repoRef.isPlatformRepo(row.repo_url)
              && await appAccess.checkAppAccess(pool, row, req.user, 'view')) {
            aboutApp = { id: row.id, private: row.view_visibility !== 'public' };
          }
        } catch (err) {
          log.warn('feedback', 'Could not read the project a report is about', { message: err.message });
        }
      }
      const aboutLine = aboutApp
        ? `**About:** ${aboutApp.private ? 'a private project' : 'a project'} (app id ${aboutApp.id})\n`
        : '';
      const bodyPrefix = `**Source:** ${source}\n${aboutLine}${queuedLine}\n`;
      const platformBody = `${bodyPrefix}${description.trim()}${screenshotSuffix}${videoSuffix}`;
      if (platformBody.length > GITHUB_ISSUE_BODY_MAX) return bodyTooLong(res, platformBody);
      const created = await createPlatformIssue({
          owner: issueOwner,
          repo: issueRepo,
          title,
          body: platformBody,
          createdBy: req.user.id,
        });
      // The underlying status is in the client-facing error (the hint), so
      // a 404 (no access to the feedback repo) reads apart from a 401 (PAT
      // revoked) or a 403 (rate limited) without spelunking server logs.
      if (!created.ok) return res.status(502).json({ error: `Failed to file the request: ${created.hint}` });

      const issue = created.issue;
      await queueTitleHeal(issueOwner, issueRepo, issue.number);
      await linkScreenshot(issueOwner, issueRepo, issue.number);
      await linkVideo(issueOwner, issueRepo, issue.number);
      // Platform feedback: the platform repo is itself an app on
      // self-hosted instances, so its Open Issues panel should refresh
      // too. announceIssueCreated resolves the app row by repo (no-op
      // when none matches).
      await announceIssueCreated(pool, issueOwner, issueRepo, issue, null);
      // #3952: as in the app branch, on the platform's own project.
      require('../services/notifications').notifyIssueMentions?.(pool, {
        owner: issueOwner, repo: issueRepo, issueNumber: issue.number, authorId: req.user?.id,
        text: `${title}\n\n${description}`,
      });
      // #964: same placement as the app branch. `app: null` sends
      // attachBounty to findAppByRepo, which resolves the platform repo to
      // the self-hosted platform app — the same row announceIssueCreated
      // just broadcast against, so the pill and the broadcast agree.
      const bounty = wantsBounty
        ? await attachBounty(pool, {
          app: null, owner: issueOwner, repo: issueRepo,
          issueNumber: issue.number, user: req.user,
        })
        : null;
      const report = await recordFeedbackReport(pool, {
        user: req.user, app: null, aboutAppId: aboutApp?.id || null, owner: issueOwner, repo: issueRepo,
        issueNumber: issue.number, title, description: description.trim(),
        bodyPrefix, bodySuffix: screenshotSuffix + videoSuffix,
      });
      // The same count for platform feedback (#3568).
      await challengeScorer.scoreOnFeedback(pool, config);
      const firstFeedback = await firstFeedbackMoment(pool, {
        user: req.user, app: null, owner: issueOwner, repo: issueRepo, issueNumber: issue.number,
      });
      // B8: Homeroom bot takes a request to Homeroom itself as it does one to
      // any project: its card in the person's chat with it, and the
      // confirmation's "Your idea is underway!". The platform repo is itself
      // an app row on self-hosted instances (no-op when none matches); the
      // row carries appAccess.ACCESS_COLUMNS. findAppByRepo returns no name,
      // so the bot's card names the platform as the report list does.
      //
      // Best effort, and synchronous throw included: the issue is already
      // filed, so a lookup that fails must never turn a successful submission
      // into an error (the rule firstFeedbackMoment follows).
      let platformApp = null;
      try {
        platformApp = (await findAppByRepo(pool, issueOwner, issueRepo)) || null;
      } catch (err) {
        log.warn('feedback', 'Platform request destination unavailable', { message: err.message });
      }
      const homeroomBot = platformApp
        ? await require('../services/homeroom-bot-dm').noteRequestFiled(pool, {
          app: { id: platformApp.id, slug: platformApp.slug, name: 'Homeroom' },
          user: req.user, issueNumber: issue.number, title, askedText: description.trim(),
        })
        : null;
      if (homeroomBot?.botWillBuild) {
        let canFix = false;
        try { canFix = await appAccess.checkAppAccess(pool, platformApp, req.user, 'collab'); } catch { canFix = false; }
        Object.assign(homeroomBot, { canFix, appSlug: platformApp.slug, issueNumber: issue.number });
      }
      res.json({
        url: issue.html_url, title, titleFallback,
        edit: await filedEditInfo(pool, report, req.user?.id),
        ...(platformApp ? { filed: { appSlug: platformApp.slug, issueNumber: issue.number } } : {}),
        ...(bounty ? { bounty } : {}),
        ...(firstFeedback ? { firstFeedback } : {}),
        ...(homeroomBot ? { homeroomBot } : {}),
      });
    } catch (err) {
      log.error('feedback', 'Error filing issue', { message: err.message });
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // #4803: the author can correct the title and words for five minutes.
  // Attachments, the destination and attribution are exclusively server-owned.
  router.patch('/api/feedback/:id', feedbackSubmitLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.user?.id) return res.status(401).json({ error: 'Sign in to edit feedback' });
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid feedback id' });
    const { title, description, version } = req.body || {};
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 200) {
      return res.status(400).json({ error: 'Title is required (max 200 chars)' });
    }
    if (typeof description !== 'string' || !description.trim() || description.trim().length > FEEDBACK_DESCRIPTION_MAX) {
      return res.status(400).json({ error: `Description is required (max ${FEEDBACK_DESCRIPTION_MAX} chars)` });
    }
    if (!Number.isSafeInteger(version) || version < 0) {
      return res.status(400).json({ error: 'Invalid feedback version' });
    }
    try {
      const result = await saveFeedbackEdit(pool, id, req.user.id,
        { title: title.trim(), description: description.trim(), version });
      if (result.code === 'body_too_long') return bodyTooLong(res, { length: result.length });
      if (result.status !== 200) return res.status(result.status).json({ code: result.code });
      if (result.target) {
        const fr = result.target;
        // The save has committed. A failed refresh never turns that success
        // into an error which could encourage another submission.
        try {
          const app = await findAppByRepo(pool, fr.issue_owner, fr.issue_repo);
          if (app) pushIssueUpdate({ action: 'updated', source: 'github',
            appSlug: app.slug, appId: app.id, issueNumber: fr.issue_number });
        } catch (err) {
          log.warn('feedback', 'Edited request refresh failed', { id, message: err.message });
        }
      }
      return res.json({ ok: true, ...(result.unchanged ? { unchanged: true } : {}), edit: result.edit });
    } catch (err) {
      log.warn('feedback', 'Feedback edit failed', { id, message: err.message });
      return res.status(502).json({ error: "Couldn't save the request. Try again in a moment." });
    }
  });

  // #3186: the caller's own reports, for "Your feedback" on the Me screen.
  // See MY_FEEDBACK_SQL above for the two statuses and why there are two.
  // The app whose request thread a report's replies live in: the
  // self-hosted app for a platform report on its own repo, otherwise the
  // report's own app.
  function feedbackThreadAppId(row, selfApp) {
    if (row.target === 'platform' && selfApp
        && repoMatches(selfApp.repo_url, row.issue_owner, row.issue_repo)) {
      return Number(selfApp.id) || null;
    }
    return row.app_id != null ? Number(row.app_id) || null : null;
  }

  // Each report's reply lives in its request's thread, and only in an app
  // the viewer can still open. Resolve every app the viewer's reports point
  // at once, check view access once per app, and hand the allowed ids to the
  // main query so the replies, their count and the order all follow the same
  // rule. A platform report whose repo does not match the self-hosted app
  // has no thread app, and so no link and no reply.
  router.get('/api/feedback/mine', async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ error: 'Not authenticated' });
    try {
      const { rows: selfRows } = await pool.query(MY_FEEDBACK_SELF_APP_SQL);
      const selfApp = selfRows[0] || null;
      const selfRepo = selfApp ? repoRef.ownerRepo(selfApp.repo_url) : null;
      const selfOwner = selfRepo && selfRepo.owner ? selfRepo.owner : null;
      const selfRepoName = selfRepo && selfRepo.repo ? selfRepo.repo : null;
      const selfAppId = selfApp && selfOwner && selfRepoName
        && Number.isSafeInteger(Number(selfApp.id)) && Number(selfApp.id) > 0
        ? Number(selfApp.id) : null;

      const { rows: reportApps } = await pool.query(
        `SELECT DISTINCT target, app_id, issue_owner, issue_repo
           FROM feedback_reports
          WHERE user_id = $1`,
        [req.user.id]
      );
      const appIds = new Set();
      for (const r of reportApps) {
        const id = feedbackThreadAppId(r, selfApp);
        if (id != null) appIds.add(id);
      }
      const allowedAppIds = [];
      if (appIds.size) {
        const { rows: appRows } = await pool.query(
          `SELECT ${appAccess.ACCESS_COLUMNS} FROM apps WHERE id = ANY($1::int[])`,
          [[...appIds]]
        );
        for (const app of appRows) {
          if (await appAccess.checkAppAccess(pool, app, req.user, 'view')) {
            allowedAppIds.push(Number(app.id));
          }
        }
        allowedAppIds.sort((a, b) => a - b);
      }

      const { rows } = await pool.query(MY_FEEDBACK_SQL, [
        req.user.id, MY_FEEDBACK_LIMIT, allowedAppIds, selfAppId, selfOwner, selfRepoName,
      ]);
      const demo = IS_STAGING && req.query.demo === '1';
      let body = shapeMyFeedback(rows, selfApp);
      if (demo) body = withDemoFeedback(body, selfApp);
      res.set('Cache-Control', 'no-store');
      return res.json(body);
    } catch (err) {
      log.error('feedback', 'Own feedback read failed', { userId: req.user.id, message: err.message });
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}

module.exports = {
  feedbackRoutes,
  // #3186: pure helpers exported for tests/feedback-mine.test.js.
  shapeMyFeedback,
  withDemoFeedback,
  repoMatches,
  DEMO_FEEDBACK,
  MY_FEEDBACK_LIMIT,
  // #683: pure helpers exported for tests/issue-screenshots.test.js.
  validateScreenshotUpload,
  buildScreenshotEmbed,
  MAX_SCREENSHOT_BYTES,
  // #3027: several images per submit — tests/feedback-multi-screenshot-server.test.js.
  parseScreenshotIds,
  buildScreenshotsEmbed,
  MAX_SCREENSHOTS_PER_ISSUE,
  // #4482: a comment's pin as data on its screenshot — tests/comment-pin.test.js.
  parseScreenshotPins,
  pinFragment,
  pinsFragment,
  MAX_PINS_PER_ISSUE,
  // #3940: video attachments — tests/feedback-video.test.js.
  validateVideoUpload,
  buildVideoEmbed,
  parseVideoId,
  MAX_VIDEO_BYTES,
  VIDEO_ID_RE,
  // #685: pure helpers exported for tests/feedback-page-state.test.js.
  buildPageStateEmbed,
  MAX_PAGE_STATE_CHARS,
  // #4194: the description's limit and the snapshot fitted beside it.
  fitPageState,
  TITLE_SOURCE_MAX,
  FEEDBACK_DESCRIPTION_MAX,
  normalizeQueuedAt,
  MAX_QUEUED_AT_CHARS,
};
