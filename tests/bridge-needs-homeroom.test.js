// An app at its own address (top level, no Homeroom frame, no native app)
// that asks for AI, files, people, a permission or a report is refused with
// a code: `needs_homeroom` (and `unavailable_here` for reportContent, kept
// for apps that already check it). Error messages stay word for word.
// In the native app nothing changes: the refusal carries no code.
//
// Run with: node --test tests/bridge-needs-homeroom.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const bridges = [
  path.join(root, 'public', 'usernode-bridge.js'),
  path.join(root, 'public', 'usernode-bridge', 'v1', 'bridge.js'),
];

const MESSAGES = {
  llm: 'LLM access requires the Usernode platform shell (not available standalone).',
  storage: 'File storage requires the Usernode platform shell (not available standalone).',
  directory: 'User directory requires the Usernode platform shell (not available standalone).',
  permission: 'App permissions require the Usernode platform shell (not available standalone).',
  report: 'Reporting a post needs Homeroom around the app.',
};

function loadBridge(file, { native = false } = {}) {
  const listeners = {};
  const document = {
    readyState: 'complete',
    title: '',
    cookie: '',
    hidden: false,
    visibilityState: 'visible',
    head: { appendChild() {} },
    body: { appendChild() {}, style: {} },
    documentElement: { style: {} },
    createElement() {
      return { appendChild() {}, setAttribute() {}, addEventListener() {}, style: {}, removeChild() {} };
    },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
  };
  const location = {
    href: 'https://photo-wall.example.org/',
    origin: 'https://photo-wall.example.org',
    pathname: '/',
    search: '',
    host: 'photo-wall.example.org',
    hostname: 'photo-wall.example.org',
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document,
    location,
    URL,
    URLSearchParams,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    navigator: { userAgent: 'node' },
    Date,
    Math,
    JSON,
    Error,
    Object,
    Array,
    String,
    Number,
    RegExp,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    CustomEvent: class {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    dispatchEvent() { return true; },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.parent = sandbox;
  if (native) sandbox.Usernode = { postMessage() {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox);
  return sandbox;
}

const FILE = { name: 'dish.txt', size: 1, arrayBuffer: async () => new ArrayBuffer(1) };

function calls(s) {
  return [
    ['requestLlmAccess', () => s.usernode.requestLlmAccess(), MESSAGES.llm],
    ['getLlmAccess', () => s.usernode.getLlmAccess(), MESSAGES.llm],
    ['getLlmUsage', () => s.usernode.getLlmUsage(), MESSAGES.llm],
    ['uploadFile', () => s.usernode.uploadFile(FILE), MESSAGES.storage],
    ['deleteFile', () => s.usernode.deleteFile('abc'), MESSAGES.storage],
    ['getStorageUsage', () => s.usernode.getStorageUsage(), MESSAGES.storage],
    ['lookupUser', () => s.usernode.lookupUser('alice'), MESSAGES.directory],
    ['searchUsers', () => s.usernode.searchUsers('ali'), MESSAGES.directory],
    ['requestPermission', () => s.usernode.requestPermission('microphone'), MESSAGES.permission],
    ['getPermission', () => s.usernode.getPermission('microphone'), MESSAGES.permission],
    ['getPermissions', () => s.usernode.getPermissions(), MESSAGES.permission],
    ['takeSavedPlace', () => s.usernode.takeSavedPlace(), MESSAGES.permission],
  ];
}

for (const file of bridges) {
  const label = path.relative(root, file);

  test(`${label}: top-level refusals reject with code needs_homeroom, messages unchanged`, async () => {
    const s = loadBridge(file);
    for (const [name, call, message] of calls(s)) {
      let error;
      try {
        await call();
      } catch (err) {
        error = err;
      }
      assert.ok(error, `${name}: rejects`);
      assert.equal(error.code, 'needs_homeroom', `${name}: needs_homeroom`);
      assert.equal(error.message, message, `${name}: same message as before`);
    }
  });

  test(`${label}: reportContent keeps unavailable_here and invalid_content`, async () => {
    const s = loadBridge(file);

    await assert.rejects(s.usernode.reportContent({ id: 'post-1' }), (err) => {
      assert.equal(err.code, 'unavailable_here');
      assert.equal(err.message, MESSAGES.report);
      return true;
    });

    await assert.rejects(s.usernode.reportContent({}), (err) => {
      assert.equal(err.code, 'invalid_content');
      return true;
    });
  });

  test(`${label}: with a native channel the same refusals keep no code`, async () => {
    const s = loadBridge(file, { native: true });
    for (const [name, call, message] of calls(s)) {
      let error;
      try {
        await call();
      } catch (err) {
        error = err;
      }
      assert.ok(error, `${name}: rejects`);
      assert.equal(error.code, undefined, `${name}: no needs_homeroom code in the native app`);
      assert.equal(error.message, message, `${name}: same message as before`);
    }
    await assert.rejects(s.usernode.reportContent({ id: 'post-1' }), (err) => {
      assert.equal(err.code, 'unavailable_here', 'reportContent keeps its own code');
      assert.equal(err.message, MESSAGES.report);
      return true;
    });
  });
}
