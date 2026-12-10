'use strict';

// The dev host (B13): a project on the new framework, served on one local
// address as the platform serves it, so an agent's loop is edit, reload,
// `app test`, with no server of its own to write or run.
//
//   /                          the frontend, built as the platform builds it
//                              (frontend-build.js: the stylesheet compiled,
//                              hashed names, the API version stamped)
//   /usernode-bridge/ …        the platform's page library, from this checkout
//   /_homeroom/v1/t/…, /me     the table API (tables.js, a copy of the table service)
//   /_homeroom/v1/live         live updates (live.js)
//   /_homeroom/v1/f/<name>     the functions (functions.js, function-worker.js)
//
// The database is made with the platform's schema step (database.js) on a
// local PostgreSQL (postgres.js) and used as the data service uses it
// (data.js). Who is asking comes from `?as=<name>&role=<role>` or the
// tests' headers (persona.js). Editing a file reloads what it touches:
// dapp.json and migrations/ are applied as a new release, refused as the
// build would refuse them.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const routes = require('../routes');
const { buildFrontend } = require('../frontend-build');
const { readProject } = require('./project');
const { ensurePostgres } = require('./postgres');
const { applyProject, databaseName, emptyTables, dropDatabase } = require('./database');
const { DataService, serviceConfig } = require('./data');
const { readTables, handleTable, ApiError, notFound, methodNotAllowed } = require('./tables');
const { FunctionHost } = require('./functions');
const { Live } = require('./live');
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

function sendError(res, err) {
  const headers = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
  send(res, err.status, err.body(), headers);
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
 * (POST /__homeroom_dev/reset empties the tables: `app test` only), log(level,
 * text). Answers { url, db, serverUrl, project, reload(), reset(), close() }.
 * Throws ProjectProblems when the project cannot be served at all and
 * `strict` is set (app test); otherwise serves a page that lists them.
 */
async function startDevHost({
  dir, port = 0, host = '127.0.0.1', databaseUrl = null, postgresVersion = '17', db = null, appName = null,
  watch = false, persona = P.DEFAULT, strict = false, allowReset = false, log = () => {},
} = {}) {
  const root = path.resolve(dir);
  const live = new Live();
  const state = {
    project: null, problems: [], tables: new Map(), data: null, functions: null, files: new Map(), spa: false, password: null,
  };
  const pg = await ensurePostgres({ databaseUrl, version: postgresVersion, log: (t) => log('info', t) });
  const dbName = db || databaseName(root);

  async function load() {
    const project = readProject(root, { appName });
    const problems = [...project.problems];
    for (const w of project.warnings) log('warn', `The build would warn: ${w}`);
    let built = null;
    if (!problems.length) {
      try {
        built = await buildFrontend(project.frontend, { appName: project.appName, apiVersion: API_VERSION });
      } catch (err) {
        problems.push(`frontend: ${err.message}`);
      }
    }
    if (!problems.length) {
      try {
        const applied = await applyProject({ serverUrl: pg.url, db: dbName, project });
        state.password = applied.password;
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
      state.problems = problems;
      state.project = project;
      if (strict) throw new ProjectProblems(problems);
      log('error', new ProjectProblems(problems).message);
      return;
    }
    if (state.functions) await state.functions.stop();
    if (state.data) await state.data.close();
    const connection = serviceConfig({ url: pg.url, db: dbName, password: state.password });
    state.data = new DataService({ url: pg.url, db: dbName, password: state.password, onChange: () => live.signal() });
    state.functions = new FunctionHost({ project, connection, onChange: () => live.signal(), log });
    const loadErrors = await state.functions.start();
    for (const e of loadErrors) log('error', `functions/${e.name}.js did not load: ${e.message}`);
    if (strict && loadErrors.length) throw new ProjectProblems(loadErrors.map((e) => `functions/${e.name}.js did not load: ${e.message}`));
    state.tables = readTables(project.declarations);
    state.files = new Map(built.files.map((f) => [f.path, f]));
    state.spa = !!(project.manifest && project.manifest.frontend && project.manifest.frontend.spa === true);
    state.project = project;
    state.problems = [];
  }

  async function api(req, res, url, kind) {
    const who = P.fromRequest(req, persona);
    if (kind === 'none') throw notFound('no such path');
    if (kind === 'live') {
      if (req.method !== 'GET') throw methodNotAllowed();
      live.open(req, res);
      return;
    }
    const limit = routes.BODY_LIMITS[kind] ?? 0;
    const body = await readBody(req, limit);
    if (body === null) {
      throw new ApiError(413, 'too_large', kind === 'fn' ? 'a function\'s input is at most 1 MiB' : `a table write is at most ${limit >> 10} KiB`);
    }
    const op = routes.isWrite(req.method)
      ? routes.operationId({ app: `dev:${dbName}`, op: req.headers['x-homeroom-op'], method: req.method, path: req.url, body })
      : null;
    if (kind === 'fn') {
      if (req.method !== 'POST') throw methodNotAllowed();
      const name = url.pathname.slice(routes.FUNCTIONS_PREFIX.length);
      const r = await state.functions.call({ name, body, person: who, op });
      send(res, r.status, r.body);
      return;
    }
    if (url.pathname === routes.ME_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw methodNotAllowed();
      send(res, 200, who.role === 'guest' ? 'null' : JSON.stringify({ id: who.id, username: who.username, role: who.role }));
      return;
    }
    const r = await handleTable({
      tables: state.tables, data: state.data, person: who, method: req.method,
      rest: url.pathname.slice(routes.TABLES_PREFIX.length), query: url.search.slice(1), body, op,
    });
    send(res, r.status, req.method === 'HEAD' ? '' : r.body);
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
    // The tests' reset(): only under `app test`, never a path an app has.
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
        if (err instanceof ApiError) sendError(res, err);
        else {
          log('error', `${req.method} ${url.pathname} failed: ${err && err.stack ? err.stack : err}`);
          if (!res.headersSent) send(res, 500, JSON.stringify({ error: { code: 'internal', message: 'the request failed' } }));
          else res.end();
        }
      }
      return;
    }
    frontendFile(req, res, url);
  }

  await load();
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('error', String(err && err.stack ? err.stack : err));
      if (!res.headersSent) send(res, 500, JSON.stringify({ error: { code: 'internal', message: 'the request failed' } }));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`;

  let reloading = Promise.resolve();
  const reload = () => {
    reloading = reloading.then(load).then(() => { if (!state.problems.length) log('info', 'Reloaded.'); }, (err) => log('error', String(err && err.stack ? err.stack : err)));
    return reloading;
  };
  let watcher = null;
  if (watch) {
    let timer = null;
    watcher = fs.watch(root, { recursive: true }, (_event, name) => {
      const rel = String(name || '').split(path.sep).join('/');
      if (!rel || /(^|\/)(node_modules|\.git|\.homeroom)(\/|$)/.test(rel) || rel === 'public/tailwind.css') return;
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
    get problems() { return state.problems; },
    get loadErrors() { return state.functions ? state.functions.loadErrors : []; },
    reload,
    reset: () => emptyTables({ serverUrl: pg.url, db: dbName }),
    async close({ drop = false } = {}) {
      if (watcher) watcher.close();
      live.close();
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
      if (state.functions) await state.functions.stop();
      if (state.data) await state.data.close();
      if (drop) await dropDatabase({ serverUrl: pg.url, db: dbName });
    },
  };
}

module.exports = { startDevHost, ProjectProblems, API_VERSION, RESET_PATH };
