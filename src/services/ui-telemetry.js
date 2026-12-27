'use strict';

const crypto = require('node:crypto');
const { ipKeyGenerator } = require('express-rate-limit');
const events = require('./events');
const usernames = require('./usernames');
const usageAnalytics = require('./usage-analytics');
const { scriptPlace } = require('./script-place');

const MAX_BATCH_EVENTS = 25;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_DURATION_MS = 30 * 60 * 1000;
const MAX_EVENT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9-]{15,79}$/;
const APP_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const BUILD_RE = /^(?:[0-9a-f]{7,40}|dev)$/;

// The seven representative journeys #3553 instruments for its failure
// report. That report (aggregate below) reads only these, so the navigation
// codes added for the admin Journey page (#3369) never change its numbers.
const JOURNEY_SCREENS = Object.freeze(new Set([
  'shell_boot', 'app_detail', 'app_discussion', 'feedback_dialog',
  'report_dialog', 'change_workspace', 'preview',
  // The first-session plan: "Get a ping when it's ready?" in the Homeroom
  // app (NativeChrome.askForPing), the ask its push_permission answers.
  'ping_ask',
  // The notification ask at its other moments (frontend/src/features/
  // notify-ask/): an invite sent, a suggestion, a reply, a community, a
  // project opening. Which moment is the account's record
  // (services/notification-asks.js), not this event's.
  'notify_ask',
]));
// Navigation (#3369): one code per screen root the shell reveals, so a
// person's path can be read in the order they took it. `app` is the running
// app; `project` is the platform's own surface about one app (its hub,
// Workshop, discussion, a change). Named roots only: never an address, a
// conversation or anything inside an app.
//
// The first-run sheets and the welcome tour are steps too: drawn over a
// screen, they are where a newcomer is, and "shown, not answered" is read
// from them. Each reports itself; closing one re-reports the screen under it.
//
// `assistant` was Global Chat's screen. Nothing reports it since Global Chat
// was removed, but it stays a code so the visits already recorded still read
// as steps (journey.js) and as landings in the page-load report. So does
// `my_proposals`, Me › Your work's screen, which the Homeroom bot tab's
// History replaced on 5 Nov 2026, and so do `discover` and `communities`,
// since One Home (#6361) retired Discover's screen and the Communities list;
// `needs` is the page left of the latter. `agent_session` was the agent
// chat's screen, and stays for the same reason.
const NAV_SCREENS = Object.freeze(new Set([
  'home', 'discover', 'communities', 'needs', 'weekly_digest', 'challenges', 'profile', 'my_proposals',
  'settings', 'messages', 'assistant', 'agent_session', 'ai', 'app', 'project',
  'username_sheet', 'terms_sheet', 'join_sheet', 'tour',
]));
const SCREENS = Object.freeze(new Set([...JOURNEY_SCREENS, ...NAV_SCREENS]));
// How a person arrived at a navigation screen. `returned` marks the screen
// re-reported when the app comes back to the foreground after a long break:
// the phone app keeps one page open for days, so without it two days of use
// would read as one visit.
const VIAS = Object.freeze(new Set(['own', 'nudged', 'handed', 'address', 'back', 'returned']));
const SCHEMA_VERSIONS = Object.freeze(new Set([1, 2]));
const ACTIONS = Object.freeze(new Set([
  'shell_boot', 'app_detail_load', 'app_discussion_load',
  'feedback_submit', 'content_report_submit', 'change_create', 'preview_open',
  // The answer to the ping ask: success is allowed, failure (access_denied)
  // is the phone's permission refused, cancelled is "Not now". A guardrail
  // of the first-session plan: how often pushes are denied.
  'push_permission',
  // A request/proposal/governance page opened from a link (#4524): the
  // measure the fast-open work reports against. Keep identical with the
  // client's ACTIONS.
  'topic_load',
]));
const KINDS = Object.freeze(new Set([
  'screen_visit', 'action_attempt', 'action_outcome', 'repeated_action',
  'loading_timeout', 'navigation_abandonment', 'recovery', 'boot_failure',
  // The page was hidden or closed while a navigation screen was showing: the
  // end of the last screen of a visit, so time on it is known.
  'screen_hidden',
  // One measured full page load (#4965): a duration credited to the first
  // real screen the shell showed, or shell_boot when none did before it
  // ended.
  'page_load',
  // A script error after boot (platform signals, wave 2), or a part of the
  // shell that stopped because of one: a fixed name, this origin's own
  // frame, and the browser's own sentence or the part's name, on the screen
  // showing. services/signal-observers/client-errors.js files the ones
  // several visits hit; topic-figures.js counts the visits.
  'client_error',
  // Reads the browser's session guard cut off on one page load (#6002,
  // frontend/src/lib/api-cache-identity.ts): each fenced route's template,
  // why, how many, and whether the page was signed in.
  // services/signal-observers/session-fences.js files the ones that should
  // never happen.
  'session_fence',
  // Where a signed-out invite page first settled (#6002): the card, the
  // dead-link page, or the pitch after the read failed or took too long.
  // Counted beside the invite opens in the admin Journey.
  'invite_settlement',
]));
const OUTCOMES = Object.freeze(new Set(['success', 'failure', 'cancelled']));
const ERROR_CODES = Object.freeze(new Set([
  'access_denied', 'app_blocked', 'boot_incomplete', 'boot_rejection',
  'boot_resource_failed', 'boot_script_error', 'boot_step_failed',
  'conflict', 'invalid_response', 'network', 'not_found', 'offline',
  'rate_limited', 'server_error', 'target_unavailable', 'unavailable',
  'unknown',
]));
const EVENT_KEYS = Object.freeze([
  'id', 'visitId', 'attemptId', 'kind', 'screen', 'action', 'outcome',
  'errorCode', 'durationMs', 'appSlug', 'build', 'occurredAt', 'sequence',
  'via', 'errorName', 'template', 'frame', 'part', 'signedIn', 'fences', 'settled',
]);

// ── client_error ────────────────────────────────────────────────────────
//
// Exactly these fields, and none of them can hold a word a person typed or
// named: `template` is a line of CLIENT_ERROR_MESSAGES or nothing, matched
// again here because a page opened before the list sends the message with
// only quoted text, numbers, links and emails taken out. What is stored can
// end in a public request (signal-observers/client-errors.js). Keep the
// names, the parts, the messages, how one is matched and the frame's pattern
// identical with public/js/ui-telemetry.js (tests/client-errors.test.js
// holds them to each other).
const CLIENT_ERROR_KEYS = Object.freeze([
  'id', 'visitId', 'kind', 'screen', 'errorCode', 'errorName', 'template', 'frame', 'part',
  'build', 'occurredAt', 'sequence',
]);
const CLIENT_ERROR_ONLY_KEYS = Object.freeze(['errorName', 'template', 'frame', 'part']);
const CLIENT_ERROR_NAMES = Object.freeze(new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError',
  'EvalError', 'URIError', 'AggregateError', 'InternalError', 'DOMException',
  'AbortError', 'NotAllowedError', 'NotFoundError', 'NotSupportedError',
  'InvalidStateError', 'SecurityError', 'QuotaExceededError', 'NetworkError',
  'TimeoutError', 'DataCloneError', 'InvalidAccessError',
  'HierarchyRequestError', 'InvalidCharacterError', 'NotReadableError',
  'OperationError',
]));
const CLIENT_ERROR_CODE_RE = /^js_[a-z0-9]{6,16}$/;
// The first frame in this origin's own scripts, without origin, build
// prefix or query: `/js/app.js:12:34`, `/shell/assets/shell.js:1:2345`.
const CLIENT_ERROR_FRAME_RE = /^\/(?:js|shell\/assets)\/[A-Za-z0-9_.\/-]{1,160}:\d{1,7}:\d{1,7}$/;
const MAX_TEMPLATE_CHARS = 160;
// The parts of the shell that can stop on their own; any other is `other`.
const CLIENT_ERROR_PARTS = Object.freeze(new Set([
  'HomeScreen', 'WorkshopScreen', 'WeeklyDigestScreen', 'CommunitiesScreen',
  'LeaderboardScreen', 'ProfileScreen', 'AdminScreen', 'SettingsScreen', 'MessagesScreen',
  'AiScreen', 'LandingScreen', 'WaitingScreen', 'WaitlistScreen', 'MoreScreen',
  'AppViewIsland', 'PlatformHeader', 'PlatformTabs', 'NavDrawer', 'SidePanel', 'ImproveIsland',
  'AppContextIsland', 'NotificationsIsland', 'StagingOverlay', 'VisualCompareOverlay',
  'Dialogs', 'FirstSession', 'InvitePreview', 'LegacyPortals', 'SkipToNavigation',
  'ConnectionStatus', 'LanguageNotice', 'MobileInstallBanner', 'ViewAsNonAdminBanner',
  'PagePlaceholder', 'ParkedStrip', 'StripBack', 'DevConsolePanel', 'OnboardingTour',
  'StoppedNotice',
  'portal:app-content', 'portal:dev-workshop', 'portal:dev-kanban-filterbar',
  'portal:dev-topic-thread', 'portal:dev-chat-body', 'portal:gc-messages',
  'portal:gc-thread-head', 'portal:gc-thread-messages', 'portal:attr-popover',
  'portal:voting-help-popover', 'portal:llm-consent-modal', 'portal:permission-consent-modal',
  'portal:node-pill-sheet-body', 'portal:wallet-sheet-body', 'portal:comment-pin-host',
]));
const CLIENT_ERROR_MESSAGES = Object.freeze([
  'Cannot read properties of undefined (reading [string])',
  'Cannot read properties of null (reading [string])',
  'Cannot read properties of undefined',
  'Cannot read properties of null',
  'Cannot set properties of undefined (setting [string])',
  'Cannot set properties of null (setting [string])',
  'Cannot destructure property [string] of [string] as it is undefined.',
  'Cannot destructure property [string] of [string] as it is null.',
  'Cannot destructure [string] as it is undefined.',
  'Cannot destructure [string] as it is null.',
  'Cannot access [string] before initialization',
  'Cannot convert undefined or null to object',
  'Cannot convert object to primitive value',
  'Cannot convert a Symbol value to a string',
  'Cannot assign to read only property [string] of object [string]',
  'Cannot add property [name], object is not extensible',
  'Cannot delete property [string] of [name]',
  'Cannot redefine property: [name]',
  'Cannot use \'in\' operator to search for [string] in [string]',
  'Class constructor [name] cannot be invoked without \'new\'',
  'Converting circular structure to JSON[string]',
  'Assignment to constant variable.',
  'Illegal invocation',
  'Reduce of empty array with no initial value',
  'Maximum call stack size exceeded',
  'Maximum call stack size exceeded.',
  'Invalid array length',
  'Invalid string length',
  'Invalid time value',
  'Invalid regular expression: [string]',
  'Unexpected token [string], [string] is not valid JSON',
  'Unexpected end of JSON input',
  'Unexpected non-whitespace character after JSON at position [number]',
  'Unterminated string in JSON at position [number]',
  'Expected [string] in JSON at position [number]',
  '[string] is not valid JSON',
  'Unexpected token [string]',
  'Unexpected identifier [string]',
  'Unexpected end of input',
  'Invalid or unexpected token',
  'URI malformed',
  'undefined is not an object (evaluating [string])',
  'null is not an object (evaluating [string])',
  'undefined is not a function (near [string])',
  '[name] is not a constructor (evaluating [string])',
  '[name] is not a function. (In [string], [string] is undefined)',
  '[name] is not a function. (In [string], [string] is null)',
  '[name] is not a function. (In [string], [string] is [name])',
  '[name] is not a function or its return value is not iterable',
  '[name] is not a function',
  '[name] is not iterable (cannot read property [string])',
  '[name] is not iterable',
  '[name] is not a constructor',
  '[name] is not defined',
  'Can\'t find variable: [name]',
  'Cannot access uninitialized variable.',
  'Attempted to assign to readonly property.',
  'Attempting to define property on object that is not extensible.',
  'JSON Parse error: [string]',
  'JSON.stringify cannot serialize cyclic structures.',
  'Type error',
  'can\'t access property [string], [name] is undefined',
  'can\'t access property [string], [name] is null',
  'can\'t access property [string] of undefined',
  'can\'t access property [string] of null',
  'can\'t access lexical declaration [string] before initialization',
  'can\'t convert undefined to object',
  'can\'t convert null to object',
  'can\'t define property [string]: [string] is not extensible',
  'invalid assignment to const [string]',
  'invalid array length',
  'invalid date',
  'too much recursion',
  'cyclic object value',
  'JSON.parse: [string]',
  'reduce of empty array with no initial value',
  '[string] is read-only',
  '[name] is undefined',
  '[name] is null',
  'Failed to execute \'removeChild\' on \'Node\': The node to be removed is not a child of this node.',
  'Failed to execute \'insertBefore\' on \'Node\': The node before which the new node is to be inserted is not a child of this node.',
  'Failed to execute \'setItem\' on \'Storage\': Setting the value of [string] exceeded the quota.',
  'Failed to execute \'json\' on \'Response\': [string]',
  'Failed to execute [string] on [string]: [string]',
  'Failed to construct [string]: [string]',
  'Failed to read the [string] property from [string]: [string]',
  'Failed to set the [string] property on [string]: [string]',
  'Node.removeChild: The node to be removed is not a child of this node',
  'Node.insertBefore: Child to insert before is not a child of this node',
  'The object can not be found here.',
  'The object is in an invalid state.',
  'The operation is insecure.',
  'The operation is not supported.',
  'The quota has been exceeded.',
  'The string did not match the expected pattern.',
  'Permission denied to access property [string]',
  'Failed to fetch',
  'Failed to fetch dynamically imported module: [string]',
  'error loading dynamically imported module: [string]',
  'Importing a module script failed.',
  'Unable to preload CSS for [string]',
  'Load failed',
  'NetworkError when attempting to fetch resource.',
  'network error',
  'The network connection was lost.',
  'The Internet connection appears to be offline.',
  'The request timed out.',
  'The operation was aborted.',
  'The operation was aborted due to timeout',
  'The operation timed out.',
  'The user aborted a request.',
  'signal is aborted without reason',
  'signal timed out',
  'Fetch is aborted',
  'The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.',
  'The play method is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.',
  'play() failed because the user didn\'t interact with the document first.[string]',
  'The play() request was interrupted by [string]',
  'The element has no supported sources.',
  'Failed to load because no supported source was found.',
  'Document is not focused.',
  'Permission denied',
  'Write permission denied.',
  'Read permission denied.',
  'ResizeObserver loop completed with undelivered notifications.',
  'ResizeObserver loop limit exceeded',
]);
const MESSAGE_SLOT_RE = /\[(?:string|name|number)\]/;
const REACT_ERROR_RE = /^Minified React error #(\d{1,3})(?!\d)/;

function isClientErrorFrame(value) {
  return typeof value === 'string' && CLIENT_ERROR_FRAME_RE.test(value)
    && !value.includes('..') && !value.includes('//');
}

// Whether `text` is this message, with anything in its slots.
function fitsMessage(text, message) {
  const pieces = message.split(MESSAGE_SLOT_RE);
  if (pieces.length === 1) return text === message;
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  const end = text.length - last.length;
  if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}

/** Pure: the line of CLIENT_ERROR_MESSAGES this message is, or ''. */
function knownMessage(raw) {
  const text = String(raw == null ? '' : raw).slice(0, 2000).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const react = REACT_ERROR_RE.exec(text);
  if (react) return `Minified React error #${react[1]}`;
  return CLIENT_ERROR_MESSAGES.find((message) => fitsMessage(text, message)) || '';
}

/** Pure: a short stable hash (cyrb53, base 36, 11 characters). */
function errorHash(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36).padStart(11, '0');
}

/**
 * Pure: the code an error is grouped by: its kind, the browser's sentence,
 * the part that stopped, the script's file, and the place in it. `place` is
 * the print of the code there (services/script-place.js), which stays the
 * same from one release to the next; until it is read, or when it cannot be,
 * it is the line and column, so two faults never share a code.
 */
function clientErrorCode({ errorName, template, frame, part, place }) {
  const file = String(frame || '').replace(/:\d+:\d+$/, '');
  return `js_${errorHash([errorName, part || '', template || '', file, place || ''].join('|'))}`;
}

class TelemetryValidationError extends Error {}

// Which language a person's browser asks for first, so the languages Homeroom
// ships can be chosen from the people who use it (#3659). The client sends
// nothing new: this reads the Accept-Language header of the request that
// delivers a batch, and insertBatch notes it on that batch's shell start.
// Kept to language, script and region ("es-MX", "zh-Hant-TW"): a tag's
// variants and extensions say more about a device than a language list needs.
const BROWSER_LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const MAX_ACCEPT_LANGUAGE_LENGTH = 512;

function browserLanguage(header) {
  if (typeof header !== 'string' || !header || header.length > MAX_ACCEPT_LANGUAGE_LENGTH) return null;
  let best = null;
  for (const part of header.split(',')) {
    const [range, ...parameters] = part.split(';').map((piece) => piece.trim());
    const weight = parameters.find((piece) => /^q=/i.test(piece));
    const q = weight === undefined ? 1 : Number(weight.slice(2));
    // Listed first wins a tie, which is how browsers order equal preferences.
    if (!range || range === '*' || !(q > 0) || q > 1 || (best && q <= best.q)) continue;
    best = { range, q };
  }
  if (!best) return null;
  let locale;
  try { locale = new Intl.Locale(best.range); } catch { return null; }
  const tag = [locale.language, locale.script, locale.region].filter(Boolean).join('-');
  return BROWSER_LANGUAGE_RE.test(tag) ? tag : null;
}

// Browser checks use real authenticated sessions so protected screens can be
// exercised. Their fixed handles are the authoritative boundary: role is not
// one, because human full/view admins still produce useful journey evidence.
function isEligibleUser(user) {
  return !!user?.id && !usernames.isServiceIdentity(user.username);
}

// Eligible, and has not objected to being recorded (services/usage-analytics.js:
// screen usage data is recorded for everyone; somebody who asks is added to
// the Journey page's left-out list as "objected"). This is the answer
// /api/auth/me sends as uiTelemetryEligible and the collector enforces.
async function isRecordable(pool, user) {
  if (!isEligibleUser(user)) return false;
  return usageAnalytics.recordsUsage(pool, user.id);
}

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, allowed, label) {
  if (!plainObject(value)) throw new TelemetryValidationError(`${label} must be an object`);
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra) throw new TelemetryValidationError(`${label} contains unsupported field: ${extra}`);
}

function opaqueId(value, label, optional = false) {
  if (optional && value == null) return null;
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new TelemetryValidationError(`${label} must be an opaque id`);
  }
  return value;
}

function integer(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TelemetryValidationError(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function oneOf(value, allowed, label, optional = false) {
  if (optional && value == null) return null;
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new TelemetryValidationError(`${label} is not allowlisted`);
  }
  return value;
}

function eventTimestamp(value, nowMs) {
  if (typeof value !== 'string' || value.length > 32) {
    throw new TelemetryValidationError('event.occurredAt must be an RFC3339 timestamp');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)
      || ms < nowMs - MAX_EVENT_AGE_MS
      || ms > nowMs + MAX_FUTURE_SKEW_MS) {
    throw new TelemetryValidationError('event.occurredAt is outside the accepted window');
  }
  return new Date(ms).toISOString();
}

// A script error, or a part that stopped: its own fields, and none of an
// attempt's. Null when nothing it says may be kept (an older page's message
// of our own, with no place): dropped alone, not with the batch it came in.
function parseClientError(value, index, nowMs) {
  const label = `events[${index}]`;
  exactKeys(value, CLIENT_ERROR_KEYS, label);
  const screen = oneOf(value.screen, SCREENS, `${label}.screen`);
  if (typeof value.errorCode !== 'string' || !CLIENT_ERROR_CODE_RE.test(value.errorCode)) {
    throw new TelemetryValidationError(`${label}.errorCode is not a script error code`);
  }
  const errorName = oneOf(value.errorName, CLIENT_ERROR_NAMES, `${label}.errorName`);
  if (value.template != null
      && (typeof value.template !== 'string' || value.template.length > MAX_TEMPLATE_CHARS)) {
    throw new TelemetryValidationError(`${label}.template must be at most ${MAX_TEMPLATE_CHARS} characters`);
  }
  let part = null;
  if (value.part != null) part = CLIENT_ERROR_PARTS.has(value.part) ? value.part : 'other';
  let frame = null;
  if (value.frame != null) {
    if (!isClientErrorFrame(value.frame)) {
      throw new TelemetryValidationError(`${label}.frame must be a frame in this origin's own scripts`);
    }
    frame = value.frame;
  }
  // A stopped part says where, and never what the message was.
  const template = part ? null : knownMessage(value.template) || null;
  const place = frame ? frame.slice(frame.search(/\d+:\d+$/)) : '';
  // The code is the collector's own, so a client cannot file one error
  // under another's.
  const errorCode = clientErrorCode({ errorName, template, frame, part, place });
  let build = null;
  if (value.build != null) {
    if (typeof value.build !== 'string' || !BUILD_RE.test(value.build)) {
      throw new TelemetryValidationError(`${label}.build is invalid`);
    }
    build = value.build;
  }
  const event = {
    eventId: opaqueId(value.id, `${label}.id`),
    visitId: opaqueId(value.visitId, `${label}.visitId`),
    attemptId: null,
    kind: 'client_error',
    screen,
    action: null,
    outcome: null,
    errorCode,
    durationMs: null,
    appSlug: null,
    build,
    occurredAt: eventTimestamp(value.occurredAt, nowMs),
    sequence: integer(value.sequence, `${label}.sequence`, 1, 1_000_000),
    via: null,
    errorName,
    template,
    frame,
    part,
    place,
  };
  return part || template || frame ? event : null;
}

// The code at each error's place, from the script this process serves: the
// error is grouped by it, and the request that is filed can show it.
async function readPlaces(batchEvents, read = scriptPlace) {
  for (const event of batchEvents) {
    if (event.kind !== 'client_error' || !event.frame) continue;
    const found = await read(event.frame, event.build);
    if (!found) continue;
    event.place = found.print;
    event.near = found.near;
    event.errorCode = clientErrorCode(event);
  }
}

// ── session_fence / invite_settlement (#6002) ───────────────────────────
//
// A fence report says which reads the session guard cut off: never a query,
// a link code or a name. The client sends each path with its query dropped
// and every code or id replaced (`/api/public/invites/<token>`); the
// collector refuses one that still holds a code and stores only the route
// it matched, as Express declared it (`/api/public/invites/:token`), so a
// username or project in an address never reaches a row. Keep the reasons,
// the path pattern and the caps identical with public/js/ui-telemetry.js.
const FENCE_REASONS = Object.freeze(new Set(['epoch', 'scope', 'native']));
const FENCE_PATH_RE = /^\/api(?:\/[A-Za-z0-9._~:<>-]{1,64}){0,12}$/;
const FENCE_TOKEN_SEGMENT_RE = /\/[A-Za-z0-9_-]{22,}(?=\/|$)/;
const MAX_FENCE_ENTRIES = 16;
const MAX_FENCE_COUNT = 1000;
const INVITE_SETTLED = Object.freeze(new Set(['card', 'dead', 'failed', 'timeout']));
const FENCE_ONLY_KEYS = Object.freeze(['signedIn', 'fences', 'settled']);
const FENCE_KEYS = Object.freeze([
  'id', 'visitId', 'kind', 'screen', 'build', 'occurredAt', 'sequence', 'signedIn', 'fences',
]);
const SETTLEMENT_KEYS = Object.freeze([
  'id', 'visitId', 'kind', 'screen', 'build', 'occurredAt', 'sequence', 'settled',
]);
const ROUTE_SEGMENT_RE = /^(?::[A-Za-z0-9_]+|[A-Za-z0-9._~-]+)$/;

function routeSegments(template) {
  if (typeof template !== 'string' || !template.startsWith('/api/')) return null;
  const segments = template.split('/').slice(1);
  return segments.every((segment) => ROUTE_SEGMENT_RE.test(segment)) ? segments : null;
}

/**
 * Pure: the route a reported path belongs to, from `routes` (templates as
 * Express declared them). A literal must be equal and a `:param` matches
 * any one segment; the template with the most literal segments wins. A
 * path no route matches is `/api/<first segment>/…` when that segment
 * begins some route, else `/api/…`: never a segment nobody declared.
 */
function routeTemplate(path, routes = []) {
  const segments = String(path || '').split('/').slice(1);
  let best = null;
  let bestLiterals = -1;
  let knownFirst = false;
  for (const template of routes) {
    const parts = routeSegments(template);
    if (!parts) continue;
    if (parts.length > 1 && !parts[1].startsWith(':') && parts[1] === segments[1]) knownFirst = true;
    if (parts.length !== segments.length) continue;
    let literals = 0;
    let matches = true;
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i].startsWith(':')) continue;
      if (parts[i] !== segments[i]) { matches = false; break; }
      literals += 1;
    }
    if (matches && literals > bestLiterals) { best = template; bestLiterals = literals; }
  }
  if (best) return best;
  return knownFirst ? `/api/${segments[1]}/\u2026` : '/api/\u2026';
}

// The /api/ routes an Express app declared, read from its router once per
// shape of its stack. Routers mounted at the root are read through.
const routeCache = new WeakMap();
function apiRouteTemplates(app) {
  try {
    const stack = app && app._router && app._router.stack;
    if (!Array.isArray(stack)) return [];
    const cached = routeCache.get(stack);
    if (cached && cached.length === stack.length) return cached.routes;
    const found = new Set();
    const walk = (layers, depth) => {
      for (const layer of layers) {
        const route = layer && layer.route;
        if (route) {
          for (const p of Array.isArray(route.path) ? route.path : [route.path]) {
            if (routeSegments(p)) found.add(p);
          }
        } else if (depth < 4 && layer && layer.handle && Array.isArray(layer.handle.stack)
            && layer.regexp && layer.regexp.fast_slash) {
          walk(layer.handle.stack, depth + 1);
        }
      }
    };
    walk(stack, 0);
    const routes = [...found];
    routeCache.set(stack, { length: stack.length, routes });
    return routes;
  } catch (_) {
    return [];
  }
}

function baseFields(value, label, nowMs) {
  let build = null;
  if (value.build != null) {
    if (typeof value.build !== 'string' || !BUILD_RE.test(value.build)) {
      throw new TelemetryValidationError(`${label}.build is invalid`);
    }
    build = value.build;
  }
  return {
    eventId: opaqueId(value.id, `${label}.id`),
    visitId: opaqueId(value.visitId, `${label}.visitId`),
    attemptId: null,
    screen: oneOf(value.screen, SCREENS, `${label}.screen`),
    action: null,
    outcome: null,
    errorCode: null,
    durationMs: null,
    appSlug: null,
    build,
    occurredAt: eventTimestamp(value.occurredAt, nowMs),
    sequence: integer(value.sequence, `${label}.sequence`, 1, 1_000_000),
    via: null,
  };
}

function parseSessionFence(value, index, nowMs, routes) {
  const label = `events[${index}]`;
  exactKeys(value, FENCE_KEYS, label);
  if (typeof value.signedIn !== 'boolean') {
    throw new TelemetryValidationError(`${label}.signedIn must be a boolean`);
  }
  const fences = value.fences;
  if (!Array.isArray(fences) || fences.length < 1 || fences.length > MAX_FENCE_ENTRIES) {
    throw new TelemetryValidationError(`${label}.fences must contain 1-${MAX_FENCE_ENTRIES} entries`);
  }
  // Entries that match the same route and reason are one.
  const byKey = new Map();
  fences.forEach((entry, i) => {
    const at = `${label}.fences[${i}]`;
    exactKeys(entry, ['path', 'reason', 'public', 'count'], at);
    if (typeof entry.path !== 'string' || !FENCE_PATH_RE.test(entry.path)
        || FENCE_TOKEN_SEGMENT_RE.test(entry.path)) {
      throw new TelemetryValidationError(`${at}.path must be a path with every code replaced`);
    }
    const reason = oneOf(entry.reason, FENCE_REASONS, `${at}.reason`);
    if (typeof entry.public !== 'boolean') throw new TelemetryValidationError(`${at}.public must be a boolean`);
    const count = integer(entry.count, `${at}.count`, 1, MAX_FENCE_COUNT);
    const path = routeTemplate(entry.path, routes);
    const key = `${reason}|${path}`;
    const seen = byKey.get(key);
    if (seen) seen.count = Math.min(MAX_FENCE_COUNT, seen.count + count);
    // `public` is the collector's own, from the route, never the client's.
    else byKey.set(key, { path, reason, public: path.startsWith('/api/public/'), count });
  });
  return {
    ...baseFields(value, label, nowMs),
    kind: 'session_fence',
    signedIn: value.signedIn,
    fences: [...byKey.values()],
  };
}

function parseInviteSettlement(value, index, nowMs) {
  const label = `events[${index}]`;
  exactKeys(value, SETTLEMENT_KEYS, label);
  if (value.screen !== 'shell_boot') {
    throw new TelemetryValidationError(`${label}.screen must be shell_boot`);
  }
  return {
    ...baseFields(value, label, nowMs),
    kind: 'invite_settlement',
    settled: oneOf(value.settled, INVITE_SETTLED, `${label}.settled`),
  };
}

function parseEvent(value, index, nowMs, routes = []) {
  exactKeys(value, EVENT_KEYS, `events[${index}]`);
  const kind = oneOf(value.kind, KINDS, `events[${index}].kind`);
  if (kind === 'client_error') return parseClientError(value, index, nowMs);
  if (kind === 'session_fence') return parseSessionFence(value, index, nowMs, routes);
  if (kind === 'invite_settlement') return parseInviteSettlement(value, index, nowMs);
  const scriptOnly = CLIENT_ERROR_ONLY_KEYS.find((key) => value[key] != null);
  if (scriptOnly) {
    throw new TelemetryValidationError(`${scriptOnly} is only valid on a client_error`);
  }
  const fenceOnly = FENCE_ONLY_KEYS.find((key) => value[key] != null);
  if (fenceOnly) {
    throw new TelemetryValidationError(`${fenceOnly} is only valid on a session_fence or invite_settlement`);
  }
  const screen = oneOf(value.screen, SCREENS, `events[${index}].screen`);
  const action = oneOf(value.action, ACTIONS, `events[${index}].action`, true);
  const outcome = oneOf(value.outcome, OUTCOMES, `events[${index}].outcome`, true);
  const errorCode = oneOf(value.errorCode, ERROR_CODES, `events[${index}].errorCode`, true);
  const attemptId = opaqueId(value.attemptId, `events[${index}].attemptId`, true);
  const via = oneOf(value.via, VIAS, `events[${index}].via`, true);
  if (via && !(kind === 'screen_visit' && NAV_SCREENS.has(screen))) {
    throw new TelemetryValidationError('via is only valid on a navigation screen_visit');
  }
  if (kind === 'screen_hidden' && (!NAV_SCREENS.has(screen) || attemptId || action || outcome
      || errorCode || value.durationMs != null)) {
    throw new TelemetryValidationError('screen_hidden is a bare mark on a navigation screen');
  }

  if (kind === 'action_attempt' && (!action || !attemptId)) {
    throw new TelemetryValidationError('action_attempt requires action and attemptId');
  }
  if (['action_outcome', 'loading_timeout', 'navigation_abandonment', 'recovery', 'repeated_action']
    .includes(kind) && (!action || !attemptId)) {
    throw new TelemetryValidationError(`${kind} requires action and attemptId`);
  }
  if (kind === 'action_outcome' && !outcome) {
    throw new TelemetryValidationError('action_outcome requires outcome');
  }
  if (kind !== 'action_outcome' && outcome) {
    throw new TelemetryValidationError('outcome is only valid for action_outcome');
  }
  if (kind === 'boot_failure' && (!errorCode || screen !== 'shell_boot')) {
    throw new TelemetryValidationError('boot_failure requires a safe errorCode on shell_boot');
  }
  if (errorCode && kind !== 'boot_failure'
      && !(kind === 'action_outcome' && outcome === 'failure')) {
    throw new TelemetryValidationError('errorCode is only valid for failures');
  }

  let appSlug = null;
  if (value.appSlug != null) {
    if (typeof value.appSlug !== 'string' || !APP_SLUG_RE.test(value.appSlug)) {
      throw new TelemetryValidationError(`events[${index}].appSlug is invalid`);
    }
    appSlug = value.appSlug;
  }
  let build = null;
  if (value.build != null) {
    if (typeof value.build !== 'string' || !BUILD_RE.test(value.build)) {
      throw new TelemetryValidationError(`events[${index}].build is invalid`);
    }
    build = value.build;
  }
  const durationMs = value.durationMs == null ? null
    : integer(value.durationMs, `events[${index}].durationMs`, 0, MAX_DURATION_MS);
  if (kind === 'screen_visit' && (attemptId || action || outcome || errorCode || durationMs != null)) {
    throw new TelemetryValidationError('screen_visit cannot carry action details');
  }
  if (kind === 'action_attempt' && (outcome || errorCode || durationMs != null)) {
    throw new TelemetryValidationError('action_attempt cannot carry an outcome');
  }
  if (kind === 'action_outcome' && durationMs == null) {
    throw new TelemetryValidationError('action_outcome requires durationMs');
  }
  if (kind === 'action_outcome' && outcome === 'failure' && !errorCode) {
    throw new TelemetryValidationError('failed action_outcome requires a safe errorCode');
  }
  if (['loading_timeout', 'navigation_abandonment', 'recovery'].includes(kind)
      && durationMs == null) {
    throw new TelemetryValidationError(`${kind} requires durationMs`);
  }
  if (kind === 'repeated_action' && durationMs != null) {
    throw new TelemetryValidationError('repeated_action cannot carry durationMs');
  }
  // A page load (#4965) is one bare duration on the screen it is credited to:
  // only the screen name and the milliseconds are sent, nothing about a
  // visit or an attempt is known.
  if (kind === 'page_load' && !(NAV_SCREENS.has(screen) || screen === 'shell_boot')) {
    throw new TelemetryValidationError('page_load is a duration on a landing screen');
  }
  if (kind === 'page_load' && (attemptId || action || outcome || errorCode || via)) {
    throw new TelemetryValidationError('page_load is a bare duration');
  }
  if (kind === 'page_load' && durationMs == null) {
    throw new TelemetryValidationError('page_load requires durationMs');
  }
  if (kind === 'boot_failure' && (action !== 'shell_boot' || !attemptId || durationMs != null)) {
    throw new TelemetryValidationError('boot_failure requires the shell_boot attempt');
  }
  return {
    eventId: opaqueId(value.id, `events[${index}].id`),
    visitId: opaqueId(value.visitId, `events[${index}].visitId`),
    attemptId,
    kind,
    screen,
    action,
    outcome,
    errorCode,
    durationMs,
    appSlug,
    build,
    occurredAt: eventTimestamp(value.occurredAt, nowMs),
    sequence: integer(value.sequence, `events[${index}].sequence`, 1, 1_000_000),
    via,
  };
}

function parseBatch(body, { nowMs = Date.now(), routes = [] } = {}) {
  if (Buffer.byteLength(JSON.stringify(body || {}), 'utf8') > MAX_BODY_BYTES) {
    throw new TelemetryValidationError('batch is too large');
  }
  exactKeys(body, ['schemaVersion', 'batchId', 'events', 'delivery'], 'body');
  // Version 2 adds navigation (#3369). Version 1 stays accepted: a shell
  // cached before it shipped keeps reporting its failures, and the Journey
  // page reads a person with no navigation rows as "no navigation data".
  if (!SCHEMA_VERSIONS.has(body.schemaVersion)) {
    throw new TelemetryValidationError('schemaVersion must be 1 or 2');
  }
  const batchId = opaqueId(body.batchId, 'batchId');
  if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > MAX_BATCH_EVENTS) {
    throw new TelemetryValidationError(`events must contain 1-${MAX_BATCH_EVENTS} records`);
  }
  exactKeys(body.delivery, ['failedBatches', 'droppedEvents'], 'delivery');
  const delivery = {
    failedBatches: integer(body.delivery.failedBatches, 'delivery.failedBatches', 0, 10_000),
    droppedEvents: integer(body.delivery.droppedEvents, 'delivery.droppedEvents', 0, 10_000),
  };
  const parsed = body.events.map((value, index) => parseEvent(value, index, nowMs, routes)).filter(Boolean);
  const ids = new Set(parsed.map((event) => event.eventId));
  if (ids.size !== parsed.length) throw new TelemetryValidationError('event ids must be unique within a batch');
  return { batchId, events: parsed, delivery };
}

// The most a signed-out page sends in one anonymous report, the most one
// source (anonymousSource) may store in a day, and how long these rows are
// kept (pruneAnonymous, the ui-telemetry-anonymous-retention clock).
const MAX_ANONYMOUS_EVENTS = 4;
const MAX_ANONYMOUS_PER_SOURCE_DAY = 40;
const ANONYMOUS_RETENTION_DAYS = 30;

// Where an anonymous report came from, as the collector itself sees it: an
// HMAC of the address's NETWORK and the day under a server key, 16 hex
// characters. The network is an IPv4 address, or an IPv6 address's /48
// (express-rate-limit ipKeyGenerator with a /48 subnet): one ordinary IPv6
// allocation is a /48, which holds 256 of the /56s the rate limiters key
// by, so a source is the whole allocation and one site cannot pass for the
// five sources an anonymous-only signal needs.
const SOURCE_IPV6_SUBNET = 48;
// It is never the client's own visit id, which anybody can make up, so the
// signals that read these rows (signal-observers/session-fences.js) count
// distinct sources a forger cannot multiply from one address. It names
// nobody, changes every day, and cannot be turned back into an address
// without the key. Without a configured key a process uses its own.
const PROCESS_SOURCE_KEY = crypto.randomBytes(32);
function anonymousSource(ip, { key = null, now = Date.now() } = {}) {
  const day = new Date(now).toISOString().slice(0, 10);
  let network = 'unknown';
  try { network = ip ? ipKeyGenerator(String(ip), SOURCE_IPV6_SUBNET) : 'unknown'; } catch (_) { network = String(ip || 'unknown'); }
  return crypto.createHmac('sha256', key || PROCESS_SOURCE_KEY)
    .update(`ui-telemetry-source:${day}:${network}`)
    .digest('hex').slice(0, 16);
}

/**
 * A signed-out page's batch: parseBatch, then only invite landings and
 * fence reports from a page that was signed out, at most four.
 */
function parseAnonymousBatch(body, options = {}) {
  const batch = parseBatch(body, options);
  if (batch.events.length > MAX_ANONYMOUS_EVENTS) {
    throw new TelemetryValidationError(`an anonymous report holds at most ${MAX_ANONYMOUS_EVENTS} records`);
  }
  for (const event of batch.events) {
    const allowed = event.kind === 'invite_settlement'
      || (event.kind === 'session_fence' && event.signedIn === false);
    if (!allowed) {
      throw new TelemetryValidationError('a signed-out page reports only invite landings and its own cut-off reads');
    }
  }
  return batch;
}

function eventMetadata(event, language = null, source = null) {
  const metadata = {
    eventId: event.eventId,
    visitId: event.visitId,
    kind: event.kind,
    screen: event.screen,
    sequence: event.sequence,
  };
  for (const key of ['attemptId', 'action', 'outcome', 'errorCode', 'durationMs', 'build', 'via',
    'errorName', 'template', 'frame', 'part', 'place', 'near', 'signedIn', 'fences', 'settled']) {
    if (event[key] != null) metadata[key] = event[key];
  }
  // The collector's own source of an anonymous report (anonymousSource),
  // never a field a client sends: EVENT_KEYS has no `source`.
  if (source) metadata.source = source;
  // Once per shell start is all browserLanguages() reads.
  if (language && event.kind === 'screen_visit' && event.screen === 'shell_boot') {
    metadata.language = language;
  }
  return metadata;
}

// `language` is browserLanguage() of the delivering request, or null.
/**
 * A signed-out page's report, stored under `source` unless that source has
 * already stored MAX_ANONYMOUS_PER_SOURCE_DAY rows in the last day: a cap
 * the database holds, whatever the limiter let through. Serialised per
 * source, so two pods do not both pass the cap. Resolves { accepted,
 * capped }.
 */
async function insertAnonymous(pool, batch, { source, max = MAX_ANONYMOUS_PER_SOURCE_DAY } = {}) {
  if (!source) return { accepted: 0, capped: true };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ui-telemetry-anon:${source}`]);
    const { rows: [seen] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM events
        WHERE event_type = 'ui_experience' AND user_id IS NULL
          AND metadata->>'source' = $1 AND created_at > NOW() - interval '1 day'`, [source]);
    const room = Math.max(0, max - seen.n);
    let accepted = 0;
    for (const event of batch.events.slice(0, room)) {
      // Stored at the server's receipt time, never the client's: a report
      // backdated to just under a day old would otherwise leave the cap's
      // window at once and let its source store without end. When the page
      // says it happened is kept in the payload.
      const result = await client.query(
        `INSERT INTO events (user_id, event_type, metadata, created_at)
         VALUES (NULL, $1, $2::jsonb, NOW())`,
        [events.EVENT_TYPES.UI_EXPERIENCE,
          JSON.stringify({ ...eventMetadata(event, null, source), occurredAt: event.occurredAt })]);
      accepted += result.rowCount || 0;
    }
    await client.query('COMMIT');
    return { accepted, capped: room < batch.events.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The anonymous rows past ANONYMOUS_RETENTION_DAYS, deleted. */
async function pruneAnonymous(pool, { days = ANONYMOUS_RETENTION_DAYS } = {}) {
  const { rowCount } = await pool.query(
    `DELETE FROM events
      WHERE event_type = 'ui_experience' AND user_id IS NULL
        AND metadata->>'kind' IN ('session_fence', 'invite_settlement')
        AND created_at < NOW() - make_interval(days => $1::int)`, [days]);
  return { pruned: rowCount || 0 };
}

// `userId` null is a signed-out page's anonymous report
// (POST /api/ui-telemetry/anonymous), which keeps no delivery receipt.
async function insertBatch(pool, userId, batch, {
  language = null, receipt: keepReceipt = true, source = null, place = scriptPlace,
} = {}) {
  await readPlaces(batch.events, place);
  const client = await pool.connect();
  let accepted = 0;
  try {
    await client.query('BEGIN');
    for (const event of batch.events) {
      const result = await client.query(
        `INSERT INTO events (user_id, app_id, event_type, metadata, created_at)
         VALUES ($1, (SELECT id FROM apps WHERE slug = $2), $3, $4::jsonb, $5::timestamptz)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [userId, event.appSlug, events.EVENT_TYPES.UI_EXPERIENCE,
          JSON.stringify(eventMetadata(event, language, userId == null ? source : null)), event.occurredAt]
      );
      accepted += result.rowCount || 0;
    }
    if (!keepReceipt) {
      await client.query('COMMIT');
      return { accepted, duplicate: false };
    }
    const receipt = await client.query(
      `INSERT INTO events (user_id, event_type, metadata)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [userId, events.EVENT_TYPES.UI_TELEMETRY_DELIVERY, JSON.stringify({
        batchId: batch.batchId,
        submitted: batch.events.length,
        accepted,
        failedBatches: batch.delivery.failedBatches,
        droppedEvents: batch.delivery.droppedEvents,
      })]
    );
    if (!receipt.rowCount) {
      // A lost success response makes the client retry the same batch with
      // increased loss counters. Preserve the original accepted count while
      // letting that later delivery evidence reach the coverage report.
      await client.query(
        `UPDATE events SET metadata = metadata || jsonb_build_object(
           'failedBatches', GREATEST(COALESCE((metadata->>'failedBatches')::int, 0), $4::int),
           'droppedEvents', GREATEST(COALESCE((metadata->>'droppedEvents')::int, 0), $5::int)
         )
         WHERE user_id = $1 AND event_type = $2 AND metadata->>'batchId' = $3`,
        [userId, events.EVENT_TYPES.UI_TELEMETRY_DELIVERY, batch.batchId,
          batch.delivery.failedBatches, batch.delivery.droppedEvents]
      );
    }
    await client.query('COMMIT');
    return { accepted, duplicate: accepted === 0 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function safeServerError(status, message) {
  if (status === 429) return 'rate_limited';
  if (status === 403 || status === 401) return 'access_denied';
  if (status === 404 && /target unavailable/i.test(String(message || ''))) return 'target_unavailable';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status >= 500) return 'server_error';
  return 'unknown';
}

function requestOpaqueId(req, header) {
  const value = req && typeof req.get === 'function' ? req.get(header) : null;
  return typeof value === 'string' && ID_RE.test(value) ? value : null;
}

async function recordServerFailure(pool, req, { screen, action, status, message }) {
  if (!isEligibleUser(req?.user) || !SCREENS.has(screen) || !ACTIONS.has(action)) return;
  if (!(await isRecordable(pool, req.user))) return;
  const metadata = {
    eventId: crypto.randomUUID(),
    visitId: requestOpaqueId(req, 'x-ui-visit-id') || crypto.randomUUID(),
    attemptId: requestOpaqueId(req, 'x-ui-attempt-id'),
    kind: 'server_failure',
    screen,
    action,
    errorCode: safeServerError(status, message),
    source: 'server',
  };
  if (!metadata.attemptId) delete metadata.attemptId;
  return events.record(pool, {
    type: events.EVENT_TYPES.UI_EXPERIENCE,
    userId: req.user.id,
    metadata,
  });
}

function daysWindow(raw) {
  const value = Number(raw || 14);
  return [1, 7, 14, 30, 90].includes(value) ? value : 14;
}

// People per browser language over the window: each person once, under the
// language of their most recent shell start. The same people the failure
// report counts (no service identities, nobody who objected to recording,
// since neither is ever stored), admins left out unless asked for.
async function browserLanguages(pool, { days = 14, includeAdmins = false } = {}) {
  const { rows } = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (e.user_id) e.user_id, e.metadata->>'language' AS language
         FROM events e JOIN users u ON u.id = e.user_id
        WHERE e.event_type = 'ui_experience'
          AND e.metadata->>'kind' = 'screen_visit'
          AND e.metadata->>'screen' = 'shell_boot'
          AND e.metadata ? 'language'
          AND e.created_at >= NOW() - ($1::int * INTERVAL '1 day')
          AND ($3::boolean OR NOT u.is_admin)
          AND NOT (LOWER(u.username) = ANY($2::text[]))
        ORDER BY e.user_id, e.created_at DESC, e.id DESC
     )
     SELECT language, COUNT(*)::int AS people
       FROM latest GROUP BY language ORDER BY people DESC, language`,
    [days, [...usernames.SERVICE_IDENTITIES], !!includeAdmins]
  );
  const languages = rows.map((row) => ({ language: row.language, people: Number(row.people) }));
  return { days, people: languages.reduce((sum, row) => sum + row.people, 0), languages };
}

// Page load times (#4965): one duration per full page load, credited to the
// first real screen the shell showed. shell_boot rows are the loads that
// ended before any screen did. The same cohort rules as the failure report:
// no service identities, nobody who objected, admins left out unless asked
// for.
async function pageLoads(pool, { days = 14, includeAdmins = false } = {}) {
  const adminClause = includeAdmins ? '' : 'AND NOT u.is_admin';
  const loadScreens = [...NAV_SCREENS, 'shell_boot'];
  const loadBase = `e.created_at >= NOW() - ($1::int * INTERVAL '1 day') ${adminClause}
    AND NOT (LOWER(u.username) = ANY($2::text[]))
    AND e.metadata->>'screen' = ANY($3::text[])
    AND e.metadata->>'kind' = 'page_load'`;
  const percentiles = `ROUND(percentile_cont(0.5)
      WITHIN GROUP (ORDER BY (e.metadata->>'durationMs')::int))::int AS p50_ms,
    ROUND(percentile_cont(0.95)
      WITHIN GROUP (ORDER BY (e.metadata->>'durationMs')::int))::int AS p95_ms`;
  const [byScreen, total] = await Promise.all([
    pool.query(
      `SELECT e.metadata->>'screen' AS screen,
         COUNT(*)::int AS loads,
         COUNT(DISTINCT e.user_id)::int AS people,
         ${percentiles}
       FROM events e JOIN users u ON u.id = e.user_id
       WHERE e.event_type = 'ui_experience' AND ${loadBase}
       GROUP BY e.metadata->>'screen' ORDER BY loads DESC, screen ASC`,
      [days, [...usernames.SERVICE_IDENTITIES], loadScreens]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS loads,
         COUNT(DISTINCT e.user_id)::int AS people,
         ${percentiles}
       FROM events e JOIN users u ON u.id = e.user_id
       WHERE e.event_type = 'ui_experience' AND ${loadBase}`,
      [days, [...usernames.SERVICE_IDENTITIES], loadScreens]
    ),
  ]);
  const row = (r) => ({
    screen: r.screen,
    loads: Number(r.loads),
    people: Number(r.people),
    p50Ms: r.p50_ms == null ? null : Number(r.p50_ms),
    p95Ms: r.p95_ms == null ? null : Number(r.p95_ms),
  });
  return {
    days,
    total: { ...row(total.rows[0] || { loads: 0, people: 0, p50_ms: null, p95_ms: null }), screen: null },
    screens: byScreen.rows.map(row),
  };
}

async function aggregate(pool, { days = 14, includeAdmins = false } = {}) {
  const adminClause = includeAdmins ? '' : 'AND NOT u.is_admin';
  const params = [days, [...usernames.SERVICE_IDENTITIES]];
  const base = `e.created_at >= NOW() - ($1::int * INTERVAL '1 day') ${adminClause}
    AND NOT (LOWER(u.username) = ANY($2::text[]))`;
  // Observations are read for the seven journeys only. Navigation rows share
  // the event type (#3369) and would otherwise inflate visits, reporting
  // users and the screen list. Delivery receipts cannot be split by screen,
  // so they count every record a client sent.
  const uiParams = [...params, [...JOURNEY_SCREENS]];
  // Page-load rows (#4965) share the event type too, but they are credited
  // only to the navigation screens and shell_boot, never to a journey
  // screen, so the screen list here leaves them out of the failure report.
  const uiBase = `${base} AND e.metadata->>'screen' = ANY($3::text[])`;
  const [overall, journeys, screens, contexts, errors, delivery] = await Promise.all([
    pool.query(
      `WITH ui AS (
         SELECT e.id AS row_id, e.user_id, e.metadata
           FROM events e JOIN users u ON u.id = e.user_id
          WHERE e.event_type = 'ui_experience' AND ${uiBase}
       ), attempts AS (
         SELECT user_id, metadata->>'attemptId' AS id
           FROM ui WHERE metadata->>'kind' IN ('action_attempt','server_failure')
             AND metadata ? 'attemptId'
           GROUP BY user_id, metadata->>'attemptId'
       ), terminals AS (
         SELECT user_id, metadata->>'attemptId' AS id,
           BOOL_OR(metadata->>'outcome' = 'success') AS succeeded,
           BOOL_OR(metadata->>'outcome' = 'failure') AS failed,
           BOOL_OR(metadata->>'outcome' = 'cancelled') AS cancelled
           FROM ui WHERE metadata->>'kind' = 'action_outcome' AND metadata ? 'attemptId'
           GROUP BY user_id, metadata->>'attemptId'
       ), signals AS (
         SELECT user_id, metadata->>'attemptId' AS id,
           BOOL_OR(metadata->>'kind' = 'server_failure') AS server_failed,
           BOOL_OR(metadata->>'kind' = 'loading_timeout') AS timed_out,
           BOOL_OR(metadata->>'kind' = 'navigation_abandonment') AS abandoned,
           BOOL_OR(metadata->>'kind' = 'repeated_action') AS repeated,
           BOOL_OR(metadata->>'kind' = 'recovery') AS recovered
           FROM ui WHERE metadata ? 'attemptId'
           GROUP BY user_id, metadata->>'attemptId'
       ), cohort AS (
         SELECT a.user_id, a.id, t.id IS NOT NULL AS has_client_terminal,
           COALESCE(t.succeeded, FALSE) AND NOT COALESCE(t.failed, FALSE)
             AND NOT COALESCE(s.server_failed, FALSE) AS succeeded,
           COALESCE(t.failed, FALSE) OR COALESCE(s.server_failed, FALSE) AS failed,
           COALESCE(t.cancelled, FALSE) AS cancelled,
           COALESCE(s.server_failed, FALSE) AS server_failed,
           COALESCE(s.timed_out, FALSE) AS timed_out,
           COALESCE(s.abandoned, FALSE) AS abandoned,
           COALESCE(s.repeated, FALSE) AS repeated,
           COALESCE(s.recovered, FALSE) AS recovered
           FROM attempts a
           LEFT JOIN terminals t ON t.user_id = a.user_id AND t.id = a.id
           LEFT JOIN signals s ON s.user_id = a.user_id AND s.id = a.id
       )
       SELECT
         (SELECT COUNT(*) FROM ui
           WHERE metadata->>'kind' = 'screen_visit')::int AS visits,
         (SELECT COUNT(DISTINCT user_id) FROM ui)::int AS reporting_users,
         COUNT(*)::int AS attempts,
         COUNT(*) FILTER (WHERE has_client_terminal OR server_failed)::int AS terminal_attempts,
         COUNT(*) FILTER (WHERE NOT has_client_terminal AND NOT server_failed)::int AS unresolved_attempts,
         (SELECT COUNT(*) FROM terminals t WHERE NOT EXISTS (
           SELECT 1 FROM attempts a WHERE a.user_id = t.user_id AND a.id = t.id))::int AS orphan_terminal_attempts,
         COUNT(*) FILTER (WHERE failed)::int AS failures,
         COUNT(*) FILTER (WHERE cancelled AND NOT failed AND NOT succeeded)::int AS cancellations,
         COUNT(*) FILTER (WHERE timed_out)::int AS timeouts,
         COUNT(*) FILTER (WHERE abandoned)::int AS abandonments,
         COUNT(*) FILTER (WHERE repeated)::int AS repeats,
         COUNT(*) FILTER (WHERE recovered)::int AS recoveries,
         (SELECT COUNT(*) FROM ui WHERE metadata->>'kind' = 'server_failure')::int AS server_failures,
         (SELECT COUNT(DISTINCT user_id) FROM ui WHERE
           (metadata->>'kind' = 'action_outcome' AND metadata->>'outcome' = 'failure')
           OR metadata->>'kind' IN ('boot_failure','loading_timeout','navigation_abandonment','server_failure'))::int AS affected_users
       FROM cohort`, uiParams),
    pool.query(
      `WITH ui AS (
         SELECT e.user_id, e.metadata FROM events e JOIN users u ON u.id = e.user_id
          WHERE e.event_type = 'ui_experience' AND ${uiBase}
       ), attempts AS (
         SELECT user_id, metadata->>'attemptId' AS id,
           COALESCE(MIN(metadata->>'action') FILTER (WHERE metadata->>'kind' = 'action_attempt'),
             MIN(metadata->>'action')) AS action
           FROM ui WHERE metadata->>'kind' IN ('action_attempt','server_failure')
             AND metadata ? 'attemptId' AND metadata ? 'action'
           GROUP BY user_id, metadata->>'attemptId'
       ), outcomes AS (
         SELECT user_id, metadata->>'attemptId' AS id,
           BOOL_OR(metadata->>'outcome' = 'success') AS succeeded,
           BOOL_OR(metadata->>'outcome' = 'failure') AS client_failed,
           BOOL_OR(metadata->>'outcome' = 'cancelled') AS cancelled,
           MAX((metadata->>'durationMs')::int) FILTER
             (WHERE metadata->>'outcome' IN ('success','failure') AND metadata ? 'durationMs') AS duration_ms
           FROM ui WHERE metadata->>'kind' = 'action_outcome' AND metadata ? 'attemptId'
           GROUP BY user_id, metadata->>'attemptId'
       ), signals AS (
         SELECT user_id, metadata->>'attemptId' AS id,
           BOOL_OR(metadata->>'kind' = 'server_failure') AS server_failed,
           BOOL_OR(metadata->>'kind' = 'loading_timeout') AS timed_out,
           BOOL_OR(metadata->>'kind' = 'navigation_abandonment') AS abandoned,
           BOOL_OR(metadata->>'kind' = 'repeated_action') AS repeated,
           BOOL_OR(metadata->>'kind' = 'recovery') AS recovered
           FROM ui WHERE metadata ? 'attemptId'
           GROUP BY user_id, metadata->>'attemptId'
       ), cohort AS (
         SELECT a.user_id, a.action, o.id IS NOT NULL AS has_client_terminal,
           COALESCE(o.succeeded, FALSE) AND NOT COALESCE(s.server_failed, FALSE) AS succeeded,
           COALESCE(o.client_failed, FALSE) OR COALESCE(s.server_failed, FALSE) AS failed,
           COALESCE(o.cancelled, FALSE) AS cancelled, o.duration_ms,
           COALESCE(s.server_failed, FALSE) AS server_failed,
           COALESCE(s.timed_out, FALSE) AS timed_out,
           COALESCE(s.abandoned, FALSE) AS abandoned,
           COALESCE(s.repeated, FALSE) AS repeated,
           COALESCE(s.recovered, FALSE) AS recovered
           FROM attempts a
           LEFT JOIN outcomes o ON o.user_id = a.user_id AND o.id = a.id
           LEFT JOIN signals s ON s.user_id = a.user_id AND s.id = a.id
       ), actions AS (
         SELECT action, COUNT(*)::int AS attempts,
           COUNT(*) FILTER (WHERE has_client_terminal OR server_failed)::int AS terminal_attempts,
           COUNT(*) FILTER (WHERE succeeded)::int AS successes,
           COUNT(*) FILTER (WHERE failed)::int AS failures,
           COUNT(*) FILTER (WHERE cancelled AND NOT failed AND NOT succeeded)::int AS cancellations,
           COUNT(*) FILTER (WHERE timed_out)::int AS timeouts,
           COUNT(*) FILTER (WHERE abandoned)::int AS abandonments,
           COUNT(*) FILTER (WHERE repeated)::int AS repeats,
           COUNT(*) FILTER (WHERE recovered)::int AS recoveries,
           COUNT(DISTINCT user_id) FILTER (WHERE failed OR timed_out OR abandoned)::int AS affected_users,
           ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)
             FILTER (WHERE (succeeded OR failed) AND duration_ms IS NOT NULL))::int AS p50_ms,
           ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)
             FILTER (WHERE (succeeded OR failed) AND duration_ms IS NOT NULL))::int AS p95_ms
           FROM cohort GROUP BY action
       )
       SELECT *, (successes + failures)::int AS failure_denominator,
         CASE WHEN successes + failures > 0
           THEN ROUND(100.0 * failures / (successes + failures), 1)::float ELSE NULL END AS failure_rate
       FROM actions ORDER BY failures DESC, timeouts DESC, attempts DESC, action ASC`, uiParams),
    pool.query(
      `SELECT e.metadata->>'screen' AS screen,
         COUNT(*)::int AS visits,
         COUNT(DISTINCT e.user_id)::int AS users
       FROM events e JOIN users u ON u.id = e.user_id
       WHERE e.event_type = 'ui_experience' AND ${uiBase}
         AND e.metadata->>'kind' = 'screen_visit'
       GROUP BY e.metadata->>'screen' ORDER BY visits DESC, screen ASC`, uiParams),
    pool.query(
      `WITH ui AS (
         SELECT e.id AS row_id, e.user_id, e.app_id, e.metadata
           FROM events e JOIN users u ON u.id = e.user_id
           WHERE e.event_type = 'ui_experience' AND ${uiBase}
       ), per_attempt AS (
         SELECT user_id,
           COALESCE(metadata->>'attemptId', 'event-' || row_id::text) AS identity,
           MAX(app_id) AS app_id, MAX(metadata->>'build') AS build,
           BOOL_OR(metadata->>'kind' = 'action_attempt') AS attempted,
           BOOL_OR(metadata->>'kind' = 'action_outcome' AND metadata->>'outcome' = 'success') AS succeeded,
           BOOL_OR((metadata->>'kind' = 'action_outcome' AND metadata->>'outcome' = 'failure')
             OR metadata->>'kind' = 'server_failure') AS failed,
           BOOL_OR(metadata->>'kind' = 'loading_timeout') AS timed_out,
           BOOL_OR(metadata->>'kind' = 'navigation_abandonment') AS abandoned
           FROM ui GROUP BY user_id, COALESCE(metadata->>'attemptId', 'event-' || row_id::text)
       )
       SELECT a.slug AS app_slug, p.build,
         COUNT(*) FILTER (WHERE p.attempted)::int AS attempts,
         COUNT(*) FILTER (WHERE p.succeeded AND NOT p.failed)::int AS successes,
         COUNT(*) FILTER (WHERE p.failed)::int AS failures,
         COUNT(*) FILTER (WHERE p.timed_out)::int AS timeouts,
         COUNT(*) FILTER (WHERE p.abandoned)::int AS abandonments,
         COUNT(DISTINCT p.user_id) FILTER (WHERE p.failed OR p.timed_out OR p.abandoned)::int AS affected_users
       FROM per_attempt p LEFT JOIN apps a ON a.id = p.app_id
       GROUP BY a.slug, p.build
       HAVING COUNT(*) FILTER (WHERE p.failed OR p.timed_out OR p.abandoned) > 0
       ORDER BY failures DESC, timeouts DESC, abandonments DESC, affected_users DESC
       LIMIT 20`, uiParams),
    pool.query(
      `WITH coded AS (
         SELECT e.id, e.user_id, e.metadata, e.created_at,
           CASE WHEN e.metadata->>'kind' IN ('action_outcome','server_failure')
                  AND e.metadata ? 'attemptId'
             THEN 'attempt-' || e.user_id::text || '-' || (e.metadata->>'attemptId')
             ELSE 'event-' || e.id::text END AS identity,
           ROW_NUMBER() OVER (
             PARTITION BY CASE WHEN e.metadata->>'kind' IN ('action_outcome','server_failure')
                    AND e.metadata ? 'attemptId'
               THEN 'attempt-' || e.user_id::text || '-' || (e.metadata->>'attemptId')
               ELSE 'event-' || e.id::text END
             ORDER BY (e.metadata->>'kind' = 'server_failure') DESC, e.created_at DESC
           ) AS rank
         FROM events e JOIN users u ON u.id = e.user_id
         WHERE e.event_type = 'ui_experience' AND ${uiBase} AND e.metadata ? 'errorCode'
       )
       SELECT metadata->>'errorCode' AS error_code,
         COUNT(*)::int AS count, COUNT(DISTINCT user_id)::int AS affected_users
       FROM coded WHERE rank = 1
       GROUP BY metadata->>'errorCode' ORDER BY count DESC, error_code ASC LIMIT 12`, uiParams),
    pool.query(
      `SELECT COUNT(*)::int AS receipts, COUNT(DISTINCT e.user_id)::int AS reporting_users,
         COALESCE(SUM((e.metadata->>'submitted')::int), 0)::int AS submitted,
         COALESCE(SUM((e.metadata->>'accepted')::int), 0)::int AS accepted,
         COALESCE(SUM((e.metadata->>'failedBatches')::int), 0)::int AS failed_batches,
         COALESCE(SUM((e.metadata->>'droppedEvents')::int), 0)::int AS dropped_events,
         MIN(e.created_at) AS first_receipt_at, MAX(e.created_at) AS latest_receipt_at
       FROM events e JOIN users u ON u.id = e.user_id
       WHERE e.event_type = 'ui_telemetry_delivery' AND ${base}`, params),
  ]);
  const d = delivery.rows[0] || {};
  const receipts = Number(d.receipts || 0);
  const dropped = Number(d.dropped_events || 0);
  const failed = Number(d.failed_batches || 0);
  return {
    windowDays: days,
    generatedAt: new Date().toISOString(),
    coverage: {
      state: receipts === 0 ? 'none' : (dropped > 0 || failed > 0 ? 'loss_observed' : 'reporting'),
      receipts,
      reportingUsers: Number(d.reporting_users || 0),
      submittedRecords: Number(d.submitted || 0),
      acceptedRecords: Number(d.accepted || 0),
      failedBatchesRecovered: failed,
      droppedRecordsReported: dropped,
      firstReceiptAt: d.first_receipt_at || null,
      latestReceiptAt: d.latest_receipt_at || null,
      limitation: 'Client delivery can be absent. No receipts means no observed coverage, not zero failures.',
    },
    overview: overall.rows[0] || {},
    journeys: journeys.rows,
    screens: screens.rows,
    contexts: contexts.rows,
    errors: errors.rows,
  };
}

module.exports = {
  ACTIONS,
  CLIENT_ERROR_CODE_RE,
  CLIENT_ERROR_FRAME_RE,
  CLIENT_ERROR_NAMES,
  CLIENT_ERROR_MESSAGES,
  CLIENT_ERROR_PARTS,
  MAX_TEMPLATE_CHARS,
  JOURNEY_SCREENS,
  NAV_SCREENS,
  VIAS,
  ERROR_CODES,
  KINDS,
  FENCE_REASONS,
  INVITE_SETTLED,
  MAX_FENCE_ENTRIES,
  MAX_BATCH_EVENTS,
  MAX_BODY_BYTES,
  OUTCOMES,
  SCREENS,
  TelemetryValidationError,
  aggregate,
  apiRouteTemplates,
  routeTemplate,
  browserLanguage,
  browserLanguages,
  daysWindow,
  insertBatch,
  isEligibleUser,
  isRecordable,
  clientErrorCode,
  knownMessage,
  parseBatch,
  parseAnonymousBatch,
  anonymousSource,
  insertAnonymous,
  pruneAnonymous,
  MAX_ANONYMOUS_PER_SOURCE_DAY,
  ANONYMOUS_RETENTION_DAYS,
  MAX_ANONYMOUS_EVENTS,
  pageLoads,
  recordServerFailure,
  safeServerError,
};
