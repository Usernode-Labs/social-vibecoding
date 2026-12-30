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
  if (req.room) return roomStep(req, body);
  const call = req.fn || {};
  const entry = loaded.get(call.name) || { error: new Error('This module has no such function.') };
  if (entry.error || !entry.run) return threw(call.name, entry.error || new Error('This module has no such function.'));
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
      if (!made || (typeof made.run !== 'function' && !made.room)) throw new TypeError(`${name} is not a serverFunction or a room`);
      loaded.set(name, { run: made.run, room: made.room });
    } catch (error) {
      if (rt.state.request && rt.state.request.check) throw error;
      loaded.set(name, { error });
    }
  }
  rt.serveWith({ __dispatch: dispatch });
}

// ---------------------------------------------------------------- Rooms
//
// A `.room.ts` file exports `room({…})`. The runner (runner/src/rooms.rs)
// keeps one instance for each open room and runs its code one step at a
// time, each a request with `req.room`:
//
//   open  { version }                 body { saved, version, row }: the state it starts from
//   tick  { seconds, want }           body { in, out, live }
//   view  { want }                    body { in, out, live }
//   act   { action, me, user, want }  body { in, out, live, input, row }; its db is the action's transaction
//   undo  {}                          the state as it was before the last action
//
// `in` and `out` are who came and went, `live` the values that changed, `want`
// the people a view is made for (their key; null for whoever only watches).
// An answer is in parts, whose lengths `x-parts` lists: `ok`, the state and
// then each view; `returned`, the action's value first; `failed` and
// `threw` as a function's, and then the state is as it was.

/** The state as it is saved, and what one person may be sent, at most, in bytes. */
const MOST_STATE = 64 * 1024;
const MOST_SENT = 16 * 1024;

function room(definition) {
  if (!definition || typeof definition.on !== 'string') throw new TypeError('room({ on }): on is missing');
  const joined = () => { throw new TypeError('A room is joined from the screen, with useRoom.'); };
  joined.room = definition;
  return joined;
}

const held = { room: null, state: null, before: 'null', players: new Map() };

function answerParts(kind, texts) {
  const bytes = texts.map((text) => rt.encoder.encode(text));
  const all = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of bytes) { all.set(b, at); at += b.length; }
  rt.respond(200, [['x-homeroom-answer', kind], ['x-parts', bytes.map((b) => b.length).join(',')]], all);
}

function sized(text, most, why) {
  // A character is 1 to 4 bytes: most states need no counting.
  if (text.length > most || (text.length * 4 > most && rt.encoder.encode(text).length > most)) throw new RangeError(why);
  return text;
}
const asJson = (value) => JSON.stringify(value === undefined ? null : value) || 'null';
const stateText = () => sized(asJson(held.state), MOST_STATE, 'The room\'s state is over 64 KB. Keep what should last in a table.');

/** The state, then a view for each of `want`. */
function pictures(want) {
  const text = stateText();
  if (!held.room.view) {
    sized(text, MOST_SENT, 'The room\'s state is over 16 KB, the most one person is sent. Give the room a view that sends each person what their screen shows.');
    return [text];
  }
  return [text, ...want.map((me) => sized(asJson(held.room.view(held.state, { me })), MOST_SENT, 'A view is over 16 KB, the most one person is sent.'))];
}

function hear(news) {
  for (const key of news.out) held.players.delete(key);
  for (const { key, username } of news.in) held.players.set(key, { key, username, live: {} });
  for (const key of Object.keys(news.live)) {
    const player = held.players.get(key);
    if (player) player.live = news.live[key];
  }
}

async function roomAction(req, body) {
  const { action, user, want } = req.room;
  const { context, end } = makeContext({ user, now: req.fn.now });
  held.before = JSON.stringify(held.state);
  const undone = (kind, code, message) => {
    held.state = JSON.parse(held.before);
    answerParts(kind, [JSON.stringify({ code, message })]);
  };
  let value;
  let error;
  let pics;
  let ok = false;
  try {
    const { key, username } = held.players.get(req.room.me) || { key: req.room.me, username: user.username };
    value = await held.room.actions[action].run(held.state, { ...context, input: body.input, row: body.row, player: { key, username } });
    value = asJson(value);
    pics = pictures(want);
    ok = true;
  } catch (e) {
    error = e;
  }
  const failure = end();
  if (failure) return undone('failed', failure.code, failure.message);
  if (ok) return answerParts('returned', [value, ...pics]);
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (code !== '23505') console.error(`Room action ${req.fn.name}.${action} failed: ${rt.inspect(error)}`);
  return undone('threw', code, String((error && error.message) || error));
}

async function roomStep(req, bytes) {
  const step = req.room;
  try {
    if (step.op === 'undo') {
      held.state = JSON.parse(held.before);
      return answerParts('ok', [held.before]);
    }
    const body = JSON.parse(rt.decoder.decode(bytes));
    if (step.op === 'open') {
      const entry = loaded.get(req.fn.name) || { error: new Error('This module has no such room.') };
      if (entry.error || !entry.room) throw entry.error || new Error('This module has no such room.');
      held.room = entry.room;
      const { start, upgrade } = held.room;
      let state = body.saved;
      if (state === null) state = start ? start({ row: body.row }) : {};
      else if (body.version !== step.version && upgrade) state = upgrade(state);
      // What JSON drops would not survive a save: it is gone from the start.
      held.state = JSON.parse(asJson(state));
      return answerParts('ok', [stateText()]);
    }
    hear(body);
    if (step.op === 'act') return await roomAction(req, body);
    if (step.op === 'tick') held.room.tick(held.state, { players: [...held.players.values()], seconds: step.seconds, now: new Date(req.fn.now) });
    return answerParts('ok', pictures(step.want));
  } catch (error) {
    console.error(`Room ${req.fn.name} failed: ${rt.inspect(error)}`);
    return answerParts('threw', [JSON.stringify({ code: '', message: String((error && error.message) || error) })]);
  }
}

module.exports = { serverFunction, room, serve };
