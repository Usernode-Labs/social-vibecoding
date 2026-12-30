// The dev host (B13): a project on the new framework, served on one local
// address as the platform serves it, so an agent's loop is edit, reload,
// `app test`, with no server of its own to write or run.
//
//   /                          the frontend, built as the platform builds it
//                              (frontend-build.js: the stylesheet compiled,
//                              hashed names, the API version stamped)
//   /usernode-bridge/ …        the platform's page library, from this checkout
//   /_homeroom/v1/t/…, /me     the production Rust table service
//   /_homeroom/v1/people       the platform's answer, over the local members
//                              (persona.ts)
//   /_homeroom/v1/live         the same service’s live stream
//   /_homeroom/v1/f/<name>     the production Wasm runner, with the project's
//                              server functions built as a release builds them
//   /_homeroom/v1/r/<room>/<row>  the same runner, as a WebSocket: a live room
//
// The database is made with the platform's schema step (database.ts) on a
// local PostgreSQL (postgres.ts) and used through the production data
// service. Who is asking comes from `?as=<name>&role=<role>` or the tests'
// headers (persona.ts). Editing a file reloads what it touches:
// additive declaration edits use the release schema step.

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readProject, type Project, type ProjectFile } from './project.ts';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { ensurePostgres } from './postgres.ts';
import { applyProject, databaseName, emptyTables, dropDatabase, ReleaseRefused } from './database.ts';
import { startRuntime, type FunctionsModule, type Log } from './runtime.ts';
import * as P from './persona.ts';

const require = createRequire(import.meta.url);
const routes = require('../routes');
const people = require('../people');
const { buildFrontend } = require('../frontend-build');
const { CODE_RE } = require('../functions-module');
const { FILE_RE } = require('../server-functions');
const { notices } = require('../tables-only');

const PLATFORM_PUBLIC = path.join(import.meta.dirname, '..', '..', '..', 'public');
const PLATFORM_ASSETS = Object.freeze(['/usernode-bridge/', '/usernode-native/', '/usernode-tailwind/']);
const ASSET_TYPES = new Map([['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.json', 'application/json; charset=utf-8'], ['.svg', 'image/svg+xml'], ['.woff2', 'font/woff2'], ['.png', 'image/png']]);
const API_VERSION = 1;
const WATCH_DEBOUNCE_MS = 250;
const RESET_PATH = '/__homeroom_dev/reset';
const PLATFORM_JSON = '/usernode-bridge/v1/platform.json';

interface DevHostOptions {
  dir: string;
  port?: number;
  host?: string;
  databaseUrl?: string | null;
  postgresVersion?: string;
  db?: string | null;
  appName?: string | null;
  watch?: boolean;
  persona?: P.Identity;
  strict?: boolean;
  allowReset?: boolean;
  roomsByHand?: boolean;
  log?: Log;
}
interface FrontendAsset { path: string; type: string; bytes: Buffer; immutable: boolean }
interface PreviewServer {
  middlewares(req: http.IncomingMessage, res: http.ServerResponse, next: () => void): void;
  close(): Promise<void>;
}
interface HostState {
  project: Project | null;
  problems: string[];
  rejected: string[];
  files: Map<string, FrontendAsset>;
  spa: boolean;
  functions: FunctionsModule | null;
  /** Counts what was served since the start: a room opens again on newer code. */
  release: number;
  vite?: PreviewServer;
  checker?: ChildProcess;
}

class ProjectProblems extends Error {
  readonly code = 'project_problems';
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`The project has problems the platform's build would refuse:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.problems = problems;
  }
}

function send(res: http.ServerResponse, status: number, body: string, headers: http.OutgoingHttpHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string) {
  send(res, status, JSON.stringify({ error: { code, message } }), status === 503 ? { 'retry-after': '1' } : {});
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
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

function problemPage(problems: string[]) {
  const esc = (s: string) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c));
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Not served</title></head><body style="font:15px system-ui;margin:2rem;max-width:52rem">
<h1>The dev host cannot serve this project</h1><p>The platform's build would refuse it:</p><ul>${problems.map((p) => `<li><pre style="white-space:pre-wrap">${esc(p)}</pre></li>`).join('')}</ul>
<p>Fix the files; the page reloads what changed when you open it again.</p></body></html>`;
}

/**
 * Starts the dev host. Options: dir (the project), port (0 for any), host,
 * databaseUrl (else Docker), postgresVersion, db (a database name), appName,
 * watch (reload on edits), persona (the default { name, role }), allowReset
 * (POST /__homeroom_dev/reset empties the tables in a temporary preview or test database),
 * roomsByHand (a room's clock stands still until a test moves it), log(level, text). Answers { url, db, serverUrl, project, reload(), reset(), close() }.
 * Throws ProjectProblems when the project cannot be served at all and
 * `strict` is set (tests and temporary previews); otherwise serves a page that lists them.
 */
async function startDevHost({
  dir, port = 0, host = '127.0.0.1', databaseUrl = null, postgresVersion = '17', db = null, appName = null,
  watch = false, persona = P.DEFAULT, strict = false, allowReset = false, roomsByHand = false, log = () => {},
}: DevHostOptions) {
  const root = path.resolve(dir);
  const state: HostState = {
    project: null, problems: [], rejected: [], files: new Map(), spa: false, functions: null, release: 0,
  };
  const tooling = require('../react-toolchain');
  const pg = await ensurePostgres({ databaseUrl, version: postgresVersion, log: (t) => log('info', t) });
  const dbName = db || databaseName(root);
  const runtime = await startRuntime({ serverUrl: pg.url, db: dbName, log, roomsByHand });

  async function load() {
    const project = readProject(root, { appName });
    const problems = [...project.problems];
    const previous = state.problems.length ? null : state.project;
    state.rejected = [];
    // Beside the frontend's build: the first one also starts their runner.
    const functionsBuild: Promise<FunctionsModule | null> = problems.length ? Promise.resolve(null) : runtime.build(project).catch((err) => {
      problems.push(`server functions: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    let built: { files: FrontendAsset[] } | null = null;
    if (!problems.length && (!previous || previous.appName !== project.appName || !isDeepStrictEqual(previous.frontend, project.frontend) || previous.declHash !== project.declHash)) {
      try {
        if (project.manifest?.frontend?.starter === 'react-vite') {
          if (watch) {
            if (!state.vite) {
              state.vite = await tooling.frontend(root, { server, appName: project.appName });
              state.checker = tooling.checker(root, 'tsc', ['--noEmit', '--watch', '--pretty', 'false'], {
                watch: true, report: (line: string) => log('info', line),
              });
            }
            tooling.writeTableTypes(root);
          } else {
            await tooling.frontend(root, { appName: project.appName });
            await tooling.check(root, (line: string) => log('info', line));
            const files: ProjectFile[] = await require('../project').readTree(path.join(root, '.homeroom/dist'));
            built = await buildFrontend(files.map(f => ({...f, path: 'public/' + f.path})), {appName: project.appName, apiVersion: API_VERSION});
          }
        } else {
          built = await buildFrontend(project.frontend, { appName: project.appName, apiVersion: API_VERSION });
        }
      } catch (err) {
        problems.push(`frontend: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const functions = await functionsBuild;
    if (!problems.length && (!previous || previous.declHash !== project.declHash)) {
      try {
        const applied = await applyProject({ serverUrl: pg.url, db: dbName, project, password: runtime.password });
        for (const notice of notices(project.declarations)) log('warn', notice);
        if (applied.breaking.length) {
          const v = project.manifest?.apiVersion;
          const version = Number.isSafeInteger(v) ? v : 1;
          log('warn', `This change breaks what pages already open may still call (${applied.breaking.slice(0, 5).join('; ')}). `
            + `On Homeroom it needs dapp.json's "apiVersion" raised above the serving release's (this project says ${version}), `
            + 'and open pages then reload.');
        }
      } catch (err) {
        problems.push(err instanceof ReleaseRefused ? err.message : `database: ${err instanceof Error ? err.message : String(err)}`);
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
    const changed = !previous || previous.appName !== project.appName || previous.declHash !== project.declHash
      || state.functions?.hash !== functions?.hash || !isDeepStrictEqual([previous.manifest, previous.frontend], [project.manifest, project.frontend]);
    if (!previous || previous.declHash !== project.declHash || state.functions?.hash !== functions?.hash) {
      runtime.publish(project, functions);
      state.release += 1;
    }
    state.functions = functions;
    if (built) state.files = new Map(built.files.map((f) => [f.path, f]));
    state.spa = !!(project.manifest && project.manifest.frontend && project.manifest.frontend.spa === true);
    state.project = project;
    state.problems = [];
    return changed;
  }

  async function api(req: http.IncomingMessage, res: http.ServerResponse, kind: 'tables' | 'people' | 'fn' | 'live' | 'room' | 'none') {
    const who = P.fromRequest(req, persona);
    P.meet(who);
    if (kind === 'people') {
      if (req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', 'this path does not take that method');
      const { status, body } = await people.answer({ role: who.role, visitor: who.visitor, uri: req.url, lookup: people.among(P.people()) });
      return send(res, status, JSON.stringify(body));
    }
    if (kind === 'none') return sendError(res, 404, 'not_found', 'no such path');
    if ((kind === 'live' || kind === 'room') && req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', 'this path does not take that method');
    const limit = routes.BODY_LIMITS[kind] ?? 0;
    const body = await readBody(req, limit);
    if (body === null) {
      return sendError(res, 413, 'too_large', kind === 'fn' ? `a function's input is at most ${limit >> 20} MiB` : `a table write is at most ${limit >> 10} KiB`);
    }
    const op: string | null = routes.isWrite(req.method)
      ? routes.operationId({ app: `dev:${dbName}`, op: req.headers['x-homeroom-op'], method: req.method, path: req.url, body })
      : null;
    const declHash = state.project?.declHash ?? null;
    let origin = runtime.tablesUrl;
    let pass: string;
    if (kind === 'fn' || kind === 'room') {
      if (!state.functions) return sendError(res, 404, 'not_found', `This app has no ${kind === 'fn' ? 'functions' : 'rooms'}.`);
      origin = state.functions.url;
      pass = signRunner(kind, who, state.functions);
    } else pass = kind === 'live' ? runtime.sign('watch', who) : runtime.sign('tables', who, { declHash });
    // Only forward the identity and operation issued here. Pipe the Rust
    // response verbatim, including SSE, and cancel it when the browser goes.
    const headers = { 'x-usernode-pass': pass, ...(op && { 'x-usernode-op': op }) };
    const upstream = http.request(origin, { path: req.url, method: req.method, headers }, reply => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      res.flushHeaders();
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.once('close', () => upstream.destroy());
    upstream.once('error', () => {
      if (!res.headersSent && !res.destroyed) sendError(res, 503, 'unavailable', `The ${kind === 'fn' || kind === 'room' ? 'functions runner' : 'table service'} is unavailable`);
    });
    upstream.end(body);
  }

  function signRunner(kind: 'fn' | 'room', who: P.Caller, functions: FunctionsModule) {
    return runtime.sign(kind, who, { declHash: state.project?.declHash ?? null, moduleHash: functions.hash, release: kind === 'room' ? state.release : null });
  }

  // Somebody's socket to a room, its pass renewed for as long as it is open
  // as the platform's gate does it (scripts/app-gate.js). Vite's own sockets
  // are Vite's.
  function socket(req: http.IncomingMessage, client: import('node:net').Socket, head: Buffer) {
    if (routes.kindOf(req.url) !== 'room') { if (!state.vite) client.destroy(); return; }
    const functions = state.functions;
    client.on('error', () => client.destroy());
    if (!functions || state.problems.length) { client.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'); return; }
    const who = P.fromRequest(req, persona);
    P.meet(who);
    const conn = crypto.randomUUID();
    const ours = () => ({ 'x-usernode-pass': signRunner('room', who, state.functions ?? functions), 'x-usernode-conn': conn });
    const { connection, upgrade } = req.headers;
    const upstream = http.request(functions.url, { path: req.url, headers: { connection, upgrade,
      'sec-websocket-key': req.headers['sec-websocket-key'], 'sec-websocket-version': req.headers['sec-websocket-version'], ...ours() } });
    const renew = setInterval(() => {
      const ask = http.request(functions.url, { path: req.url, method: 'POST', headers: ours() }, (reply) => { reply.resume(); if (reply.statusCode === 404) client.destroy(); });
      ask.on('error', () => {});
      ask.end();
    }, 1000);
    client.once('close', () => { clearInterval(renew); upstream.destroy(); });
    upstream.once('error', () => client.destroy());
    upstream.once('response', (reply) => client.end(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`));
    upstream.once('upgrade', (reply, up, first) => {
      client.write('HTTP/1.1 101 Switching Protocols\r\n' + Object.entries(reply.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
      if (first.length) client.write(first);
      if (head.length) up.write(head);
      up.on('error', () => client.destroy());
      up.once('close', () => client.destroy());
      client.once('close', () => up.destroy());
      up.pipe(client);
      client.pipe(up);
    });
    upstream.end();
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
  }
  const sockets = new Set<import('node:net').Socket>();

  function platformAsset(res: http.ServerResponse, pathname: string) {
    // Where the platform is, as the platform answers it on an app's host
    // (shared/app-host-config.js): the bridge asks for it on every load.
    // Locally a placeholder that reaches no host, unless USERNODE_DOMAIN says.
    if (pathname === PLATFORM_JSON) {
      const hostConfig = require('../../shared/app-host-config');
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

  function frontendFile(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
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

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://dev.localhost');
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
        await api(req, res, kind);
      } catch (err) {
        log('error', `${req.method} ${url.pathname} failed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
        if (!res.headersSent) sendError(res, 500, 'internal', 'the request failed');
        else res.end();
      }
      return;
    }
    if (state.vite && state.project?.manifest?.frontend?.starter === 'react-vite') {
      const cookie = P.cookieFromQuery(url.searchParams);
      if (cookie) res.setHeader('set-cookie', cookie);
      state.vite.middlewares(req, res, () => frontendFile(req, res, url));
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
  server.on('upgrade', socket);
  try {
    await load();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (err) {
    state.checker?.kill();
    await state.vite?.close();
    await runtime.close();
    if (allowReset) await dropDatabase({ serverUrl: pg.url, db: dbName }).catch(() => {});
    throw err;
  }
  const address = server.address() as AddressInfo;
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`;

  let reloading = Promise.resolve();
  const reload = () => {
    reloading = reloading.then(load).then(applied => { if (applied) log('info', 'Reloaded.'); }, (err) => log('error', String(err && err.stack ? err.stack : err)));
    return reloading;
  };
  let watcher: fs.FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  if (watch) {
    watcher = fs.watch(root, { recursive: true }, (_event, name) => {
      const rel = String(name || '').split(path.sep).join('/');
      if (!rel || /(^|\/)(node_modules|\.git|\.homeroom)(\/|$)/.test(rel) || rel === 'public/tailwind.css') return;
      // Vite serves the frontend's edits itself. What the functions import
      // is anywhere under src/, so with one, that is built again too.
      if (state.vite && rel !== 'dapp.json' && !FILE_RE.test(rel) && !(state.functions && CODE_RE.test(rel))) return;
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
      state.checker?.kill();
      await state.vite?.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
      await runtime.close();
      if (drop) await dropDatabase({ serverUrl: pg.url, db: dbName });
    },
  };
}

export { startDevHost, ProjectProblems, API_VERSION, RESET_PATH };
