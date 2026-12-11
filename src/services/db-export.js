// Platform database export — the `pg_dump` an admin can download from the
// admin console (#admin/db-export), as a gzip-compressed plain-SQL file
// (`.sql.gz`). Two things are left out of it. Ephemeral mobile-push
// device/delivery rows: their schemas are retained, but their rows are
// excluded so a restore cannot resurrect destinations or an old outbox in
// another env. And secrets (#6049): the columns listed in
// db-export-redaction.js (testnet private keys, passwords, tokens, API keys,
// app secrets) are blanked in the stream between pg_dump and the compressor,
// so no copy of them ever leaves the platform this way.
//
// WHY PLAIN SQL + GZIP: a custom-format (`-Fc`) dump can only be read by
// `pg_restore` of a compatible version, which makes the one artifact an
// admin is most likely to need in an emergency dependent on having the
// right Postgres toolchain to hand. Plain SQL is readable with `less`,
// greppable, diffable, and restores with nothing but `psql` — and gzip
// gets the size back (SQL text compresses hard; `-Fc`'s own zlib pass is
// what we're replacing, not adding to).
//
// WHY IT SHELLS OUT: pg_dump is the canonical streaming dump client and
// is installed in the platform image. It connects through DATABASE_URL (or
// DB_ADMIN_URL) over the network; it never enters the database container.
//
// TWO RULES THAT ARE NOT OPTIONAL:
//
//   1. ARGV ONLY, NEVER `sh -c`. db-manager's clone path uses a shell
//      string because it needs a pipe (`pg_dump | pg_restore`). We don't,
//      and this path is *user-triggerable*, so nothing here may ever be
//      spliced into a shell. The database name is additionally validated
//      against SAFE_IDENT before it reaches the argv. NOTE: the gzip step
//      is therefore NOT `pg_dump | gzip` in a shell — it is an in-process
//      zlib Gzip transform between the child's stdout and the response.
//      Same bytes, no shell, and no dependency on gzip existing inside
//      the postgres image.
//   2. spawn(), NEVER execFile(). execFile buffers stdout in memory; the
//      platform DB carries bytea payloads (chat_session_attachments.data
//      is up to 20 MB each, plus issue_screenshots / session_visuals), so
//      a buffered dump is an OOM against the container's 3 GB cap. The
//      child's stdout is piped chunk-by-chunk through gzip into the
//      response with backpressure at BOTH joins (compressor and socket).
//
// The HTTP surface (auth, password re-entry, the audit rows) lives in
// src/routes/admin.js. This module owns process management, the
// single-flight guard and the short-lived download tickets, both kept on
// the export's `db_exports` row.

const { spawn } = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');
const log = require('./logger');
const { createRedactor } = require('./db-export-redaction');

const DB_USER = process.env.DB_USER || 'usernode';

// Same guard db-manager.js applies to every database identifier.
const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/i;

// Mirrors DB_CLONE_TIMEOUT_MS in db-manager.js, but longer: a clone writes
// into a local container, an export pushes every byte over the network to
// a browser, so a slow client legitimately takes longer.
const DB_EXPORT_TIMEOUT_MS = Number(process.env.DB_EXPORT_TIMEOUT_MS) || 15 * 60 * 1000;

// Grace between SIGTERM and SIGKILL when we abandon a dump.
const KILL_GRACE_MS = 5000;

// Compression level for the .sql.gz. zlib runs on libuv's threadpool, so
// this does not block the event loop, but it IS platform-container CPU
// spent per exported byte. 6 (zlib's default) is the right trade for SQL
// text; lower it on a CPU-starved fork rather than editing this file.
const GZIP_LEVEL = (() => {
  const n = Number(process.env.DB_EXPORT_GZIP_LEVEL);
  return Number.isInteger(n) && n >= 1 && n <= 9 ? n : 6;
})();

// MIME type for the download. Deliberately NOT paired with
// `Content-Encoding: gzip` — that would tell the browser to transparently
// decompress, and the admin would end up with a `.sql.gz` file holding
// plain SQL. The gzip container IS the payload here.
const EXPORT_CONTENT_TYPE = 'application/gzip';

// Download tickets are single-use and very short-lived; the browser
// navigates to the URL immediately after the POST resolves.
const TICKET_TTL_MS = 60 * 1000;

// Cap on captured stderr so a pathological failure can't balloon an audit
// row (the text is additionally redacted before it is stored).
const STDERR_CAP = 4000;

// How many exports one admin may take per rolling 24h. The enforcement
// lives in the rate limiter (middleware/rate-limits.js dbExportLimiter);
// this constant is only for display in the capability probe. Keep the
// two in sync.
const MAX_PER_DAY = 3;

// Keep table definitions in a backup, but never restore device destinations,
// lifecycle history, or a stale delivery outbox into another deployment.
const EXCLUDED_TABLE_DATA = Object.freeze([
  'mobile_push_deployment_state',
  'mobile_push_installation_mutations',
  'mobile_push_registrations',
  'mobile_push_registration_events',
  'mobile_push_deliveries',
]);

// ── Environment ───────────────────────────────────────────────────────

// Staging previews must never be able to export. The server-side check and
// disabled capability keep the endpoint unavailable even though database
// administration now uses a normal network connection. Kubernetes previews
// additionally receive only their own app database URL, never DB_ADMIN_URL.
// This is a DELIBERATE exception to the "never gate features on
// USERNODE_ENV" convention in src/prompts/app-conventions.md, and it must
// stay: the self-staging auth path (middleware/auth.js) hands out a real
// session for a cloned `users` row that kept is_admin, so an admin
// session is trivially reachable in a preview — and a preview must not be
// able to export any database. Do not "fix" this by deleting the check; the
// client stays env-literal-free instead.
function isStaging() {
  return process.env.USERNODE_ENV === 'staging';
}

function postgresEnv(dbName) {
  const split = require('./database-role-access').enabled();
  const value = split ? process.env.DATABASE_URL : process.env.DB_ADMIN_URL || process.env.DATABASE_URL;
  if (!value) throw new Error('DATABASE_URL is required for database export');
  const url = split ? require('./database-role-access').parseUrl(value, 'DATABASE_URL') : new URL(value);
  return {
    ...(split ? Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key))) : process.env),
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username || DB_USER),
    PGPASSWORD: decodeURIComponent(url.password || ''),
    PGDATABASE: dbName,
    PGAPPNAME: require('../db/connection-options').connectionName('export'),
    ...(url.searchParams.get('sslmode') ? { PGSSLMODE: url.searchParams.get('sslmode') } : {}),
  };
}

// ── Target database ───────────────────────────────────────────────────

// Pull the database name out of a postgres:// URL. Handles passwords
// containing '@' (the last '@' separates credentials from the host) and
// strips any query string.
function parseDbName(databaseUrl) {
  if (!databaseUrl || typeof databaseUrl !== 'string') return null;
  const withoutScheme = databaseUrl.replace(/^[a-z+]+:\/\//i, '');
  const at = withoutScheme.lastIndexOf('@');
  const hostAndPath = at === -1 ? withoutScheme : withoutScheme.slice(at + 1);
  const slash = hostAndPath.indexOf('/');
  if (slash === -1) return null;
  let name = hostAndPath.slice(slash + 1);
  const q = name.search(/[?#]/);
  if (q !== -1) name = name.slice(0, q);
  name = name.trim();
  if (!name) return null;
  try { name = decodeURIComponent(name); } catch { /* keep raw */ }
  return name;
}

// Resolve (and validate) what we would dump. Returns
// { dbName, dbUser, reason } — dbName is null when we can't
// safely export, with `reason` explaining why.
function resolveTargetDb(config) {
  const base = { dbName: null, dbUser: DB_USER, reason: null };
  const parsed = parseDbName(config && config.databaseUrl);
  if (!parsed) return { ...base, reason: 'no_database_url' };
  if (!SAFE_IDENT.test(parsed)) {
    log.warn('db-export', 'Refusing to export: database name failed SAFE_IDENT', { dbName: parsed });
    return { ...base, reason: 'unsafe_db_name' };
  }
  // A fork may legitimately have renamed the platform DB — warn, don't fail.
  if (config && config.selfAppDbName && config.selfAppDbName !== parsed) {
    log.warn('db-export', 'Export target differs from config.selfAppDbName', {
      target: parsed, selfAppDbName: config.selfAppDbName,
    });
  }
  return { ...base, dbName: parsed };
}

// usernode-platform-<db>-20260727T121314Z.sql.gz
function exportFilename(dbName, now) {
  const d = now instanceof Date ? now : new Date();
  const stamp = d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `usernode-platform-${dbName}-${stamp}.sql.gz`;
}

// ── Single-flight guard ───────────────────────────────────────────────
//
// `usernode-db` runs on 4 GB / 4 CPUs and already competes with staging
// `pg_dump | pg_restore` clones. One export at a time, platform-wide: the
// export's own audit row is its claim. A dump marks its row `streaming`,
// and a partial unique index (idx_db_exports_one_streaming) lets one row
// at a time be that, on any process. The process streaming it renews
// `heartbeat_at`; a row whose heartbeat lapsed (its process went away) is
// settled `interrupted` by the next claim, or by a boot. It was a variable
// in each process: two Pods ran two dumps.

const HEARTBEAT_MS = 30 * 1000;
const STREAM_STALE_MS = 2 * 60 * 1000;
// A dump an older release streams keeps no heartbeat: it is taken to run
// until its own timeout could have ended it.
const UNBEATING_STALE_MS = DB_EXPORT_TIMEOUT_MS + 5 * 60 * 1000;
// A streaming row that is a live dump: renewed lately, or (an older
// release's) started within its timeout.
// (Never NULL: `NOT` of it is what settles a row.)
const LIVE_STREAM_SQL = `status = 'streaming' AND (COALESCE(heartbeat_at > NOW() - make_interval(secs => $1), FALSE)
  OR (heartbeat_at IS NULL AND COALESCE(started_at, requested_at) > NOW() - make_interval(secs => $2)))`;

/**
 * Rows nothing will ever finish, settled `interrupted`: a dump whose
 * process stopped renewing it (or that an older release started, which
 * kept no heartbeat), and a request whose ticket expired unused. A live
 * dump on another process, and a ticket still redeemable, are left alone.
 * Resolves how many.
 */
async function settleAbandoned(pool) {
  const { rowCount } = await pool.query(
    `UPDATE db_exports
        SET status = 'interrupted',
            finished_at = COALESCE(finished_at, NOW()),
            error = COALESCE(error, CASE WHEN status = 'streaming'
              THEN 'platform restarted while the export was in flight'
              ELSE 'the download was never started' END),
            ticket_hash = NULL
      WHERE (status = 'streaming' AND NOT (${LIVE_STREAM_SQL}))
         OR (status = 'requested' AND COALESCE(ticket_expires_at, requested_at) < NOW() - make_interval(secs => $3))`,
    [STREAM_STALE_MS / 1000, UNBEATING_STALE_MS / 1000, TICKET_TTL_MS / 1000]
  );
  return rowCount;
}

async function isExportInProgress(pool) {
  const { rows: [r] } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM db_exports WHERE ${LIVE_STREAM_SQL}) AS busy`,
    [STREAM_STALE_MS / 1000, UNBEATING_STALE_MS / 1000]
  );
  return !!(r && r.busy);
}

/**
 * Claim the one dump for the export `auditId` records. Resolves
 * { claimed: true, end } (end() stops renewing it; the row's terminal
 * status releases it), or { claimed: false, reason: 'in_progress' } while
 * another dump runs anywhere, or 'gone' when the row is no longer waiting
 * for its download.
 */
async function beginExport(pool, auditId) {
  await settleAbandoned(pool);
  // The index holds this release's dumps to one; an older release's (during
  // a rollout) is outside it, so it is looked for.
  if (await isExportInProgress(pool)) return { claimed: false, reason: 'in_progress' };
  let claimed;
  try {
    ({ rowCount: claimed } = await pool.query(
      `UPDATE db_exports SET status = 'streaming', heartbeat_at = NOW()
        WHERE id = $1 AND status = 'requested'`, [auditId]));
  } catch (err) {
    if (err && err.code === '23505') return { claimed: false, reason: 'in_progress' };
    throw err;
  }
  if (!claimed) return { claimed: false, reason: 'gone' };
  const beat = setInterval(() => {
    pool.query(`UPDATE db_exports SET heartbeat_at = NOW() WHERE id = $1 AND status = 'streaming'`, [auditId])
      .catch((err) => log.warn('db-export', 'Heartbeat not written', { auditId, err: err.message }));
  }, HEARTBEAT_MS);
  if (beat.unref) beat.unref();
  return { claimed: true, end: () => clearInterval(beat) };
}

// ── Download tickets ──────────────────────────────────────────────────
//
// The confirm step needs a password in a request BODY (a POST), but the
// deliverable is a real browser download (a navigated GET carrying
// Content-Disposition). A single-use, 60-second, user-bound ticket
// bridges the two. Kept on the export's audit row as a hash (never the
// token, never logged in full), so the GET redeems it on whichever process
// answers; it was a Map in the process that issued it.

const ticketHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

async function issueTicket(pool, { auditId }) {
  const token = crypto.randomBytes(32).toString('hex');
  const { rowCount } = await pool.query(
    `UPDATE db_exports SET ticket_hash = $2, ticket_expires_at = NOW() + make_interval(secs => $3)
      WHERE id = $1 AND status = 'requested'`,
    [auditId, ticketHash(token), TICKET_TTL_MS / 1000]
  );
  if (!rowCount) throw new Error('the export request is no longer waiting for its download');
  return { token, expiresInSeconds: Math.round(TICKET_TTL_MS / 1000) };
}

// Single-use: a valid ticket is taken off its row on the first successful
// consume. Resolves { auditId, userId, ip, dbName }, or null when it is
// unknown, expired or belongs to another user (which leaves it in place:
// not that user's to burn).
async function consumeTicket(pool, token, userId) {
  if (!token || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const { rows: [t] } = await pool.query(
    `UPDATE db_exports SET ticket_hash = NULL
      WHERE ticket_hash = $1 AND user_id = $2 AND status = 'requested' AND ticket_expires_at > NOW()
      RETURNING id, user_id, ip, db_name`,
    [ticketHash(token), userId]
  );
  return t ? { auditId: Number(t.id), userId: t.user_id, ip: t.ip || null, dbName: t.db_name || null } : null;
}

// ── The dump itself ───────────────────────────────────────────────────

// Stream
// `pg_dump -Fp --no-owner --no-privileges --no-password`
// through an in-process gzip into `res`. Always resolves (never rejects)
// with { status, bytesSent, rawBytes, error }, where status is one of
// 'completed' | 'failed' | 'cancelled'. `bytesSent` is COMPRESSED bytes
// (what the browser actually downloaded); `rawBytes` is the SQL before
// compression, for the log line.
//
// WHY --no-owner --no-privileges: the documented restore is a plain
// `psql` replay, and unlike pg_restore, psql has no restore-time flag to
// skip `ALTER … OWNER TO` / `GRANT` statements — so they have to be left
// out at dump time or a restore into any database whose roles differ from
// production fails on the first one.
//
// Headers are written lazily, on the FIRST COMPRESSED byte: if the child
// dies immediately (bad container name, missing database) nothing has been
// committed yet and we can still answer with a JSON error. Note that zlib
// emits its 10-byte gzip header as soon as the first chunk is written, so
// that window closes on pg_dump's first byte — exactly as it did for the
// raw `-Fc` stream. A failure after it still destroys the socket rather
// than handing the browser a truncated file that looks complete.
function runExport({ dbName, res, filename, onStart, spawnFn }) {
  return new Promise((resolve) => {
    if (!SAFE_IDENT.test(String(dbName || ''))) {
      resolve({ status: 'failed', bytesSent: 0, rawBytes: 0, error: 'unsafe database name' });
      return;
    }

    // Argv form. No shell, no interpolation, nothing splice-able. `-Fp` is
    // pg_dump's default, but it is spelled out so the file format this
    // route promises is visible at the call site.
    const args = [
      '-Fp', '--no-owner', '--no-privileges', '--no-password',
      ...EXCLUDED_TABLE_DATA.map((table) => `--exclude-table-data=${table}`),
      dbName,
    ];

    let child;
    try {
      child = (spawnFn || spawn)('pg_dump', args, {
        stdio: ['ignore', 'pipe', 'pipe'], env: postgresEnv(dbName),
      });
    } catch (err) {
      resolve({ status: 'failed', bytesSent: 0, rawBytes: 0, error: err.message });
      return;
    }

    // The compressor sits between pg_dump and the socket. Errors from it
    // are handled like any other mid-stream failure.
    const gzip = zlib.createGzip({ level: GZIP_LEVEL });
    // Secret columns are blanked before a byte reaches the compressor.
    const redactor = createRedactor();

    let headersSent = false;
    let bytesSent = 0;     // compressed, on the wire
    let rawBytes = 0;      // plain SQL out of pg_dump
    let stderr = '';
    let clientGone = false;
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    let gzipFlushed = false;
    let paused = false;

    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (!gzipFlushed) { try { gzip.destroy(); } catch { /* already gone */ } }
      resolve({ status, bytesSent, rawBytes, error: error || null, headersSent });
    };

    // TWO independent backpressure sources now sit downstream of pg_dump:
    // the compressor's input buffer and the socket. They are tracked
    // separately and pg_dump only resumes once BOTH have drained — a
    // single shared flag would let the compressor's drain un-pause the
    // child while the browser is still behind, which is how you end up
    // buffering the dump in memory after all.
    let gzipFull = false;
    let resFull = false;

    const applyFlow = () => {
      const shouldPause = gzipFull || resFull;
      if (shouldPause === paused) return;
      paused = shouldPause;
      try { paused ? child.stdout.pause() : child.stdout.resume(); } catch { /* already gone */ }
    };
    const resumeChild = () => { gzipFull = false; resFull = false; applyFlow(); };

    const killChild = () => {
      if (child.exitCode !== null || child.signalCode) return;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      if (killTimer) return;
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, KILL_GRACE_MS);
      if (killTimer.unref) killTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      log.error('db-export', 'Export timed out — killing pg_dump', { dbName, bytesSent });
      killChild();
    }, DB_EXPORT_TIMEOUT_MS);
    if (timeoutTimer.unref) timeoutTimer.unref();

    const sendHeaders = () => {
      headersSent = true;
      // gzip container, NOT Content-Encoding — see EXPORT_CONTENT_TYPE.
      res.setHeader('Content-Type', EXPORT_CONTENT_TYPE);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      // No Content-Length: the compressed size isn't known up front, so
      // this is a chunked response and the browser shows an indeterminate
      // progress.
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (typeof onStart === 'function') {
        try { onStart(); } catch { /* audit bookkeeping must not break the stream */ }
      }
    };

    child.stderr.on('data', (chunk) => {
      if (stderr.length < STDERR_CAP) stderr += chunk.toString('utf8');
    });

    // pg_dump → gzip. Written by hand rather than .pipe() so the child's
    // exit (not its stdout EOF) is what flushes the compressor.
    child.stdout.on('data', (chunk) => {
      if (clientGone || settled) return;
      rawBytes += chunk.length;
      let clean;
      try { clean = redactor.push(chunk); } catch (err) { failRedaction(err); return; }
      if (clean.length && gzip.write(clean) === false) {
        gzipFull = true;
        applyFlow();
        gzip.once('drain', () => { gzipFull = false; applyFlow(); });
      }
    });

    // A secret column could not be blanked (db-export-redaction.js): stop
    // rather than send what was not checked. Same ending as a gzip failure.
    const failRedaction = (err) => {
      log.error('db-export', 'Redaction failed', { dbName, message: err.message });
      killChild();
      if (headersSent) { try { res.destroy(); } catch { /* socket already gone */ } }
      else if (!res.headersSent) {
        try { res.status(500).json({ error: 'Export failed', code: 'export_failed' }); } catch {}
      }
      finish('failed', err.message);
    };

    // gzip → socket. This is where the response is actually committed.
    gzip.on('data', (chunk) => {
      if (clientGone || settled) return;
      if (!headersSent) sendHeaders();
      bytesSent += chunk.length;
      // Backpressure: a slow browser must not make us buffer the dump.
      if (res.write(chunk) === false) {
        resFull = true;
        applyFlow();
        res.once('drain', () => { resFull = false; applyFlow(); });
      }
    });

    gzip.on('error', (err) => {
      log.error('db-export', 'gzip stream failed', { dbName, message: err.message });
      gzipFlushed = true; // nothing left to flush; don't re-destroy in finish()
      killChild();
      if (headersSent) { try { res.destroy(); } catch { /* socket already gone */ } }
      else if (!res.headersSent) {
        try { res.status(500).json({ error: 'Export failed', code: 'export_failed' }); } catch {}
      }
      finish('failed', `gzip failed: ${err.message}`);
    });

    // The compressor has flushed its final block. Only now is the file
    // complete, so this — not the child's exit — is what ends the response
    // on the success path.
    gzip.on('end', () => {
      gzipFlushed = true;
      if (settled || clientGone) return;
      if (!headersSent) sendHeaders(); // an empty database still gets a valid .gz
      try { res.end(); } catch { /* socket already gone */ }
      finish('completed', null);
    });

    child.on('error', (err) => {
      log.error('db-export', 'Failed to spawn pg_dump', { message: err.message });
      if (!headersSent && !res.headersSent) {
        try { res.status(500).json({ error: 'Export failed to start', code: 'export_failed' }); } catch {}
      } else {
        try { res.destroy(); } catch {}
      }
      finish('failed', err.message);
    });

    // The client hung up (cancelled the download, closed the tab, lost the
    // network). Kill the child so pg_dump isn't left holding a snapshot
    // open against the production database.
    res.on('close', () => {
      if (settled) return;
      if (!res.writableEnded) {
        clientGone = true;
        log.warn('db-export', 'Client disconnected mid-export — killing pg_dump', { dbName, bytesSent });
        killChild();
      }
    });

    child.on('close', (code) => {
      if (clientGone) { finish('cancelled', null); return; }
      if (timedOut) {
        if (headersSent) { try { res.destroy(); } catch {} }
        else if (!res.headersSent) {
          try { res.status(504).json({ error: 'Export timed out', code: 'export_timeout' }); } catch {}
        }
        finish('failed', `timed out after ${DB_EXPORT_TIMEOUT_MS}ms`);
        return;
      }
      if (code === 0) {
        // Flush the compressor and let its 'end' finish the response —
        // ending the socket here would truncate the gzip trailer.
        resumeChild();
        if (settled) return; // redaction already failed it
        let tail;
        try { tail = redactor.end(); } catch (err) { failRedaction(err); return; }
        try { if (tail.length) gzip.write(tail); gzip.end(); } catch (err) { finish('failed', `gzip flush failed: ${err.message}`); }
        return;
      }
      // Non-zero exit. If bytes are already on the wire we CANNOT send an
      // error status — destroy the socket so the browser records a failed
      // download instead of silently keeping a truncated file.
      const detail = log.redactString
        ? log.redactString(stderr.slice(0, STDERR_CAP))
        : stderr.slice(0, STDERR_CAP);
      log.error('db-export', 'pg_dump exited non-zero', { dbName, code, stderr: detail });
      if (headersSent) { try { res.destroy(); } catch {} }
      else if (!res.headersSent) {
        try { res.status(500).json({ error: 'Export failed', code: 'export_failed' }); } catch {}
      }
      finish('failed', `pg_dump exited ${code}: ${detail}`.slice(0, STDERR_CAP));
    });
  });
}

module.exports = {
  DB_USER,
  DB_EXPORT_TIMEOUT_MS,
  EXPORT_CONTENT_TYPE,
  GZIP_LEVEL,
  TICKET_TTL_MS,
  MAX_PER_DAY,
  EXCLUDED_TABLE_DATA,
  SAFE_IDENT,
  isStaging,
  parseDbName,
  resolveTargetDb,
  exportFilename,
  HEARTBEAT_MS,
  STREAM_STALE_MS,
  settleAbandoned,
  isExportInProgress,
  beginExport,
  issueTicket,
  consumeTicket,
  runExport,
};
