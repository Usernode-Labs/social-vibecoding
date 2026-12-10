'use strict';

// The page's SDK (window.homeroom) in Node, for an app's tests and the
// conformance suite: the very code the bridge carries (between its
// __USERNODE_HOMEROOM_SDK_BEGIN__ and _END__ markers in
// public/usernode-bridge/v1/bridge.js), run against a base URL with a small
// stand-in for the browser, so a test calls the API exactly as the page
// does. `headers` are added to every request (the dev host reads who is
// asking from them).

const fs = require('node:fs');
const path = require('node:path');

const BRIDGE = path.join(__dirname, '..', '..', '..', 'public', 'usernode-bridge', 'v1', 'bridge.js');
const BEGIN = '/* __USERNODE_HOMEROOM_SDK_BEGIN__ */';
const END = '/* __USERNODE_HOMEROOM_SDK_END__ */';

let source = null;
function sdkSource() {
  if (source == null) {
    const text = fs.readFileSync(BRIDGE, 'utf8');
    const a = text.indexOf(BEGIN);
    const b = text.indexOf(END);
    if (a < 0 || b < a) throw new Error('The bridge has no SDK block');
    source = text.slice(a + BEGIN.length, b);
  }
  return source;
}

// Live streams of every SDK made here, so a test run can end them all
// (closeLive): an open stream would keep the test's process alive.
const streams = new Set();
let closed = false;

/**
 * Ends every live stream and keeps new ones from opening; the SDK's own
 * timers made after this do not hold the process open.
 */
function closeLive() {
  closed = true;
  for (const c of streams) c.abort();
  streams.clear();
}

// A browser leaves a stream's cancelled reader alone; Node reports the
// promise its cancel() answers after an abort as an unhandled rejection
// (the bridge's closeStream does not catch it), which fails a test.
function quietCancel(res) {
  const body = res && res.body;
  if (!body || typeof body.getReader !== 'function') return res;
  const getReader = body.getReader.bind(body);
  body.getReader = (...a) => {
    const reader = getReader(...a);
    const cancel = reader.cancel.bind(reader);
    reader.cancel = (...b) => { const p = cancel(...b); p.catch(() => {}); return p; };
    return reader;
  };
  return res;
}

/**
 * A `homeroom` object talking to `baseUrl`. `headers`: what every request
 * carries besides the SDK's own; `apiVersion`: the page's stamped version.
 */
function homeroomFor(baseUrl, { headers = {}, apiVersion = 1 } = {}) {
  const origin = new URL(baseUrl).origin;
  const listeners = new Map();
  const window = {
    fetch(input, init = {}) {
      const target = new URL(typeof input === 'string' ? input : input.url, `${origin}/`);
      const h = new Headers(init.headers);
      for (const [k, v] of Object.entries(headers)) h.set(k, v);
      const { cache: _cache, credentials: _credentials, ...rest } = init;
      if (!target.pathname.endsWith('/live')) return fetch(target, { ...rest, headers: h });
      if (closed) return new Promise(() => {});
      const ctrl = new AbortController();
      streams.add(ctrl);
      const signal = rest.signal ? AbortSignal.any([rest.signal, ctrl.signal]) : ctrl.signal;
      return fetch(target, { ...rest, headers: h, signal }).then(quietCancel, (err) => {
        streams.delete(ctrl);
        throw err;
      });
    },
    crypto: globalThis.crypto,
    sessionStorage: null,
    XMLHttpRequest: undefined,
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    dispatchEvent(e) { for (const fn of listeners.get(e.type) || []) fn(e); return true; },
  };
  const document = {
    querySelector: (sel) => (sel === 'meta[name="usernode-api-version"]' ? { getAttribute: () => String(apiVersion) } : null),
  };
  const location = { origin, href: `${origin}/`, search: '', reload() {} };
  // After closeLive, the SDK's timers (a stream's reconnect, a list's
  // debounce) no longer hold the process open.
  const timeout = (fn, ms, ...a) => {
    const t = setTimeout(fn, ms, ...a);
    if (closed && t && typeof t.unref === 'function') t.unref();
    return t;
  };
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'location', 'setTimeout', sdkSource())(window, document, location, timeout);
  if (!window.homeroom) throw new Error('The SDK did not start');
  return window.homeroom;
}

module.exports = { homeroomFor, closeLive, sdkSource, BRIDGE };
