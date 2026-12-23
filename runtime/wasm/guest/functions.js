'use strict';
// A new-framework app's server functions, inside its module. An app imports
// this file as `homeroom/server`; the build's entry (runner/src/bundle.rs,
// "Functions") hands `serve` the app's functions by name:
//
//   runtime.run(() => functions.serve({ borrow: () => require('./src/loans.server.ts').borrow, … }))
//
// It is part of the runtime, never copied into an app.
//
// By the time a call reaches `dispatch` the runner has checked the pass, who
// may call and the input, and has begun the call's transaction
// (runner/src/functions.rs). `db.query` runs in it, with the rights the data
// service gives it. The answer's `x-homeroom-answer` tells the runner how
// `run` ended, and the runner makes the HTTP answer and ends the transaction:
//
//   returned  the value, as JSON: commit
//   failed    { code, message } of `fail`: undo
//   threw     { code, message } of anything else (a Postgres error's own code): undo

const rt = require('./runtime.js');

/** The call's client. Any number but 0, which is an old app's pool. */
const CLIENT = 1;
const FAIL_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const NO_FETCH = 'A server function cannot reach the internet or other services.';

class Failure extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'Failure';
    this.code = code;
  }
}

/** What a `.server.ts` file exports. It is called from the screen, through the build's stub. */
function serverFunction(definition) {
  if (!definition || typeof definition.run !== 'function') throw new TypeError('serverFunction({ run }): run is missing');
  const called = () => { throw new TypeError('A server function is called from the screen. Move the code two functions share into a plain function.'); };
  called.run = definition.run;
  return called;
}

function makeContext(call) {
  let over = false;
  let failure = null;
  const db = Object.freeze({
    async query(sql, params = []) {
      if (over) throw new Error('This call is over. Await every db.query.');
      if (typeof sql !== 'string') throw new TypeError('db.query(sql, params): sql is a string');
      if (!Array.isArray(params)) throw new TypeError('db.query(sql, params): params is a list, such as [id]');
      const { rows, rowCount } = await rt.query(CLIENT, sql, params);
      return { rows, rowCount };
    },
  });
  const context = Object.freeze({
    db,
    user: Object.freeze({ id: call.user.id, username: call.user.username }),
    now: new Date(call.now),
    // Kept, so code that catches it cannot go on to commit.
    fail(code, message) {
      if (!FAIL_CODE.test(code)) throw new TypeError('fail(code, message): code is a short word the screen can test, such as "full"');
      failure = failure || new Failure(code, message == null ? code : String(message));
      throw failure;
    },
  });
  return { context, end() { over = true; return failure; } };
}

function answer(kind, value) {
  rt.respond(200, [['content-type', 'application/json'], ['x-homeroom-answer', kind]], rt.encoder.encode(value));
}

function threw(name, error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  // Two rows with the same `unique` values: the caller's doing, and told to them.
  if (code !== '23505') console.error(`Server function ${name} failed: ${rt.inspect(error)}`);
  answer('threw', JSON.stringify({ code, message: String((error && error.message) || error) }));
}

const loaded = new Map(); // name -> { run } or { error }

async function dispatch(req, body) {
  const call = req.fn || {};
  const entry = loaded.get(call.name) || { error: new Error('This module has no such function.') };
  if (entry.error) return threw(call.name, entry.error);
  const { context, end } = makeContext(call);
  let value;
  let error;
  let ok = false;
  try {
    value = await entry.run(JSON.parse(rt.decoder.decode(body)), context);
    ok = true;
  } catch (e) {
    error = e;
  }
  const failure = end();
  if (failure) return answer('failed', JSON.stringify({ code: failure.code, message: failure.message }));
  if (!ok) return threw(call.name, error);
  try {
    // undefined, and what JSON leaves out, is null.
    return answer('returned', JSON.stringify(value) || 'null');
  } catch (e) {
    return threw(call.name, e);
  }
}

/** The module's start. A file that does not load fails its own functions, and a check of the start. */
function serve(table) {
  // As the screen has them from the tables: numbers and plain dates.
  const number = (text) => { const n = Number(text); return Number.isInteger(n) && !Number.isSafeInteger(n) ? text : n; };
  rt.customParsers.set(20, number); // int8
  rt.customParsers.set(1700, number); // numeric
  rt.customParsers.set(1082, (text) => text); // date
  globalThis.fetch = () => Promise.reject(new TypeError(NO_FETCH));
  for (const name of Object.keys(table)) {
    try {
      const made = table[name]();
      if (!made || typeof made.run !== 'function') throw new TypeError(`${name} is not a serverFunction`);
      loaded.set(name, { run: made.run });
    } catch (error) {
      if (rt.state.request && rt.state.request.check) throw error;
      loaded.set(name, { error });
    }
  }
  rt.serveWith({ __dispatch: dispatch });
}

module.exports = { serverFunction, serve };
