'use strict';
// The checks of `homeroom/state`, run against both backings with the same
// app (state-app.js): the Wasm runner's store (e2e.js) and the platform's
// copy on Node (app-runtime/homeroom/state.js) (tests/homeroom-state.test.js). What only one backing has
// (several warm instances, a resend's operation ID, a process that dies)
// stays in that backing's own test.
//
// run({ call, truth, check, sleep }):
// - call(method, path, { user }) -> { status, json }
// - truth() -> the number of presses, read from where they are kept
// - check(ok, what, detail) -> ok
// Returns a summary for the report.

// The same words from both backings: the first five are the adapters' own,
// the rest come from the store (the runner's state.rs, app-runtime's state.js).
const ERRORS = {
  noTtl: 'homeroom/state set: ttlMs is required (every entry ends)',
  tooLong: 'homeroom/state set: ttlMs is a number of milliseconds from 1 to 86400000 (a day)',
  badBy: 'homeroom/state incr: adds a finite number',
  noValue: 'homeroom/state set: the value is JSON (not undefined or a function)',
  badScope: "homeroom/state cached: scope is 'public', 'user' or 'signed-in'",
  longKey: 'homeroom/state: a state key is at most 512 bytes',
  bigValue: 'homeroom/state: a state value is at most 1048576 bytes',
  notNumber: 'homeroom/state: incr: the value of "word" is not a number',
  notFinite: 'homeroom/state: incr: "huge" would no longer be a finite number',
};

async function run({ call, truth, check, sleep }) {
  const out = {};

  // Press, then reload, five times: the new count every time.
  const seq = [];
  let wrong = 0;
  for (let i = 0; i < 5; i++) {
    const pressed = await call('POST', '/api/press');
    const now = await truth();
    const r = await call('GET', '/api/count');
    const again = await call('GET', '/api/count');
    seq.push(r.json.n);
    if (pressed.status !== 200 || r.json.n !== now || again.json.n !== now) wrong++;
  }
  check(wrong === 0, 'state: a press then a reload answers the new count every time', seq);
  out.press_reload = seq;

  // A write that fails clears nothing; the next one that succeeds does.
  const c1 = (await call('GET', '/api/count')).json.n;
  const refused = await call('POST', '/api/press-refused');
  const c2 = (await call('GET', '/api/count')).json.n;
  await call('POST', '/api/press');
  const c3 = (await call('GET', '/api/count')).json.n;
  check(refused.status === 400 && c2 === c1 && c3 === await truth(), 'state: only a write that succeeds clears cached entries', { c1, c2, c3 });

  // A cached read that began before a write and stores after it: not kept.
  await call('POST', '/api/press');
  const before = await truth();
  const slowRead = call('GET', '/api/count-slow');
  await sleep(100);
  const w = await call('POST', '/api/press');
  const raced = await slowRead;
  const after = await call('GET', '/api/count');
  check(w.status === 200 && raced.json.n === before && after.json.n === before + 1, 'state: a cached read that raced a write does not keep the old rows', { before, raced: raced.json, after: after.json });
  out.race = { before, slow_read: raced.json.n, next_read: after.json.n };

  // Concurrent misses of one key compute once.
  await call('POST', '/api/press');
  const k0 = (await call('GET', '/api/computes')).json.n;
  const five = await Promise.all([1, 2, 3, 4, 5].map(() => call('GET', '/api/count-slow')));
  const k1 = (await call('GET', '/api/computes')).json.n;
  const now = await truth();
  check(five.every((r) => r.status === 200 && r.json.n === now) && k1 - k0 === 1, 'state: concurrent misses of one key wait for one computation', { answers: five.map((r) => r.json.n), computes: k1 - k0, truth: now });
  out.single_flight = { requests: 5, computes: k1 - k0, instances: new Set(five.map((r) => r.json.boot)).size };

  // A compute() that fails is not stored.
  const f1 = await call('GET', '/api/flaky?fail=1');
  const f2 = await call('GET', '/api/flaky?v=2');
  const f3 = await call('GET', '/api/flaky?v=3');
  check(f1.status !== 200 && f2.json.ok === '2' && f3.json.ok === '2', 'state: a computation that fails is not kept', { f1: f1.status, f2: f2.json, f3: f3.json });

  // A value too large to keep is still the answer.
  const big = await call('GET', '/api/big');
  check(big.status === 200 && big.json.size === 2 << 20, 'state: a cached value too large to keep is answered, not a failure', { status: big.status, json: typeof big.json === 'object' ? big.json : String(big.json).slice(0, 200) });

  // del removes a cached entry ('keep' ones are dropped by no write).
  const u1 = (await call('GET', '/api/upstream?v=1')).json.v;
  await call('POST', '/api/press');
  const u2 = (await call('GET', '/api/upstream?v=2')).json.v;
  await call('POST', '/api/upstream/refresh');
  const u3 = (await call('GET', '/api/upstream?v=3')).json.v;
  check(u1 === '1' && u2 === '1' && u3 === '3', "state: a 'keep' entry outlasts writes, and del removes it", { u1, u2, u3 });

  // A write outside /api/ clears 'clear' entries too.
  const n1 = (await call('GET', '/api/count')).json.n;
  await call('POST', '/press');
  const n2 = (await call('GET', '/api/count')).json.n;
  check(n2 === n1 + 1, 'state: a write outside /api/ clears cached entries', { n1, n2 });

  // A 'user' entry is each person's own; anyone not signed in is computed, never stored.
  const me = {};
  for (const [who, as] of [['alice', 'alice'], ['bob', 'bob'], ['alice', 'not-alice'], [null, 'guest'], [null, 'guest2']]) {
    me[`${who || 'guest'}:${as}`] = (await call('GET', `/api/me?as=${as}`, { user: who })).json.as;
  }
  check(me['alice:alice'] === 'alice' && me['bob:bob'] === 'bob' && me['alice:not-alice'] === 'alice' && me['guest:guest'] === 'guest' && me['guest:guest2'] === 'guest2',
    "state: a user-scoped entry is each person's own", me);

  // A 'signed-in' entry: one for signed-in people, one for everyone else.
  const si = {};
  for (const [who, as] of [['alice', 'in'], ['bob', 'bob'], [null, 'out'], [null, 'out2']]) {
    si[`${who || 'guest'}:${as}`] = (await call('GET', `/api/signed-in?as=${as}`, { user: who })).json.as;
  }
  check(si['alice:in'] === 'in' && si['bob:bob'] === 'in' && si['guest:out'] === 'out' && si['guest:out2'] === 'out', 'state: a signed-in entry is one for signed-in people and one for the rest', si);

  // Values are copied in and out; locks, lists, deletes, errors in the same words.
  const kv = (await call('GET', '/api/kv')).json;
  const wrongErrors = Object.keys(ERRORS).filter((k) => !kv.errors || kv.errors[k] !== ERRORS[k]);
  check(JSON.stringify(kv.again) === '{"a":[1]}' && kv.lock1 === true && kv.lock2 === false
    && JSON.stringify(kv.online) === '[{"key":"online:a","value":{"name":"a"}},{"key":"online:b","value":{"name":"b"}}]'
    && kv.gone === true && JSON.stringify(kv.incr) === '[2,3]', 'state: get, set, setIfAbsent, list, incr and del as documented', kv);
  check(wrongErrors.length === 0, 'state: every refusal in the same words', wrongErrors.map((k) => ({ k, got: kv.errors && kv.errors[k], want: ERRORS[k] })));

  // A time to live ends.
  await call('POST', '/api/brief');
  const b1 = (await call('GET', '/api/brief')).json.v;
  await sleep(400);
  const b2 = (await call('GET', '/api/brief')).json.v;
  check(b1 === 1 && b2 === null, 'state: an entry is gone after its time to live', { b1, b2 });

  return out;
}

module.exports = { run, ERRORS };
