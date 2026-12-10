'use strict';
// A framework-2 project end to end (build contract section 9; B5, B6, B7):
// two hand-made tables (shifts, claims; e2e.sh makes their twin database as
// the schema step would), four functions built through runner A and called
// through runners A and B with `fn` passes:
//   - the build: declarations in the headers, a warning for two writes
//     outside db.tx, the engine without Intl, and the refusals (a server.js,
//     express / pg / http / fs, a function without a declaration and a
//     declaration without a file);
//   - who may call (members, admin; never a guest or a signed-in
//     non-member) and the input (unknown, missing, wrong type, too long,
//     not JSON, over 1 MiB);
//   - 20 people racing for the last place: one wins;
//   - runner A killed right after a call's commit, the call resent to B with
//     the same operation ID: one write, the answer it would have given, kept;
//   - a repeat that takes another path: 409 retry_diverged;
//   - two calls of one operation at once: one runs, both get its answer;
//   - fetch throws; ctx.ai inside db.tx throws; ctx.ai outside answers
//     (the stand-in proxy, with the person's token and the call's own `fn`
//     pass, which the function itself never sees), absent without the env;
//   - a browser's x-homeroom-answer is never read, and none is sent back;
//   - a `homeroom/state` cached read is dropped when another runner writes
//     the database (the data service's watch signal).
// Called from e2e.js (`ONLY=functions` runs this alone).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DB = 'app_shifts_staging_s304_f00d01_w';
const APP = 204;
const SES = 304;

const MANIFEST = {
  name: 'Shifts Test',
  tables: {
    shifts: { read: 'members', write: 'admin', onOwnerDeleted: 'keep', columns: { size: { type: 'int', required: true, min: 1 } } },
    claims: { read: 'members', write: 'members', columns: { shift: { type: 'ref', to: 'shifts', required: true, onDelete: 'cascade' }, note: { type: 'text', maxLength: 20 } } },
  },
  functions: {
    claim: { input: { shift: { type: 'int', required: true }, note: { type: 'text', maxLength: 20 } } },
    places: { input: { shift: 'int' } },
    reset: { call: 'admin', input: { shift: 'int', size: 'int' } },
    probe: { input: { what: { type: 'text', required: true, maxLength: 20 }, shift: { type: 'int', required: false } } },
  },
};

const FILES = {
  // A real project has more than functions/ at its top (a single top
  // directory would be unwrapped, as a GitHub archive's is).
  'dapp.json': JSON.stringify(MANIFEST, null, 2) + '\n',
  // The last place, inside one transaction: the shift's row locked first.
  'functions/claim.js': `export default async ({ shift, note }, ctx) => {
  if (!ctx.user) ctx.fail(401, 'account_required', 'Sign in first');
  return ctx.db.tx(async (tx) => {
    const s = await tx.query('SELECT size FROM shifts WHERE id = $1 FOR UPDATE', [shift]);
    if (!s.rows.length) ctx.fail(404, 'no_shift', 'There is no such shift', 'shift');
    const n = await tx.query('SELECT count(*)::int AS n FROM claims WHERE shift_id = $1', [shift]);
    if (n.rows[0].n >= s.rows[0].size) ctx.fail(409, 'full', 'This shift is full');
    const c = await tx.query('INSERT INTO claims (shift_id, user_id, note) VALUES ($1, $2, $3) RETURNING id', [shift, ctx.user.id, note || null]);
    return { claim: Number(c.rows[0].id), left: s.rows[0].size - n.rows[0].n - 1 };
  });
};
`,
  // A read kept in homeroom/state until the database changes.
  'functions/places.js': `import { cached } from 'homeroom/state';
export default async ({ shift }, ctx) => cached('places:' + shift, { ttlMs: 600000 }, async () => {
  const r = await ctx.db.query('SELECT user_id FROM claims WHERE shift_id = $1 ORDER BY id', [shift]);
  return { taken: r.rows.map((x) => Number(x.user_id)), computed: Math.random() };
});
`,
  // Two writes outside db.tx: the build warns.
  'functions/reset.js': `module.exports = async ({ shift, size }, ctx) => {
  await ctx.db.query('DELETE FROM claims WHERE shift_id = $1', [shift]);
  await ctx.db.query('INSERT INTO shifts (id, size) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET size = EXCLUDED.size', [shift, size]);
  return { shift, size, by: ctx.user && ctx.user.username, role: ctx.role };
};
`,
  'functions/probe.js': `export default async ({ what, shift }, ctx) => {
  if (what === 'who') return { user: ctx.user, role: ctx.role, now: ctx.now.toISOString() };
  if (what === 'fetch') {
    try { await fetch('https://example.com/'); return { threw: false }; } catch (e) { return { threw: true, message: String(e.message) }; }
  }
  if (what === 'has-ai') return { ai: !!ctx.ai };
  // Everything a function can see of where it runs: its pass is not in it.
  if (what === 'see') {
    const env = typeof process !== 'undefined' && process && process.env ? process.env : null;
    return { env, globals: Object.getOwnPropertyNames(globalThis), ctx: Object.keys(ctx), user: ctx.user };
  }
  // A write (so the call's answer would be kept), then a throw (so it is not).
  if (what === 'throw') {
    await ctx.db.query('UPDATE shifts SET size = size WHERE id = -1');
    throw new Error('thrown on purpose ' + Math.random());
  }
  if (what === 'ai') return { answer: await ctx.ai.messages({ model: 'test-model', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) };
  if (what === 'ai-in-tx') {
    try {
      await ctx.db.tx(async (tx) => {
        await tx.query('SELECT 1');
        await ctx.ai.messages({ model: 'test-model', messages: [] });
      });
      return { threw: false };
    } catch (e) { return { threw: true, code: e.code || null, message: String(e.message) }; }
  }
  // Two paths that write differently, for a repeat that takes the other one.
  if (what === 'write-a' || what === 'write-b') {
    return ctx.db.tx(async (tx) => {
      const r = what === 'write-a'
        ? await tx.query('INSERT INTO claims (shift_id, user_id, note) VALUES ($1, $2, $3) RETURNING id', [shift, ctx.user.id, 'path a'])
        : await tx.query('INSERT INTO claims (shift_id, user_id) VALUES ($1, $2) RETURNING id', [shift, ctx.user.id]);
      return { path: what, claim: Number(r.rows[0].id) };
    });
  }
  ctx.fail(400, 'unknown_probe', 'No such probe: ' + what, 'what');
};
`,
};

module.exports = async function functionsE2E(h) {
  const { request, check, sql, smallProject, waitHealthy, mintPass, mintToken, KEYS, MODULES, RUNNER_A, RUNNER_B, runnerToken, ROOT } = h;
  const out = {};
  const decls = require(path.join(ROOT, 'src', 'framework2', 'declarations.js'));
  const normalized = decls.normalizeDeclarations(MANIFEST);
  const json = decls.canonicalJson(normalized);
  const hash = decls.declarationsHash(normalized);
  check(crypto.createHash('sha256').update(json).digest('hex') === hash, 'functions: the declarations hash is the SHA-256 of their canonical JSON');
  fs.mkdirSync(path.join(MODULES, 'declarations'), { recursive: true });
  fs.writeFileSync(path.join(MODULES, 'declarations', hash), json);

  const buildHeaders = (j = json, hsh = hash) => ({
    authorization: `Bearer ${runnerToken}`, 'x-wasm-framework': '2',
    'x-wasm-declarations': Buffer.from(j).toString('base64url'), 'x-wasm-declarations-sha256': hsh,
  });

  // ---------------------------------------------------------------- the build
  const built = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: buildHeaders(), body: smallProject(FILES) });
  if (!check(built.status === 200, 'functions: the project builds', `${built.status} ${built.body.toString().slice(0, 600)}`)) return out;
  const mod = built.headers['x-module-sha256'];
  check(crypto.createHash('sha256').update(built.body).digest('hex') === mod, 'functions: x-module-sha256 names the bytes');
  fs.writeFileSync(path.join(MODULES, mod), built.body);
  const warning = String(built.headers['x-wasm-warning'] || '');
  check(/functions\/reset\.js/.test(warning) && !/claim\.js|probe\.js|places\.js/.test(warning), 'functions: the build warns of two writes outside db.tx, in reset.js only', warning);
  check(built.headers['x-wasm-engine'] === 'base', 'functions: no Intl named, the engine without it', built.headers['x-wasm-engine']);
  check(built.headers['x-wasm-stylesheet'] === undefined, 'functions: no stylesheet is made beside a functions module', built.headers['x-wasm-stylesheet']);
  out.build = { status: built.status, module_bytes: built.body.length, warning, engine: built.headers['x-wasm-engine'], build_ms: Number(built.headers['x-build-ms']) };

  // Intl named: the engine with it.
  const intlDecl = { functions: { price: { input: { n: 'number' } } } };
  const intlN = decls.normalizeDeclarations(intlDecl);
  const intlBuilt = await request(`${RUNNER_A}/_wasm/build`, {
    method: 'POST', headers: buildHeaders(decls.canonicalJson(intlN), decls.declarationsHash(intlN)),
    body: smallProject({ 'dapp.json': JSON.stringify(intlDecl) + '\n', 'functions/price.js': "export default async ({ n }) => new Intl.NumberFormat('de-DE').format(n);\n" }),
  });
  check(intlBuilt.status === 200 && intlBuilt.headers['x-wasm-engine'] === 'intl', 'functions: a function naming Intl gets the engine with it', `${intlBuilt.status} ${intlBuilt.headers['x-wasm-engine']}`);

  // Refusals, each by name.
  const refusals = [
    ['a server.js', Object.assign({ 'server.js': "require('http').createServer(() => {}).listen(3000);\n" }, FILES), /server\.js/],
    ['express', Object.assign({}, FILES, { 'functions/probe.js': "const express = require('express');\nmodule.exports = async () => express;\n" }), /express/],
    ['pg', Object.assign({}, FILES, { 'functions/probe.js': "import { Pool } from 'pg';\nexport default async () => new Pool();\n" }), /\bpg\b/],
    ['http', Object.assign({}, FILES, { 'functions/probe.js': "const http = require('node:http');\nmodule.exports = async () => typeof http;\n" }), /http/],
    ['fs', Object.assign({}, FILES, { 'functions/probe.js': "const fs = require('fs');\nmodule.exports = async () => fs.readFileSync('/etc/passwd', 'utf8');\n" }), /\bfs\b/],
    ['a function without a declaration', Object.assign({ 'functions/extra.js': 'module.exports = async () => 1;\n' }, FILES), /extra/],
    ['a declaration without a file', Object.fromEntries(Object.entries(FILES).filter(([k]) => k !== 'functions/places.js')), /places/],
  ];
  out.refusals = {};
  for (const [what, files, word] of refusals) {
    const r = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: buildHeaders(), body: smallProject(files) });
    // Plain text of 600 characters at most: the platform shows it as the release's failure.
    const reason = r.body.toString();
    check(r.status === 422 && word.test(reason) && /^text\/plain/.test(r.headers['content-type'] || '') && [...reason].length <= 600,
      `functions: the build refuses ${what} by name, in plain text`, `${r.status} ${r.headers['content-type']} ${reason.slice(0, 400)}`);
    out.refusals[what] = { status: r.status, reason: reason.slice(0, 300) };
  }
  const badHash = await request(`${RUNNER_A}/_wasm/build`, { method: 'POST', headers: buildHeaders(json, 'a'.repeat(64)), body: smallProject(FILES) });
  check(badHash.status === 400, 'functions: declarations that do not match their hash are refused', `${badHash.status} ${badHash.body}`);

  // ---------------------------------------------------------------- calls
  const PEOPLE = { alice: 7, bob: 8, carol: 9, dave: 10 };
  const now = () => Math.floor(Date.now() / 1000);
  const passFor = (who, role, extra) => mintPass(KEYS, Object.assign({
    scope: 'fn', app: APP, ses: SES, mod, db: DB, decl: hash, role,
    user: who ? (PEOPLE[who] || who) : null, username: who ? (typeof who === 'string' ? who : `racer${who}`) : null,
    exp: now() + 240, env: { USERNODE_APP_NAME: 'Shifts Test', USERNODE_APP_SLUG: 'shifts-test' },
  }, extra || {}));
  const callFn = async (base, name, input, { who = 'alice', role = 'member', headers = {}, raw, passExtra, token = true } = {}) => {
    const hd = Object.assign({ 'x-usernode-pass': passFor(who, role, passExtra), 'content-type': 'application/json' }, headers);
    if (who && token) hd['x-usernode-token'] = mintToken(KEYS, APP, PEOPLE[who] || who, typeof who === 'string' ? who : `racer${who}`);
    const r = await request(`${base}/_homeroom/v1/f/${name}`, { method: 'POST', headers: hd, body: raw !== undefined ? raw : JSON.stringify(input) });
    const text = r.body.toString();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { body = text; }
    return { status: r.status, body, text, headers: r.headers };
  };
  const count = (q) => Number(sql(DB, q));

  // Who may call.
  const who = await callFn(RUNNER_A, 'probe', { what: 'who' });
  check(who.status === 200 && who.body.user && who.body.user.id === 7 && who.body.user.username === 'alice' && who.body.role === 'member' && !Number.isNaN(Date.parse(who.body.now)),
    'functions: a member calls; ctx.user, ctx.role and ctx.now', who.text);
  const roles = {
    guest: await callFn(RUNNER_A, 'probe', { what: 'who' }, { who: null, role: 'guest' }),
    signedIn: await callFn(RUNNER_A, 'probe', { what: 'who' }, { who: 'dave', role: 'signed_in' }),
    memberToAdmin: await callFn(RUNNER_A, 'reset', { shift: 9, size: 1 }),
    admin: await callFn(RUNNER_A, 'reset', { shift: 9, size: 1 }, { who: 'carol', role: 'admin' }),
  };
  check(roles.guest.status === 401 && roles.guest.body.error.code === 'account_required', 'functions: a guest is refused (401, as by the table service)', roles.guest.text);
  check(roles.signedIn.status === 403 && roles.signedIn.body.error.code === 'join_required', 'functions: a signed-in non-member is refused (403)', roles.signedIn.text);
  check(roles.memberToAdmin.status === 403, 'functions: a member calling an admin function is refused (403)', roles.memberToAdmin.text);
  check(roles.admin.status === 200 && roles.admin.body.role === 'admin' && roles.admin.body.by === 'carol', 'functions: an admin calls an admin function', roles.admin.text);
  const reqPass = await request(`${RUNNER_A}/_homeroom/v1/f/probe`, { method: 'POST', headers: { 'x-usernode-pass': mintPass(KEYS, { app: APP, ses: SES, mod, db: DB, user: 7 }) }, body: '{"what":"who"}' });
  check(reqPass.status !== 200, 'functions: a req pass never reaches a function', `${reqPass.status} ${reqPass.body.toString().slice(0, 200)}`);
  const noDecl = await callFn(RUNNER_A, 'probe', { what: 'who' }, { passExtra: { decl: 'b'.repeat(64) } });
  check(noDecl.status >= 500 && noDecl.status < 600, 'functions: declarations the platform does not have: 5xx', noDecl.text);
  const unknownFn = await callFn(RUNNER_A, 'nothing', {});
  check(unknownFn.status === 404, 'functions: an undeclared function: 404', unknownFn.text);
  const get = await request(`${RUNNER_A}/_homeroom/v1/f/probe`, { headers: { 'x-usernode-pass': passFor('alice', 'member') } });
  check(get.status === 405, 'functions: only POST', get.status);
  out.roles = Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, `${v.status} ${v.body && v.body.error ? v.body.error.code : 'ok'}`]));

  // The input.
  const inputs = {
    missing: await callFn(RUNNER_A, 'claim', {}),
    wrongType: await callFn(RUNNER_A, 'claim', { shift: 'two' }),
    fraction: await callFn(RUNNER_A, 'claim', { shift: 1.5 }),
    unknown: await callFn(RUNNER_A, 'claim', { shift: 1, extra: true }),
    tooLong: await callFn(RUNNER_A, 'claim', { shift: 1, note: 'x'.repeat(21) }),
    notJson: await callFn(RUNNER_A, 'claim', null, { raw: '{shift: 1' }),
    notObject: await callFn(RUNNER_A, 'claim', [1]),
    tooLarge: await callFn(RUNNER_A, 'probe', null, { raw: JSON.stringify({ what: 'who', pad: 'x'.repeat((1 << 20) + 10) }) }),
  };
  const field = (r) => r.body && r.body.error && r.body.error.field;
  check(inputs.missing.status === 400 && field(inputs.missing) === 'shift', 'functions: a missing input: 400 naming it', inputs.missing.text);
  check(inputs.wrongType.status === 400 && field(inputs.wrongType) === 'shift', 'functions: a wrong type: 400 naming it', inputs.wrongType.text);
  check(inputs.fraction.status === 400 && field(inputs.fraction) === 'shift', 'functions: a fraction for an int: 400', inputs.fraction.text);
  check(inputs.unknown.status === 400 && field(inputs.unknown) === 'extra', 'functions: an undeclared input: 400 naming it', inputs.unknown.text);
  check(inputs.tooLong.status === 400 && field(inputs.tooLong) === 'note', 'functions: a text over its maxLength: 400 naming it', inputs.tooLong.text);
  check(inputs.notJson.status === 400 && inputs.notObject.status === 400, 'functions: input that is not a JSON object: 400', `${inputs.notJson.text} ${inputs.notObject.text}`);
  check(inputs.tooLarge.status === 413, 'functions: input over 1 MiB: 413', `${inputs.tooLarge.status} ${inputs.tooLarge.text.slice(0, 200)}`);
  check(count('SELECT count(*) FROM claims') === 0, 'functions: no refused call wrote anything', count('SELECT count(*) FROM claims'));
  out.input = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, `${v.status} ${field(v) || ''}`.trim()]));

  // A claim and a refusal of the function's own (ctx.fail).
  const c1 = await callFn(RUNNER_A, 'claim', { shift: 1, note: 'first' });
  check(c1.status === 200 && c1.body.left === 2 && Number.isInteger(c1.body.claim), 'functions: a claim answers its return value', c1.text);
  const noShift = await callFn(RUNNER_A, 'claim', { shift: 404 });
  check(noShift.status === 404 && noShift.body.error.code === 'no_shift' && noShift.body.error.field === 'shift', 'functions: ctx.fail answers its status, code and field', noShift.text);

  // ---------------------------------------------------------------- the last place
  {
    await callFn(RUNNER_A, 'claim', { shift: 2 }, { who: 'alice' });
    await callFn(RUNNER_A, 'claim', { shift: 2 }, { who: 'bob' });
    const t0 = Date.now();
    const racers = Array.from({ length: 20 }, (_, i) => 1000 + i);
    const results = await Promise.all(racers.map((id, i) => callFn(i % 2 ? RUNNER_B : RUNNER_A, 'claim', { shift: 2 }, { who: id, token: false })));
    const ms = Date.now() - t0;
    const statuses = results.map((r) => r.status);
    const won = results.filter((r) => r.status === 200).length;
    const full = results.filter((r) => r.status === 409 && r.body.error.code === 'full').length;
    const taken = count('SELECT count(*) FROM claims WHERE shift_id = 2');
    check(won === 1 && full === 19 && taken === 3, 'functions: 20 people race for the last place, one wins', { statuses, bodies: results.filter((r) => r.status !== 200 && r.status !== 409).map((r) => r.text).slice(0, 3), taken });
    const open = Number(sql(DB, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"));
    check(open === 0, 'functions: no transaction left open after the race', open);
    out.race = { racers: 20, won, full, other: 20 - won - full, places_taken: taken, ms, idle_in_transaction: open };
  }

  // ---------------------------------------------------------------- kill after commit, resend
  {
    const op = 'fn-kill-' + crypto.randomUUID();
    let first;
    try {
      first = await callFn(RUNNER_A, 'claim', { shift: 3, note: 'kill' }, { who: 'carol', headers: { 'x-usernode-op': op, 'x-usernode-test': 'kill-after-commit' } });
    } catch (e) { first = { error: e.code || e.message }; }
    check(first.error !== undefined, 'functions kill: runner A dies right after the commit', first);
    const committed = count("SELECT count(*) FROM claims WHERE shift_id = 3 AND note = 'kill'");
    const retry = await callFn(RUNNER_B, 'claim', { shift: 3, note: 'kill' }, { who: 'carol', headers: { 'x-usernode-op': op, 'x-usernode-resend': '1', 'x-usernode-test': 'kill-after-commit' } });
    const again = await callFn(RUNNER_B, 'claim', { shift: 3, note: 'kill' }, { who: 'carol', headers: { 'x-usernode-op': op } });
    const rows = count('SELECT count(*) FROM claims WHERE shift_id = 3');
    const records = sql(DB, `SELECT string_agg(seq::text, ',' ORDER BY seq) FROM _ops WHERE seq < 0`);
    check(committed === 1, 'functions kill: the first attempt committed', committed);
    check(retry.status === 200 && retry.body.left === 0 && Number.isInteger(retry.body.claim), 'functions kill: the resend answers as the first attempt would have', retry.text);
    check(rows === 1, 'functions kill: exactly one write', rows);
    check(again.status === 200 && again.text === retry.text, 'functions kill: asking again gives the kept answer', { retry: retry.text, again: again.text });
    // A new operation finds the place taken: the write was not made twice.
    const other = await callFn(RUNNER_B, 'claim', { shift: 3 }, { who: 'dave', headers: { 'x-usernode-op': 'fn-other-' + op } });
    check(other.status === 409 && other.body.error.code === 'full', 'functions kill: a new operation sees the place taken', other.text);
    check(await waitHealthy(RUNNER_A), 'functions kill: runner A is back');
    out.kill = { first: first.error, committed_before_resend: committed, retry: retry.text, rows, replay_identical: again.text === retry.text, records };
  }

  // ---------------------------------------------------------------- a repeat on another path
  {
    const op = 'fn-diverge-' + crypto.randomUUID();
    let first;
    try {
      first = await callFn(RUNNER_A, 'probe', { what: 'write-a', shift: 4 }, { who: 'bob', headers: { 'x-usernode-op': op, 'x-usernode-test': 'kill-after-commit' } });
    } catch (e) { first = { error: e.code || e.message }; }
    check(first.error !== undefined, 'functions diverge: runner A dies right after the commit', first);
    const before = count('SELECT count(*) FROM claims WHERE shift_id = 4');
    const other = await callFn(RUNNER_B, 'probe', { what: 'write-b', shift: 4 }, { who: 'bob', headers: { 'x-usernode-op': op, 'x-usernode-resend': '1' } });
    const after = count('SELECT count(*) FROM claims WHERE shift_id = 4');
    check(other.status === 409 && other.body.error.code === 'retry_diverged', 'functions diverge: a repeat that takes another path: 409 retry_diverged', other.text);
    check(before === 1 && after === 1, 'functions diverge: nothing more was written', { before, after });
    const open = Number(sql(DB, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"));
    check(open === 0, 'functions diverge: no transaction left open', open);
    check(await waitHealthy(RUNNER_A), 'functions diverge: runner A is back');
    // A finished call's repeat, whatever it asks, is answered from its record.
    const op2 = 'fn-done-' + crypto.randomUUID();
    const done1 = await callFn(RUNNER_A, 'probe', { what: 'write-a', shift: 5 }, { who: 'bob', headers: { 'x-usernode-op': op2 } });
    const done2 = await callFn(RUNNER_B, 'probe', { what: 'write-b', shift: 5 }, { who: 'bob', headers: { 'x-usernode-op': op2 } });
    check(done1.status === 200 && done2.text === done1.text && count('SELECT count(*) FROM claims WHERE shift_id = 5') === 1, 'functions: a finished call\'s repeat gets its kept answer, runs nothing', { done1: done1.text, done2: done2.text });
    out.diverge = { first: first.error, repeat: `${other.status} ${other.body.error && other.body.error.code}`, rows: after, finished_repeat_identical: done2.text === done1.text };
  }

  // ---------------------------------------------------------------- one operation twice at once
  {
    const op = 'fn-twice-' + crypto.randomUUID();
    const [a, b] = await Promise.all([0, 1].map(() => callFn(RUNNER_A, 'claim', { shift: 6 }, { who: 'carol', headers: { 'x-usernode-op': op } })));
    const rows = count('SELECT count(*) FROM claims WHERE shift_id = 6');
    check(a.status === 200 && b.status === 200 && a.text === b.text && rows === 1, 'functions: two calls of one operation at once: one runs, both get its answer', { a: a.text, b: b.text, rows });
    out.same_op_at_once = { a: a.status, b: b.status, identical: a.text === b.text, rows };
  }

  // ---------------------------------------------------------------- outside calls
  {
    const fetchProbe = await callFn(RUNNER_A, 'probe', { what: 'fetch' });
    check(fetchProbe.status === 200 && fetchProbe.body.threw === true && /fetch is not available in a function/.test(fetchProbe.body.message), 'functions: fetch throws, saying why', fetchProbe.text);
    const noAi = await callFn(RUNNER_A, 'probe', { what: 'has-ai' });
    check(noAi.status === 200 && noAi.body.ai === false, 'functions: no ctx.ai without the proxy in the env (previews)', noAi.text);
    const aiEnv = { env: { USERNODE_APP_NAME: 'Shifts Test', USERNODE_LLM_PROXY_URL: `${h.SLOW_URL}/llm`, USERNODE_LLM_PROXY_TOKEN: 'app-token-for-tests' } };
    const inTx = await callFn(RUNNER_A, 'probe', { what: 'ai-in-tx' }, { passExtra: aiEnv });
    check(inTx.status === 200 && inTx.body.threw === true && inTx.body.code === 'outside_call_in_tx', 'functions: ctx.ai inside db.tx throws', inTx.text);
    const aiPass = passFor('alice', 'member', aiEnv);
    const ai = await callFn(RUNNER_A, 'probe', { what: 'ai' }, { passExtra: aiEnv, headers: { 'x-usernode-pass': aiPass } });
    const seen = ai.body && ai.body.answer && ai.body.answer.seen;
    check(ai.status === 200 && seen && seen.app === true && seen.user === true && seen.model === 'test-model', 'functions: ctx.ai reaches the proxy with the app\'s and the person\'s tokens', ai.text);
    check(seen && seen.pass === aiPass, 'functions: ctx.ai carries the call\'s own fn pass to the proxy', seen && String(seen.pass).slice(0, 40));
    const noTokPass = passFor('alice', 'member', aiEnv);
    const aiNoTok = await callFn(RUNNER_A, 'probe', { what: 'ai' }, { passExtra: aiEnv, token: false, headers: { 'x-usernode-pass': noTokPass } });
    const seen2 = aiNoTok.body && aiNoTok.body.answer && aiNoTok.body.answer.seen;
    check(aiNoTok.status === 200 && seen2 && seen2.user === false && seen2.pass === noTokPass, 'functions: without the person\'s token, none is sent; the pass is', aiNoTok.text);
    // The function itself never holds its pass: not in its env, its globals or its ctx.
    const seePass = passFor('alice', 'member', aiEnv);
    const see = await callFn(RUNNER_A, 'probe', { what: 'see' }, { passExtra: aiEnv, headers: { 'x-usernode-pass': seePass } });
    const sig = seePass.split('.')[1];
    check(see.status === 200 && !see.text.includes(sig) && !see.text.includes(seePass.split('.')[0]), 'functions: the function cannot read its pass', see.text.slice(0, 300));
    // Somebody else's token is never passed on.
    const aiOther = await callFn(RUNNER_A, 'probe', { what: 'ai' }, { passExtra: aiEnv, token: false, headers: { 'x-usernode-token': mintToken(KEYS, APP, 8, 'bob') } });
    const seen3 = aiOther.body && aiOther.body.answer && aiOther.body.answer.seen;
    check(aiOther.status === 200 && seen3 && seen3.user === false, 'functions: another person\'s token is not passed to the proxy', aiOther.text);
    const short = (x) => x && Object.assign({}, x, { pass: x.pass ? `${String(x.pass).slice(0, 12)}…` : null });
    out.outside = { fetch: fetchProbe.body && fetchProbe.body.message, ai_in_tx: inTx.body && inTx.body.code, ai: short(seen), ai_without_token: short(seen2), ai_other_token: short(seen3) };
  }

  // ---------------------------------------------------------------- x-homeroom-answer
  // The guest's word to the runner: a browser's copy is never read, and none is sent back.
  {
    const op = 'fn-answer-' + crypto.randomUUID();
    const forged = { 'x-usernode-op': op, 'x-homeroom-answer': 'returned' };
    const t1 = await callFn(RUNNER_A, 'probe', { what: 'throw' }, { headers: forged });
    const t2 = await callFn(RUNNER_A, 'probe', { what: 'throw' }, { headers: forged });
    check(t1.status === 500 && t2.status === 500 && t1.text !== t2.text, 'functions: a browser\'s x-homeroom-answer does not make a throw kept (the repeat runs again)', { t1: t1.text, t2: t2.text });
    const ok = await callFn(RUNNER_A, 'probe', { what: 'who' }, { headers: { 'x-homeroom-answer': 'threw' } });
    const sent = [t1, t2, ok].filter((r) => r.headers['x-homeroom-answer'] !== undefined).length;
    check(ok.status === 200 && sent === 0, 'functions: no answer carries x-homeroom-answer back', { sent, ok: ok.status });
    out.answer_header = { throw_repeat_ran_again: t1.text !== t2.text, sent_back: sent };
  }

  // ---------------------------------------------------------------- state, dropped by another runner's write
  {
    const r1 = await callFn(RUNNER_A, 'places', { shift: 7 });
    await new Promise((r) => setTimeout(r, 1500)); // the watch connection is made
    const r2 = await callFn(RUNNER_A, 'places', { shift: 7 });
    const r3 = await callFn(RUNNER_A, 'places', { shift: 7 });
    check(r1.status === 200 && r3.status === 200 && r2.body.computed === r3.body.computed && r3.body.taken.length === 0, 'functions state: a cached read is kept', { r1: r1.text, r2: r2.text, r3: r3.text });
    await callFn(RUNNER_B, 'claim', { shift: 7 }, { who: 'alice' });
    let seenMs = null;
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < 5000) {
      last = await callFn(RUNNER_A, 'places', { shift: 7 });
      if (last.body && last.body.taken && last.body.taken.length === 1) { seenMs = Date.now() - t0; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    check(seenMs !== null, 'functions state: a write through another runner drops the cached read (watch signal)', last && last.text);
    const health = JSON.parse((await request(`${RUNNER_A}/health`)).body.toString());
    check(health.watched >= 1, 'functions state: runner A watches the database', health);
    out.state = { dropped_after_ms: seenMs, watched: health.watched, calls_in_flight: health.calls_in_flight };
  }

  // An old app's own route of that name is still the app's (a req pass): not tested here, as no pilot has one.
  return out;
};
