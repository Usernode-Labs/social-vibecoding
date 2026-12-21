// An app's database on the dev host, made and changed with the platform's
// own schema step (src/framework2/schema): the five roles, the wall, then
// each release's declarations applied (expand, migrate, validate, switch,
// contract). A change the build would refuse (a table gone without
// `drop`, a type changed) is refused here first, as compareDeclarations
// words it; what would need a second person's Yes is said.

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import path from 'node:path';
import { Client } from './postgres.ts';
import { publishedDeclarations, type Project } from './project.ts';

const require = createRequire(import.meta.url);
const S = require('../schema');
const D = require('../declarations');

const DB_RE = /^[a-z_][a-z0-9_]{0,56}$/;

function at(serverUrl: string, db: string) {
  const u = new URL(serverUrl);
  u.pathname = `/${db}`;
  return String(u);
}

async function open(url: string) {
  const c = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  c.on('error', () => {});
  await c.connect();
  return c;
}

const maintenanceOf = (serverUrl: string) => new URL(serverUrl).pathname.replace(/^\//, '') || 'postgres';

/** A database name for a project directory: app_dev_<name>_<6 hex of its path>. */
function databaseName(dir: string, prefix = 'app_dev') {
  const slug = path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'app';
  const tag = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 6);
  const db = `${prefix}_${slug}_${tag}`;
  if (!DB_RE.test(db)) throw new Error(`Cannot name a database for ${dir}`);
  return db;
}

interface Database { serverUrl: string; db: string }
interface SchemaMessage { path?: string; message: string }

class ReleaseRefused extends Error {
  readonly code = 'release_refused';
  readonly refusals: SchemaMessage[];

  constructor(refusals: SchemaMessage[]) {
    super(`The build would refuse this change to dapp.json:\n${refusals.map((r) => `  - ${r.message || `${r.path}: ${r.message}`}`).join('\n')}`);
    this.refusals = refusals;
  }
}

/**
 * Makes `db` if needed with the data service's login password and
 * applies the project's additive declarations as a release. Answers {
 * release, secondYes: [message], breaking: [message], applied:
 * report }. `breaking` is what pages of the last release may still call
 * (A4): on Homeroom such a change must raise dapp.json's apiVersion.
 */
async function applyProject({ serverUrl, db, project, password }: Database & { project: Project; password: string }) {
  if (!DB_RE.test(db)) throw new Error(`Not a database name: ${db}`);
  if (!project.declarations) throw new Error('dapp.json\'s declarations are refused: fix them first');
  const admin = await open(at(serverUrl, maintenanceOf(serverUrl)));
  const clients: InstanceType<typeof Client>[] = [];
  try {
    const connect = async (name: string) => { const c = await open(at(serverUrl, name)); clients.push(c); return c; };
    await S.createDatabase({ admin, connect, db, password });
    const client = await connect(db);
    const cur = await S.catalog.read(client);
    const last = S.catalog.lastSwitch(cur.records);
    const cmp: { refusals: SchemaMessage[]; secondYes: SchemaMessage[]; breaking: SchemaMessage[] } = D.compareDeclarations(last?.declarations, project.declarations);
    for (const message of require('../tables-only').changeProblems(last?.declarations, project.declarations, { published: publishedDeclarations(project.dir) ?? last?.declarations })) {
      cmp.refusals.push({ message });
    }
    if (cmp.refusals.length) throw new ReleaseRefused(cmp.refusals);
    const release = Number(last && last.release ? last.release : 0) + 1;
    const report = await S.applySchema(client, {
      db,
      declarations: project.declarations,
      declHash: project.declHash,
      release,
    });
    return { release, secondYes: cmp.secondYes.map((s) => s.message), breaking: cmp.breaking.map((b) => b.message), applied: report };
  } finally {
    for (const c of clients) await c.end().catch(() => {});
    await admin.end().catch(() => {});
  }
}

/** Empties every app table and `_ops` (the tests' `reset()`). */
async function emptyTables({ serverUrl, db }: Database) {
  const c = await open(at(serverUrl, db));
  try {
    const cur = await S.catalog.read(c);
    const names = [...cur.tables.keys(), S.names.OPS].filter((n) => n === S.names.OPS || cur.tables.has(n));
    if (names.length) await c.query(`TRUNCATE ${names.map((n) => S.names.table(n)).join(', ')} RESTART IDENTITY CASCADE`);
  } finally {
    await c.end().catch(() => {});
  }
}

/** Drops `db` and its roles. */
async function dropDatabase({ serverUrl, db }: Database) {
  const admin = await open(at(serverUrl, maintenanceOf(serverUrl)));
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${S.names.ident(db)} WITH (FORCE)`);
    for (const role of [...S.extraRoles(db), S.roles(db).owner]) await admin.query(`DROP ROLE IF EXISTS ${S.names.ident(role)}`).catch(() => {});
  } finally {
    await admin.end().catch(() => {});
  }
}

export { databaseName, applyProject, emptyTables, dropDatabase, ReleaseRefused, DB_RE };
