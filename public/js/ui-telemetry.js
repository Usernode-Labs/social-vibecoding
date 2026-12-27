// Privacy-bounded UI experience telemetry.
//
// This module observes only call sites that name a stable screen/action code.
// It never walks the DOM for clicks, reads a route/query, serializes a thrown
// error, or accepts arbitrary metadata. Delivery is best-effort and bounded:
// user work never awaits this queue.
//
// Two things are reported without a call site of their own: a script error
// after boot, and a part of the shell that stopped because of an error, at
// start-up too (both `client_error`). An error is reduced on the spot to a
// fixed name (TypeError…), the first place in this origin's own scripts
// (`/js/app.js:12:34`), the part's name off a fixed list, and, for a script
// error, the browser's own sentence when it is one of CLIENT_ERROR_MESSAGES.
// Any other message, and every stack, stays in the page: it can hold a
// project's or a person's name, and no filter can tell.
(function (root, factory) {
  'use strict';
  const create = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createUITelemetry: create, clientError: create.clientError, sessionFence: create.sessionFence };
  }
  if (root && root.document) root.UITelemetry = create(root);
}(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // Navigation codes (#3369) are the server's NAV_SCREENS: one per screen
  // root the shell reveals. Keep the two lists identical.
  const NAV_SCREENS = new Set([
    'home', 'discover', 'communities', 'challenges', 'profile', 'my_proposals',
    'settings', 'messages', 'assistant', 'agent_session', 'app', 'project',
    'username_sheet', 'terms_sheet', 'join_sheet', 'tour',
  ]);
  const SCREENS = new Set([
    'shell_boot', 'app_detail', 'app_discussion', 'feedback_dialog',
    'report_dialog', 'change_workspace', 'preview', 'ping_ask', 'notify_ask', ...NAV_SCREENS,
  ]);
  // A full page load is credited to the first REAL screen the shell showed
  // (#4965): the twelve screen roots people land on, never a first-run sheet
  // or the welcome tour. The other four NAV_SCREENS do not count as a
  // landing.
  const LOAD_SCREENS = [
    'home', 'discover', 'communities', 'challenges', 'profile', 'my_proposals',
    'settings', 'messages', 'assistant', 'agent_session', 'app', 'project',
  ];
  const SHEET_SCREENS = new Set([...NAV_SCREENS].filter(
    (code) => !LOAD_SCREENS.includes(code)
  ));
  const VIAS = new Set(['own', 'nudged', 'handed', 'address', 'back', 'returned']);
  const ACTIONS = new Set([
    'shell_boot', 'app_detail_load', 'app_discussion_load',
    'feedback_submit', 'content_report_submit', 'change_create', 'preview_open',
    'push_permission',
    // A request/proposal/governance page opened from a link (#4524): the
    // measure the fast-open work reports against. Keep identical with the
    // server's ACTIONS.
    'topic_load',
  ]);
  const OUTCOMES = new Set(['success', 'failure', 'cancelled']);
  const ERRORS = new Set([
    'access_denied', 'app_blocked', 'boot_incomplete', 'boot_rejection',
    'boot_resource_failed', 'boot_script_error', 'boot_step_failed',
    'conflict', 'invalid_response', 'network', 'not_found', 'offline',
    'rate_limited', 'server_error', 'target_unavailable', 'unavailable',
    'unknown',
  ]);
  const MAX_QUEUE = 80;
  const MAX_BATCH = 25;
  const MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const MAX_DURATION_MS = 30 * 60 * 1000;
  const REPEAT_MS = 2000;
  const ABANDON_MIN_MS = 1000;
  const DELIVERY_TIMEOUT_MS = 10_000;
  const STORE_PREFIX = 'ui-telemetry-v1:';
  const SCHEMA_VERSION = 2;
  // A page hidden this long and shown again is a new visit: the current
  // screen is reported again, marked `returned`. Same 30 minutes the
  // Journey queries use to end a visit.
  const RETURN_AFTER_MS = 30 * 60 * 1000;
  // A mark from markNextVia explains the navigation that follows it at once;
  // one that no navigation used goes stale rather than mislabel a later step.
  const NEXT_VIA_MS = 5000;
  // The page-load read (#4965) waits for Navigation Timing to complete:
  // every 500 ms, up to 30 s, then gives up silently.
  const LOAD_POLL_MS = 500;
  const LOAD_POLLS = 60;

  // ── Reads the session guard cut off, and where an invite page landed ──
  // (#6002). frontend/src/lib/api-cache-identity.ts reports one fence report
  // per window of a page load: the reads it cut off, each as a path with no
  // query and every link code or id replaced, why, and whether the page was
  // signed in. The invite page reports where it first settled. Keep these
  // rules identical with src/services/ui-telemetry.js.
  const FENCE_REASONS = new Set(['epoch', 'scope', 'native']);
  const FENCE_PATH_RE = /^\/api(?:\/[A-Za-z0-9._~:<>-]{1,64}){0,12}$/;
  const FENCE_TOKEN_SEGMENT_RE = /\/[A-Za-z0-9_-]{22,}(?=\/|$)/;
  const MAX_FENCE_ENTRIES = 16;
  const MAX_FENCE_COUNT = 1000;
  const INVITE_SETTLED = new Set(['card', 'dead', 'failed', 'timeout']);
  // A page nobody is signed in to sends only these two kinds, held briefly
  // and sent once, never retried, with no cookie
  // (POST /api/ui-telemetry/anonymous).
  const ANON_HOLD_MS = 2000;
  const MAX_ANON_HELD = 4;
  // At most this many sends in any ANON_BUDGET_MS, a rolling budget.
  const MAX_ANON_SENDS = 3;
  const ANON_BUDGET_MS = 10 * 60 * 1000;

  /** Pure: a fence report's entries as they may be sent, or null. */
  function fenceEntries(fences) {
    if (!Array.isArray(fences) || fences.length < 1 || fences.length > MAX_FENCE_ENTRIES) return null;
    const out = [];
    for (const entry of fences) {
      if (!entry || typeof entry !== 'object') return null;
      const path = entry.path;
      if (typeof path !== 'string' || !FENCE_PATH_RE.test(path) || FENCE_TOKEN_SEGMENT_RE.test(path)) return null;
      if (!FENCE_REASONS.has(entry.reason)) return null;
      if (!Number.isSafeInteger(entry.count) || entry.count < 1 || entry.count > MAX_FENCE_COUNT) return null;
      out.push({ path, reason: entry.reason, public: path.startsWith('/api/public/'), count: entry.count });
    }
    return out;
  }

  // ── Script errors and stopped parts (`client_error`) ─────────────────
  //
  // Keep the names, the parts, the messages, how a message is matched and
  // the frame's pattern identical with src/services/ui-telemetry.js
  // (tests/client-errors.test.js holds the two copies to each other): the
  // server matches the message again and refuses a name or a frame that does
  // not fit, and one refused event drops the whole batch it rode in.
  const CLIENT_ERROR_NAMES = new Set([
    'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError',
    'EvalError', 'URIError', 'AggregateError', 'InternalError', 'DOMException',
    'AbortError', 'NotAllowedError', 'NotFoundError', 'NotSupportedError',
    'InvalidStateError', 'SecurityError', 'QuotaExceededError', 'NetworkError',
    'TimeoutError', 'DataCloneError', 'InvalidAccessError',
    'HierarchyRequestError', 'InvalidCharacterError', 'NotReadableError',
    'OperationError',
  ]);
  const CLIENT_ERROR_FRAME_RE = /^\/(?:js|shell\/assets)\/[A-Za-z0-9_.\/-]{1,160}:\d{1,7}:\d{1,7}$/;
  const MAX_TEMPLATE_CHARS = 160;
  // A visit reports at most this many errors, stopped parts among them, each
  // code once.
  const MAX_CLIENT_ERRORS = 5;
  // The parts of the shell that can stop on their own: every <Island> of
  // frontend/src/Shell.tsx, and the regions drawn through
  // frontend/src/lib/legacy-portals.tsx by their element's id. Any other
  // name is sent as `other`.
  const CLIENT_ERROR_PARTS = new Set([
    'HomeScreen', 'WorkshopScreen', 'WeeklyDigestScreen', 'CommunitiesScreen',
    'LeaderboardScreen', 'ProfileScreen', 'AdminScreen', 'SettingsScreen', 'MessagesScreen',
    'AiScreen', 'LandingScreen', 'WaitingScreen', 'WaitlistScreen', 'MoreScreen',
    'AppViewIsland', 'PlatformHeader', 'PlatformTabs', 'NavDrawer', 'SidePanel',
    'ImproveIsland', 'AppContextIsland', 'NotificationsIsland', 'StagingOverlay',
    'VisualCompareOverlay', 'Dialogs', 'FirstSession', 'InvitePreview', 'LegacyPortals',
    'SkipToNavigation', 'ConnectionStatus', 'LanguageNotice', 'MobileInstallBanner',
    'ViewAsNonAdminBanner', 'PagePlaceholder', 'ParkedStrip', 'StripBack', 'DevConsolePanel',
    'OnboardingTour', 'StoppedNotice',
    'portal:app-content', 'portal:dev-workshop', 'portal:dev-kanban-filterbar',
    'portal:dev-topic-thread', 'portal:dev-chat-body', 'portal:gc-messages',
    'portal:gc-thread-head', 'portal:gc-thread-messages', 'portal:attr-popover',
    'portal:voting-help-popover', 'portal:llm-consent-modal',
    'portal:permission-consent-modal', 'portal:node-pill-sheet-body',
    'portal:wallet-sheet-body', 'portal:comment-pin-host',
  ]);
  // What a browser itself says when a script fails, word for word. A name or
  // a value in it is a slot in brackets, which matches anything and is sent
  // as it stands here: what leaves the page is a line of this list or
  // nothing. The first that fits wins, so a longer sentence comes before the
  // shorter one it ends with.
  const CLIENT_ERROR_MESSAGES = [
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
  ];
  const MESSAGE_SLOT_RE = /\[(?:string|name|number)\]/;
  // React's own errors are numbered; the number is React's, never a value.
  const REACT_ERROR_RE = /^Minified React error #(\d{1,3})(?!\d)/;
  // One frame of a stack, in the three engines' shapes, ending in
  // `url:line:col`: `at f (https://h/js/a.js:1:2)`, `f@https://h/js/a.js:1:2`.
  // The URL starts after a space, `(` or `@`, so Firefox's `f/<@https://…`
  // is never read as a path of this origin.
  const STACK_URL_RE = /(?:^|[\s(@])([a-z][a-z0-9+.-]*:\/\/[^\s()]+?|\/[^\s()@]*?):(\d+):(\d+)\)?\s*$/i;
  // A deployed document loads its scripts from `/b/<build sha>/js/…`
  // (frontend/src/lib/asset-url.ts); the build is reported on its own.
  const BUILD_PREFIX_RE = /^\/b\/[0-9a-f]{7,40}(?=\/)/;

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
   * Pure: the code this page tells two errors apart by, so each is sent
   * once. The collector groups by a code of its own, which also holds from
   * one build to the next (src/services/ui-telemetry.js).
   */
  function clientErrorCode(errorName, template, frame, part) {
    return `js_${errorHash([errorName, part || '', template || '', frame || ''].join('|'))}`;
  }

  // `{ origin, path }` of a frame's URL, or null when it is not one.
  function placeOf(url, origin) {
    try {
      const parsed = new URL(url, `${origin}/`);
      return { origin: parsed.origin, path: parsed.pathname };
    } catch (_) { return null; }
  }

  // `/js/app.js:12:34` for a frame in this origin's own scripts, else null.
  function ownFrame(path, line, col) {
    const bare = String(path || '').replace(BUILD_PREFIX_RE, '');
    if (bare.includes('..') || bare.includes('//')) return null;
    const frame = `${bare}:${line}:${col}`;
    return CLIENT_ERROR_FRAME_RE.test(frame) ? frame : null;
  }

  // An error's stack without the message Chrome starts it with ("Error: the
  // message"), so no word of the message can be read as a place.
  function stackOf(error) {
    try {
      if (!error || typeof error !== 'object' || typeof error.stack !== 'string') return '';
      const message = typeof error.message === 'string' ? error.message : '';
      const at = message ? error.stack.indexOf(message) : -1;
      const headed = at > 0 && /^[^\n/@]*: $/.test(error.stack.slice(0, at));
      return (headed ? error.stack.slice(at + message.length) : error.stack).slice(0, 8000);
    } catch (_) { return ''; }
  }

  // Whose script an error came from, and its first place in Homeroom's own:
  // { owner, frame }, each null when nothing says so. `thrownAt` is the place
  // an `error` event names itself.
  function placeOfError(error, thrownAt, origin) {
    const places = [];
    for (const line of stackOf(error).split('\n').slice(0, 50)) {
      const m = STACK_URL_RE.exec(line);
      if (m) places.push({ url: m[1], line: m[2], col: m[3] });
    }
    if (thrownAt) places.push(thrownAt);
    // The first frame that names a place decides whose error it is.
    let owner = null;
    let frame = null;
    for (const p of places) {
      const where = placeOf(p.url, origin);
      if (!where) continue;
      if (owner === null) owner = where.origin;
      if (where.origin !== origin) continue;
      frame = ownFrame(where.path, p.line, p.col);
      if (frame) break;
    }
    return { owner, frame };
  }

  const errorNameOf = (raw) => (CLIENT_ERROR_NAMES.has(raw) ? raw : 'Error');

  /**
   * Pure: what is reported of one `error` or `unhandledrejection` event:
   * { errorName, template, frame, errorCode }, or null when it is not this
   * origin's (an extension, another origin's script, a muted "Script
   * error."), not a thrown error (a resource that failed to load) or says
   * nothing that may be sent (a rejection with a bare value, or a message of
   * our own with no place).
   */
  function describeClientError(source, event, origin) {
    if (!event || typeof origin !== 'string' || !origin || origin === 'null') return null;
    let error = null;
    let message = '';
    let filename = '';
    let lineno = 0;
    let colno = 0;
    if (source === 'error') {
      // A script or stylesheet that failed to load: the boot watchdog's.
      const target = event.target;
      if (target && typeof target === 'object' && target.tagName) return null;
      error = event.error;
      message = typeof event.message === 'string' ? event.message : '';
      filename = typeof event.filename === 'string' ? event.filename : '';
      lineno = Number.isSafeInteger(event.lineno) ? event.lineno : 0;
      colno = Number.isSafeInteger(event.colno) ? event.colno : 0;
    } else if (source === 'unhandledrejection') {
      error = event.reason;
      if (!error || typeof error !== 'object') return null;
    } else {
      return null;
    }
    const errorLike = !!error && typeof error === 'object';
    let rawName = '';
    let text = '';
    if (errorLike) {
      try {
        rawName = typeof error.name === 'string' ? error.name : '';
        text = typeof error.message === 'string' ? error.message : '';
      } catch (_) { return null; }
    } else {
      text = message.replace(/^\s*Uncaught\s+/, '');
      if (/^\s*script error\.?\s*$/i.test(text)) return null;
      const named = /^([A-Z][A-Za-z]*(?:Error|Exception))(?::\s*|$)/.exec(text);
      if (named) { rawName = named[1]; text = text.slice(named[0].length); }
    }
    let thrownAt = null;
    if (filename) {
      const file = placeOf(filename, origin);
      if (file && file.origin !== origin) return null;
      thrownAt = { url: filename, line: String(lineno), col: String(colno) };
    }
    const { owner, frame } = placeOfError(error, thrownAt, origin);
    if (owner !== null && owner !== origin) return null;
    // Nothing places a thrown error: muted, or not a script's.
    if (owner === null && source === 'error') return null;
    const errorName = errorNameOf(rawName);
    const template = knownMessage(text);
    if (!template && !frame) return null;
    return { errorName, template, frame, errorCode: clientErrorCode(errorName, template, frame) };
  }

  /**
   * Pure: what is reported of a part that stopped: { part, errorName, frame,
   * errorCode }. No message, not even a browser's own.
   */
  function describeStoppedPart(name, error, origin) {
    const part = CLIENT_ERROR_PARTS.has(name) ? name : 'other';
    let rawName = '';
    try { rawName = error && typeof error === 'object' ? error.name : ''; } catch (_) { rawName = ''; }
    const errorName = errorNameOf(rawName);
    const { frame } = placeOfError(error, null, origin);
    return { part, errorName, frame, errorCode: clientErrorCode(errorName, '', frame, part) };
  }

  function createUITelemetry(env) {
    env = env || {};
    const doc = env.document || null;
    const clock = typeof env.now === 'function' ? env.now : () => Date.now();
    const setTimer = env.setTimeout ? env.setTimeout.bind(env) : setTimeout;
    const clearTimer = env.clearTimeout ? env.clearTimeout.bind(env) : clearTimeout;
    const fetcher = typeof env.fetch === 'function' ? env.fetch.bind(env) : null;
    const storage = (() => {
      try { return env.localStorage || null; } catch (_) { return null; }
    })();
    const randomId = () => {
      try {
        if (env.crypto && typeof env.crypto.randomUUID === 'function') return env.crypto.randomUUID();
      } catch (_) { /* use the content-free fallback */ }
      let out = '';
      for (let i = 0; i < 4; i += 1) out += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
      return `local-${out}`;
    };
    const visitId = randomId();
    let sequence = 0;
    let currentUser = null;
    let pendingUser = null;
    let queue = [];
    let droppedEvents = 0;
    let failedBatches = 0;
    let flushTimer = null;
    let retryMs = 1000;
    let nextDeliveryAt = 0;
    let sending = false;
    let pendingBatch = null;
    let userEpoch = 0;
    let activeRequest = null;
    // Boot observations are held in memory until the verified session says
    // whether this is a product user or a synthetic browser-check identity.
    let collectionDisabled = false;
    const attempts = new Map();
    const lastAttempts = new Map();
    const troubledActions = new Set();
    // The navigation screen showing now, so a repeat report of the same root
    // is dropped and "hidden" knows which screen it ends.
    let currentNav = null;
    let hiddenAt = null;
    let nextVia = null;
    let nextViaAt = 0;
    // One full page load (#4965): the first real screen the shell showed,
    // and whether that load has already been reported. Page-scoped on
    // purpose — resetObservations() clears a person's observations, not the
    // load this page is one of.
    let landingScreen = null;
    let loadRecorded = false;
    let loadEnded = false;
    let loadPolls = 0;
    let loadScheduled = false;
    // Script errors (`client_error`): heard only once the boot has been
    // classified, so an error is either a boot_failure or one of these,
    // never both. A part that stopped is heard from the start: React caught
    // its error, so nothing else hears of it. Page-scoped like the load: at
    // most MAX_CLIENT_ERRORS per visit, each code once.
    let anonHeld = [];
    let anonTimer = null;
    let anonSentAt = [];
    const anonBudgetLeft = () => {
      const at = clock();
      anonSentAt = anonSentAt.filter((t) => at - t < ANON_BUDGET_MS);
      return anonSentAt.length < MAX_ANON_SENDS;
    };
    // Only while the page is still nobody's and collection is on: a person
    // who signed in, or opted out, since the report was held sends nothing.
    const anonymousAllowed = () => !collectionDisabled && !currentUser && !pendingUser && !adminRoute();
    let inviteSettledOnce = false;
    let booted = false;
    let clientErrorsSent = 0;
    const clientErrorCodes = new Set();

    function adminRoute() {
      try { return String(env.location?.hash || '').startsWith('#admin'); } catch (_) { return false; }
    }

    function storeKey(userId) { return `${STORE_PREFIX}${userId}`; }

    function validStored(item, now) {
      return item && typeof item === 'object' && typeof item.id === 'string'
        && typeof item.occurredAt === 'string'
        && Number.isFinite(Date.parse(item.occurredAt))
        && Date.parse(item.occurredAt) >= now - MAX_AGE_MS;
    }

    function trim(now) {
      const before = queue.length;
      queue = queue.filter((item) => validStored(item, now));
      droppedEvents += before - queue.length;
      if (queue.length > MAX_QUEUE) {
        droppedEvents += queue.length - MAX_QUEUE;
        queue = queue.slice(queue.length - MAX_QUEUE);
      }
    }

    function persist() {
      if (!storage || !currentUser || collectionDisabled) return;
      try { storage.setItem(storeKey(currentUser), JSON.stringify(queue)); } catch (_) { /* memory queue remains */ }
    }

    // A build before the message list kept a script error's own words here.
    function withoutOldWords(item) {
      if (!item || item.kind !== 'client_error' || !item.template) return item;
      const template = knownMessage(item.template);
      return { ...item, template, errorCode: clientErrorCode(item.errorName, template, item.frame) };
    }

    function load(userId) {
      if (!storage) return [];
      try {
        const value = JSON.parse(storage.getItem(storeKey(userId)) || '[]');
        return Array.isArray(value) ? value.map(withoutOldWords) : [];
      } catch (_) { return []; }
    }

    function clearStored(userId) {
      if (!storage || !userId) return;
      try { storage.removeItem(storeKey(userId)); } catch (_) { /* best effort */ }
    }

    function resetObservations() {
      queue = [];
      pendingBatch = null;
      currentNav = null;
      hiddenAt = null;
      nextVia = null;
      attempts.forEach((record) => { if (record.timer) clearTimer(record.timer); });
      attempts.clear();
      lastAttempts.clear();
      troubledActions.clear();
      droppedEvents = 0;
      failedBatches = 0;
      retryMs = 1000;
      nextDeliveryAt = 0;
    }

    function cancelInFlight() {
      if (!activeRequest) return;
      try { activeRequest.controller?.abort(); } catch (_) { /* the deadline still releases it */ }
      activeRequest.reject();
      activeRequest = null;
    }

    function schedule(delay) {
      if (collectionDisabled || !currentUser || sending || flushTimer || !queue.length || adminRoute()) return;
      flushTimer = setTimer(() => {
        flushTimer = null;
        void flush(false);
      }, delay == null ? 1500 : delay);
    }

    function safeAppSlug(value) {
      return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(value)
        ? value : null;
    }

    function platformBuild() {
      try {
        const value = doc?.querySelector?.('meta[name="platform-build"]')?.content || '';
        return /^(?:[0-9a-f]{7,40}|dev)$/.test(value) ? value : null;
      } catch (_) { return null; }
    }

    function emit(kind, screen, detail) {
      if (collectionDisabled || adminRoute() || !SCREENS.has(screen)) return null;
      detail = detail || {};
      if (kind === 'client_error') return emitClientError(screen, detail);
      const item = {
        id: randomId(),
        visitId,
        kind,
        screen,
        occurredAt: new Date(clock()).toISOString(),
        sequence: ++sequence,
      };
      if (detail.attemptId) item.attemptId = detail.attemptId;
      if (ACTIONS.has(detail.action)) item.action = detail.action;
      if (OUTCOMES.has(detail.outcome)) item.outcome = detail.outcome;
      if (ERRORS.has(detail.errorCode)) item.errorCode = detail.errorCode;
      if (Number.isFinite(detail.durationMs)) {
        item.durationMs = Math.max(0, Math.min(MAX_DURATION_MS, Math.round(detail.durationMs)));
      }
      const appSlug = safeAppSlug(detail.appSlug);
      if (appSlug) item.appSlug = appSlug;
      if (kind === 'screen_visit' && NAV_SCREENS.has(screen) && VIAS.has(detail.via)) {
        item.via = detail.via;
      }
      return enqueue(item);
    }

    function enqueue(item) {
      const build = platformBuild();
      if (build) item.build = build;
      queue.push(item);
      trim(clock());
      persist();
      schedule();
      return item.id;
    }

    // An error carries these fields and nothing else: no attempt, action, app
    // or duration (src/services/ui-telemetry.js refuses any of them on a
    // client_error).
    function emitClientError(screenCode, detail) {
      const item = {
        id: randomId(),
        visitId,
        kind: 'client_error',
        screen: screenCode,
        occurredAt: new Date(clock()).toISOString(),
        sequence: ++sequence,
        errorCode: detail.errorCode,
        errorName: detail.errorName,
        template: detail.template || '',
      };
      if (detail.part) item.part = detail.part;
      if (detail.frame) item.frame = detail.frame;
      return enqueue(item);
    }

    function ownOrigin() {
      try {
        const origin = env.location && env.location.origin;
        return typeof origin === 'string' && origin && origin !== 'null' ? origin : null;
      } catch (_) { return null; }
    }

    // One error, once per visit and within its limit. `describe` returns its
    // fields, or null. It never logs and never throws: a second error raised
    // from here would be heard here.
    function reportError(describe) {
      try {
        if (collectionDisabled || clientErrorsSent >= MAX_CLIENT_ERRORS || adminRoute()) return;
        const fields = describe(ownOrigin());
        if (!fields || clientErrorCodes.has(fields.errorCode)) return;
        const id = emit('client_error', currentNav ? currentNav.screen : 'shell_boot', fields);
        if (!id) return;
        clientErrorCodes.add(fields.errorCode);
        clientErrorsSent += 1;
      } catch (_) { /* the page's error is not made worse by its report */ }
    }

    // The window's `error` / `unhandledrejection`, after boot.
    function recordClientError(source, event) {
      if (booted) reportError((origin) => describeClientError(source, event, origin));
    }

    /**
     * A part of the shell stopped (frontend/src/lib/island-boundary.tsx):
     * `name` as its <Island> has it, `error` as React caught it.
     */
    function stoppedPart(name, error) {
      reportError((origin) => describeStoppedPart(name, error, origin));
    }

    function screen(screenCode, context) {
      return emit('screen_visit', screenCode, context);
    }

    // A fence report or an invite landing: through the person's own queue
    // when somebody is signed in (the opt-in and everything else apply as to
    // any report), else held for the anonymous send when the page itself was
    // signed out. A signed-in report with nobody to send it as is dropped.
    function routeItem(item, signedOut) {
      if (collectionDisabled || adminRoute()) return null;
      if (currentUser || pendingUser) return enqueue(item);
      if (!signedOut || !anonBudgetLeft()) return null;
      const build = platformBuild();
      if (build) item.build = build;
      if (anonHeld.length >= MAX_ANON_HELD) return null;
      anonHeld.push(item);
      if (!anonTimer) anonTimer = setTimer(() => { anonTimer = null; sendAnonymous(false); }, ANON_HOLD_MS);
      return item.id;
    }

    function sendAnonymous(keepalive) {
      if (anonTimer) { clearTimer(anonTimer); anonTimer = null; }
      if (!anonHeld.length || !fetcher || !anonymousAllowed() || !anonBudgetLeft()) { anonHeld = []; return; }
      const events = anonHeld;
      anonHeld = [];
      anonSentAt.push(clock());
      try {
        // No cookie rides with it: an anonymous report is nobody's.
        const request = fetcher('/api/ui-telemetry/anonymous', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'omit',
          keepalive: keepalive === true,
          body: JSON.stringify({
            schemaVersion: SCHEMA_VERSION,
            batchId: randomId(),
            events,
            delivery: { failedBatches: 0, droppedEvents: 0 },
          }),
        });
        if (request && typeof request.catch === 'function') request.catch(() => {});
      } catch (_) { /* never retried */ }
    }

    function baseItem(kind, screenCode) {
      return {
        id: randomId(),
        visitId,
        kind,
        screen: screenCode,
        occurredAt: new Date(clock()).toISOString(),
        sequence: ++sequence,
      };
    }

    /** One fence report from the session guard: { signedIn, fences }. */
    function reportFence(report) {
      try {
        if (!report || typeof report.signedIn !== 'boolean') return null;
        const fences = fenceEntries(report.fences);
        if (!fences) return null;
        const item = baseItem('session_fence', currentNav ? currentNav.screen : 'shell_boot');
        item.signedIn = report.signedIn;
        item.fences = fences;
        return routeItem(item, !report.signedIn);
      } catch (_) { return null; }
    }

    /** Where the invite page first settled, once per page. */
    function inviteSettled(settled) {
      try {
        if (inviteSettledOnce || !INVITE_SETTLED.has(settled)) return null;
        inviteSettledOnce = true;
        const item = baseItem('invite_settlement', 'shell_boot');
        item.settled = settled;
        return routeItem(item, true);
      } catch (_) { return null; }
    }

    // One navigation step (#3369). Reported only when the screen root (or the
    // app it is about) actually changes, so a redraw is never read as a step.
    // `via` defaults to the person's own navigation; a caller that knows
    // better (a notification, an invite link, Back) says so, either directly
    // or through markNextVia just before it navigates.
    function navigate(screenCode, context) {
      if (!NAV_SCREENS.has(screenCode)) return null;
      context = context || {};
      const appSlug = safeAppSlug(context.appSlug);
      if (currentNav && currentNav.screen === screenCode && currentNav.appSlug === appSlug) return null;
      const marked = nextVia && clock() - nextViaAt <= NEXT_VIA_MS ? nextVia : null;
      const via = VIAS.has(context.via) ? context.via : (marked || 'own');
      nextVia = null;
      currentNav = { screen: screenCode, appSlug };
      // The load is credited to the first real screen shown (#4965); a
      // first-run sheet or the welcome tour is not a landing.
      if (landingScreen === null && !SHEET_SCREENS.has(screenCode)) {
        landingScreen = screenCode;
        if (loadEnded) recordPageLoad();
      }
      return emit('screen_visit', screenCode, { appSlug, via });
    }

    function markNextVia(via) {
      nextVia = VIAS.has(via) ? via : null;
      nextViaAt = clock();
    }

    function navHidden() {
      if (!currentNav) return;
      hiddenAt = clock();
      emit('screen_hidden', currentNav.screen, { appSlug: currentNav.appSlug });
    }

    function navShown() {
      const since = hiddenAt;
      hiddenAt = null;
      if (!currentNav || since == null || clock() - since < RETURN_AFTER_MS) return;
      emit('screen_visit', currentNav.screen, { appSlug: currentNav.appSlug, via: 'returned' });
    }

    function attempt(action, context) {
      context = context || {};
      if (collectionDisabled || adminRoute() || !ACTIONS.has(action) || !SCREENS.has(context.screen)) return null;
      const id = randomId();
      const startedAt = clock();
      const appSlug = safeAppSlug(context.appSlug);
      const repeatKey = `${action}:${context.screen}:${appSlug || ''}`;
      const previous = lastAttempts.get(repeatKey);
      if (previous != null && startedAt - previous <= REPEAT_MS) {
        emit('repeated_action', context.screen, { attemptId: id, action, appSlug });
      }
      lastAttempts.set(repeatKey, startedAt);
      const record = {
        id, action, screen: context.screen, appSlug, startedAt,
        abandonOnHide: context.abandonOnHide === true,
        abandoned: false, timedOut: false, timer: null,
      };
      const timeoutMs = Number(context.timeoutMs);
      if (Number.isFinite(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= MAX_DURATION_MS) {
        record.timer = setTimer(() => {
          const live = attempts.get(id);
          if (!live || live.timedOut) return;
          live.timedOut = true;
          troubledActions.add(action);
          emit('loading_timeout', live.screen, {
            attemptId: id, action, appSlug: live.appSlug, durationMs: clock() - live.startedAt,
          });
        }, timeoutMs);
      }
      attempts.set(id, record);
      emit('action_attempt', context.screen, { attemptId: id, action, appSlug });
      return id;
    }

    function outcome(attemptId, outcomeCode, detail) {
      const record = attempts.get(attemptId);
      if (!record || !OUTCOMES.has(outcomeCode)) return false;
      detail = detail || {};
      if (record.timer) clearTimer(record.timer);
      const durationMs = clock() - record.startedAt;
      const errorCode = outcomeCode === 'failure'
        ? (ERRORS.has(detail.errorCode) ? detail.errorCode : 'unknown')
        : null;
      emit('action_outcome', record.screen, {
        attemptId, action: record.action, outcome: outcomeCode, errorCode,
        appSlug: record.appSlug, durationMs,
      });
      if (outcomeCode === 'failure') troubledActions.add(record.action);
      if (outcomeCode === 'success' && troubledActions.has(record.action)) {
        emit('recovery', record.screen, {
          attemptId, action: record.action, appSlug: record.appSlug, durationMs,
        });
        troubledActions.delete(record.action);
      }
      attempts.delete(attemptId);
      return true;
    }

    function cancel(attemptId) { return outcome(attemptId, 'cancelled'); }

    function abandonPending() {
      const at = clock();
      for (const record of attempts.values()) {
        if (!record.abandonOnHide || record.abandoned || at - record.startedAt < ABANDON_MIN_MS) continue;
        record.abandoned = true;
        emit('navigation_abandonment', record.screen, {
          attemptId: record.id, action: record.action, appSlug: record.appSlug,
          durationMs: at - record.startedAt,
        });
      }
    }

    function errorCodeFor(status, code) {
      if (code === 'app_blocked') return 'app_blocked';
      if (status === 401 || status === 403) return 'access_denied';
      if (status === 404) return 'not_found';
      if (status === 409) return 'conflict';
      if (status === 429) return 'rate_limited';
      if (Number(status) >= 500) return 'server_error';
      if (Number(status) >= 400) return 'unavailable';
      return 'unknown';
    }

    function contextHeaders(attemptId) {
      if (collectionDisabled) return {};
      const headers = { 'X-UI-Visit-ID': visitId };
      if (attempts.has(attemptId)) headers['X-UI-Attempt-ID'] = attemptId;
      return headers;
    }

    function setUser(user, verifiedSession = true) {
      const descriptor = user && typeof user === 'object' ? user : null;
      const userId = descriptor ? descriptor.id : user;
      const next = userId == null ? null : String(userId);
      if (!next) { clearUser(); return; }
      // Product wiring passes the /api/auth/me user object. Only an explicit
      // server-owned TRUE enables delivery. An old/offline snapshot has no
      // decision: keep its bounded observations in memory for same-account
      // reconciliation, but do not load storage or send. Numeric/string
      // callers remain supported for the small public API and isolated tests.
      const decision = descriptor && verifiedSession === true
        && typeof descriptor.uiTelemetryEligible === 'boolean'
        ? descriptor.uiTelemetryEligible : (descriptor ? null : true);
      if (decision === null) {
        cancelInFlight();
        if (flushTimer) clearTimer(flushTimer);
        flushTimer = null;
        if ((currentUser && currentUser !== next) || (pendingUser && pendingUser !== next)) {
          clearStored(currentUser);
          clearStored(pendingUser);
          resetObservations();
        }
        currentUser = null;
        pendingUser = next;
        userEpoch += 1;
        collectionDisabled = false;
        return;
      }
      if (!decision) {
        cancelInFlight();
        if (flushTimer) clearTimer(flushTimer);
        flushTimer = null;
        clearStored(currentUser);
        clearStored(pendingUser);
        clearStored(next);
        currentUser = null;
        pendingUser = null;
        userEpoch += 1;
        resetObservations();
        collectionDisabled = true;
        return;
      }
      collectionDisabled = false;
      const samePendingUser = pendingUser === next;
      if (pendingUser && pendingUser !== next) {
        clearStored(pendingUser);
        resetObservations();
      }
      pendingUser = null;
      if (currentUser === next) { schedule(0); return; }
      cancelInFlight();
      if (currentUser) {
        clearStored(currentUser);
        resetObservations();
      }
      currentUser = next;
      userEpoch += 1;
      if (!samePendingUser) {
        attempts.forEach((record) => { if (record.timer) clearTimer(record.timer); });
        attempts.clear();
      }
      pendingBatch = null;
      queue = load(next).concat(queue);
      trim(clock());
      persist();
      schedule(0);
    }

    function clearUser() {
      cancelInFlight();
      if (flushTimer) clearTimer(flushTimer);
      flushTimer = null;
      clearStored(currentUser);
      clearStored(pendingUser);
      currentUser = null;
      pendingUser = null;
      userEpoch += 1;
      resetObservations();
      collectionDisabled = false;
    }

    function retryAfterDelay(response) {
      if (response?.status !== 429) return 0;
      let raw = null;
      try { raw = response.headers?.get?.('retry-after'); } catch (_) { return 0; }
      if (typeof raw !== 'string' || !raw.trim()) return 0;
      const value = raw.trim();
      const seconds = Number(value);
      const delay = Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(value) - clock();
      if (!Number.isFinite(delay) || delay <= 0) return 0;
      return Math.max(1000, Math.min(60_000, Math.ceil(delay)));
    }

    async function flush(keepalive) {
      if (collectionDisabled || !fetcher || !currentUser || sending || !queue.length || adminRoute()) return false;
      const cooldown = nextDeliveryAt - clock();
      if (cooldown > 0) {
        schedule(cooldown);
        return false;
      }
      // A direct flush (pagehide, reconnect, or a caller) supersedes the
      // ordinary debounce. Its result installs the next appropriate timer.
      if (flushTimer) clearTimer(flushTimer);
      flushTimer = null;
      trim(clock());
      if (!queue.length) { persist(); return true; }
      if (!pendingBatch) {
        pendingBatch = { id: randomId(), ids: queue.slice(0, MAX_BATCH).map((item) => item.id) };
      }
      const wanted = new Set(pendingBatch.ids);
      const batchEvents = queue.filter((item) => wanted.has(item.id));
      if (!batchEvents.length) { pendingBatch = null; return flush(keepalive); }
      const sendingUser = currentUser;
      const sendingEpoch = userEpoch;
      let drainImmediately = false;
      const Abort = env.AbortController || (typeof AbortController === 'function' ? AbortController : null);
      const controller = Abort ? new Abort() : null;
      let deadlineTimer = null;
      let rejectDeadline;
      const deadline = new Promise((_, reject) => {
        rejectDeadline = () => reject(new Error('UI telemetry delivery deadline'));
        deadlineTimer = setTimer(() => {
          try { controller?.abort(); } catch (_) { /* rejecting still releases the queue */ }
          rejectDeadline();
        }, DELIVERY_TIMEOUT_MS);
      });
      activeRequest = { controller, reject: rejectDeadline, epoch: sendingEpoch };
      sending = true;
      try {
        const request = fetcher('/api/ui-telemetry/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          keepalive: keepalive === true,
          ...(controller ? { signal: controller.signal } : {}),
          body: JSON.stringify({
            schemaVersion: SCHEMA_VERSION,
            batchId: pendingBatch.id,
            events: batchEvents,
            delivery: { failedBatches, droppedEvents },
          }),
        });
        const response = await Promise.race([request, deadline]);
        // An account switch invalidates every queue mutation from the old
        // request. Its response may still arrive, but it must not clear or
        // sign out the new account's telemetry.
        if (sendingEpoch !== userEpoch || sendingUser !== currentUser) return false;
        if (response && response.ok) {
          queue = queue.filter((item) => !wanted.has(item.id));
          pendingBatch = null;
          failedBatches = 0;
          droppedEvents = 0;
          retryMs = 1000;
          nextDeliveryAt = 0;
          persist();
          drainImmediately = queue.length > 0;
          return true;
        }
        if (response && (response.status === 401 || response.status === 403)) {
          clearUser();
          return false;
        }
        if (response && response.status === 400) {
          queue = queue.filter((item) => !wanted.has(item.id));
          droppedEvents += batchEvents.length;
          pendingBatch = null;
          persist();
          drainImmediately = queue.length > 0;
        }
        retryMs = Math.max(retryMs, retryAfterDelay(response));
        failedBatches = Math.min(10_000, failedBatches + 1);
      } catch (_) {
        if (sendingEpoch === userEpoch && sendingUser === currentUser) {
          failedBatches = Math.min(10_000, failedBatches + 1);
        }
      } finally {
        if (deadlineTimer) clearTimer(deadlineTimer);
        if (activeRequest?.epoch === sendingEpoch) activeRequest = null;
        sending = false;
        if (sendingEpoch !== userEpoch || sendingUser !== currentUser || drainImmediately) schedule(0);
      }
      if (sendingEpoch !== userEpoch || sendingUser !== currentUser) {
        return false;
      }
      if (drainImmediately) return false;
      nextDeliveryAt = clock() + retryMs;
      schedule(retryMs);
      retryMs = Math.min(60_000, retryMs * 2);
      return false;
    }

    function bootErrorCode(step) {
      if (step === 'resource') return 'boot_resource_failed';
      if (step === 'unhandledrejection') return 'boot_rejection';
      if (step === 'error') return 'boot_script_error';
      return 'boot_step_failed';
    }

    // One measured full page load (#4965): browser start to load finish, read
    // from Navigation Timing once. It is credited to the first real screen
    // the shell showed; a load that ended before any screen did is kept
    // under shell_boot ("Left before a screen showed"). A page hidden before
    // its load finishes is dropped: browsers slow hidden pages on purpose.
    // Only the screen name and the milliseconds are sent.
    function readLoadMs() {
      try {
        if (typeof env.performance?.getEntriesByType !== 'function') return null;
        const nav = env.performance.getEntriesByType('navigation')[0];
        if (!nav || typeof nav.loadEventEnd !== 'number') return null;
        const start = Number.isFinite(nav.startTime) ? nav.startTime : 0;
        const durationMs = nav.loadEventEnd - start;
        return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null;
      } catch (_) { return null; }
    }

    function recordPageLoad() {
      if (loadRecorded) return;
      loadRecorded = true;
      const durationMs = readLoadMs();
      if (durationMs == null) return;
      emit('page_load', landingScreen || 'shell_boot', { durationMs });
    }

    function schedulePageLoad() {
      if (loadScheduled || adminRoute()) return;
      loadScheduled = true;
      const poll = () => {
        if (loadRecorded) return;
        const durationMs = readLoadMs();
        if (durationMs == null && ++loadPolls <= LOAD_POLLS) {
          setTimer(poll, LOAD_POLL_MS);
          return;
        }
        if (durationMs != null) {
          loadEnded = true;
          // No screen has landed yet: wait for one, or for pagehide to keep
          // the load under shell_boot.
          if (landingScreen) recordPageLoad();
        }
      };
      setTimer(poll, LOAD_POLL_MS);
    }

    function recordBoot() {
      // From here on an error is a client_error: everything before it is in
      // __unBoot.errors, read below as boot failures.
      booted = true;
      if (adminRoute()) return;
      screen('shell_boot');
      const attemptId = attempt('shell_boot', { screen: 'shell_boot' });
      if (!attemptId) return;
      const store = env.__unBoot || {};
      const rawErrors = Array.isArray(store.errors) ? store.errors : [];
      const codes = [];
      for (const entry of rawErrors) {
        const code = bootErrorCode(entry && entry.step);
        if (!codes.includes(code)) codes.push(code);
        if (codes.length >= 4) break;
      }
      for (const errorCode of codes) {
        emit('boot_failure', 'shell_boot', { attemptId, action: 'shell_boot', errorCode });
      }
      if (codes.length) troubledActions.add('shell_boot');
      const steps = Array.isArray(store.steps) ? store.steps : [];
      const hydrated = steps.some((entry) => entry && entry.step === 'hydrate');
      outcome(attemptId, hydrated ? 'success' : 'failure', hydrated ? {} : { errorCode: 'boot_incomplete' });
    }

    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('sv:session', (event) => setUser(
        event?.detail?.user,
        event?.detail?.verifiedSession === true,
      ));
      doc.addEventListener('visibilitychange', () => {
        // A hidden document may only be a tab switch. Flush while the browser
        // gives us time, but reserve navigation_abandonment for pagehide.
        // The navigation mark goes first so it rides in that same flush.
        if (doc.visibilityState === 'hidden') {
          navHidden();
          // A page hidden before its load finishes is not measured (#4965):
          // browsers slow hidden pages on purpose. A load that already ended
          // keeps the reading it took.
          if (!loadEnded) loadRecorded = true;
          sendAnonymous(true);
          void flush(true);
        } else if (doc.visibilityState === 'visible') {
          navShown();
        }
      });
      if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', recordBoot, { once: true });
      else setTimer(recordBoot, 0);
      schedulePageLoad();
    }
    // Back and Forward, where the browser says so (the Navigation API); a
    // browser without it reports those steps as the person's own.
    try {
      env?.navigation?.addEventListener?.('navigate', (event) => {
        if (event && event.navigationType === 'traverse') markNextVia('back');
      });
    } catch (_) { /* optional */ }
    if (env && typeof env.addEventListener === 'function') {
      env.addEventListener('pagehide', () => {
        // A load that finished but never landed on a screen is kept under
        // shell_boot (#4965); it rides out in this same flush.
        if (loadEnded) recordPageLoad();
        abandonPending();
        sendAnonymous(true);
        void flush(true);
      });
      env.addEventListener('online', () => schedule(0));
      env.addEventListener('hashchange', () => { if (!adminRoute()) schedule(0); });
      // Bubble phase: a resource that failed to load does not reach it (the
      // boot watchdog in frontend/src/head.html hears those in capture).
      // Nothing here calls preventDefault, so the browser still reports the
      // error as it always did.
      env.addEventListener('error', (event) => recordClientError('error', event));
      env.addEventListener('unhandledrejection', (event) => recordClientError('unhandledrejection', event));
    }

    return {
      screen, navigate, markNextVia, attempt, outcome, cancel, setUser, clearUser, flush,
      contextHeaders, errorCodeFor, reportFence, inviteSettled, stoppedPart,
      // Content-free diagnostics for tests and an attached inspector. No
      // queued record body is exposed through the product API.
      diagnostics: () => ({ queued: queue.length, active: attempts.size, droppedEvents, failedBatches }),
    };
  }

  // The pure half of client_error, for tests/client-errors.test.js.
  createUITelemetry.clientError = Object.freeze({
    NAMES: CLIENT_ERROR_NAMES,
    FRAME_RE: CLIENT_ERROR_FRAME_RE,
    PARTS: CLIENT_ERROR_PARTS,
    MESSAGES: CLIENT_ERROR_MESSAGES,
    MAX_TEMPLATE_CHARS,
    MAX_PER_VISIT: MAX_CLIENT_ERRORS,
    knownMessage,
    code: clientErrorCode,
    describe: describeClientError,
    describeStopped: describeStoppedPart,
  });
  // The pure half of session_fence, for tests/session-fence-telemetry.test.js.
  createUITelemetry.sessionFence = Object.freeze({
    REASONS: FENCE_REASONS,
    PATH_RE: FENCE_PATH_RE,
    MAX_ENTRIES: MAX_FENCE_ENTRIES,
    INVITE_SETTLED,
    entries: fenceEntries,
  });

  return createUITelemetry;
}));
