'use strict';

// This module runs in the project worker or the developer's local checkout.
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const execFileAsync = require('node:util').promisify(execFile);
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const functions = require('./server-functions');
const designKit = require('./design-kit');
const { accessLines } = require('./access-lines');

async function prepare(root) {
  const modules = path.join(root, 'node_modules');
  const cache = process.env.HOMEROOM_REACT_TOOLCHAIN;
  const installed = fs.lstatSync(modules, { throwIfNoEntry: false });
  if (!cache) {
    if (installed) return;
    throw new Error('Run npm ci in the project to install its locked frontend dependencies.');
  }
  const prepared = path.join(cache, 'node_modules');
  if (installed && (!installed.isSymbolicLink() || fs.realpathSync(modules) !== fs.realpathSync(prepared))) return;
  const lock = dir => fs.readFileSync(path.join(dir, 'package-lock.json'));
  if (lock(root).equals(lock(cache))) {
    if (!installed) {
      try { fs.symlinkSync(prepared, modules, 'dir'); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    return;
  }
  // A project may add its own dependencies. Install its committed lock in
  // this checkout, leaving the image's read-only starter modules intact.
  if (installed) fs.unlinkSync(modules);
  await execFileAsync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: root, timeout: 120000,
  });
}

const TYPES = {
  text: 'string',
  int: 'number',
  number: 'number',
  bool: 'boolean',
  timestamp: 'string',
  date: 'string',
  json: 'unknown',
  ref: 'number',
  user: 'number',
  zone: 'string',
};

// What the page's bridge (public/usernode-bridge/v1/bridge.js) gives a React
// tables project: window.homeroom, the parts of window.usernode its platform
// facts name (framework2-creation/guidance.js) and their window events. Types
// only, as exports: a project's src/tables.ts puts them on Window, so a
// project whose tables.ts predates them keeps its own declarations untouched.
const BRIDGE_TYPES = `
// What window.homeroom and window.usernode give the page. src/tables.ts puts
// them on Window.
export type TableName = keyof Tables;
export type Input<N extends TableName> = Tables[N]['input'];
export type Row<N extends TableName> = Tables[N]['row'];
/** A column's condition: a value (equal), null (is null), a list (in) or operators. */
export type Filter<T> =
  | T
  | null
  | T[]
  | { eq?: T; ne?: T; lt?: T; lte?: T; gt?: T; gte?: T; in?: T[]; null?: boolean };
export interface Query<N extends TableName> {
  where?: { [K in keyof Row<N>]?: Filter<NonNullable<Row<N>[K]>> };
  /** Columns, minus for descending, at most two: "-created_at,title". */
  order?: string | string[];
  limit?: number;
  /** The next a previous list() answered. */
  cursor?: string;
  /** Only the viewer's own rows. */
  mine?: boolean;
}
export interface Table<N extends TableName> {
  get(id: number): Promise<Row<N> | null>;
  /** Counted up to 10,000; more is true past it. */
  count(query?: Query<N>): Promise<{ count: number; more: boolean }>;
  list(query?: Query<N>): Promise<{ rows: Row<N>[]; next: string | null }>;
  create(values: Input<N>): Promise<Row<N>>;
  create(values: Input<N>[]): Promise<Row<N>[]>;
  update(id: number, values: Partial<Input<N>>): Promise<Row<N>>;
  remove(id: number): Promise<unknown>;
  /** Calls receive now and after every change; the returned function stops it. */
  live(query: Query<N>, receive: (rows: Row<N>[]) => void, fail?: (error: HomeroomError) => void): () => void;
  live(receive: (rows: Row<N>[]) => void, fail?: (error: HomeroomError) => void): () => void;
}
/** Every refusal: its HTTP status (0 offline) and code, such as join_required. */
export interface HomeroomError extends Error {
  name: 'HomeroomError';
  status: number;
  code: string | null;
  field: string | null;
}
export type Role = 'signed_in' | 'member' | 'admin';
/** The viewer. role signed_in: signed in but not a member. */
export interface Me {
  id: number;
  username: string;
  role: Role;
}
/** A member of this project, as rows name them by id. */
export interface Person {
  id: number;
  username: string;
}
export interface PeopleQuery {
  /** Only these people: names for the ids rows hold. */
  ids?: number[];
  /** Only names that start with this. */
  search?: string;
  /** 100 when left out, at most 200. */
  limit?: number;
}
export interface Homeroom {
  apiVersion: number;
  table<N extends TableName>(name: N): Table<N>;
  /** Runs a server function by name. Import it from its .server.ts file instead: that call is typed. */
  call(name: string, input?: unknown): Promise<unknown>;
  /** The viewer, or null when signed out. */
  me(): Promise<Me | null>;
  /** This project's members, for members only. more: limit left some out. */
  people(query?: PeopleQuery): Promise<{ people: Person[]; more: boolean }>;
  HomeroomError: new (message: string, status: number, code: string | null, field: string | null) => HomeroomError;
}
export type Theme = 'light' | 'dark';
export interface ReportContent {
  /** The app's own id for the post. */
  id: string;
  text?: string;
  /** The name the app shows on the post. */
  author?: string;
}
export interface Usernode {
  /** Homeroom's light or dark theme; null outside Homeroom (use prefers-color-scheme). */
  theme: Theme | null;
  /**
   * Opens Homeroom's report form for a post; resolves once it is open. Rejects
   * with code invalid_content, sign_in_required, busy or unavailable_here (in
   * previews and outside Homeroom).
   */
  reportContent(content: ReportContent): Promise<{ opened: true }>;
}
export interface HomeroomEvents {
  'usernode:theme-changed': CustomEvent<{ theme: Theme }>;
  'usernode:visibility-changed': CustomEvent<{ hidden: boolean }>;
  'homeroom:join-required': CustomEvent<{ status: number; code: string }>;
}
`;

// What `homeroom/server` gives a .server.ts file (runtime/wasm/guest/functions.js).
// A declaration of its own, because tables.gen.d.ts is a module.
const SERVER_TYPES_PATH = '.homeroom/server.d.ts';
const SERVER_TYPES = `// Generated by app dev and app test: what a .server.ts file imports.
declare module 'homeroom/server' {
  type TableName = import('../src/tables.gen').TableName;
  interface Types {
${Object.entries(TYPES).map(([name, type]) => `    ${name}: ${type};`).join('\n')}
  }
  /** A parameter's rules, as a column's. Left out, it is null, unless required. */
  type Parameter =
    | keyof Types
    | {
        type: keyof Types;
        required?: boolean;
        maxLength?: number;
        min?: number;
        max?: number;
        oneOf?: readonly (string | number)[];
        to?: TableName;
      };
  type Parameters = { readonly [name: string]: Parameter };
  type Name<K> = K extends \`\${infer N}?\` ? N : K;
  type Value<P> = P extends keyof Types
    ? Types[P]
    : P extends { oneOf: readonly (infer O)[] }
      ? O
      : P extends { type: infer T extends keyof Types }
        ? Types[T]
        : never;
  /** The parameters a call must give: { required: true }, and 'int' without a ? in its name. */
  type Required<I> = {
    [K in keyof I]: I[K] extends string ? (K extends \`\${string}?\` ? never : K) : I[K] extends { required: true } ? K : never;
  }[keyof I];
  /** What run is given. */
  type Input<I> = { [K in keyof I as Name<K>]: K extends Required<I> ? Value<I[K]> : Value<I[K]> | null };
  /** What a call gives. */
  type Sent<I> = { [K in Required<I>]: Value<I[K]> } & { [K in Exclude<keyof I, Required<I>> as Name<K>]?: Value<I[K]> | null };
  /** A value once it has been JSON: a Date is a string. */
  type Json<T> = 0 extends 1 & T
    ? T
    : T extends { toJSON(): infer J }
      ? J
      : T extends (infer E)[]
        ? Json<E>[]
        : T extends object
          ? { [K in keyof T]: Json<T[K]> }
          : T extends undefined | void
            ? null
            : T;
  export interface Database {
    /** One PostgreSQL statement, with $1, $2 for params. Everything in a call is one transaction. */
    query<Row = any>(sql: string, params?: readonly unknown[]): Promise<{ rows: Row[]; rowCount: number }>;
  }
  export interface Context {
    db: Database;
    /** Who is calling. */
    user: { readonly id: number; readonly username: string };
    now: Date;
    /** Stops, undoes everything this call did, and gives the screen an error with this code and message. */
    fail(code: string, message?: string): never;
  }
  export function serverFunction<const I extends Parameters = {}, R = unknown>(definition: {
    input?: I;
    /** What this function may do beyond its caller, on any row. */
    allow?: { readonly [T in TableName]?: readonly ('read' | 'add' | 'edit' | 'remove')[] };
    /** Who may call it: every member, unless 'admin'. */
    call?: 'members' | 'admin';
    run(input: Input<I>, context: Context): R | Promise<R>;
  }): (...input: {} extends Sent<I> ? [Sent<I>?] : [Sent<I>]) => Promise<Json<R>>;
}
`;

/** The project's files under src, by path from its root. */
function sources(root) {
  return fs.readdirSync(path.join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
}

function writeChanged(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// What the root layout shows of who can see and change what (access-lines.js).
const ACCESS_PATH = '.homeroom/access.ts';
const GENERATED = new Set(['src/tables.gen.d.ts', 'src/routeTree.gen.ts']);

function writeTableTypes(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dapp.json'), 'utf8'));
  const files = sources(root);
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const checked = functions.readDeclarations(manifest, files, read);
  if (!checked.ok) throw new Error(checked.problems.join('\n'));
  const lines = [
    '// Generated from dapp.json by app dev and app test.',
    `/// <reference path="../${SERVER_TYPES_PATH}" />`,
    'export interface Tables {',
  ];
  for (const [name, table] of Object.entries(checked.declarations.tables)) {
    const keys = Object.entries(table.columns);
    lines.push(JSON.stringify(name) + ': { input: {');
    for (const [key, col] of keys)
      lines.push(
        JSON.stringify(key) +
          (!col.required || col.default != null ? '?' : '') +
          ': ' +
          TYPES[col.type] +
          (!col.required ? ' | null' : '') +
          ';',
      );
    lines.push(
      '}; row: { id: number; owner_id: number | null; created_at: string; updated_at: string;',
    );
    for (const [key, col] of keys)
      lines.push(
        JSON.stringify(key) + ': ' + TYPES[col.type] + (!col.required ? ' | null' : '') + ';',
      );
    lines.push('} };');
  }
  lines.push('}', BRIDGE_TYPES.trimStart());
  writeChanged(path.join(root, SERVER_TYPES_PATH), SERVER_TYPES);
  writeChanged(path.join(root, 'src/tables.gen.d.ts'), lines.join('\n'));
  const own = files.filter((p) => /\.[jt]sx?$/.test(p) && !GENERATED.has(p)).map(read);
  writeChanged(path.join(root, ACCESS_PATH), '// Generated from dapp.json by app dev and app test: who can see and change what, for the root layout.\n'
    + 'export const accessLines: string[] = ' + JSON.stringify(accessLines(checked.declarations, own), null, 2) + ';\n');
}

/** A .server.ts file reaches the browser only as calls to its functions, by name. */
function serverFunctionsPlugin(root) {
  const pathOf = (id) => path.relative(root, id.split('?')[0]).split(path.sep).join('/');
  return {
    name: 'homeroom-functions',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source !== functions.MODULE) return null;
      // Vite reads a .server.ts as it is written when it looks for packages to prepare.
      if (importer && functions.FILE_RE.test(pathOf(importer))) return { id: source, external: true };
      throw new Error((importer ? pathOf(importer) : 'A file') + ' imports ' + functions.MODULE + ': only a .server.ts file under src may.');
    },
    transform(code, id) {
      const file = pathOf(id);
      return functions.FILE_RE.test(file) ? { code: functions.stub(file, code), map: null } : null;
    },
  };
}

async function frontend(root, { server = null, appName = null } = {}) {
  const observer = process.env.HOMEROOM_VITE_OBSERVER;
  if (observer) delete process.env.HOMEROOM_VITE_OBSERVER;
  await prepare(root);
  writeTableTypes(root);
  designKit.writeKit(root);
  const requireFrom = createRequire(path.join(root, 'package.json'));
  const load = (name) => import(pathToFileURL(requireFrom.resolve(name)).href);
  const [vite, react, router] = await Promise.all([
    load('vite'),
    load('@vitejs/plugin-react'),
    load('@tanstack/router-plugin/vite'),
  ]);
  const config = {
    root,
    configFile: false,
    envDir: false,
    cacheDir: path.join(root, '.homeroom/vite'),
    css: { postcss: { plugins: designKit.postcssPlugins(root) } },
    plugins: [
      serverFunctionsPlugin(root),
      router.tanstackRouter({
        target: 'react',
        routeFileIgnorePattern: '\\.server\\.ts$',
        tmpDir: path.join(root, '.homeroom/router-tmp'),
        routesDirectory: path.join(root, 'src/routes'),
        generatedRouteTree: path.join(root, 'src/routeTree.gen.ts'),
      }),
      (react.default?.default || react.default)(),
      {
        name: 'homeroom-frame',
        transformIndexHtml(html) {
          // The frame provides these stylesheet and script URLs independently of Vite.
          if (server) {
            const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dapp.json'), 'utf8'));
            html = require('./frontend-build').stampApiVersion(
              html,
              require('./project').apiVersionOf(manifest),
              'index.html',
            );
          }
          return html
            .replace(
              '<!-- homeroom-native-style -->',
              '<link rel="stylesheet" href="/usernode-native/v1/native.css">',
            )
            .replace('{{APP_NAME}}', () =>
              (appName || '{{APP_NAME}}')
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')
                .replaceAll('>', '&gt;'),
            );
        },
      },
    ],
    build: { outDir: path.join(root, '.homeroom/dist'), emptyOutDir: true },
  };
  if (!server) {
    await require('./vite-evidence').build(root, appName, () => vite.build(config), observer);
    return;
  }
  config.server = {
    middlewareMode: true,
    hmr: { server },
    fs: { allow: [root, fs.realpathSync(path.join(root, 'node_modules'))] },
  };
  return vite.createServer(config);
}

function checker(root, tool, args, { watch = false, report = console.error } = {}) {
  const bin = path.join(root, 'node_modules/.bin', tool);
  const child = spawn(bin, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => report(String(chunk).trimEnd()));
  child.stderr.on('data', (chunk) => report(String(chunk).trimEnd()));
  if (watch) {
    child.once('error', (err) => report(err.message));
    return child;
  }
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(tool + ' failed (' + (signal || code) + ')')),
    );
  });
}

async function check(root, report) {
  await checker(root, 'tsc', ['--noEmit', '--pretty', 'false'], { report });
  await checker(root, 'oxlint', ['-c', '.oxlintrc.json', 'src'], { report });
}

module.exports = { prepare, frontend, check, checker, writeTableTypes };
