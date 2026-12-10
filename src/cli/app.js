'use strict';

// `social-vibecoding app …`: the local loop of a project on Homeroom's new
// framework (app framework v2, step 2, B13). Nothing here signs in or calls
// Homeroom: the project is served from this machine, with a local
// PostgreSQL (DATABASE_URL, a superuser login, else Docker).
//
//   app new <dir>          a new project from the starter
//   app dev [dir]          serve it on one local address, reloading on edits
//   app test [dir] [files] run its tests/*.test.js against a fresh database
//   app conventions        print the conventions an agent builds it by (one
//                          section by its slug; --list for the index)

const fs = require('node:fs');
const path = require('node:path');

const USAGE = [
  'Usage:',
  '  social-vibecoding app new <directory>',
  '  social-vibecoding app dev [directory] [--port <n>] [--as <name>] [--role <role>] [--name <app name>] [--postgres 17|18] [--database-url <url>]',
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
    throw new Error(`${root} has no dapp.json: run this in a project's directory, or make one with \`social-vibecoding app new <directory>\``);
  }
  return root;
}

// The conventions as an agent on a new-framework app reads them (prompts.js
// hands the app over): the whole document, its index of sections (its own,
// then the general ones every app follows), or one section by its slug.
async function appConventions(args, io) {
  const { options, positional } = parse(args, new Set(['--list']));
  if (positional.length > 1 || (options.list && positional.length)) throw new Error('app conventions takes one section, or --list');
  const prompts = require('../services/prompts');
  const app = { framework: 2 };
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

async function appNew(args, io) {
  const { positional } = parse(args, new Set());
  if (positional.length !== 1) throw new Error('app new takes the new project\'s directory');
  const written = require('../framework2/starter').writeStarter(positional[0]);
  io.out(`Made ${path.resolve(positional[0])} from the starter (${written.length} files).\n`
    + 'Next:\n'
    + `  cd ${positional[0]}\n`
    + '  social-vibecoding app dev       serve it at http://127.0.0.1:4400\n'
    + '  social-vibecoding app test      run tests/*.test.js\n'
    + '  social-vibecoding app conventions   how to build on it\n');
  return 0;
}

/**
 * Serves until `until` settles (Ctrl+C by default). `onStart(host)` is
 * called once it serves, for callers that drive it.
 */
async function appDev(args, io, { until = null, onStart = null } = {}) {
  const { options, positional } = parse(args, new Set(['--port', '--as', '--role', '--name', '--postgres', '--database-url']));
  if (positional.length > 1) throw new Error('app dev takes one project directory');
  const dir = projectDir(positional[0]);
  const port = options.port == null ? 4400 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port is a port number');
  const P = require('../framework2/dev-host/persona');
  P.check(options.as, options.role);
  const persona = { name: options.as || P.DEFAULT.name, role: options.role || P.DEFAULT.role };
  const { startDevHost } = require('../framework2/dev-host');
  const host = await startDevHost({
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
  await host.close();
  return 0;
}

async function appTest(args, io) {
  const { options, positional } = parse(args, new Set(['--postgres', '--database-url']));
  let dir = '.';
  let files = positional;
  if (positional.length && !/\.test\.(c|m)?js$/.test(positional[0])) [dir, ...files] = positional;
  const root = projectDir(dir);
  const { runProjectTests } = require('../framework2/dev-host/run-tests');
  return runProjectTests({
    dir: root, files, ...postgresOf(options), out: io.out, err: io.err,
  });
}

async function appCommand(args, io, opts = {}) {
  const [sub, ...rest] = args;
  if (sub === 'new') return appNew(rest, io);
  if (sub === 'dev') return appDev(rest, io, opts);
  if (sub === 'test') return appTest(rest, io);
  if (sub === 'conventions') return appConventions(rest, io);
  io.err(`${USAGE}\n`);
  return 2;
}

module.exports = { appCommand, appDev, USAGE };
