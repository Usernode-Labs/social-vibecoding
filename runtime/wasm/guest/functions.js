'use strict';
// The platform's entry of a new-framework app's functions module (B6; build
// contract, section 9). The build (runner/src/bundle.rs, "Functions")
// bundles it with the app's functions/*.js and an entry that hands it a
// table of them, so it is part of the runtime and never copied into an app:
//
//   runtime.run(() => functions.serve({ claimSpot: () => require('./functions/claimSpot.js'), ... }))
//
// The runner has checked the pass, who may call (`call`) and the input
// against the declarations before a call reaches here (functions.rs); the
// request frame's head carries the call (`fn`: the function's name, the
// person, their role, the call's time, and the person's token for the AI
// proxy when they sent one), its body the checked input as JSON.
//
// A function is `export default async (input, ctx) => value` (or
// `module.exports = async (input, ctx) => value`), with:
//   ctx.user      { id, username }, or null
//   ctx.role      'member' or 'admin' (B3)
//   ctx.db.query(text, params)  one statement, committed on its own; { rows, rowCount, ... } as node-pg
//   ctx.db.tx(async (tx) => ...) one transaction: committed when the callback returns, rolled back when it throws
//   ctx.ai.messages(body)       the platform's AI proxy (absent in previews, as for an old app)
//   ctx.fail(status, code, message[, field])  a refusal the frontend reads
//   ctx.now       the call's time, a Date (the first attempt's, on a repeat)
//
// The global fetch throws, naming why: a function's one outside call is
// ctx.ai, never while a transaction is open (the runner refuses it too).
// The answer is the returned value as JSON (status 200), or
// `{ error: { code, message, field? } }` with fail's status; anything
// thrown is 500 `function_failed`. Its `x-homeroom-answer` header tells the
// runner which: `returned` and `failed` are the function's own, kept for a
// repeat of the call; `threw` is not.

const rt = require('./runtime.js');

const enc = rt.encoder;
const dec = rt.decoder;
const JSON_TYPE = 'application/json; charset=utf-8';

const NO_FETCH = 'fetch is not available in a function: its one outside call is ctx.ai, the platform\'s AI. '
  + 'Other destinations come later, declared in dapp.json.';

class FailSignal extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.name = 'FunctionFailure';
    this.status = status;
    this.code = code;
    if (field !== undefined && field !== null) this.field = String(field);
  }
}

/** `ctx.fail`: ends the call with a refusal the frontend reads. */
function fail(status, code, message, field) {
  const s = Number(status);
  if (!Number.isInteger(s) || s < 400 || s > 599) throw new TypeError('ctx.fail(status, code, message): status is a number from 400 to 599');
  if (typeof code !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(code)) {
    throw new TypeError('ctx.fail(status, code, message): code is a short word the frontend can test, such as "full"');
  }
  throw new FailSignal(s, code, message === undefined || message === null ? code : String(message), field);
}

/** An error the runner or the data service answered a call with. */
function callError(r, prefix) {
  const e = new Error((prefix || '') + r.e);
  for (const k of ['code', 'detail', 'hint', 'constraint', 'table', 'column']) if (r[k] != null) e[k] = r[k];
  return e;
}

/** `text` as node-pg takes it: a string, or `{ text, values, rowMode }`. */
function statement(text, params) {
  if (text && typeof text === 'object') return { s: text.text, p: text.values || params, mode: text.rowMode };
  return { s: text, p: params, mode: undefined };
}

function makeCtx(req) {
  const call = req.fn || {};
  const env = req.env || {};
  let open = 0; // transactions open now: an outside call waits for none

  const db = Object.freeze({
    query(text, params) {
      const st = statement(text, params);
      return rt.query(0, st.s, st.p, st.mode);
    },
    tx(callback) {
      if (typeof callback !== 'function') return Promise.reject(new TypeError('db.tx takes a function: db.tx(async (tx) => { ... })'));
      if (open) return Promise.reject(new Error('db.tx cannot be nested: inside a transaction, use the tx it gave you'));
      open++;
      const c = rt.nextClientId();
      let ended = false;
      const tx = Object.freeze({
        query(text, params) {
          if (ended) return Promise.reject(new Error('this transaction has ended: use tx.query only inside its db.tx callback'));
          const st = statement(text, params);
          return rt.query(c, st.s, st.p, st.mode);
        },
      });
      const step = (o) => rt.hostCall({ k: 'tx', c, o }).then(({ r }) => {
        if (r && r.e !== undefined) throw callError(r);
        return r || {};
      });
      const finish = () => {
        ended = true;
        return rt.releaseClient(c).then(() => undefined, () => undefined).then(() => { open--; });
      };
      return step('begin')
        .then(() => Promise.resolve().then(() => callback(tx)).then(
          (value) => step('commit').then((r) => {
            if (r.cmd === 'ROLLBACK') throw new Error('the transaction was rolled back: one of its statements failed');
            return value;
          }),
          (err) => step('rollback').then(() => { throw err; }, () => { throw err; }),
        ))
        .then((value) => finish().then(() => value), (err) => finish().then(() => { throw err; }));
    },
  });

  const ctx = {
    user: call.user ? Object.freeze({ id: call.user.id, username: call.user.username == null ? null : call.user.username }) : null,
    role: call.role,
    db,
    fail,
    now: new Date(typeof call.now === 'number' ? call.now : Date.now()),
  };

  // The AI proxy, as an old app calls it: where the platform gives the app
  // its address (production; never a preview).
  const proxy = env.USERNODE_LLM_PROXY_URL;
  if (proxy) {
    const url = String(proxy).replace(/\/+$/, '') + '/v1/messages';
    ctx.ai = Object.freeze({
      messages(body) {
        if (open) {
          return Promise.reject(Object.assign(new Error('ctx.ai cannot be called inside db.tx: a transaction is never held open across an outside call. Call it before or after the transaction.'), { code: 'outside_call_in_tx' }));
        }
        const h = [['content-type', 'application/json']];
        if (env.USERNODE_LLM_PROXY_TOKEN) h.push(['x-usernode-app-token', env.USERNODE_LLM_PROXY_TOKEN]);
        if (call.tok) h.push(['x-usernode-user-token', call.tok]);
        let payload;
        try { payload = enc.encode(JSON.stringify(body)); } catch (e) { return Promise.reject(e); }
        return rt.hostCall({ k: 'f', u: url, m: 'POST', h }, payload).then(({ r, body: b }) => {
          if (r && r.e !== undefined) throw callError(r, r.code === 'outside_call_in_tx' ? '' : 'ctx.ai failed: ');
          let v = null;
          try { v = JSON.parse(dec.decode(b || new Uint8Array(0))); } catch (_) { v = null; }
          if (r.s < 200 || r.s > 299) {
            const said = v && (v.message || (v.error && v.error.message));
            const e = new Error('ctx.ai answered ' + r.s + (said ? ': ' + said : ''));
            e.status = r.s;
            e.code = (v && (v.code || (v.error && v.error.type))) || 'ai_failed';
            e.body = v;
            throw e;
          }
          return v;
        });
      },
    });
  }
  return Object.freeze(ctx);
}

function answer(status, text, kind) {
  rt.respond(status, [['content-type', JSON_TYPE], ['x-homeroom-answer', kind]], enc.encode(text));
}

function errorBody(code, message, field) {
  const e = { code, message };
  if (field !== undefined) e.field = field;
  return JSON.stringify({ error: e });
}

/** The functions the module carries, each loaded when the instance starts. */
const loaded = new Map();

function threw(name, err, env) {
  console.error('Function ' + name + ' failed: ' + rt.inspect(err));
  if (err && err.code === 'retry_diverged') {
    answer(409, errorBody('retry_diverged', String(err.message || err)), 'threw');
    return;
  }
  const detail = env.USERNODE_ENV === 'production' ? '' : ': ' + String((err && err.message) || err).slice(0, 500);
  answer(500, errorBody('function_failed', 'The function failed' + detail), 'threw');
}

function dispatch(req, body) {
  if (!req.fn) { answer(404, errorBody('not_found', 'This app answers function calls only.'), 'threw'); return; }
  const call = req.fn;
  const name = String(call.name || '');
  const env = req.env || {};
  const entry = loaded.get(name);
  if (!entry) { answer(404, errorBody('not_found', 'This app has no function ' + name + '.'), 'threw'); return; }
  if (entry.error) { threw(name, entry.error, env); return; }
  let input;
  try { input = body && body.length ? JSON.parse(dec.decode(body)) : {}; } catch (_) {
    answer(400, errorBody('bad_request', 'The input is not JSON.'), 'threw');
    return;
  }
  const ctx = makeCtx(req);
  Promise.resolve()
    .then(() => entry.fn(input, ctx))
    .then((value) => {
      let text;
      try { text = JSON.stringify(value === undefined ? null : value); } catch (e) { threw(name, e, env); return; }
      if (text === undefined) text = 'null'; // a function or a symbol
      answer(200, text, 'returned');
    }, (err) => {
      if (err instanceof FailSignal) answer(err.status, errorBody(err.code, err.message, err.field), 'failed');
      else threw(name, err, env);
    });
}

/**
 * The module's start: `table` names each function and how to load it. A
 * function whose file throws as it loads, or exports no function, answers
 * every call with why; the others still serve. A check of the start
 * (/_wasm/check) fails on the first such file.
 */
function serve(table) {
  globalThis.fetch = function fetch() { throw new TypeError(NO_FETCH); };
  let first = null;
  for (const name of Object.keys(table)) {
    let fn = null;
    let error = null;
    try {
      const m = table[name]();
      fn = typeof m === 'function' ? m : (m && typeof m.default === 'function' ? m.default : null);
      if (!fn) error = new TypeError('functions/' + name + '.js exports no function: write export default async (input, ctx) => { ... }');
    } catch (e) {
      error = e;
    }
    if (error && !first) first = error;
    loaded.set(name, { fn, error });
  }
  if (first && rt.state.request && rt.state.request.check) throw first;
  rt.serveWith({ __dispatch: dispatch });
}

module.exports = { serve };
