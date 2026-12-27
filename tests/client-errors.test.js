'use strict';

// Script errors after boot, and parts of the shell that stopped because of
// one (platform signals, wave 2): the shell's client_error report
// (public/js/ui-telemetry.js), the collector's rules for it
// (src/services/ui-telemetry.js), the code at a report's place
// (src/services/script-place.js), and the observer that files one request per
// error several visits hit (src/services/signal-observers/client-errors.js).
//
// The privacy line is the same as the rest of UI telemetry: nothing a person
// typed or named leaves the page. A message can hold a project's name and no
// filter can tell, so a message is sent only when it is one of the browsers'
// own sentences, with every value in it a slot; a stack is reduced to its
// first frame in Homeroom's own scripts. tests/island-boundary.test.js stops
// parts of the built shell in Chromium and reads what is sent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const telemetry = require('../src/services/ui-telemetry');
const { createUITelemetry, clientError } = require('../public/js/ui-telemetry');
const observer = require('../src/services/signal-observers/client-errors');
const { scriptPlace, describeAt, offsetOf } = require('../src/services/script-place');
const { loadTsx } = require('./lib/render-tsx');
const observers = require('../src/services/platform-signal-observers');
const signals = require('../src/services/platform-signals');
const evidence = require('../src/services/platform-signal-evidence');

const ORIGIN = 'https://homeroom.test';
const SHA = 'abcdef1234567';

// A thrown error as the browser hands it over: an Error with its own stack.
function thrown(Ctor, message, stackLines) {
  const err = new Ctor(message);
  err.stack = [`${err.name}: ${message}`, ...stackLines].join('\n');
  return err;
}

// ── The message and the code ───────────────────────────────────────────

const both = (raw, want) => {
  assert.equal(clientError.knownMessage(raw), want, raw);
  assert.equal(telemetry.knownMessage(raw), want, `server: ${raw}`);
};

test('a browser\'s own sentence is kept with every value in it a slot, the same on both sides', () => {
  for (const [raw, want] of [
    // Chrome, Safari and Firefox for one mistake each.
    ["Cannot read properties of undefined (reading 'My secret garden')", 'Cannot read properties of undefined (reading [string])'],
    ["undefined is not an object (evaluating 'e.members[\"Ada\"].name')", 'undefined is not an object (evaluating [string])'],
    ['can\'t access property "x", y is undefined', "can't access property [string], [name] is undefined"],
    ['refreshInbox is not defined', '[name] is not defined'],
    ["Can't find variable: refreshInbox", "Can't find variable: [name]"],
    ["App.open is not a function. (In 'App.open()', 'App.open' is undefined)", '[name] is not a function. (In [string], [string] is undefined)'],
    ["App.open is not a function. (In 'App.open()', 'App.open' is an instance of Object)", '[name] is not a function. (In [string], [string] is [name])'],
    ['App.open is not a function', '[name] is not a function'],
    ["Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON", 'Unexpected token [string], [string] is not valid JSON'],
    ["Converting circular structure to JSON\n    --> starting at object with constructor 'Ada'", 'Converting circular structure to JSON[string]'],
    ["Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
      "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node."],
    ["Failed to execute 'postMessage' on 'Window': Ada could not be cloned.", 'Failed to execute [string] on [string]: [string]'],
    ['  Failed to\n  fetch ', 'Failed to fetch'],
    ['Minified React error #310; visit https://react.dev/errors/310?args[]=Ada for the full message', 'Minified React error #310'],
  ]) both(raw, want);

  // The two copies are one list each, and a line of it is its own line: what
  // a page sends comes out of the collector's own pass unchanged.
  assert.deepEqual([...clientError.MESSAGES], [...telemetry.CLIENT_ERROR_MESSAGES]);
  assert.equal(new Set(clientError.MESSAGES).size, clientError.MESSAGES.length);
  for (const line of clientError.MESSAGES) {
    assert.ok(line.length <= clientError.MAX_TEMPLATE_CHARS, line);
    both(line, line);
  }
  assert.deepEqual([...clientError.NAMES].sort(), [...telemetry.CLIENT_ERROR_NAMES].sort());
  assert.deepEqual([...clientError.PARTS].sort(), [...telemetry.CLIENT_ERROR_PARTS].sort());
  assert.equal(clientError.FRAME_RE.source, telemetry.CLIENT_ERROR_FRAME_RE.source);
  assert.equal(clientError.MAX_TEMPLATE_CHARS, telemetry.MAX_TEMPLATE_CHARS);
});

// Messages of Homeroom's own, as an older page sends them: quoted text,
// numbers, links and emails are out, and a name can still be in them.
const OWN_WORDS = [
  'No project called My secret garden',
  'My secret garden could not be opened',
  'User Ada Lovelace not found (id [number])',
  'Failed to fetch My secret garden',
  'status [number]',
  "Can't find My secret garden",
  'Load failed for My secret garden',
  'x is null and My secret garden is not',
  'Minified React error in My secret garden',
];

test('any other message is dropped whole: it can hold a name nothing marks', () => {
  for (const raw of OWN_WORDS) both(raw, '');
  // One that happens to end like a browser's keeps the browser's words alone.
  both('My secret garden is not defined', '[name] is not defined');
  for (const raw of [null, undefined, '', '   ', '\ud800']) both(raw, '');
  both('is undefined'.repeat(2000), '');
});

test('every part of the shell that can stop is on the list of parts', () => {
  const shell = fs.readFileSync(path.join(__dirname, '../frontend/src/Shell.tsx'), 'utf8').replace(/^\/\/.*$/gm, '');
  const islands = [...shell.matchAll(/<Island name="([A-Za-z0-9]+)">/g)].map((m) => m[1]);
  assert.ok(islands.length > 30);
  const { STOPPED_PAGES, STOPPED_SAID, STOPPED_SILENT } = loadTsx('frontend/src/lib/stopped-part.tsx');
  const listed = [...clientError.PARTS].filter((name) => !name.startsWith('portal:'));
  assert.deepEqual([...listed].sort(), [...islands].sort(),
    'a new <Island> goes into CLIENT_ERROR_PARTS of public/js/ui-telemetry.js and src/services/ui-telemetry.js');
  assert.deepEqual([...listed].sort(), [...Object.keys(STOPPED_PAGES), ...STOPPED_SAID, ...STOPPED_SILENT].sort());
  assert.ok(!clientError.PARTS.has('other'), 'the word for a part that is not on it');
});

test('two faults never share a code, and one keeps its code when a release moves it', () => {
  const place = 'a1b2c3d4e5f60718';
  const base = { errorName: 'TypeError', template: null, part: 'HomeScreen', frame: '/shell/assets/shell.js:1:2345', place };
  const code = telemetry.clientErrorCode(base);
  assert.match(code, telemetry.CLIENT_ERROR_CODE_RE);
  assert.equal(telemetry.clientErrorCode({ ...base, frame: '/shell/assets/shell.js:1:9876' }), code,
    'the next build\'s line and column, the same code around it');
  const others = [{ errorName: 'RangeError' }, { part: 'MessagesScreen' }, { part: null }, { template: 'Failed to fetch' },
    { frame: '/js/app.js:1:2345' }, { place: '1:2345' }].map((other) => telemetry.clientErrorCode({ ...base, ...other }));
  assert.equal(new Set([code, ...others]).size, 7);

  // The page's own code only keeps it from sending one error twice.
  const own = clientError.code('TypeError', 'Failed to fetch', '/js/app.js:12:4');
  assert.match(own, telemetry.CLIENT_ERROR_CODE_RE);
  assert.equal(clientError.code('TypeError', 'Failed to fetch', '/js/app.js:12:4'), own);
  assert.notEqual(clientError.code('TypeError', 'Failed to fetch', '/js/app.js:12:90'), own);
});

// ── The code at a report's place ────────────────────────────────────────

// Two builds of one script: the second has a line more, its short names are
// picked anew, and it holds the same two faults.
const PADDING = Array.from({ length: 12 }, (_, i) => `const label${i}=read.label${i}.trim();`).join('');
const buildOf = (a, b, extra = '') => `${extra}${PADDING}function ${a}(${b}){return ${b}.members.map(${a}=>${a}.displayName.toUpperCase())}`
  + `function open${'Project'}(${a}){if(!${a})throw new Error("No project called "+${b}.requested);return ${a}.workshop.threads[0].title}${PADDING}`;

test('the code at a place is the same in the next build, and another place\'s is not', async () => {
  const first = buildOf('Ft', 'e');
  const next = buildOf('n', 'a2', 'const added=[1,2,3];\nconst more="a line above";');
  const at = (text, what) => describeAt(text, text.indexOf(what));
  for (const what of ['displayName', 'threads[0]', 'new Error(']) {
    assert.equal(at(first, what).print, at(next, what).print, what);
  }
  assert.equal(new Set(['displayName', 'threads[0]', 'new Error(', 'title'].map((what) => at(first, what).print)).size, 4);
  assert.match(at(first, 'new Error(').near, /new Error\("No project called "\+/, 'it shows what the script says, never what a page said');

  const emoji = describeAt(`${'x'.repeat(100)}\u0000${'y'.repeat(58)}\u{1F600}`, 40).near;
  assert.ok(emoji.isWellFormed() && !emoji.includes('\u0000'), 'nothing Postgres refuses');
  assert.equal(offsetOf('ab\ncd', 2, 2), 4);
  assert.equal(offsetOf('ab\ncd', 3, 1), -1);
  assert.equal(offsetOf('ab\ncd', 1, 400), -1);

  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'script-place-'));
  try {
    fs.mkdirSync(path.join(publicDir, 'js'));
    fs.writeFileSync(path.join(publicDir, 'js', 'app.js'), next);
    const env = { GIT_SHA: `${SHA}${'0'.repeat(27)}` };
    const col = next.split('\n')[1].indexOf('new Error(') + 1;
    const read = (frame, build = SHA, of = env) => scriptPlace(frame, build, { publicDir, env: of });
    assert.deepEqual(await read(`/js/app.js:2:${col}`), at(next, 'new Error('));
    // Not the file the page had, or no file: nothing, and never a throw.
    for (const [frame, build, of] of [
      [`/js/app.js:2:${col}`, 'fedcba9'], [`/js/app.js:2:${col}`, null], [`/js/app.js:2:${col}`, SHA, {}],
      ['/js/gone.js:1:1'], ['/js/app.js:9:1'], ['/js/../../etc/passwd.js:1:1'], [null],
    ]) assert.equal(await read(frame, build === undefined ? SHA : build, of), null, JSON.stringify([frame, build]));
  } finally {
    fs.rmSync(publicDir, { recursive: true, force: true });
  }
});

// ── What the client makes of an error event ─────────────────────────────

test('an error in Homeroom\'s own scripts keeps its first own frame, without origin, build or query', () => {
  const chrome = clientError.describe('error', {
    message: "Uncaught TypeError: Cannot read properties of null (reading 'id')",
    filename: `${ORIGIN}/b/${SHA}/shell/assets/shell.js`, lineno: 1, colno: 2345,
    error: thrown(TypeError, "Cannot read properties of null (reading 'id')", [
      `    at Ft (${ORIGIN}/b/${SHA}/shell/assets/shell.js:1:2345)`,
      `    at ${ORIGIN}/js/app.js:10:3`,
    ]),
  }, ORIGIN);
  assert.deepEqual(chrome, {
    errorName: 'TypeError',
    template: 'Cannot read properties of null (reading [string])',
    frame: '/shell/assets/shell.js:1:2345',
    errorCode: clientError.code('TypeError', 'Cannot read properties of null (reading [string])',
      '/shell/assets/shell.js:1:2345'),
  });

  // Firefox and Safari write `name@url:line:col`; a vendored script on the
  // same origin is ours but not a frame, so the next one is.
  const firefox = clientError.describe('unhandledrejection', {
    reason: thrown(TypeError, 'can\'t access property "x", y is undefined', [
      `render/<@${ORIGIN}/vendor/marked.min.js:6:100`,
      `refresh@${ORIGIN}/js/app-view.js?v=3:812:17`,
    ]),
  }, ORIGIN);
  assert.equal(firefox.frame, '/js/app-view.js:812:17');
  assert.equal(firefox.template, 'can\'t access property [string], [name] is undefined');
  const safari = clientError.describe('error', {
    message: 'ReferenceError: Can\'t find variable: Offline', filename: `${ORIGIN}/js/app.js`, lineno: 40, colno: 9,
    error: null,
  }, ORIGIN);
  assert.deepEqual([safari.errorName, safari.template, safari.frame],
    ['ReferenceError', 'Can\'t find variable: [name]', '/js/app.js:40:9'],
    'with no error object, the name and the message are read from the event');

  // An error class of our own is reported as Error; a DOMException that
  // carries no stack (WebKit) is still reported, with no frame.
  class HttpError extends Error { constructor(m) { super(m); this.name = 'HttpError'; } }
  assert.equal(clientError.describe('unhandledrejection', {
    reason: thrown(HttpError, 'status 502', [`    at load (${ORIGIN}/js/app.js:1:1)`]),
  }, ORIGIN).errorName, 'Error');
  const played = clientError.describe('unhandledrejection', {
    reason: { name: 'NotAllowedError', message: "play() failed because the user didn't interact with the document first. https://goo.gl/xX8pDD" },
  }, ORIGIN);
  assert.equal(played.errorName, 'NotAllowedError');
  assert.equal(played.frame, null);
});

test('errors that are not Homeroom\'s, not thrown, or say nothing are ignored', () => {
  const ignored = [
    // A cross-origin script's muted error.
    ['error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null }],
    // An extension: by its file, or by the top frame of its stack.
    ['error', { message: 'Uncaught TypeError: boom', filename: 'chrome-extension://abc/content.js',
      lineno: 1, colno: 2, error: null }],
    ['unhandledrejection', { reason: thrown(TypeError, 'boom', [
      'wrap/<@moz-extension://abc/inject.js:1:2', `call@${ORIGIN}/js/app.js:3:4`]) }],
    ['unhandledrejection', { reason: thrown(TypeError, 'boom', [
      '    at x (https://cdn.example.test/widget.js:1:2)', `    at y (${ORIGIN}/js/app.js:3:4)`]) }],
    // A thrown error nothing places on a page of ours.
    ['error', { message: 'Uncaught Error: boom', filename: '', lineno: 0, colno: 0,
      error: thrown(Error, 'boom', ['    at <anonymous>']) }],
    // A script that failed to load is the boot watchdog's, not a thrown error.
    ['error', { target: { tagName: 'SCRIPT' }, message: '' }],
    // A rejection with a bare value, or an object with nothing to say.
    ['unhandledrejection', { reason: 'nope' }],
    ['unhandledrejection', { reason: undefined }],
    ['unhandledrejection', { reason: {} }],
    // Words of our own with no place: nothing in them may be sent.
    ['unhandledrejection', { reason: { name: 'Error', message: 'No project called My secret garden' } }],
    ['unknown', { message: 'x' }],
  ];
  for (const [source, event] of ignored) {
    assert.equal(clientError.describe(source, event, ORIGIN), null, JSON.stringify({ source, event }));
  }
  assert.equal(clientError.describe('error', { message: 'Uncaught TypeError: x', filename: `${ORIGIN}/js/app.js`,
    lineno: 1, colno: 1, error: null }, null), null, 'no origin, no attribution');
  // A frame outside /js/ and /shell/assets/ is ours but not a frame.
  const inline = clientError.describe('error', { message: 'Uncaught TypeError: x is null', filename: `${ORIGIN}/`,
    lineno: 300, colno: 5, error: null }, ORIGIN);
  assert.equal(inline.frame, null);
  assert.equal(inline.template, '[name] is null');
});

test('a message that looks like a place is not read as one', () => {
  // Chrome starts a stack with the message.
  const message = 'No project called /js/My-secret-garden:1:2';
  const at = [`    at open (${ORIGIN}/js/app.js:9:9)`];
  assert.equal(clientError.describe('unhandledrejection', { reason: thrown(Error, message, at) }, ORIGIN).frame, '/js/app.js:9:9');
  assert.equal(clientError.describeStopped('HomeScreen', thrown(Error, message, at), ORIGIN).frame, '/js/app.js:9:9');
  assert.equal(clientError.describeStopped('HomeScreen', thrown(Error, message, []), ORIGIN).frame, null);
});

// ── The client, end to end ──────────────────────────────────────────────

function harness({ hash = '', storage = null } = {}) {
  let now = Date.parse('2026-10-19T10:00:00Z');
  let uuid = 0;
  const listeners = new Map();
  const documentListeners = new Map();
  const sent = [];
  const document = {
    readyState: 'loading',
    visibilityState: 'visible',
    addEventListener(name, fn) { documentListeners.set(name, fn); },
    querySelector(sel) { return sel === 'meta[name="platform-build"]' ? { content: SHA } : null; },
  };
  const env = {
    document,
    location: { hash, origin: ORIGIN, href: `${ORIGIN}/` },
    __unBoot: { errors: [], steps: [{ step: 'hydrate' }] },
    crypto: { randomUUID() { uuid += 1; return `00000000-0000-4000-8000-${String(uuid).padStart(12, '0')}`; } },
    now: () => now,
    setTimeout() { return 0; },
    clearTimeout() {},
    localStorage: storage,
    addEventListener(name, fn) { listeners.set(name, fn); },
    async fetch(url, opts) {
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 202 };
    },
  };
  const api = createUITelemetry(env);
  return {
    api, env, sent, listeners, documentListeners,
    boot() { documentListeners.get('DOMContentLoaded')(); },
    fire(source, event) { now += 1000; listeners.get(source)(event); },
    clientErrors() { return sent.flatMap((b) => b.events).filter((e) => e.kind === 'client_error'); },
  };
}

function quietConsole(t) {
  const calls = [];
  for (const level of ['error', 'warn', 'log', 'info', 'debug']) {
    t.mock.method(console, level, (...args) => { calls.push([level, ...args]); });
  }
  return calls;
}

// A distinct error per n: its own file (the line and column are not in the code).
const ownError = (n) => ({
  message: `Uncaught TypeError: thing ${n} failed`, filename: `${ORIGIN}/b/${SHA}/js/step${n}.js`, lineno: n, colno: 7,
  error: thrown(TypeError, `thing "${n}" failed`, [`    at step${n} (${ORIGIN}/b/${SHA}/js/step${n}.js:${n}:7)`]),
});

test('after boot, a script error is queued as a client_error with only its own fields, on the screen showing', async (t) => {
  const consoleCalls = quietConsole(t);
  const h = harness();
  h.api.setUser(7);
  // Before boot an error is the boot watchdog's (a boot_failure code).
  h.fire('error', ownError(1));
  h.boot();

  h.api.navigate('username_sheet');
  const secret = 'user@example.test https://homeroom.test/?token=private 4521 "Ada Lovelace"';
  h.fire('error', {
    message: `Uncaught TypeError: ${secret}`, filename: `${ORIGIN}/b/${SHA}/shell/assets/shell.js`, lineno: 1, colno: 2345,
    error: thrown(TypeError, secret, [`    at Ft (${ORIGIN}/b/${SHA}/shell/assets/shell.js:1:2345)`]),
  });
  await h.api.flush();
  assert.equal(h.clientErrors().length, 1, 'the error before boot is not a client_error');
  const [event] = h.clientErrors();
  assert.deepEqual(Object.keys(event).sort(), [
    'build', 'errorCode', 'errorName', 'frame', 'id', 'kind', 'occurredAt', 'screen', 'sequence', 'template', 'visitId',
  ]);
  assert.equal(event.screen, 'username_sheet');
  assert.equal(event.build, SHA);
  assert.equal(event.errorName, 'TypeError');
  assert.equal(event.frame, '/shell/assets/shell.js:1:2345');
  assert.equal(event.template, '');
  assert.match(event.errorCode, /^js_[a-z0-9]{11}$/);
  for (const message of OWN_WORDS.slice(0, 3)) {
    h.fire('unhandledrejection', { reason: thrown(Error, message, [`    at x (${ORIGIN}/js/${message.length}.js:1:1)`]) });
  }
  await h.api.flush();
  assert.equal(h.clientErrors().length, 4, 'where it went wrong is reported, without the words');
  const body = JSON.stringify(h.sent);
  for (const name of ['secret garden', 'Lovelace', 'project called', 'not found']) {
    assert.equal(body.includes(name), false, `${name} never leaves the page`);
  }
  for (const raw of ['user@example.test', 'token=private', '4521', 'Ada Lovelace', 'Ft (', 'homeroom.test/b/']) {
    assert.equal(body.includes(raw), false, `${raw} never leaves the page`);
  }

  // The collector takes the client's batch as it is, when it arrives: at the
  // harness's own time, not the wall clock's, or the fixed date above falls
  // out of the collector's 24-hour window a day after it was written.
  const parsed = telemetry.parseBatch(h.sent[0], { nowMs: h.env.now() });
  const stored = parsed.events.find((e) => e.kind === 'client_error');
  assert.deepEqual([stored.errorName, stored.template, stored.frame], [event.errorName, null, event.frame]);
  assert.deepEqual(consoleCalls, [], 'the error path never writes to the console');
});

test('a part that stopped is reported once, at start-up too: its name, the kind of error and the place, never the message', async (t) => {
  const consoleCalls = quietConsole(t);
  const h = harness();
  const secret = 'No project called My secret garden';
  const stop = (n, Ctor = TypeError) => thrown(Ctor, secret, [`    at Ft (${ORIGIN}/b/${SHA}/shell/assets/shell.js:1:${n})`]);
  // At start-up: before the boot was read, and before anybody is known.
  h.api.stoppedPart('HomeScreen', stop(100));
  h.boot();
  h.api.setUser(7);
  h.api.navigate('messages');
  h.api.stoppedPart('HomeScreen', stop(100));
  h.api.stoppedPart('portal:dev-workshop', stop(200));
  h.api.stoppedPart('PlatformHeader', stop(300, RangeError));
  h.api.stoppedPart('portal:My secret garden', 'thrown words, My secret garden');
  await h.api.flush();
  const events = h.clientErrors();
  assert.deepEqual(events.map((e) => [e.part, e.errorName, e.frame, e.screen]), [
    ['HomeScreen', 'TypeError', '/shell/assets/shell.js:1:100', 'shell_boot'],
    ['portal:dev-workshop', 'TypeError', '/shell/assets/shell.js:1:200', 'messages'],
    ['PlatformHeader', 'RangeError', '/shell/assets/shell.js:1:300', 'messages'],
    ['other', 'Error', undefined, 'messages'],
  ]);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), [
      'build', 'errorCode', 'errorName', ...(event.frame ? ['frame'] : []), 'id', 'kind', 'occurredAt', 'part', 'screen',
      'sequence', 'template', 'visitId',
    ]);
    assert.equal(event.template, '');
    assert.equal(event.build, SHA);
  }
  assert.doesNotMatch(JSON.stringify(h.sent), /secret garden|project called|thrown words/);
  const stored = telemetry.parseBatch(h.sent[0], { nowMs: h.env.now() }).events.filter((e) => e.kind === 'client_error');
  assert.deepEqual(stored.map((e) => [e.part, e.frame, e.template]), events.map((e) => [e.part, e.frame || null, null]),
    'and the collector takes them as they are');

  // One limit for both kinds of error.
  for (let n = 1; n <= 8; n += 1) h.fire('error', ownError(n));
  h.api.stoppedPart('SidePanel', stop(400));
  await h.api.flush();
  assert.equal(h.clientErrors().length, clientError.MAX_PER_VISIT);
  assert.deepEqual(consoleCalls, []);
});

test('somebody who asked to be left out sends nothing about a part that stopped, and the admin console neither', async (t) => {
  const consoleCalls = quietConsole(t);
  const out = harness();
  // At start-up, before the answer says so, and after.
  out.api.stoppedPart('HomeScreen', new TypeError('x'));
  out.boot();
  out.fire('error', ownError(1));
  out.api.setUser({ id: 10, uiTelemetryEligible: false }, true);
  out.api.stoppedPart('MessagesScreen', new TypeError('x'));
  assert.equal(out.api.diagnostics().queued, 0);
  await out.api.flush();
  assert.deepEqual(out.sent, []);

  const admin = harness({ hash: '#admin/analytics' });
  admin.api.setUser(9);
  admin.boot();
  admin.api.stoppedPart('AdminScreen', new TypeError('x'));
  assert.equal(admin.api.diagnostics().queued, 0);

  // Nothing it is given makes a second error.
  const odd = harness();
  odd.boot();
  odd.api.setUser(11);
  for (const error of [null, undefined, 'x', 7, { get name() { throw new Error('name'); }, get stack() { throw new Error('stack'); } }]) {
    assert.doesNotThrow(() => odd.api.stoppedPart(null, error));
  }
  assert.ok(odd.api.diagnostics().queued > 0);
  assert.deepEqual(consoleCalls, []);
});

test('words an older build left in the browser are taken out before they are sent', async () => {
  const kept = clientEvent({ template: OWN_WORDS[0], occurredAt: '2026-10-19T09:59:00.000Z' });
  const known = clientEvent({ template: 'Failed to fetch', occurredAt: '2026-10-19T09:59:00.000Z' });
  const boxes = new Map();
  const storage = { getItem: (k) => boxes.get(k) ?? null, setItem: (k, v) => boxes.set(k, v), removeItem: (k) => boxes.delete(k) };
  const h = harness({ storage: { ...storage, getItem: () => JSON.stringify([kept, known]) } });
  h.boot();
  h.api.setUser(7);
  assert.doesNotMatch([...boxes.values()].join(), /secret garden/, 'the copy kept in the browser too');
  await h.api.flush();
  assert.deepEqual(h.clientErrors().map((e) => [e.template, e.frame]), [['', kept.frame], ['Failed to fetch', known.frame]]);
  assert.notEqual(h.clientErrors()[0].errorCode, kept.errorCode, 'nor a code made from them');
});

test('a visit reports each code once and at most five, and nothing on the admin console or for a check identity', async (t) => {
  const consoleCalls = quietConsole(t);
  const h = harness();
  h.api.setUser(8);
  h.boot();
  h.api.navigate('home');
  h.fire('error', ownError(1));
  h.fire('error', ownError(1));
  h.fire('unhandledrejection', { reason: ownError(1).error });
  for (let n = 2; n <= 8; n += 1) h.fire('error', ownError(n));
  await h.api.flush();
  const errors = h.clientErrors();
  assert.equal(errors.length, clientError.MAX_PER_VISIT);
  assert.equal(new Set(errors.map((e) => e.errorCode)).size, errors.length, 'each code once');
  assert.ok(errors.every((e) => e.screen === 'home'));

  const admin = harness({ hash: '#admin/analytics' });
  admin.api.setUser(9);
  admin.boot();
  admin.fire('error', ownError(1));
  assert.equal(admin.api.diagnostics().queued, 0, 'the admin console stays silent');
  admin.env.location.hash = '#home';
  admin.fire('error', ownError(2));
  assert.equal(admin.api.diagnostics().queued, 1, 'and the shell is heard once it is left');

  const check = harness();
  check.api.setUser({ id: 10, uiTelemetryEligible: false }, true);
  check.boot();
  check.fire('error', ownError(1));
  assert.equal(check.api.diagnostics().queued, 0);

  // A throw inside the report itself is swallowed, never a second error.
  const broken = harness();
  broken.api.setUser(11);
  broken.boot();
  assert.doesNotThrow(() => broken.fire('error', { get message() { throw new Error('getter'); }, error: null }));
  assert.deepEqual(consoleCalls, []);
});

// ── The collector ───────────────────────────────────────────────────────

let seq = 0;
const opaque = (prefix) => `${prefix}-client-errors-${String(++seq).padStart(12, '0')}`;
function clientEvent(overrides = {}) {
  return {
    id: opaque('event'),
    visitId: opaque('visit'),
    kind: 'client_error',
    screen: 'home',
    occurredAt: new Date().toISOString(),
    sequence: 1,
    errorCode: 'js_0abc12def34',
    errorName: 'TypeError',
    template: 'Cannot read properties of null (reading [string])',
    frame: '/shell/assets/shell.js:1:2345',
    ...overrides,
  };
}
const batchOf = (...events) => ({
  schemaVersion: 2, batchId: opaque('batch'), events, delivery: { failedBatches: 0, droppedEvents: 0 },
});

test('the collector accepts a client_error with exactly its fields and stores them', async () => {
  const good = clientEvent({ build: SHA });
  const stopped = clientEvent({ part: 'HomeScreen', template: '', build: SHA, sequence: 3 });
  const parsed = telemetry.parseBatch(batchOf(good, clientEvent({ frame: undefined, sequence: 2 }), stopped,
    // A part no list has, and a message with a part, which never carries one.
    clientEvent({ part: 'portal:My secret garden', template: 'Failed to fetch', frame: null, sequence: 4 }),
    clientEvent({ part: 7, template: undefined, frame: null, sequence: 5 })));
  const codeOf = (event) => telemetry.clientErrorCode(event);
  assert.deepEqual(parsed.events.map((e) => [e.kind, e.errorName, e.part, e.template, e.frame, e.place]), [
    ['client_error', 'TypeError', null, good.template, good.frame, '1:2345'],
    ['client_error', 'TypeError', null, good.template, null, ''],
    ['client_error', 'TypeError', 'HomeScreen', null, good.frame, '1:2345'],
    ['client_error', 'TypeError', 'other', null, null, ''],
    ['client_error', 'TypeError', 'other', null, null, ''],
  ]);
  for (const event of parsed.events) assert.equal(event.errorCode, codeOf(event));

  const inserted = [];
  const client = {
    async query(sql, params) {
      if (/INSERT INTO events \(user_id, app_id/.test(sql)) inserted.push(JSON.parse(params[3]));
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  // The code at the place is read from the script this process serves, and
  // the error is grouped by it; one that cannot be read keeps its position.
  const asked = [];
  await telemetry.insertBatch({ connect: async () => client }, 7, parsed, {
    place: async (frame, build) => { asked.push([frame, build]); return asked.length === 1 ? { print: 'a1b2', near: 'e.name' } : null; },
  });
  assert.deepEqual(asked, [[good.frame, SHA], [good.frame, SHA]], 'only for an error that has a place');
  assert.deepEqual(inserted[0], {
    eventId: good.id, visitId: good.visitId, kind: 'client_error', screen: 'home', sequence: 1, build: SHA,
    errorCode: codeOf({ errorName: 'TypeError', template: good.template, frame: good.frame, place: 'a1b2' }),
    errorName: 'TypeError', template: good.template, frame: good.frame, place: 'a1b2', near: 'e.name',
  });
  assert.deepEqual(inserted[2], {
    eventId: stopped.id, visitId: stopped.visitId, kind: 'client_error', screen: 'home', sequence: 3, build: SHA,
    errorCode: codeOf({ errorName: 'TypeError', part: 'HomeScreen', frame: good.frame, place: '1:2345' }),
    errorName: 'TypeError', frame: good.frame, part: 'HomeScreen', place: '1:2345',
  });
});

test('the collector groups by its own code: a client cannot file one error under another\'s', () => {
  const real = 'js_0abc12def34';
  const [honest, same, elsewhere, other] = telemetry.parseBatch(batchOf(
    clientEvent({ errorCode: real }),
    clientEvent({ errorCode: 'js_0000000000a', sequence: 2 }),
    clientEvent({ errorCode: real, frame: '/shell/assets/shell.js:1:99', sequence: 3 }),
    clientEvent({ errorCode: real, template: 'Failed to fetch', sequence: 4 }),
  )).events;
  assert.equal(same.errorCode, honest.errorCode);
  assert.equal(new Set([real, honest.errorCode, elsewhere.errorCode, other.errorCode]).size, 4);
});

test('the collector refuses a raw message, a long template, a foreign frame and anything else off its list', () => {
  const refuse = (event, pattern) => assert.throws(() => telemetry.parseBatch(batchOf(event)), pattern,
    JSON.stringify(event));
  refuse(clientEvent({ message: 'Cannot read properties of null' }), /unsupported field: message/);
  refuse(clientEvent({ stack: 'TypeError: x\n at y (https://homeroom.test/js/app.js:1:2)' }), /unsupported field: stack/);
  refuse(clientEvent({ filename: 'https://homeroom.test/js/app.js' }), /unsupported field: filename/);
  refuse(clientEvent({ template: 'x'.repeat(161) }), /template must be at most 160/);
  refuse(clientEvent({ template: 42 }), /template must be at most 160/);
  for (const frame of [
    'https://evil.test/js/app.js:1:2', 'chrome-extension://abc/js/app.js:1:2', '/vendor/marked.min.js:1:2',
    '/js/../server.js:1:2', '/js//app.js:1:2', '/js/app.js?v=1:1:2', '/js/app.js:1', '/js/app js:1:2',
    '/b/abcdef1/js/app.js:1:2', `/js/${'a'.repeat(170)}.js:1:2`, 7,
  ]) refuse(clientEvent({ frame }), /frame must be a frame in this origin's own scripts/);
  for (const errorCode of ['js_ABCDEF', 'js_abc', `js_${'a'.repeat(17)}`, 'network', 'boot_script_error', 7]) {
    refuse(clientEvent({ errorCode }), /errorCode is not a script error code/);
  }
  refuse(clientEvent({ errorName: 'HttpError' }), /errorName is not allowlisted/);
  refuse(clientEvent({ screen: 'secret_screen' }), /screen is not allowlisted/);
  for (const extra of [{ attemptId: opaque('attempt') }, { action: 'shell_boot' }, { outcome: 'failure' },
    { durationMs: 10 }, { appSlug: 'demo' }, { via: 'own' }, { place: 'a1b2' }, { near: 'My secret garden' }]) {
    refuse(clientEvent(extra), /unsupported field/);
  }
  refuse(clientEvent({ build: 'main' }), /build is invalid/);

  // Every other kind keeps its rules: no script fields, no script codes.
  for (const extra of [{ errorName: 'TypeError' }, { template: 'x' }, { frame: '/js/app.js:1:2' }, { part: 'HomeScreen' }]) {
    refuse({ ...clientEvent(), kind: 'screen_visit', errorCode: undefined, errorName: undefined,
      template: undefined, frame: undefined, ...extra }, /is only valid on a client_error/);
  }
  const attemptId = opaque('attempt');
  refuse({ id: opaque('event'), visitId: opaque('visit'), kind: 'boot_failure', screen: 'shell_boot',
    action: 'shell_boot', attemptId, errorCode: 'js_0abc12def34', occurredAt: new Date().toISOString(), sequence: 1 },
  /not allowlisted/);
});

test('the collector drops the words an older page still sends, and nothing else of its batch', () => {
  const visit = { id: opaque('event'), visitId: opaque('visit'), kind: 'screen_visit', screen: 'home',
    occurredAt: new Date().toISOString(), sequence: 1 };
  const batch = telemetry.parseBatch(batchOf(visit,
    ...OWN_WORDS.map((template, i) => clientEvent({ template, sequence: i + 2 })),
    // The same with no place says nothing that may be kept.
    clientEvent({ template: OWN_WORDS[0], frame: null, sequence: 90 }),
    clientEvent({ template: '', frame: null, sequence: 91 }),
    clientEvent({ template: 'Failed to fetch', sequence: 92 })));
  assert.equal(batch.events.length, 1 + OWN_WORDS.length + 1);
  assert.deepEqual(batch.events.map((e) => e.template ?? null), [null, ...OWN_WORDS.map(() => null), 'Failed to fetch']);
  assert.doesNotMatch(JSON.stringify(batch), /secret garden|Lovelace/);
  assert.deepEqual(telemetry.parseBatch(batchOf(clientEvent({ template: OWN_WORDS[0], frame: null }))).events, [],
    'a batch with nothing left is an empty one, not a refused one the page would keep');
});

// ── The observer ────────────────────────────────────────────────────────

const NOW = Date.parse('2026-10-19T12:00:00Z');
const MIN = 60 * 1000;
// Each visit is its own person unless `user` says otherwise (null: no account).
function row(code, visit, { ago = 10 * MIN, screen = 'home', build = SHA, user, name = 'TypeError',
  template = 'Failed to fetch', frame = '/shell/assets/shell.js:1:2345', part = null, near = null } = {}) {
  const at = new Date(NOW - ago);
  return {
    error_code: code, visit_id: visit, user_id: user === undefined ? `person-${visit}` : user, screen, build,
    error_name: name, template, frame, part, near,
    created_at: at, in_hour: ago < 60 * MIN,
  };
}

test('the observer files a code three visits of two people hit within the hour, on onboarding when most were first-session screens', async () => {
  const A = 'js_aaaaaaaaaaa';
  const B = 'js_bbbbbbbbbbb';
  const C = 'js_ccccccccccc';
  const rows = [
    // A: four visits in the hour (one reported twice), one earlier today.
    row(A, 'v1', { user: 1 }), row(A, 'v1', { ago: 20 * MIN, user: 1 }), row(A, 'v2', { user: 2, screen: 'discover' }),
    row(A, 'v3', { user: 2, build: 'fedcba9' }), row(A, 'v4', { user: 3, screen: 'username_sheet' }),
    row(A, 'v5', { ago: 5 * 60 * MIN, user: 4, screen: 'project' }),
    // B: three visits, two on a first-run sheet; no frame on its stack.
    row(B, 'w1', { screen: 'username_sheet', frame: null, name: 'ReferenceError', template: 'Can\'t find variable: [name]' }),
    row(B, 'w2', { screen: 'terms_sheet', frame: null, name: 'ReferenceError', template: 'Can\'t find variable: [name]' }),
    row(B, 'w3', { screen: 'home', frame: null, name: 'ReferenceError', template: 'Can\'t find variable: [name]' }),
    // C: two visits in the hour and three before it: not now.
    row(C, 'x1'), row(C, 'x2'), row(C, 'x3', { ago: 3 * 60 * MIN }), row(C, 'x4', { ago: 4 * 60 * MIN }),
    row(C, 'x5', { ago: 6 * 60 * MIN }),
    // Not a script error code at all.
    row('network', 'y1'), row('network', 'y2'), row('network', 'y3'),
  ];
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rows }; } };
  const items = await observer.run(pool, { now: NOW });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [observer.CLIENT_ERROR_MIN_VISITS, observer.CLIENT_ERROR_MIN_PEOPLE]);
  assert.deepEqual(calls[0].params, [3, 2]);
  assert.match(calls[0].sql, /e\.event_type = 'ui_experience' AND e\.metadata->>'kind' = 'client_error'/);
  assert.equal(calls[0].sql.match(/AND e\.metadata \? 'place'/g).length, 2,
    'a row from before the list of messages, whose words can hold a name, is never read');
  assert.match(calls[0].sql, /NOW\(\) - interval '1 hour'/);
  assert.match(calls[0].sql, /COUNT\(DISTINCT e\.metadata->>'visitId'\) >= \$1::int/);
  assert.match(calls[0].sql,
    /COUNT\(DISTINCT e\.user_id\) \+ MAX\(CASE WHEN e\.user_id IS NULL THEN 1 ELSE 0 END\) >= \$2::int/);

  assert.deepEqual(items.map((i) => [i.key, i.occurrences, i.topic]), [[A, 4, 'infra'], [B, 3, 'onboarding']]);
  const [a, b] = items;
  assert.equal(a.kind, 'client_errors');
  assert.equal(a.title, 'Page error: TypeError at /shell/assets/shell.js:1:2345');
  assert.deepEqual(a.evidence.where, ['/shell/assets/shell.js:1:2345',
    'frontend/src (built into /shell/assets/shell.js; the line and column are the built file\'s)']);
  assert.match(a.evidence.lines[0], /^4 visits in the last hour \(3 people\), 5 visits in the last 24 hours, the last at /);
  assert.ok(a.evidence.lines.includes('Screens: discover, home, project, username_sheet.'));
  assert.ok(a.evidence.lines.includes(`Builds: ${SHA}, fedcba9.`));
  assert.ok(a.evidence.lines.includes(`Error: TypeError, code ${A}.`));
  assert.deepEqual(a.evidence.excerpts, [{ label: 'TypeError message, as the browser words it', text: 'Failed to fetch' }]);

  assert.equal(b.title, 'Page error: ReferenceError: Can\'t find variable: [name]', 'no frame: the template names it');
  assert.deepEqual(b.evidence.where, []);
  assert.ok(b.evidence.lines.includes('No frame in Homeroom\'s own scripts was on its stack.'));

  // Through the service: a whole item, and a request body with the template
  // fenced as data.
  const it = signals.normalizeItem(a);
  assert.deepEqual([it.fingerprint, it.topic, it.fixer, it.occurrences], [`client_errors:${A}`, 'infra', 'bot', 4]);
  const body = evidence.requestBody({ signal: { kind: 'client_errors', occurrences: 4 }, kind: signals.KINDS.client_errors,
    evidence: it.evidence, summary: it.summary, done: it.done });
  assert.match(body, /```text\nFailed to fetch\n```/);
  assert.match(body, /- \/shell\/assets\/shell\.js:1:2345/);
  assert.equal(signals.normalizeItem(b).topic, 'onboarding');
});

test('the observer: a classic script\'s frame points at its file, and fewer than three visits is nothing', () => {
  const D = 'js_ddddddddddd';
  const frame = '/js/app-view.js:812:17';
  const [d] = observer.itemsFrom([row(D, 'a', { frame }), row(D, 'b', { frame }), row(D, 'c', { frame })], { now: NOW });
  assert.deepEqual(d.evidence.where, [frame, 'public/js/app-view.js']);
  assert.equal(observer.itemsFrom([row(D, 'a'), row(D, 'b'), row(D, 'c', { ago: 2 * 60 * MIN })], { now: NOW }).length, 0);
  assert.equal(observer.itemsFrom([row(D, 'a'), row(D, 'b'), row(D, 'c')], { now: NOW, minVisits: 4 }).length, 0);
  assert.deepEqual(observer.itemsFrom([], { now: NOW }), []);
  // A stored row that is not what the collector writes is not repeated.
  const [odd] = observer.itemsFrom(['a', 'b', 'c'].map((v) => row(D, v, { frame: 'https://evil.test/x.js:1:2',
    name: 'Bad Name!', template: 'No project called My secret garden', part: 'portal:My secret garden' })), { now: NOW });
  assert.equal(odd.title, 'Part of Homeroom stopped: other, Error');
  assert.deepEqual(odd.evidence.where, []);
  assert.doesNotMatch(JSON.stringify(odd), /secret garden/);
});

test('the observer files a part that stopped with its name and Homeroom\'s own code at the place', () => {
  const S = 'js_sssssssssss';
  const near = 'throw new Error("No project called "+t)';
  const [item] = observer.itemsFrom(['a', 'b', 'c'].map((v) => row(S, v, { part: 'HomeScreen', template: null, near })), { now: NOW });
  assert.equal(item.title, 'Part of Homeroom stopped: HomeScreen, TypeError at /shell/assets/shell.js:1:2345');
  assert.match(item.summary, /^A part of Homeroom keeps stopping because of an error: .* in 3 visits within the last hour\. /);
  assert.ok(item.evidence.lines.includes('Part: HomeScreen.'));
  assert.deepEqual(item.evidence.excerpts, [{ label: 'Homeroom\'s own code at that place', text: near }]);
  assert.equal(signals.normalizeItem(item).fingerprint, `client_errors:${S}`);
});

test('the observer: one person, or people with no account, cannot get a request filed alone', () => {
  const F = 'js_fffffffffff';
  const one = ['a', 'b', 'c', 'd', 'e'].map((v) => row(F, v, { user: 7 }));
  assert.deepEqual(observer.itemsFrom(one, { now: NOW }), [], 'five visits of one person are one person');
  const anonymous = ['a', 'b', 'c'].map((v) => row(F, v, { user: null }));
  assert.deepEqual(observer.itemsFrom(anonymous, { now: NOW }), [], 'visits with no account are one person between them');
  const [two] = observer.itemsFrom([...anonymous, row(F, 'd', { user: 7 })], { now: NOW });
  assert.equal(two.occurrences, 4);
  assert.match(two.evidence.lines[0], /^4 visits in the last hour \(2 people\)/);
  const [pair] = observer.itemsFrom([row(F, 'a', { user: 7 }), row(F, 'b', { user: 7 }), row(F, 'c', { user: 8 })],
    { now: NOW });
  assert.match(pair.evidence.lines[0], /^3 visits in the last hour \(2 people\)/);
  // The second person must be in the hour too.
  assert.deepEqual(observer.itemsFrom([row(F, 'a', { user: 7 }), row(F, 'b', { user: 7 }), row(F, 'c', { user: 7 }),
    row(F, 'd', { user: 8, ago: 2 * 60 * MIN })], { now: NOW }), []);
  assert.deepEqual(observer.itemsFrom([row(F, 'a'), row(F, 'b'), row(F, 'c')], { now: NOW, minPeople: 4 }), []);
});

test('the observer is wired as client_errors\' and runs through observeAll', async () => {
  const entry = observers.OBSERVERS.find((o) => o.kinds.includes('client_errors'));
  assert.ok(entry);
  const pool = { query: async () => ({ rows: ['a', 'b', 'c'].map((v) => row('js_eeeeeeeeeee', v)) }) };
  const { items, ok } = await observers.observeAll(pool, { now: NOW, observers: [entry] });
  assert.deepEqual(items.map((i) => i.key), ['js_eeeeeeeeeee']);
  assert.deepEqual([...ok], ['client_errors']);
});
