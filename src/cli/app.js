'use strict';

// `social-vibecoding app …`: the local loop of a project on Homeroom's new
// framework (app framework v2, step 2, B13). Nothing here signs in or calls
// Homeroom: the project is served from this machine, with a local
// PostgreSQL (DATABASE_URL, a superuser login, else Docker).
//
//   app dev [dir]          serve it on one local address, reloading on edits
//   app test [dir] [files] run its tests/*.test.js against a fresh database
//   app conventions        print the conventions an agent builds it by (one
//                          section by its slug; --list for the index)

const fs = require('node:fs');
const path = require('node:path');

const USAGE = [
  'Usage:',
  '  social-vibecoding app dev [directory] [--port <n>] [--temporary] [--as <name>] [--role <role>] [--name <app name>] [--postgres 17|18] [--database-url <url>]',
  '  social-vibecoding app test [directory] [test files...] [--postgres 17|18] [--database-url <url>]',
  '  social-vibecoding app conventions [section | --list]',
].join('\n');

const VALUE_OPTIONS = new Set(['--port', '--as', '--role', '--name', '--postgres', '--database-url']);

function parse(args, allowed) {
  const options = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    if (!allowed.has(a)) throw new Error(`Unknown option: ${a}`);
    const key = a.slice(2).replace(/-/g, '_');
    if (Object.prototype.hasOwnProperty.call(options, key)) throw new Error(`Duplicate option: ${a}`);
    if (!VALUE_OPTIONS.has(a)) { options[key] = true; continue; }
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`Missing value for ${a}`);
    options[key] = args[++i];
  }
  return { options, positional };
}

function postgresOf(options) {
  const version = options.postgres || '17';
  if (!['17', '18'].includes(version)) throw new Error('--postgres is 17 or 18');
  return { postgresVersion: version, databaseUrl: options.database_url || process.env.INLOOP_DATABASE_URL || process.env.DATABASE_URL || null };
}

function projectDir(dir) {
  const root = path.resolve(dir || '.');
  if (!fs.existsSync(path.join(root, 'dapp.json'))) {
    throw new Error(`${root} has no dapp.json: run this in a project's directory or pass its directory to this command.`);
  }
  return root;
}

// The conventions as an agent on a new-framework app reads them (prompts.js
// hands the app over): the whole document, its index of sections (its own,
// then the general ones every app follows), or one section by its slug.
async function appConventions(args, io) {
  const { options, positional } = parse(args, new Set(['--list']));
  if (positional.length > 1 || (options.list && positional.length)) throw new Error('app conventions takes one section, or --list');
  const prompts = require('../shared/conventions').createConventions(console);
  const manifestPath = path.resolve('dapp.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  const app = { framework: 2, tables_starter: manifest.frontend?.starter };
  if (options.list) {
    for (const s of prompts.getConventionSections(app)) io.out(`${s.slug}  (${s.title})\n`);
    return 0;
  }
  if (positional.length) {
    const found = prompts.getConventionSection(positional[0], app);
    if (!found) throw new Error(`No section ${positional[0]}: \`social-vibecoding app conventions --list\` lists them`);
    io.out(`${found.content}\n`);
    return 0;
  }
  io.out(prompts.getAppConventions(app));
  return 0;
}

/**
 * Serves until `until` settles (Ctrl+C by default). `onStart(host)` is
 * called once it serves, for callers that drive it.
 */
async function appDev(args, io, { until = null, onStart = null } = {}) {
  const { options, positional } = parse(args, new Set(['--port', '--temporary', '--as', '--role', '--name', '--postgres', '--database-url']));
  if (positional.length > 1) throw new Error('app dev takes one project directory');
  const dir = projectDir(positional[0]);
  const port = options.port == null ? 4400 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port is a port number');
  const P = require('../framework2/dev-host/persona.ts');
  P.check(options.as, options.role);
  const persona = { name: options.as || P.DEFAULT.name, role: options.role || P.DEFAULT.role };
  const { startDevHost } = require('../framework2/dev-host/index.ts');
  const host = await startDevHost({
    // Worker captures take independent snapshots, even while the author's dev server is running.
    ...(options.temporary ? {
      db: 'app_dev_' + require('node:crypto').randomBytes(8).toString('hex'),
      allowReset: true, strict: true,
    } : {}),
    dir, port, ...postgresOf(options), appName: options.name || null, watch: true, persona,
    log: (level, text) => (level === 'info' ? io.out : io.err)(`${text}\n`),
  });
  const who = persona.role === 'guest' ? 'someone not signed in' : `a ${persona.role.replace('_', '-')} named ${persona.name}`;
  io.out(`Serving ${host.project ? host.project.appName : dir} at ${host.url}\n`
    + `  as ${who}; ${host.url}/?as=ana&role=admin is someone else (roles: guest, signed_in, member, admin)\n`
    + `  database ${host.db}${host.container ? ` in the Docker container ${host.container}` : ''}; edits reload what they touch\n`
    + 'Press Ctrl+C to stop.\n');
  if (onStart) onStart(host);
  await (until || new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  }));
  await host.close({ drop: !!options.temporary });
  return 0;
}

async function appTest(args, io) {
  const { options, positional } = parse(args, new Set(['--postgres', '--database-url']));
  let dir = '.';
  let files = positional;
  if (positional.length && !/\.test\.(c|m)?js$/.test(positional[0])) [dir, ...files] = positional;
  const root = projectDir(dir);
  const { runProjectTests } = require('../framework2/dev-host/run-tests.ts');
  return runProjectTests({
    dir: root, files, ...postgresOf(options), out: io.out, err: io.err,
  });
}

async function appCommand(args, io, opts = {}) {
  const [sub, ...rest] = args;
  if (sub === 'dev') return appDev(rest, io, opts);
  if (sub === 'test') return appTest(rest, io);
  if (sub === 'conventions') return appConventions(rest, io);
  io.err(`${USAGE}\n`);
  return 2;
}

module.exports = { appCommand, appDev, USAGE };
