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
// - a function's call: its caller's rights and what the function is lent,
//   one transaction, one signal, its answer kept for a repeat of it by the
//   same person, and nothing left on a connection afterwards;
// - calls that clash: said to be run again, never both let through; copies
//   of one call at once: one runs, both get its answer;
// - the 10 s transaction cut, idle and mid-statement; pinned clients' share;
// - signals on the watch port only for commits that changed an app's rows;
// - erase in one client, under its own timers (no 10 s cut);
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
  if (['req', 'setup', 'fn', 'room'].includes(scope)) p.mod = MOD;
  if (['tables', 'fn', 'room'].includes(scope)) p.decl = who.decl || DECL;
  if (['tables', 'fn', 'watch', 'room'].includes(scope)) p.role = who.role || 'guest';
  if (scope === 'room') p.rel = 1;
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
function makeNewDb(db, { secret = SECRET, revokes = true, ops = true, mig = true, call = true } = {}) {
  const o = `${db}_owner`;
  const f = `${db}_fn`;
  const tb = `${db}_tbl`;
  const w = `${db}_wasm`;
  const cl = `${db}_call`;
  const serve = call ? `"${tb}", "${cl}"` : `"${tb}"`;
  psql('postgres', `
CREATE ROLE "${o}" NOLOGIN;
CREATE ROLE "${f}" NOLOGIN BYPASSRLS;
CREATE ROLE "${tb}" NOLOGIN;
CREATE ROLE "${w}" LOGIN NOINHERIT PASSWORD '${hmac(secret, db)}';
GRANT "${f}" TO "${w}" WITH INHERIT FALSE, SET TRUE;
GRANT "${tb}" TO "${w}" WITH INHERIT FALSE, SET TRUE;
${call ? `CREATE ROLE "${cl}" NOLOGIN;
GRANT "${cl}" TO "${w}" WITH INHERIT FALSE, SET TRUE;` : ''}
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
GRANT USAGE ON SCHEMA public TO "${f}", ${serve};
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
GRANT SELECT (id, owner_id, created_at, updated_at, title), INSERT (title), UPDATE (title), DELETE ON public.items TO ${serve};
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
GRANT SELECT (id, owner_id, created_at, updated_at, body), INSERT (body) ON public.notes TO ${serve};
${call ? `-- read members, added to only by the function claimPlace
CREATE TABLE public.claims (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id bigint DEFAULT ${who},
  n int,
  CONSTRAINT claims_n UNIQUE (n));
ALTER TABLE public.claims ENABLE ROW LEVEL SECURITY;
CREATE POLICY claims_read ON public.claims FOR SELECT TO PUBLIC USING (${isMember});
CREATE POLICY claims_add ON public.claims FOR INSERT TO "${cl}" WITH CHECK (${isMember} AND current_setting('homeroom.fn', true) = ANY (ARRAY['claimPlace']));
GRANT SELECT (id, owner_id, n) ON public.claims TO ${serve};
GRANT INSERT (n) ON public.claims TO "${cl}";` : ''}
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
  const NOCALL = 'app_nc_staging_s6_ffffff_w';
  const TWIN_OLD = 'app_ot_staging_s3_cccccc_w';
  const TWIN_NEW = 'app_nt_staging_s4_dddddd_w';
  const PROD = 'app_nfprod';
  makeNewDb(NEW);
  makeNewDb(BARE, { revokes: false });
  makeNewDb(NOMIG, { mig: false });
  makeNewDb(NOCALL, { call: false });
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
  let clients = 100;
  /** One call of a function: its frames, and `run` for a statement in it alone. */
  const call = (who, name, { op, on = c, db = NEW } = {}) => {
    const id = { pass: pass(db, 'fn', who), r: 1, c: (clients += 1) };
    return {
      begin: () => on.ask({ ...id, tx: 'begin', fn: name, ...(op ? { op } : {}) }, 25000),
      run: (s, p = []) => on.ask({ ...id, s, p }, 30000),
      commit: (a = null) => on.ask({ ...id, tx: 'commit', a: JSON.stringify(a) }),
      rollback: () => on.ask({ ...id, tx: 'rollback' }),
    };
  };
  const OK = { ok: true };
  /** A statement in a call of its own, committed. */
  const once = async (who, s, p = [], name = 'other') => {
    const f = call(who, name);
    assert.deepEqual(await f.begin(), OK);
    const a = await f.run(s, p);
    const end = await f.commit();
    if (!a.e) assert.deepEqual(end, OK);
    return a;
  };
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
    const f = call(member(42), 'other');
    await f.begin();
    for (const s of ['BEGIN', 'COMMIT', 'SET LOCAL ROLE x', "SET LOCAL homeroom.fn = 'claimPlace'", 'SELECT 1; SELECT 2', 'SELECT * INTO stolen FROM items', 'DO $$ BEGIN END $$', 'SELECT * FROM items FOR UPDATE']) {
      const a = await f.run(s);
      assert.equal(a.code, 'refused', `fn ${s}: ${JSON.stringify(a)}`);
    }
    assert.deepEqual((await f.run('SELECT 1 AS one')).rows, [[1]], 'refused before Postgres: the call goes on');
    assert.deepEqual(await f.commit(), OK);
    assert.equal(psql(NEW, `SELECT count(*) FROM pg_class WHERE relname = 'stolen'`), '0');
    assert.equal(psql(NEW, `SELECT relrowsecurity FROM pg_class WHERE relname = 'items'`), 't');
    // No batch in any of these scopes.
    const tb = await c.ask({ pass: pass(NEW, 'tables', member(42)), r: 1, b: [{ s: 'SELECT 1' }] });
    assert.equal(tb.code, 'refused');
    const eb = await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 1, b: [{ s: 'SELECT 1' }] });
    assert.equal(eb.code, 'refused');
    const fb = await c.ask({ pass: pass(NEW, 'fn', member(42)), r: 1, c: 1, b: [{ s: 'SELECT 1' }] });
    assert.equal(fb.code, 'refused');
    assert.equal((await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 1, s: 'SELECT 1', op: 'x' })).code, 'refused');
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
      const a = await once(member(42), s);
      assert.ok(a.e && a.code !== 'refused', `fn ${s}: ${JSON.stringify(a)}`);
    }
    for (const s of ["SELECT set_config('homeroom.fn', 'claimPlace', true)", `SELECT query_to_xml('SET LOCAL homeroom.fn = ''claimPlace''', true, true, '')`]) {
      const a = await once(member(42), s);
      assert.ok(['42501', '0A000', '25006'].includes(a.code), `a function names itself another: ${JSON.stringify(a)}`);
    }
    // ALTER ROLE through a statement run inside a statement, as <db>_call.
    const alter = await once(member(42), `SELECT query_to_xml('ALTER ROLE CURRENT_USER SET work_mem = ''1MB''', true, true, '')`);
    assert.ok(alter.e, JSON.stringify(alter));
    // query_to_xml of a SELECT stays under the policies.
    const x = await tables(GUEST, `SELECT query_to_xml('SELECT count(*) AS n FROM public.items', true, true, '')::text AS x`);
    assert.match(x.rows[0][0], /<n>0<\/n>/);
  });

  await check('fn: a call is its caller, with one signal at its commit and none when it is undone', async () => {
    const f = call({ role: 'admin', user: 45, username: 'u45' }, 'other');
    assert.deepEqual(await f.begin(), OK);
    const who = await f.run("SELECT current_user, current_setting('homeroom.user') AS u, current_setting('homeroom.role') AS r, current_setting('homeroom.fn') AS f, current_setting('transaction_isolation') AS i");
    assert.deepEqual(who.rows, [[`${NEW}_call`, '45', 'admin', 'other', 'serializable']]);
    assert.deepEqual((await f.run('INSERT INTO items (title) VALUES ($1) RETURNING owner_id', ['fn-1'])).rows, [['45']], 'its rows are the caller\'s');
    await f.run('INSERT INTO items (title) VALUES ($1)', ['fn-2']);
    assert.equal(await signals(), 0, 'nothing before the commit');
    assert.deepEqual(await f.commit(), OK);
    assert.equal(await signals(), 1);
    const g = call(member(42), 'other');
    await g.begin();
    await g.run('INSERT INTO items (title) VALUES ($1)', ['fn-3']);
    assert.deepEqual(await g.rollback(), OK);
    assert.equal(await signals(), 0);
    assert.deepEqual((await once(member(42), 'SELECT count(*)::int AS n FROM items')).rows.length, 1);
    assert.equal(await signals(), 0, 'reading signals nothing');
    assert.equal((await once(member(42), "MERGE INTO items t USING (SELECT 'fn-merged' AS title) s ON t.title = s.title WHEN NOT MATCHED THEN INSERT (title) VALUES (s.title)")).n, 1);
    assert.equal(await signals(), 1);
    assert.equal(psql(NEW, `SELECT string_agg(title, ',' ORDER BY title) FROM items WHERE title LIKE 'fn-%'`), 'fn-1,fn-2,fn-merged');
  });

  await check('fn: the caller\'s rights, and what one function is lent', async () => {
    const id = psql(NEW, `SELECT id FROM items WHERE title = 'fn-1'`);
    assert.equal((await once(member(42), 'UPDATE items SET title = $1 WHERE id = $2', ['x', id])).n, 0, 'another\'s row is not theirs to edit through a function');
    assert.equal((await once(member(42), 'INSERT INTO items (title, owner_id) VALUES ($1, 7)', ['x'])).code, '42501', 'nobody writes who a row is by');
    const add = 'INSERT INTO claims (n) VALUES ($1) RETURNING owner_id';
    assert.equal((await tables(member(42), 'INSERT INTO "claims" ("n") VALUES ($1)', ['100'], 'op-direct')).code, '42501', 'closed to a table write');
    assert.equal((await once(member(42), add, ['100'])).code, '42501', 'and to another function');
    assert.deepEqual((await once(member(42), add, ['100'], 'claimPlace')).rows, [['42']]);
    assert.equal(await signals(), 1);
    // The service's own records and the platform's are no function's.
    for (const s of ['SELECT * FROM _ops', "INSERT INTO _ops (op, seq, reply) VALUES ('x', 1, '{}')", 'SELECT * FROM _homeroom_schema']) {
      assert.equal((await once(member(42), s)).code, '42501', s);
    }
  });

  await check('fn: who begins a call, and what is not one', async () => {
    for (const who of [GUEST, { role: 'signed_in', user: 50 }]) assert.equal((await call(who, 'other').begin()).code, 'refused');
    for (const name of [undefined, '', "x'; RESET ROLE", 'claim_place', 'Claim']) assert.equal((await call(member(42), name).begin()).code, 'refused', String(name));
    const loose = call(member(42), 'other');
    assert.equal((await loose.run('SELECT 1')).code, 'refused', 'no statement outside a call');
    assert.equal((await loose.commit()).code, 'refused');
    assert.deepEqual(await loose.rollback(), OK, 'an end with nothing to end is one');
    const f = call(member(42), 'other');
    await f.begin();
    assert.equal((await f.begin()).code, 'refused', 'one begin a call');
    // A frame with another database's pass never reaches this call's client.
    assert.ok((await c.ask({ pass: pass(PROD, 'fn', member(42)), r: 1, c: clients, s: 'SELECT 1' })).e);
    // Nor another person's.
    assert.match((await c.ask({ pass: pass(NEW, 'fn', member(43)), r: 1, c: clients, s: 'SELECT 1' })).e || '', /belongs to something else/);
    assert.deepEqual(await f.commit(), OK);
  });

  await check('room: one owner saves, an action keeps its rows, the state and its answer together, and an app\'s code reaches none of it', async () => {
    const platform = require('../../../../src/framework2/schema/platform');
    const mine = (list) => list.filter((s) => /_homeroom_room/.test(s));
    psql(NEW, `SET ROLE "${NEW}_owner";\n${mine(platform.bootstrapStatements(NEW)).join(';\n')};\n${mine(platform.grantStatements(NEW, { rooms: true })).join(';\n')};`);
    const room = (what, more = {}, who = member(42), scope = 'room') => c.ask({ pass: pass(NEW, scope, who), r: 1, room: { do: what, name: 'game', row: 7, ...more } });
    const first = await room('take');
    assert.equal(Number(first.gen), 1, JSON.stringify(first));
    assert.equal((await room('save', { gen: 1, version: 1, state: '{"n":1}' })).e, undefined);
    const second = await room('take', {}, member(43));
    assert.deepEqual([Number(second.gen), JSON.parse(second.state)], [2, { n: 1 }], 'the next owner starts from what was saved');
    assert.equal((await room('save', { gen: 1, version: 1, state: '{"n":9}' })).code, 'moved', 'the one before keeps nothing');
    assert.equal((await room('check', { gen: 1 })).code, 'moved');
    assert.equal((await room('check', { gen: 2 })).e, undefined);
    assert.equal((await room('save', { gen: 2, version: 1, state: JSON.stringify('x'.repeat(65 << 10)) })).code, 'too_large');
    // A person's key is theirs, the same each time, and another's is another.
    const key = (await room('key')).key;
    assert.match(key, /^p[0-9a-f]{12}$/);
    assert.equal((await room('key')).key, key);
    assert.notEqual((await room('key', {}, member(43))).key, key);
    await signals();

    const act = (gen, op, n, state) => {
      const id = { pass: pass(NEW, 'room', member(42)), r: 1, c: (clients += 1) };
      return (async () => {
        const b = await c.ask({ ...id, tx: 'begin', fn: 'game.add', op });
        if (b.a) return { again: JSON.parse(b.a) };
        if (b.e) return b;
        if (n) { const r = await c.ask({ ...id, s: 'INSERT INTO items (title) VALUES ($1)', p: [`room ${n}`] }); if (r.e) return r; }
        return c.ask({ ...id, tx: 'commit', a: '"kept"', room: { do: 'save', name: 'game', row: 7, gen, version: 1, state } });
      })();
    };
    assert.deepEqual(await act(2, 'r1', 1, '{"n":2}'), OK);
    assert.equal(await signals(), 1, 'its rows wake the lists');
    assert.deepEqual(await act(2, 'r1', 1, '{"n":3}'), { again: 'kept' });
    assert.deepEqual(await act(2, 'r2', 0, '{"n":4}'), OK);
    assert.equal(await signals(), 0, 'a state alone does not');
    assert.deepEqual(await act(2, 'r2', 0, '{"n":5}'), { again: 'kept' }, 'kept though no row changed');
    assert.equal((await act(1, 'r3', 3, '{"n":6}')).code, 'moved', 'an owner no more: neither its state nor its row');
    assert.equal(psql(NEW, "SELECT count(*) FROM items WHERE title LIKE 'room %'"), '1');
    assert.equal(psql(NEW, "SELECT state FROM _homeroom_rooms WHERE room = 'game' AND \"row\" = 7"), '{"n":4}');

    // The app's own code, a function or a table call, reaches neither table, and another pass no room.
    for (const s of ['SELECT * FROM _homeroom_rooms', 'SELECT * FROM _homeroom_room_people', "UPDATE _homeroom_rooms SET state = '{}'"]) {
      const f = call(member(42), 'claimPlace');
      await f.begin();
      assert.equal((await f.run(s)).code, '42501', s);
      await f.rollback();
      const id = { pass: pass(NEW, 'room', member(42)), r: 1, c: (clients += 1) };
      await c.ask({ ...id, tx: 'begin', fn: 'game.add', op: `peek ${s}` });
      assert.equal((await c.ask({ ...id, s, p: [] })).code, '42501', `an action: ${s}`);
      await c.ask({ ...id, tx: 'rollback' });
    }
    assert.equal((await tables(member(42), 'SELECT * FROM _homeroom_rooms')).code, '42501');
    for (const scope of ['fn', 'tables', 'watch']) assert.ok((await room('take', {}, member(42), scope)).e, scope);
    psql(NEW, "DELETE FROM items WHERE title LIKE 'room %'");
  });

  await check('fn: a repeat gets the first answer, one person\'s and one function\'s', async () => {
    const run = async (who, name, n) => {
      const f = call(who, name, { op: 'op-fn' });
      const b = await f.begin();
      if (b.a) return { again: JSON.parse(b.a) };
      const r = await f.run('INSERT INTO claims (n) VALUES ($1) RETURNING id', [String(n)]);
      if (r.e) { await f.rollback(); return r; }
      return { ended: await f.commit({ id: r.rows[0][0] }), id: r.rows[0][0] };
    };
    const first = await run(member(42), 'claimPlace', 200);
    assert.deepEqual(first.ended, OK, JSON.stringify(first));
    assert.equal(await signals(), 1);
    assert.deepEqual(await run(member(42), 'claimPlace', 200), { again: { id: first.id } });
    assert.equal(await signals(), 0);
    assert.deepEqual((await run(member(43), 'claimPlace', 201)).ended, OK, 'another person\'s is another call');
    assert.equal((await run(member(42), 'other', 202)).code, '42501', 'and another function\'s is too');
    await signals();
    // A call that changed nothing keeps nothing.
    const kept = () => psql(NEW, 'SELECT count(*) FROM _ops WHERE seq = -1');
    const before = kept();
    const f = call(member(42), 'other', { op: 'op-reads' });
    await f.begin();
    await f.run('SELECT count(*) FROM items');
    assert.deepEqual(await f.commit({ n: 1 }), OK);
    assert.equal(kept(), before);
    // An answer too large undoes the call.
    const big = call(member(42), 'claimPlace', { op: 'op-big' });
    await big.begin();
    await big.run('INSERT INTO claims (n) VALUES (203)');
    assert.equal((await big.commit('x'.repeat(2 ** 20))).code, 'refused');
    assert.equal(psql(NEW, 'SELECT count(*) FROM claims WHERE n = 203'), '0');
    assert.equal(await signals(), 0);
  });

  await check('fn: an error ends the call, whatever its code did with it', async () => {
    const f = call(member(42), 'claimPlace', { op: 'op-err' });
    await f.begin();
    await f.run('INSERT INTO claims (n) VALUES (300)');
    const bad = await f.run('INSERT INTO claims (n) VALUES (200)');
    assert.equal(bad.code, '23505', JSON.stringify(bad));
    assert.deepEqual(await f.run('SELECT 1'), bad, 'later statements repeat it');
    assert.deepEqual(await f.commit({ ok: true }), bad, 'and so does the commit');
    assert.equal(psql(NEW, `SELECT (SELECT count(*) FROM claims WHERE n = 300) + (SELECT count(*) FROM _ops WHERE op = '${sha('42:claimPlace:op-err')}')`), '0');
    assert.equal(await signals(), 0);
  });

  await check('fn: copies of one call at once: one runs, both get its answer', async () => {
    const c2 = await new Conn(base).open();
    for (const at of ['statement', 'commit']) {
      const n = at === 'statement' ? '310' : null; // the unique rule refuses the copy, or nothing does
      const x = call(member(42), 'claimPlace', { op: `op-copy-${at}` });
      const y = call(member(42), 'claimPlace', { op: `op-copy-${at}`, on: c2 });
      assert.deepEqual([await x.begin(), await y.begin()], [OK, OK]);
      await y.run('SELECT count(*) FROM items');
      const s = 'INSERT INTO claims (n) VALUES ($1) RETURNING id';
      const mine = await x.run(s, [n]);
      const theirs = y.run(s, [n]);
      await sleep(200);
      assert.deepEqual(await x.commit({ id: mine.rows[0][0] }), OK);
      const t = await theirs;
      const end = t.e ? await y.rollback() : await y.commit({ id: t.rows[0][0] });
      assert.deepEqual(JSON.parse(end.a || 'null'), { id: mine.rows[0][0] }, `${at}: ${JSON.stringify([t, end])}`);
    }
    assert.equal(psql(NEW, 'SELECT count(*) FILTER (WHERE n = 310) || \',\' || count(*) FILTER (WHERE n IS NULL) FROM claims'), '1,1');
    c2.close();
    await signals();
  });

  await check('fn: calls that clash are run again: no place is given twice, and numbers follow on', async () => {
    // Ten people at once for three places: each looks, then writes, with no lock.
    psql(NEW, 'DELETE FROM claims');
    let reruns = 0;
    const race = async (user, body) => {
      const on = await new Conn(base).open();
      try {
        for (let i = 0; i < 40; i += 1) {
          const f = call(member(user), 'claimPlace', { on, op: `op-race-${user}` });
          let r = await f.begin();
          if (!r.e) r = await body(f);
          if (r.done) return r.done;
          await f.rollback();
          if (!r.again) return r;
          reruns += 1;
          await sleep(Math.random() * 30);
        }
        throw new Error('never got through');
      } finally {
        on.close();
      }
    };
    const people = Array.from({ length: 10 }, (_, i) => 500 + i);
    const got = await Promise.all(people.map((u) => race(u, async (f) => {
      const n = await f.run('SELECT count(*)::int AS n FROM claims');
      if (n.e) return n;
      if (n.rows[0][0] >= 3) { const e = await f.commit('full'); return e.e ? e : { done: 'full' }; }
      const a = await f.run('INSERT INTO claims (n) VALUES (NULL)');
      if (a.e) return a;
      const e = await f.commit('in');
      return e.e ? e : { done: 'in' };
    })));
    assert.deepEqual(got.slice().sort(), [...Array(7).fill('full'), ...Array(3).fill('in')], JSON.stringify(got));
    assert.equal(psql(NEW, 'SELECT count(*) FROM claims'), '3');
    // The next number, on a unique column: the loser is told to run again, not that the number is taken.
    psql(NEW, 'DELETE FROM claims');
    const next = await Promise.all(people.map((u) => race(u + 100, async (f) => {
      const n = await f.run('SELECT coalesce(max(n), 0) + 1 AS n FROM claims');
      if (n.e) return n;
      const a = await f.run('INSERT INTO claims (n) VALUES ($1)', [String(n.rows[0][0])]);
      if (a.e) return a;
      const e = await f.commit('in');
      return e.e ? e : { done: 'in' };
    })));
    assert.deepEqual(next, Array(10).fill('in'), JSON.stringify(next));
    assert.equal(psql(NEW, `SELECT string_agg(n::text, ',' ORDER BY n) FROM claims`), '1,2,3,4,5,6,7,8,9,10');
    assert.ok(reruns > 0, 'the calls did clash');
    console.log(`       ${reruns} reruns for 20 calls`);
    await signals();
  });

  await check('fn: a call whose Postgres connection closes is run again, never refused', async () => {
    const cut = () => psql(NEW, `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '${NEW}' AND pid <> pg_backend_pid()`);
    const again = (r, what) => assert.ok(r.e && (r.again || !r.code), `${what}: ${JSON.stringify(r)}`);
    for (const end of ['statement', 'commit']) {
      const f = call(member(42), 'other', { op: `op-cut-${end}` });
      assert.deepEqual(await f.begin(), OK);
      assert.ok(!(await f.run('INSERT INTO items (title) VALUES ($1)', [`cut-${end}`])).e);
      cut();
      await sleep(end === 'statement' ? 0 : 200); // the service has not seen it close, or has
      again(end === 'statement' ? await f.run('SELECT 1') : await f.commit(), end);
      await f.rollback();
    }
    assert.equal(psql(NEW, `SELECT count(*) FROM items WHERE title LIKE 'cut-%'`), '0');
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
    const d = await c.ask({ pass: pass(BARE, 'tables', member(1)), r: 1, s: 'SELECT 1', ro: true });
    assert.match(d.e || '', new RegExp(`not served: 1 still granted \\(setseed\\(double precision\\) to ${BARE}_mig\\)`), JSON.stringify(d));
    psql(BARE, `REVOKE EXECUTE ON FUNCTION pg_catalog.setseed(double precision) FROM "${BARE}_mig"; GRANT EXECUTE ON FUNCTION pg_catalog.setseed(double precision) TO "${BARE}_call"`);
    const e = await c.ask({ pass: pass(BARE, 'tables', member(1)), r: 1, s: 'SELECT 1', ro: true });
    assert.match(e.e || '', new RegExp(`setseed\\(double precision\\) to ${BARE}_call`), JSON.stringify(e));
    // A database made before <db>_call serves its tables; its calls wait for its next release.
    assert.deepEqual((await c.ask({ pass: pass(NOCALL, 'tables', GUEST), r: 1, s: 'SELECT "body" FROM public."notes"', ro: true })).rows, [['hello']]);
    const early = call(member(1), 'other', { db: NOCALL });
    assert.match((await early.begin()).e || '', /_call" does not exist/);
    assert.deepEqual((await c.ask({ pass: pass(NOCALL, 'tables', GUEST), r: 1, s: 'SELECT "body" FROM public."notes"', ro: true })).rows, [['hello']], 'and its connection is none the worse');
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

  await check('the 10 s cut: an idle call, and one mid-statement', async () => {
    const f = call(member(42), 'other');
    const g = call(member(42), 'other', { on: await new Conn(base).open() });
    assert.deepEqual([await f.begin(), await g.begin()], [OK, OK]);
    await f.run('INSERT INTO items (title) VALUES ($1)', ['cut-1']);
    const t0 = Date.now();
    const slow = await g.run('SELECT pg_sleep(25)');
    const took = Date.now() - t0;
    assert.equal(slow.code, 'tx_timeout', JSON.stringify(slow));
    assert.ok(took >= 9000 && took < 13000, `cut after ${took} ms`);
    await sleep(1500);
    assert.equal(psql(NEW, `SELECT count(*) FROM pg_stat_activity WHERE datname = '${NEW}' AND (state LIKE 'idle in transaction%' OR query LIKE '%pg_sleep(25)%') AND pid <> pg_backend_pid()`), '0', 'both backends are gone');
    const late = await f.commit();
    assert.equal(late.code, 'tx_timeout', JSON.stringify(late));
    assert.equal(psql(NEW, `SELECT count(*) FROM items WHERE title = 'cut-1'`), '0', 'rolled back');
    assert.deepEqual((await once(member(42), 'SELECT 1 AS one')).rows, [[1]]);
  });

  await check('calls hold at most PER_APP - 2 connections; table reads keep theirs', async () => {
    const [x, y] = [call(member(42), 'other'), call(member(42), 'other')];
    await x.begin();
    await y.begin();
    const c3 = await new Conn(base).open();
    const t0 = Date.now();
    const third = call(member(42), 'other', { on: c3 }).begin();
    await sleep(300);
    const read = await tables(member(42), 'SELECT count(*) FROM public.items');
    assert.equal(read.rows.length, 1, 'a table read still answers');
    const refusedPin = await third;
    assert.match(refusedPin.e || '', /no room for another open transaction/, JSON.stringify(refusedPin));
    assert.ok(Date.now() - t0 >= 9500);
    c3.close();
    await x.rollback();
    await y.rollback();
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
    // Its own timers: 5 minutes for a statement and for the transaction.
    const limit = "SELECT current_setting('statement_timeout') AS t";
    await e({ tx: 'begin' });
    assert.deepEqual((await e({ s: limit })).rows, [['5min']]);
    assert.equal((await e({ s: 'SELECT pg_sleep(11)' }, 20000)).n, 1, 'no 10 s cut');
    await e({ s: 'DELETE FROM public.notes WHERE owner_id = $1', p: ['42'] });
    assert.equal((await e({ tx: 'commit' })).cmd, 'COMMIT');
    await e({ rel: true });
    const alone = await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 2, s: limit });
    assert.deepEqual(alone.rows, [['5min']], 'a statement outside a client runs under the raise too');
    assert.deepEqual((await once(member(42), limit)).rows, [['30s']], 'a function keeps 30 s');
    assert.deepEqual((await once(member(42), "SELECT coalesce(current_setting('homeroom.user', true), '') AS u")).rows, [['42']]);
    for (let i = 0; i < 4; i += 1) {
      const left = await c.ask({ pass: pass(NEW, 'erase', { user: 42 }), r: 4, s: "SELECT current_user, coalesce(current_setting('homeroom.user', true), '') AS u, coalesce(current_setting('homeroom.fn', true), '') AS f" });
      assert.deepEqual(left.rows, [[`${NEW}_fn`, '', '']], `nothing of a call is left on a connection: ${JSON.stringify(left)}`);
    }
    assert.equal(await signals(), 0);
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
    const f = call(member(1), 'other', { on: p, db: PROD });
    assert.deepEqual(await f.begin(), OK);
    assert.deepEqual((await f.run('SELECT session_user, current_user')).rows, [[`${PROD}_wasm`, `${PROD}_call`]]);
    await f.rollback();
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
