#!/usr/bin/env node
// The data service against a real Postgres (run by pg-check.sh, which
// starts the container and builds the binaries). Checks, on a new-framework
// database made by hand as the platform will make it:
// - the tables sequence as a member, a guest, the row's owner and an admin;
// - the parser's refusals, before Postgres;
// - SET ROLE escapes through set_config, pg_settings and query_to_xml, the
//   session advisory locks, large objects and setseed, all refused;
// - a database whose revokes are missing is refused, then served once fixed;
// - two concurrent repeats of one operation on a unique table: one row, one answer;
// - functions' operations bound to the person, retry_diverged, the records;
// - a function's transactions carry the caller (owner_id by default, a
//   guest's NULL), and nothing is left on a connection afterwards;
// - the 10 s transaction cut, idle and mid-statement; pinned clients' share;
// - signals on the watch port only for commits that changed an app's rows;
// - erase in one client, under migrate's timers (no 10 s cut);
// - migrate as <db>_mig, each statement on its own, resumed; a function can
//   neither read nor forge a migration record;
// - production mode's login, and _ops never made by the service;
// and that an old twin's answers are the base commit's, byte for byte.
'use strict';

const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const assert = require('assert/strict');

const { PG_CONTAINER, PG_PORT, NEW_BIN, OLD_BIN } = process.env;
const SECRET = 's'.repeat(32);
const PROD_SECRET = 'p'.repeat(32);
const MOD = 'a'.repeat(64);
const DECL = 'd'.repeat(64);
let failures = 0;
const results = [];

// ------------------------------------------------------------ helpers

function psql(db, sql) {
  return execFileSync('docker', ['exec', '-i', PG_CONTAINER, 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt'], { input: sql, encoding: 'utf8' }).trim();
}
const hmac = (secret, db) => crypto.createHmac('sha256', secret).update(db).digest('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
function sign(p) {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${body}.${crypto.sign(null, Buffer.from(body), privateKey).toString('base64url')}`;
}
/** A pass as the platform signs one (build contract, section 2). */
function pass(db, scope, who = {}) {
  const p = { v: 1, app: 9, ses: 0, db, scope, exp: nowS() + (who.ttl ?? 300) };
  if (['req', 'setup', 'fn'].includes(scope)) p.mod = MOD;
  if (['tables', 'fn', 'migrate'].includes(scope)) p.decl = who.decl || DECL;
  if (['tables', 'fn', 'watch'].includes(scope)) p.role = who.role || 'guest';
  p.user = who.user ?? null;
  if (who.username) p.username = who.username;
  return sign(p);
}
const member = (user) => ({ role: 'member', user, username: `u${user}` });
const GUEST = { role: 'guest' };

class Conn {
  constructor(port) {
    this.port = port;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.frames = [];
  }
  open() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, '127.0.0.1', () => resolve(this));
      this.sock.on('error', reject);
      this.sock.on('data', (d) => {
        this.buf = Buffer.concat([this.buf, d]);
        while (this.buf.length >= 4) {
          const n = this.buf.readUInt32LE(0);
          if (this.buf.length < 4 + n) break;
          const raw = this.buf.subarray(4, 4 + n).toString();
          this.buf = this.buf.subarray(4 + n);
          const w = this.waiters.shift();
          if (w) w(raw);
          else this.frames.push(raw);
        }
      });
    });
  }
  send(obj) {
    const b = Buffer.from(JSON.stringify(obj));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(b.length);
    this.sock.write(Buffer.concat([h, b]));
  }
  nextRaw(ms = 20000) {
    if (this.frames.length) return Promise.resolve(this.frames.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        reject(new Error('no frame in time'));
      }, ms);
      const done = (raw) => {
        clearTimeout(t);
        resolve(raw);
      };
      this.waiters.push(done);
    });
  }
  async next(ms) {
    return JSON.parse(await this.nextRaw(ms));
  }
  async ask(obj, ms) {
    this.send(obj);
    return this.next(ms);
  }
  async askRaw(obj) {
    this.send(obj);
    return this.nextRaw();
  }
  /** Frames already received, without waiting. */
  take() {
    const f = this.frames.map((r) => JSON.parse(r));
    this.frames = [];
    return f;
  }
  close() {
    this.sock.destroy();
  }
}

const services = [];
async function startService(bin, { port, watchPort, mode = 'preview', secret = SECRET, env = {} }) {
  const p = spawn(bin, [], {
    env: {
      ...process.env,
      PORT: String(port),
      DSVC_WATCH_PORT: String(watchPort || port + 1000),
      WASM_DATA_MODE: mode,
      WASM_PASS_PUBKEY: PUB,
      WASM_DB_SECRET: secret,
      WASM_PG_HOST: '127.0.0.1',
      WASM_PG_PORT: PG_PORT,
      PER_APP: '4',
      IDLE_MS: '1000',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.log = '';
  p.stdout.on('data', (d) => (p.log += d));
  p.stderr.on('data', (d) => (p.log += d));
  services.push(p);
  for (let i = 0; i < 100; i++) {
    try {
      const c = await new Conn(port).open();
      c.close();
      return p;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`service on ${port} did not start:\n${p.log}`);
}

async function check(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures++;
    results.push({ name, ok: false, error: String(e && e.stack ? e.stack : e) });
    console.log(`  FAIL ${name}\n${String(e && e.stack ? e.stack : e).replace(/^/gm, '       ')}`);
  }
}

// ------------------------------------------------------------ databases

/** A new-framework database, as B3 and the build contract's section 4 make it. */
function makeNewDb(db, { secret = SECRET, revokes = true, ops = true, mig = true } = {}) {
  const o = `${db}_owner`;
  const f = `${db}_fn`;
  const tb = `${db}_tbl`;
  const w = `${db}_wasm`;
  psql('postgres', `
CREATE ROLE "${o}" NOLOGIN;
CREATE ROLE "${f}" NOLOGIN BYPASSRLS;
CREATE ROLE "${tb}" NOLOGIN;
CREATE ROLE "${w}" LOGIN NOINHERIT PASSWORD '${hmac(secret, db)}';
GRANT "${f}" TO "${w}" WITH INHERIT FALSE, SET TRUE;
GRANT "${tb}" TO "${w}" WITH INHERIT FALSE, SET TRUE;
${mig ? `-- What <db>_fn holds (inherited; BYPASSRLS is not), and the records below.
CREATE ROLE "${db}_mig" NOLOGIN BYPASSRLS;
GRANT "${f}" TO "${db}_mig" WITH INHERIT TRUE, SET FALSE;
GRANT "${db}_mig" TO "${w}" WITH INHERIT FALSE, SET TRUE;` : ''}
CREATE DATABASE "${db}" OWNER "${o}" TEMPLATE template0 ENCODING 'UTF8';
`);
  const who = `nullif(current_setting('homeroom.user', true), '')::bigint`;
  const isMember = `current_setting('homeroom.role', true) IN ('member', 'admin')`;
  psql(db, `
REVOKE TEMPORARY ON DATABASE "${db}" FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO "${f}", "${tb}";
SET ROLE "${o}";
-- read members, write owner (an admin may delete)
CREATE TABLE public.items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id bigint DEFAULT ${who},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  title text COLLATE "und-x-icu" NOT NULL,
  CONSTRAINT items_title UNIQUE (title));
ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
CREATE POLICY items_read ON public.items FOR SELECT TO PUBLIC USING (${isMember});
CREATE POLICY items_insert ON public.items FOR INSERT TO PUBLIC WITH CHECK (${isMember});
CREATE POLICY items_update ON public.items FOR UPDATE TO PUBLIC USING (owner_id = ${who}) WITH CHECK (owner_id = ${who});
CREATE POLICY items_delete ON public.items FOR DELETE TO PUBLIC USING (owner_id = ${who} OR current_setting('homeroom.role', true) = 'admin');
GRANT SELECT (id, owner_id, created_at, updated_at, title), INSERT (title), UPDATE (title), DELETE ON public.items TO "${tb}";
-- read anyone, write members
CREATE TABLE public.notes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id bigint DEFAULT ${who},
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  body text NOT NULL);
ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY notes_read ON public.notes FOR SELECT TO PUBLIC USING (true);
CREATE POLICY notes_insert ON public.notes FOR INSERT TO PUBLIC WITH CHECK (${isMember});
GRANT SELECT (id, owner_id, created_at, updated_at, body), INSERT (body) ON public.notes TO "${tb}";
INSERT INTO public.notes (body) VALUES ('hello');
${ops ? `CREATE TABLE public._ops (op text, seq int, user_id bigint, stmt text, reply text, at timestamptz DEFAULT now(), PRIMARY KEY (op, seq));
COMMENT ON TABLE public._ops IS 'staging:private';
GRANT SELECT, INSERT, UPDATE, DELETE ON public._ops TO "${f}";` : ''}
CREATE TABLE public._homeroom_schema (kind text NOT NULL, decl text, seq int, stmt text, at timestamptz NOT NULL DEFAULT now());
${mig ? `GRANT SELECT, INSERT ON public._homeroom_schema TO "${db}_mig";` : ''}
GRANT SELECT, INSERT, UPDATE, DELETE ON public.items, public.notes TO "${f}";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${f}";
RESET ROLE;
${revokes ? REVOKES : ''}
`);
}

/** B3's revokes, made by the superuser (an owner's revoke changes nothing). */
const REVOKES = `
REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean), pg_catalog.setseed(double precision) FROM PUBLIC;
REVOKE UPDATE ON pg_catalog.pg_settings FROM PUBLIC;
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT oid::regprocedure AS f FROM pg_catalog.pg_proc
            WHERE pronamespace = 'pg_catalog'::regnamespace
              AND (proname IN ('pg_advisory_lock', 'pg_advisory_lock_shared', 'pg_try_advisory_lock',
                               'pg_try_advisory_lock_shared', 'loread', 'lowrite') OR proname LIKE 'lo\\_%')
  LOOP EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', r.f); END LOOP;
END $$;`;

/** An old app's twin: its owner logs in, as the platform makes it today. */
function makeTwin(db) {
  psql('postgres', `
CREATE ROLE "${db}_owner" LOGIN PASSWORD '${hmac(SECRET, db)}';
CREATE DATABASE "${db}" OWNER "${db}_owner";
`);
}

// ------------------------------------------------------------ the checks

async function main() {
  const NEW = 'app_nf_staging_s1_aaaaaa_w';
  const BARE = 'app_nr_staging_s2_bbbbbb_w';
  const NOMIG = 'app_nm_staging_s5_eeeeee_w';
  const TWIN_OLD = 'app_ot_staging_s3_cccccc_w';
  const TWIN_NEW = 'app_nt_staging_s4_dddddd_w';
  const PROD = 'app_nfprod';
  makeNewDb(NEW);
  makeNewDb(BARE, { revokes: false });
  makeNewDb(NOMIG, { mig: false });
  makeTwin(TWIN_OLD);
  makeTwin(TWIN_NEW);
  makeNewDb(PROD, { secret: PROD_SECRET, ops: false });
  // An old answer, kept more than an hour: pruned at the first write.
  psql(NEW, `INSERT INTO _ops (op, seq, user_id, stmt, reply, at) VALUES ('old', 0, 1, 'x', '{}', now() - interval '2 hours')`);

  const base = 39000 + Math.floor(Math.random() * 500) * 2;
  await startService(NEW_BIN, { port: base, watchPort: base + 1 });
  await startService(OLD_BIN, { port: base + 2, watchPort: base + 3 });
  await startService(NEW_BIN, { port: base + 4, watchPort: base + 5, mode: 'production', secret: PROD_SECRET });
  const c = await new Conn(base).open();
  const tables = (who, s, p = [], op = undefined) => c.ask({ pass: pass(NEW, 'tables', who), r: 1, s, p, ...(op ? { op } : { ro: true }) });
  const fnq = (who, frame) => c.ask({ pass: pass(NEW, 'fn', who), r: 1, ...frame });
  const watch = await new Conn(base + 1).open();
  const sub = await watch.ask({ pass: pass(NEW, 'watch', { ...member(42), ttl: 1800 }), sub: NEW });
  assert.equal(sub.sub, NEW, JSON.stringify(sub));
  /** The signals the watch connection got within `ms`. */
  const signals = async (ms = 400) => {
    await sleep(ms);
    return watch.take().filter((f) => f.db === NEW).length;
  };

  await check('tables: a member writes, the row is theirs; a repeat answers the stored result', async () => {
    const ins = 'INSERT INTO public."items" ("title") VALUES ($1) RETURNING "id", "owner_id", "title"';
    const a = await tables(member(42), ins, ['milk'], 'op-1');
    assert.equal(a.cmd, 'INSERT', JSON.stringify(a));
    assert.deepEqual(a.rows[0].slice(1), ['42', 'milk']);
    assert.equal(await signals(), 1, 'a write that made a row signals');
    const again = await tables(member(42), ins, ['milk'], 'op-1');
    assert.deepEqual(again, a);
    assert.equal(psql(NEW, `SELECT count(*) FROM items WHERE title = 'milk'`), '1');
    assert.equal(await signals(), 0, 'a stored answer signals nothing');
    // The same operation ID from another person is another operation (here: the unique rule).
    const other = await tables(member(43), ins, ['milk'], 'op-1');
    assert.equal(other.code, '23505', JSON.stringify(other));
    const row = psql(NEW, `SELECT user_id, stmt = '${sha(ins)}', op = '${sha('42:op-1')}' FROM _ops WHERE seq = 0 AND user_id = 42`);
    assert.equal(row, '42|t|t');
  });

  await check('tables: reads as a member, a guest, through one cached statement', async () => {
    const sel = 'SELECT "id", "title" FROM public."items" ORDER BY "id"';
    for (let i = 0; i < 3; i++) {
      assert.equal((await tables(member(43), sel)).rows.length, 1);
      assert.equal((await tables(GUEST, sel)).rows.length, 0, 'read members: a guest sees none');
      assert.equal((await tables({ role: 'signed_in', user: 50 }, sel)).rows.length, 0);
    }
    const notes = await tables(GUEST, 'SELECT "body" FROM public."notes"');
    assert.deepEqual(notes.rows, [['hello']], 'read anyone: a guest sees it');
    const g = await tables(GUEST, 'INSERT INTO public."notes" ("body") VALUES ($1) RETURNING "id"', ['spam'], 'op-g');
    assert.equal(g.code, '42501', `a guest never writes: ${JSON.stringify(g)}`);
    assert.equal(await signals(), 0);
  });

  await check('tables: the owner changes their row, another member cannot, an admin deletes', async () => {
    const id = psql(NEW, `SELECT id FROM items WHERE title = 'milk'`);
    const upd = 'UPDATE public."items" SET "title" = $1 WHERE "id" = $2 RETURNING "title"';
    const theirs = await tables(member(43), upd, ['bread', id], 'op-u1');
    assert.equal(theirs.n, 0, JSON.stringify(theirs));
    assert.equal(await signals(), 0, 'an update that changed no row signals nothing');
    const mine = await tables(member(42), upd, ['oat milk', id], 'op-u2');
    assert.deepEqual(mine.rows, [['oat milk']]);
    assert.equal(await signals(), 1);
    const named = await tables(member(42), 'INSERT INTO public."items" ("title", "owner_id") VALUES ($1, $2)', ['x', '43'], 'op-o');
    assert.equal(named.code, '42501', 'owner_id is not the table role\'s to set');
    const del = await tables({ role: 'admin', user: 7 }, 'DELETE FROM public."items" WHERE "id" = $1', [id], 'op-d');
    assert.equal(del.n, 1, JSON.stringify(del));
    assert.equal(await signals(), 1);
  });

  await check('parser: everything but one plain statement is refused before Postgres', async () => {
    for (const [s, op] of [
      ['SET ROLE "app_nf_staging_s1_aaaaaa_w_fn"', 'p1'],
      ['RESET ROLE', 'p2'],
      ['SELECT 1; BEGIN', undefined],
      ['SELECT * INTO stolen FROM public.items', undefined],
      ['SELECT * INTO TEMP stolen FROM public.items', undefined],
      ['/* a /* nested */ comment */ CREATE TABLE stolen (a int)', 'p3'],
      ['ALTER TABLE public.items DISABLE ROW LEVEL SECURITY', 'p4'],
      ['LISTEN x', undefined],
      ['DECLARE c CURSOR WITH HOLD FOR SELECT 1', undefined],
      ['ALTER ROLE CURRENT_USER SET role = \'x\'', 'p5'],
    ]) {
      const a = await tables(member(42), s, [], op);
      assert.equal(a.code, 'refused', `${s}: ${JSON.stringify(a)}`);
    }
    for (const s of ['BEGIN', 'COMMIT', 'SET LOCAL ROLE x', 'SELECT 1; SELECT 2', 'SELECT * INTO stolen FROM items', 'DO $$ BEGIN END $$']) {
      const a = await fnq(member(42), { s });
      assert.equal(a.code, 'refused', `fn ${s}: ${JSON.stringify(a)}`);
    }
    assert.equal(psql(NEW, `SELECT count(*) FROM pg_class WHERE relname = 'stolen'`), '0');
    assert.equal(psql(NEW, `SELECT relrowsecurity FROM pg_class WHERE relname = 'items'`), 't');
    // Batches: refused under tables and erase, item by item under fn.
    const tb = await c.ask({ pass: pass(NEW, 'tables', member(42)), r: 1, b: [{ s: 'SELECT 1' }] });
    assert.equal(tb.code, 'refused');
    const eb = await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 1, b: [{ s: 'SELECT 1' }] });
    assert.equal(eb.code, 'refused');
    const fb = await fnq(member(42), { b: [{ s: 'SELECT 1 AS a' }, { s: 'SET ROLE x' }, { s: 'SELECT 2 AS b' }] });
    assert.equal(fb.rs.length, 3);
    assert.deepEqual([fb.rs[0].rows, fb.rs[1].code, fb.rs[2].rows], [[[1]], 'refused', [[2]]]);
    // A read must be a SELECT, a write must carry its operation.
    assert.equal((await tables(member(42), 'DELETE FROM public.items')).code, 'refused');
    assert.equal((await c.ask({ pass: pass(NEW, 'tables', member(42)), r: 1, s: 'DELETE FROM public.items' })).code, 'refused');
    // A watch pass is for the watch port.
    assert.equal((await c.ask({ pass: pass(NEW, 'watch', member(42)), r: 1, s: 'SELECT 1' })).code, 'pass');
  });

  await check('escapes: set_config, pg_settings, query_to_xml, advisory locks, large objects, setseed', async () => {
    const fnRole = `${NEW}_fn`;
    const escapes = [
      [`SELECT pg_catalog.set_config('role', '${fnRole}', true)`, undefined],
      [`SELECT set_config('homeroom.user', '1', true)`, undefined],
      [`UPDATE pg_catalog.pg_settings SET setting = '${fnRole}' WHERE name = 'role'`, 'e1'],
      [`SELECT query_to_xml('SET ROLE "${fnRole}"', true, true, '')`, undefined],
      [`SELECT query_to_xml('SET LOCAL homeroom.role = ''admin''', true, true, '')`, undefined],
      ['SELECT pg_advisory_lock(1)', undefined],
      ['SELECT pg_advisory_lock(1, 2)', undefined],
      ['SELECT pg_try_advisory_lock_shared(1)', undefined],
      [`SELECT lo_from_bytea(0, 'x')`, undefined],
      ['SELECT lo_creat(-1)', undefined],
      ['SELECT setseed(0.5)', undefined],
    ];
    for (const [s, op] of escapes) {
      const a = await tables(member(42), s, [], op);
      assert.ok(a.e && a.code !== 'refused', `tables ${s} should reach Postgres and fail: ${JSON.stringify(a)}`);
      assert.ok(['42501', '25006', '0A000'].includes(a.code), `tables ${s}: ${JSON.stringify(a)}`);
    }
    for (const [s] of escapes) {
      const a = await fnq(member(42), { s });
      assert.ok(a.e, `fn ${s}: ${JSON.stringify(a)}`);
    }
    // ALTER ROLE through a statement run inside a statement, as <db>_fn.
    const alter = await fnq(member(42), { s: `SELECT query_to_xml('ALTER ROLE CURRENT_USER SET work_mem = ''1MB''', true, true, '')` });
    assert.ok(alter.e, JSON.stringify(alter));
    // query_to_xml of a SELECT stays under the policies.
    const x = await tables(GUEST, `SELECT query_to_xml('SELECT count(*) AS n FROM public.items', true, true, '')::text AS x`);
    assert.match(x.rows[0][0], /<n>0<\/n>/);
    // The transaction-level lock stays, and the session is still <db>_fn afterwards.
    assert.equal((await fnq(member(42), { s: 'SELECT pg_advisory_xact_lock(1)' })).n, 1);
    const who = await fnq(member(42), { s: "SELECT current_user, coalesce(current_setting('homeroom.user', true), '') AS u" });
    assert.deepEqual(who.rows, [[fnRole, '42']], 'a function runs as <db>_fn, with its caller in the settings');
  });

  await check('fn: every transaction a function opens carries the caller; nothing is left on a connection', async () => {
    const settings = "SELECT coalesce(current_setting('homeroom.user', true), '') AS u, coalesce(current_setting('homeroom.role', true), '') AS r";
    const ownerOf = (a) => a.rows && a.rows[0][0];
    // A statement on its own: in a transaction of its own, with the caller.
    const own = await fnq(member(42), { s: 'INSERT INTO items (title) VALUES ($1) RETURNING owner_id', p: ['fn-own'] });
    assert.equal(ownerOf(own), '42', `the column default names the caller: ${JSON.stringify(own)}`);
    const set = await fnq(member(42), { s: 'INSERT INTO items (title, owner_id) VALUES ($1, $2) RETURNING owner_id', p: ['fn-set', '7'] });
    assert.equal(ownerOf(set), '7', `a function may still set owner_id itself: ${JSON.stringify(set)}`);
    const guest = await fnq(GUEST, { s: 'INSERT INTO notes (body) VALUES ($1) RETURNING owner_id', p: ['fn-guest'] });
    assert.ok(!guest.e && ownerOf(guest) === null, `a guest's row has no owner: ${JSON.stringify(guest)}`);
    assert.deepEqual((await fnq(member(43), { s: settings })).rows, [['43', 'member']]);
    assert.deepEqual((await fnq(GUEST, { s: settings })).rows, [['', 'guest']]);
    // With an operation (a transaction of its own with its record).
    const withOp = await fnq(member(44), { s: 'INSERT INTO items (title) VALUES ($1) RETURNING owner_id', p: ['fn-op'], op: 'own-op', seq: 1 });
    assert.equal(ownerOf(withOp), '44', JSON.stringify(withOp));
    // In a client's transaction, from its begin.
    const cl = (frame) => c.ask({ pass: pass(NEW, 'fn', { role: 'admin', user: 45, username: 'u45' }), r: 3, c: 1, ...frame });
    await cl({ tx: 'begin' });
    assert.deepEqual((await cl({ s: settings })).rows, [['45', 'admin']]);
    assert.equal(ownerOf(await cl({ s: 'INSERT INTO items (title) VALUES ($1) RETURNING owner_id', p: ['fn-tx'] })), '45');
    await cl({ tx: 'commit' });
    // A client's statement outside its transaction, and a batch's reads, each in one of their own.
    assert.deepEqual((await cl({ s: settings })).rows, [['45', 'admin']]);
    await cl({ rel: true });
    const batch = await c.ask({ pass: pass(NEW, 'fn', member(46)), r: 1, b: [{ s: settings }, { s: 'SELECT 1/0 AS x' }, { s: settings }] });
    assert.deepEqual([batch.rs[0].rows, batch.rs[1].code, batch.rs[2].rows], [[['46', 'member']], '22012', [['46', 'member']]],
      `a failed read ends only its own: ${JSON.stringify(batch)}`);
    const writes = await c.ask({ pass: pass(NEW, 'fn', member(47)), r: 1, b: [{ s: 'INSERT INTO items (title) VALUES ($1) RETURNING owner_id', p: ['fn-b1'] }, { s: settings }] });
    assert.deepEqual([writes.rs[0].rows, writes.rs[1].rows], [[['47']], [['47', 'member']]], JSON.stringify(writes));
    assert.equal(psql(NEW, `SELECT string_agg(coalesce(owner_id::text, '-'), ',' ORDER BY id) FROM items WHERE title LIKE 'fn-%' AND title IN ('fn-own','fn-set','fn-op','fn-tx','fn-b1')`), '42,7,44,45,47');
    // Nothing on the connections afterwards: an erasure sets no person, and sees none.
    for (let i = 0; i < 4; i += 1) {
      const left = await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 4, s: settings });
      assert.deepEqual(left.rows, [['', '']], `a later request sees nobody: ${JSON.stringify(left)}`);
    }
    await signals();
  });

  await check('revokes: a database with one missing is refused, then served once fixed', async () => {
    const a = await c.ask({ pass: pass(BARE, 'tables', member(1)), r: 1, s: 'SELECT 1', ro: true });
    assert.match(a.e || '', /not served/, JSON.stringify(a));
    psql(BARE, REVOKES);
    const b = await c.ask({ pass: pass(BARE, 'tables', member(1)), r: 1, s: 'SELECT 1 AS one', ro: true });
    assert.deepEqual(b.rows, [[1]], JSON.stringify(b));
    // One grant put back by hand, to <db>_mig alone: the next new connection refuses the database.
    psql(BARE, `GRANT EXECUTE ON FUNCTION pg_catalog.setseed(double precision) TO "${BARE}_mig"`);
    await sleep(2500); // idle connections close after IDLE_MS (1 s)
    const d = await c.ask({ pass: pass(BARE, 'fn', member(1)), r: 1, s: 'SELECT 1' });
    assert.match(d.e || '', new RegExp(`not served: 1 still granted \\(setseed\\(double precision\\) to ${BARE}_mig\\)`), JSON.stringify(d));
    // A database with no <db>_mig is not served either.
    const n = await c.ask({ pass: pass(NOMIG, 'tables', member(1)), r: 1, s: 'SELECT 1', ro: true });
    assert.match(n.e || '', /revokes.*_mig" does not exist/, JSON.stringify(n));
  });

  await check('two repeats of one operation at once, on a unique table: one row, one answer', async () => {
    const c2 = await new Conn(base).open();
    const ins = 'INSERT INTO public."items" ("title") SELECT $1 FROM pg_sleep(0.5) RETURNING "id", "title"';
    const frame = { pass: pass(NEW, 'tables', member(42)), r: 1, s: ins, p: ['race'], op: 'op-race' };
    const [x, y] = await Promise.all([c.ask(frame), c2.ask(frame)]);
    c2.close();
    assert.ok(!x.e && !y.e, `${JSON.stringify(x)} ${JSON.stringify(y)}`);
    assert.deepEqual(x, y);
    assert.equal(psql(NEW, `SELECT count(*) FROM items WHERE title = 'race'`), '1');
    assert.equal(await signals(), 1);
  });

  await check('fn: operations bound to the person, retry_diverged, the records', async () => {
    const ins = { s: 'INSERT INTO items (title) VALUES ($1) RETURNING id', p: ['fn-1'], op: 'call-1', seq: 3 };
    const a = await fnq(member(42), ins);
    assert.equal(a.n, 1, JSON.stringify(a));
    assert.equal(await signals(), 1);
    assert.deepEqual(await fnq(member(42), ins), a, 'a repeat gets the stored answer');
    assert.equal(await signals(), 0);
    const other = await fnq(member(42), { ...ins, s: 'INSERT INTO items (title) VALUES ($1) RETURNING id, title' });
    assert.equal(other.code, 'retry_diverged', JSON.stringify(other));
    // Another person's same operation is theirs, not a repeat.
    const theirs = await fnq(member(44), { ...ins, p: ['fn-2'] });
    assert.equal(theirs.n, 1);
    await signals();
    // The function host's records.
    assert.deepEqual(await fnq(member(42), { op: 'call-2', rec: 'get' }), { start: null, answer: null });
    assert.deepEqual(await fnq(member(42), { op: 'call-2', rec: 'start', v: { now: 1 } }), { v: { now: 1 } });
    assert.deepEqual(await fnq(member(42), { op: 'call-2', rec: 'start', v: { now: 2 } }), { v: { now: 1 } }, 'the first start stands');
    assert.deepEqual(await fnq(member(42), { op: 'call-2', rec: 'answer', v: { ok: true } }), { v: { ok: true } });
    assert.deepEqual(await fnq(member(42), { op: 'call-2', rec: 'get' }), { start: { now: 1 }, answer: { ok: true } });
    assert.deepEqual(await fnq(member(43), { op: 'call-2', rec: 'get' }), { start: null, answer: null }, 'bound to the person');
    // A function that only reads signals nothing; MERGE is a function's.
    await fnq(member(42), { s: 'SELECT count(*) FROM items' });
    assert.equal(await signals(), 0);
    const m = await fnq(member(42), { s: "MERGE INTO items t USING (SELECT 'merged' AS title) s ON t.title = s.title WHEN NOT MATCHED THEN INSERT (title) VALUES (s.title)" });
    assert.equal(m.n, 1, JSON.stringify(m));
    assert.equal(await signals(), 1);
    // Writes to the platform's own tables never signal; a writing WITH always does.
    await fnq(member(42), { s: "INSERT INTO _ops (op, seq, reply) VALUES ('x', 1, '{}')" });
    assert.equal(await signals(), 0);
    await fnq(member(42), { s: 'WITH d AS (DELETE FROM items WHERE false RETURNING id) SELECT count(*) FROM d' });
    assert.equal(await signals(), 1);
    // A pruned answer more than an hour old.
    assert.equal(psql(NEW, `SELECT count(*) FROM _ops WHERE op = 'old'`), '0');
  });

  await check('fn: a client transaction signals once at its commit, never at a rollback', async () => {
    const f = (frame) => fnq(member(42), { c: 5, ...frame });
    assert.equal((await f({ tx: 'begin' })).cmd, 'BEGIN');
    await f({ s: 'INSERT INTO items (title) VALUES ($1)', p: ['tx-1'] });
    await f({ s: 'INSERT INTO items (title) VALUES ($1)', p: ['tx-2'] });
    assert.equal(await signals(), 0, 'nothing before the commit');
    assert.equal((await f({ tx: 'commit' })).cmd, 'COMMIT');
    assert.equal(await signals(), 1);
    await f({ tx: 'begin' });
    await f({ s: 'INSERT INTO items (title) VALUES ($1)', p: ['tx-3'] });
    assert.equal((await f({ tx: 'rollback' })).cmd, 'ROLLBACK');
    assert.equal(await signals(), 0);
    // A failed statement ends the chance to commit: nothing signalled.
    await f({ tx: 'begin' });
    await f({ s: 'INSERT INTO items (title) VALUES ($1)', p: ['tx-4'] });
    assert.equal((await f({ s: 'INSERT INTO items (title) VALUES ($1)', p: ['tx-1'] })).code, '23505');
    await f({ tx: 'commit' });
    assert.equal(await signals(), 0);
    assert.equal(psql(NEW, `SELECT string_agg(title, ',' ORDER BY title) FROM items WHERE title LIKE 'tx-%'`), 'tx-1,tx-2');
    assert.deepEqual(await f({ rel: true }), { ok: true });
  });

  await check('the 10 s cut: an idle transaction, and one mid-statement', async () => {
    const f = (frame) => fnq(member(42), { c: 6, ...frame });
    await f({ tx: 'begin' });
    await f({ s: 'INSERT INTO items (title) VALUES ($1)', p: ['cut-1'] });
    await sleep(11000);
    assert.equal(psql(NEW, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${NEW}' AND state LIKE 'idle in transaction%'`), '0');
    const late = await f({ s: 'SELECT 1' });
    assert.equal(late.code, 'tx_timeout', JSON.stringify(late));
    assert.equal(psql(NEW, `SELECT count(*) FROM items WHERE title = 'cut-1'`), '0', 'rolled back');
    const g = (frame) => fnq(member(42), { c: 7, ...frame });
    await g({ tx: 'begin' });
    const t0 = Date.now();
    const slow = await g({ s: 'SELECT pg_sleep(25)' }, 30000);
    const took = Date.now() - t0;
    assert.equal(slow.code, 'tx_timeout', JSON.stringify(slow));
    assert.ok(took >= 9000 && took < 13000, `cut after ${took} ms`);
    await sleep(1500);
    assert.equal(psql(NEW, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${NEW}' AND query LIKE '%pg_sleep(25)%' AND pid <> pg_backend_pid()`), '0', 'its backend is gone');
    // The client is gone: its next frame opens a new one.
    assert.deepEqual((await g({ s: 'SELECT 1 AS one' })).rows, [[1]]);
    await g({ rel: true });
  });

  await check('pinned clients hold at most PER_APP - 2 connections; table reads keep theirs', async () => {
    const h = (c, frame) => fnq(member(42), { c, ...frame });
    await h(11, { tx: 'begin' });
    await h(12, { tx: 'begin' });
    const c3 = await new Conn(base).open();
    const t0 = Date.now();
    const third = c3.ask({ pass: pass(NEW, 'fn', member(42)), r: 1, c: 13, tx: 'begin' }, 15000);
    await sleep(300);
    const read = await tables(member(42), 'SELECT count(*) FROM public.items');
    assert.equal(read.rows.length, 1, 'a table read still answers');
    const refusedPin = await third;
    assert.match(refusedPin.e || '', /no room for another open transaction/, JSON.stringify(refusedPin));
    assert.ok(Date.now() - t0 >= 9500);
    c3.close();
    await h(11, { rel: true });
    await h(12, { rel: true });
  });

  await check('erase: statements as <db>_fn in one client, one signal, 5-minute limits', async () => {
    const e = (frame) => c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 2, c: 1, ...frame });
    await e({ tx: 'begin' });
    const del = await e({ s: 'DELETE FROM public.items WHERE owner_id = $1', p: ['42'] });
    assert.ok(del.n > 0, JSON.stringify(del));
    await e({ s: 'DELETE FROM public._ops WHERE user_id = $1', p: ['42'] });
    assert.equal((await e({ s: 'MERGE INTO items t USING (SELECT 1 AS id) s ON t.id = s.id WHEN MATCHED THEN DELETE' })).code, 'refused');
    // The MERGE was refused before Postgres, so the transaction stands.
    await e({ tx: 'commit' });
    assert.equal(await signals(), 1);
    assert.equal(psql(NEW, 'SELECT count(*) FROM items WHERE owner_id = 42'), '0');
    assert.equal(psql(NEW, 'SELECT count(*) FROM _ops WHERE user_id = 42'), '0');
    assert.equal((await e({ s: 'SELECT 1', op: 'x' })).code, 'refused', 'erase stores no operations');
    // The migrate scope's timers: 5 minutes for a statement and for the transaction.
    const limit = "SELECT current_setting('statement_timeout') AS t";
    await e({ tx: 'begin' });
    assert.deepEqual((await e({ s: limit })).rows, [['5min']]);
    assert.equal((await e({ s: 'SELECT pg_sleep(11)' }, 20000)).n, 1, 'no 10 s cut');
    await e({ s: 'DELETE FROM public.notes WHERE owner_id = $1', p: ['42'] });
    assert.equal((await e({ tx: 'commit' })).cmd, 'COMMIT');
    await e({ rel: true });
    const alone = await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 2, s: limit });
    assert.deepEqual(alone.rows, [['5min']], 'a statement outside a client runs under the raise too');
    assert.deepEqual((await fnq(member(42), { s: limit })).rows, [['30s']], 'a function keeps 30 s');
    assert.equal(await signals(), 0);
  });

  await check('migrate: as <db>_mig, each statement committed on its own, a run resumed; records not a function\'s', async () => {
    const m = (seq, s) => c.ask({ pass: pass(NEW, 'migrate'), r: 3, s, seq });
    psql(NEW, `INSERT INTO items (title) VALUES ('m-a'), ('m-b')`);
    const one = "UPDATE items SET title = title || '!' WHERE title LIKE 'm-%'";
    assert.equal((await m(0, one)).n, 2);
    assert.equal(await signals(), 1);
    const bad = await m(1, 'INSERT INTO items (title) VALUES (NULL)');
    assert.equal(bad.code, '23502', JSON.stringify(bad));
    // Resumed: the first is answered done and not run again; the fixed second runs.
    const again = await m(0, one);
    assert.equal(again.done, true, JSON.stringify(again));
    assert.equal((await m(1, "INSERT INTO items (title) VALUES ('m-c')")).n, 1);
    assert.equal(psql(NEW, `SELECT string_agg(title, ',' ORDER BY title) FROM items WHERE title LIKE 'm-%'`), 'm-a!,m-b!,m-c');
    assert.equal((await m(0, "UPDATE items SET title = title || '?'")).code, 'retry_diverged');
    assert.equal(psql(NEW, `SELECT count(*) FROM _homeroom_schema WHERE kind = 'migrate' AND decl = '${DECL}'`), '2');
    assert.equal((await m(2, 'SELECT pg_sleep(0.1)')).rows.length, 1, 'a statement may run past the usual limits');
    const who = await m(3, "SELECT current_user, current_setting('statement_timeout') AS t");
    assert.deepEqual(who.rows, [[`${NEW}_mig`, '5min']], JSON.stringify(who));
    // The records are <db>_mig's alone: a function can neither read nor forge one.
    const read = await fnq(member(42), { s: 'SELECT count(*) FROM public._homeroom_schema' });
    assert.equal(read.code, '42501', JSON.stringify(read));
    const forge = await fnq(member(42), { s: "INSERT INTO public._homeroom_schema (kind, decl, seq, stmt) VALUES ('migrate', $1, 9, 'x')", p: [DECL] });
    assert.equal(forge.code, '42501', JSON.stringify(forge));
    assert.equal(psql(NEW, `SELECT count(*) FROM _homeroom_schema WHERE seq = 9`), '0');
    assert.equal((await c.ask({ pass: pass(NEW, 'migrate'), r: 3, s: 'SELECT 1', c: 1 })).code, 'refused');
  });

  await check('scopes fit the database: an old pass never reaches a new database, nor the reverse', async () => {
    const r = await c.ask({ pass: pass(NEW, 'req'), r: 1, s: 'SELECT 1' });
    assert.equal(r.code, 'pass', JSON.stringify(r));
    const fresh = await new Conn(base + 2).open(); // the base commit's service, which never saw NEW
    const o = await fresh.ask({ pass: pass(NEW, 'req'), r: 1, s: 'SELECT 1' });
    assert.match(o.e || '', /not permitted to log in|password authentication failed/, JSON.stringify(o));
    fresh.close();
    await c.ask({ pass: pass(TWIN_NEW, 'req'), r: 1, s: 'SELECT 1' });
    const t = await c.ask({ pass: pass(TWIN_NEW, 'tables', member(1)), r: 1, s: 'SELECT 1', ro: true });
    assert.equal(t.code, 'pass', JSON.stringify(t));
  });

  await check('production mode: <db>_wasm as <db>_fn with its secret; _ops never made by the service', async () => {
    const p = await new Conn(base + 4).open();
    const read = await p.ask({ pass: pass(PROD, 'tables', GUEST), r: 1, s: 'SELECT "body" FROM public."notes"', ro: true });
    assert.deepEqual(read.rows, [['hello']], JSON.stringify(read));
    const who = await p.ask({ pass: pass(PROD, 'fn', member(1)), r: 1, s: 'SELECT session_user, current_user' });
    assert.deepEqual(who.rows, [[`${PROD}_wasm`, `${PROD}_fn`]]);
    const w = await p.ask({ pass: pass(PROD, 'tables', member(1)), r: 1, s: 'INSERT INTO public."notes" ("body") VALUES ($1)', p: ['x'], op: 'op-p' });
    assert.equal(w.code, '42P01', JSON.stringify(w));
    assert.equal(psql(PROD, `SELECT count(*) FROM pg_class WHERE relname = '_ops'`), '0');
    // A preview database's name is refused in production mode.
    assert.equal((await p.ask({ pass: pass(NEW, 'tables', GUEST), r: 1, s: 'SELECT 1', ro: true })).code, 'pass');
    p.close();
  });

  await check('an old twin: every answer is the base commit\'s, byte for byte', async () => {
    const oldC = await new Conn(base + 2).open();
    const newC = await new Conn(base).open();
    const frames = [
      { s: 'CREATE TABLE t (id serial PRIMARY KEY, name text UNIQUE, n int8, j jsonb)' },
      { s: "CREATE INDEX t_n ON t (n); INSERT INTO t (name, n) VALUES ('a', 1)" },
      { s: 'INSERT INTO t (name, n, j) VALUES ($1, $2, $3) RETURNING id, name, n, j', p: ['b', '2', '{"x":1}'], op: 'op-1', seq: 1 },
      { s: 'INSERT INTO t (name, n, j) VALUES ($1, $2, $3) RETURNING id, name, n, j', p: ['b', '2', '{"x":1}'], op: 'op-1', seq: 1 },
      { s: 'SELECT 1 AS other', op: 'op-1', seq: 1 },
      { s: 'INSERT INTO t (name) VALUES ($1)', p: ['a'] },
      { c: 1, s: 'BEGIN' },
      { c: 1, s: 'INSERT INTO t (name) VALUES ($1) RETURNING id', p: ['c'], op: 'op-2', seq: 1 },
      { c: 1, s: 'UPDATE t SET n = n + 1 WHERE name = $1', p: ['a'] },
      { c: 1, s: 'COMMIT' },
      { c: 1, rel: true },
      { b: [{ s: 'SELECT name FROM t ORDER BY id' }, { s: 'SELECT count(*) FROM t' }] },
      { b: [{ s: 'SELECT name FROM t ORDER BY id' }, { s: 'DELETE FROM t WHERE name = $1', p: ['c'], op: 'op-3', seq: 1 }] },
      { s: 'SELECT 1 AS a; SELECT 2 AS b' },
      { s: 'SET statement_timeout = 5000' },
      { s: 'SELECT * INTO t2 FROM t' },
      { s: 'SELECT name, n, j FROM t ORDER BY id' },
      { s: 'SELECT op, seq, reply FROM _ops ORDER BY op, seq' },
      { s: 'SELECT nope FROM t' },
    ];
    for (const f of frames) {
      const [a, b] = await Promise.all([
        oldC.askRaw({ pass: pass(TWIN_OLD, 'req'), r: 1, ...f }),
        newC.askRaw({ pass: pass(TWIN_NEW, 'req'), r: 1, ...f }),
      ]);
      assert.equal(b, a, `${JSON.stringify(f)}\n  base: ${a}\n  now:  ${b}`);
    }
    oldC.close();
    newC.close();
  });

  watch.close();
  c.close();
}

main()
  .catch((e) => {
    failures++;
    console.log(`  FAIL ${e.stack || e}`);
  })
  .finally(() => {
    for (const s of services) {
      if (failures) console.log(`--- service log (${s.spawnargs[0]}):\n${s.log.split('\n').slice(-30).join('\n')}`);
      s.kill();
    }
    console.log(JSON.stringify({ passed: results.filter((r) => r.ok).length, failed: failures }));
    process.exit(failures ? 1 : 0);
  });
