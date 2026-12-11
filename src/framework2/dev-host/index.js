'use strict';

// The dev host (B13): a project on the new framework, served on one local
// address as the platform serves it, so an agent's loop is edit, reload,
// `app test`, with no server of its own to write or run.
//
//   /                          the frontend, built as the platform builds it
//                              (frontend-build.js: the stylesheet compiled,
//                              hashed names, the API version stamped)
//   /usernode-bridge/ …        the platform's page library, from this checkout
//   /_homeroom/v1/t/…, /me     the production Rust table service
//   /_homeroom/v1/live         the same service’s live stream
//
// The database is made with the platform's schema step (database.js) on a
// local PostgreSQL (postgres.js) and used through the production data service. Who is asking comes from `?as=<name>&role=<role>` or the
// tests' headers (persona.js). Editing a file reloads what it touches:
// additive declaration edits use the release schema step.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const routes = require('../routes');
const { buildFrontend } = require('../frontend-build');
const { readProject } = require('./project');
const { ensurePostgres } = require('./postgres');
const { applyProject, databaseName, emptyTables, dropDatabase } = require('./database');
const { startRuntime } = require('./runtime');
const P = require('./persona');

const PLATFORM_PUBLIC = path.join(__dirname, '..', '..', '..', 'public');
const PLATFORM_ASSETS = Object.freeze(['/usernode-bridge/', '/usernode-native/', '/usernode-tailwind/']);
const ASSET_TYPES = new Map([['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.json', 'application/json; charset=utf-8'], ['.svg', 'image/svg+xml'], ['.woff2', 'font/woff2'], ['.png', 'image/png']]);
const API_VERSION = 1;
const WATCH_DEBOUNCE_MS = 250;
const RESET_PATH = '/__homeroom_dev/reset';
const PLATFORM_JSON = '/usernode-bridge/v1/platform.json';

class ProjectProblems extends Error {
  constructor(problems) {
    super(`The project has problems the platform's build would refuse:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.code = 'project_problems';
    this.problems = problems;
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function sendError(res, status, code, message) {
  send(res, status, JSON.stringify({ error: { code, message } }), status === 503 ? { 'retry-after': '1' } : {});
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function problemPage(problems) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Not served</title></head><body style="font:15px system-ui;margin:2rem;max-width:52rem">
<h1>The dev host cannot serve this project</h1><p>The platform's build would refuse it:</p><ul>${problems.map((p) => `<li><pre style="white-space:pre-wrap">${esc(p)}</pre></li>`).join('')}</ul>
<p>Fix the files; the page reloads what changed when you open it again.</p></body></html>`;
}

/**
 * Starts the dev host. Options: dir (the project), port (0 for any), host,
 * databaseUrl (else Docker), postgresVersion, db (a database name), appName,
 * watch (reload on edits), persona (the default { name, role }), allowReset
 * (POST /__homeroom_dev/reset empties the tables in a temporary preview or test database), log(level,
 * text). Answers { url, db, serverUrl, project, reload(), reset(), close() }.
 * Throws ProjectProblems when the project cannot be served at all and
 * `strict` is set (tests and temporary previews); otherwise serves a page that lists them.
 */
async function startDevHost({
  dir, port = 0, host = '127.0.0.1', databaseUrl = null, postgresVersion = '17', db = null, appName = null,
  watch = false, persona = P.DEFAULT, strict = false, allowReset = false, log = () => {},
} = {}) {
  const root = path.resolve(dir);
  const state = {
    project: null, problems: [], rejected: [], files: new Map(), spa: false,
  };
  let vite = null;
  let checker = null;
  const tooling = require('../react-toolchain');
  const pg = await ensurePostgres({ databaseUrl, version: postgresVersion, log: (t) => log('info', t) });
  const dbName = db || databaseName(root);
  const runtime = await startRuntime({ serverUrl: pg.url, db: dbName, log });

  async function load() {
    const project = readProject(root, { appName });
    const problems = [...project.problems];
    const previous = state.problems.length ? null : state.project;
    state.rejected = [];
    let built = null;
    if (!problems.length && (previous?.appName !== project.appName || !isDeepStrictEqual(previous.frontend, project.frontend) || previous.declHash !== project.declHash)) {
      try {
        if (project.manifest?.frontend?.starter === 'react-vite') {
          if (watch) {
            if (!vite) {
              vite = await tooling.frontend(root, { server, appName: project.appName });
              checker = tooling.checker(root, 'tsc', ['--noEmit', '--watch', '--pretty', 'false'], {
                watch: true, report: line => log('info', line),
              });
            }
            tooling.writeTableTypes(root);
          } else {
            await tooling.frontend(root, { appName: project.appName });
            await tooling.check(root, line => log('info', line));
            const files = await require('../release').readTree(path.join(root, '.homeroom/dist'));
            built = await buildFrontend(files.map(f => ({...f, path: 'public/' + f.path})), {appName: project.appName, apiVersion: API_VERSION});
          }
        } else {
          built = await buildFrontend(project.frontend, { appName: project.appName, apiVersion: API_VERSION });
        }
      } catch (err) {
        problems.push(`frontend: ${err.message}`);
      }
    }
    if (!problems.length && (!previous || previous.declHash !== project.declHash || !isDeepStrictEqual(previous.migrations, project.migrations))) {
      try {
        const applied = await applyProject({ serverUrl: pg.url, db: dbName, project, password: runtime.password });
        for (const m of applied.secondYes) log('info', `On Homeroom this change needs a second person's Yes: ${m}`);
        if (applied.breaking.length) {
          const v = Number.isSafeInteger(project.manifest.apiVersion) ? project.manifest.apiVersion : 1;
          log('warn', `This change breaks what pages already open may still call (${applied.breaking.slice(0, 5).join('; ')}). `
            + `On Homeroom it needs dapp.json's "apiVersion" raised above the serving release's (this project says ${v}), `
            + 'and open pages then reload.');
        }
      } catch (err) {
        problems.push(err.code === 'release_refused' ? err.message : `database: ${err.message}`);
      }
    }
    if (problems.length) {
      if (previous) {
        state.rejected = problems;
        for (const problem of problems) log('error', problem);
        return false;
      }
      state.problems = problems;
      state.project = project;
      if (strict) throw new ProjectProblems(problems);
      log('error', new ProjectProblems(problems).message);
      return;
    }
    runtime.publish(project);
    if (built) state.files = new Map(built.files.map((f) => [f.path, f]));
    state.spa = !!(project.manifest && project.manifest.frontend && project.manifest.frontend.spa === true);
    state.project = project;
    state.problems = [];
    return true;
  }

  async function api(req, res, url, kind) {
    const who = P.fromRequest(req, persona);
    if (kind === 'none' || kind === 'fn') return sendError(res, 404, 'not_found', 'no such path');
    if (kind === 'live' && req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', 'this path does not take that method');
    const limit = routes.BODY_LIMITS[kind] ?? 0;
    const body = await readBody(req, limit);
    if (body === null) {
      return sendError(res, 413, 'too_large', `a table write is at most ${limit >> 10} KiB`);
    }
    const op = routes.isWrite(req.method)
      ? routes.operationId({ app: `dev:${dbName}`, op: req.headers['x-homeroom-op'], method: req.method, path: req.url, body })
      : null;
    const pass = kind === 'live' ? runtime.sign('watch', null, who) : runtime.sign('tables', state.project.declHash, who);
    const origin = runtime.tablesUrl;
    // Only forward the identity and operation issued here. Pipe the Rust
    // response verbatim, including SSE, and cancel it when the browser goes.
    const headers = { 'x-usernode-pass': pass, ...(op && { 'x-usernode-op': op }) };
    const upstream = http.request(origin, { path: req.url, method: req.method, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      res.flushHeaders();
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.once('close', () => upstream.destroy());
    upstream.once('error', () => {
      if (!res.headersSent && !res.destroyed) sendError(res, 503, 'unavailable', 'The table service is unavailable');
    });
    upstream.end(body);
  }

  function platformAsset(res, pathname) {
    // Where the platform is, as the platform answers it on an app's host
    // (services/app-host-config.js): the bridge asks for it on every load.
    // Locally a placeholder that reaches no host, unless USERNODE_DOMAIN says.
    if (pathname === PLATFORM_JSON) {
      const hostConfig = require('../../services/app-host-config');
      const doc = hostConfig.appHostConfigFromEnv() || hostConfig.appHostConfig({ platformDomain: 'homeroom.invalid' });
      res.writeHead(200, hostConfig.CONFIG_HEADERS);
      res.end(JSON.stringify(doc));
      return;
    }
    const file = path.join(PLATFORM_PUBLIC, pathname);
    if (!file.startsWith(PLATFORM_PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': ASSET_TYPES.get(path.extname(file)) || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }

  function frontendFile(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }
    const headers = {};
    const cookie = P.cookieFromQuery(url.searchParams);
    if (cookie) headers['set-cookie'] = cookie;
    let p;
    try { p = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { p = '\0'; }
    if (p === '' || p.endsWith('/')) p += 'index.html';
    let f = state.files.get(p) || state.files.get(`${p}.html`);
    if (!f && state.spa && !path.posix.extname(p)) f = state.files.get('index.html');
    if (!f) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...headers });
      res.end('Not found');
      return;
    }
    headers['content-type'] = f.type;
    headers['cache-control'] = f.immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : f.bytes);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://dev.localhost');
    if (PLATFORM_ASSETS.some((a) => url.pathname.startsWith(a))) return platformAsset(res, url.pathname);
    // Tests and review captures may reset the temporary database they own.
    if (allowReset && url.pathname === RESET_PATH && req.method === 'POST') {
      await emptyTables({ serverUrl: pg.url, db: dbName });
      send(res, 200, '{"ok":true}');
      return;
    }
    const kind = routes.kindOf(req.url);
    if (state.problems.length) {
      if (kind === 'file') {
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(problemPage(state.problems));
      } else {
        send(res, 503, JSON.stringify({ error: { code: 'unavailable', message: `the project is not served: ${state.problems.join('; ')}` } }), { 'retry-after': '1' });
      }
      return;
    }
    if (kind !== 'file') {
      try {
        await api(req, res, url, kind);
      } catch (err) {
        log('error', `${req.method} ${url.pathname} failed: ${err.stack || err}`);
        if (!res.headersSent) sendError(res, 500, 'internal', 'the request failed');
        else res.end();
      }
      return;
    }
    if (vite && state.project?.manifest?.frontend?.starter === 'react-vite') {
      const cookie = P.cookieFromQuery(url.searchParams);
      if (cookie) res.setHeader('set-cookie', cookie);
      vite.middlewares(req, res, () => frontendFile(req, res, url));
      return;
    }
    frontendFile(req, res, url);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('error', String(err && err.stack ? err.stack : err));
      if (!res.headersSent) send(res, 500, JSON.stringify({ error: { code: 'internal', message: 'the request failed' } }));
    });
  });
  try {
    await load();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (err) {
    checker?.kill();
    await vite?.close();
    await runtime.close();
    if (allowReset) await dropDatabase({ serverUrl: pg.url, db: dbName }).catch(() => {});
    throw err;
  }
  const address = server.address();
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`;

  let reloading = Promise.resolve();
  const reload = () => {
    reloading = reloading.then(load).then(applied => { if (applied) log('info', 'Reloaded.'); }, (err) => log('error', String(err && err.stack ? err.stack : err)));
    return reloading;
  };
  let watcher = null;
  let timer = null;
  if (watch) {
    watcher = fs.watch(root, { recursive: true }, (_event, name) => {
      const rel = String(name || '').split(path.sep).join('/');
      if (!rel || /(^|\/)(node_modules|\.git|\.homeroom)(\/|$)/.test(rel) || rel === 'public/tailwind.css') return;
      if (vite && rel !== 'dapp.json') return;
      clearTimeout(timer);
      timer = setTimeout(reload, WATCH_DEBOUNCE_MS);
    });
  }

  return {
    url,
    db: dbName,
    serverUrl: pg.url,
    container: pg.container,
    get project() { return state.project; },
    get problems() { return state.rejected.length ? state.rejected : state.problems; },
    reload,
    reset: () => emptyTables({ serverUrl: pg.url, db: dbName }),
    async close({ drop = false } = {}) {
      if (watcher) watcher.close();
      clearTimeout(timer);
      await reloading;
      checker?.kill();
      await vite?.close();
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
      await runtime.close();
      if (drop) await dropDatabase({ serverUrl: pg.url, db: dbName });
    },
  };
}

module.exports = { startDevHost, ProjectProblems, API_VERSION, RESET_PATH };
