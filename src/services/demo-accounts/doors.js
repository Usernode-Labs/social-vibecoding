'use strict';

// Demo doors (README.md beside this file): a shared sign-in for presenters.
// A door is a name and a password an admin set, typed into the ordinary
// sign-in form; it leads to a copy of its scenario, never to an account of
// its own.

const bcrypt = require('bcrypt');
const usernames = require('../usernames');
const scenarios = require('./scenarios');

const BCRYPT_COST = 12;
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 128;
const NAME_RE = /^[a-z][a-z0-9_]{2,31}$/;

class DoorError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const fail = (status, code, message) => { throw new DoorError(status, code, message); };

function normalName(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/**
 * Whether `raw`, as typed in the sign-in form's username box, could name a
 * door. A door's name is always a reserved handle, which nobody can register
 * (services/usernames.js), so every other sign-in skips the lookup.
 */
function couldBeDoor(raw) {
  const name = normalName(raw);
  return NAME_RE.test(name) && usernames.isReserved(name);
}

/** The enabled door named `raw`, or null. */
async function findOpen(pool, raw) {
  if (!couldBeDoor(raw)) return null;
  const { rows: [door] } = await pool.query(
    'SELECT * FROM demo_doors WHERE name = $1 AND enabled = TRUE', [normalName(raw)]);
  return door || null;
}

/** Whether `password` opens `door`, outer spaces forgiven as sign-in forgives them. */
async function opens(door, password) {
  if (!door || typeof password !== 'string' || !password || password.length > MAX_PASSWORD) return false;
  if (await bcrypt.compare(password, door.password_hash)) return true;
  const trimmed = password.trim();
  return trimmed !== password && trimmed.length > 0 && bcrypt.compare(trimmed, door.password_hash);
}

function readPassword(raw) {
  if (typeof raw !== 'string' || raw.length < MIN_PASSWORD || raw.length > MAX_PASSWORD) {
    fail(400, 'invalid_password', `The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`);
  }
  return raw;
}

function readPoolSize(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 5) fail(400, 'invalid_pool_size', 'Keep 0 to 5 copies ready.');
  return n;
}

function readLease(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 15 || n > 480) fail(400, 'invalid_lease', 'A lease is 15 to 480 minutes.');
  return n;
}

// The name must be a handle no account can take, and none may hold it now:
// an account registered before the prefix was reserved, or a handle kept for
// one, would otherwise be shadowed by the door.
async function readName(pool, raw) {
  const name = normalName(raw);
  if (!NAME_RE.test(name)) fail(400, 'invalid_name', 'A door name is 3 to 32 lowercase letters, digits or underscores.');
  if (!usernames.isReserved(name)) {
    fail(400, 'name_not_reserved', 'A door name must start with a reserved word (homeroom, usernode or staging), so no account can ever take it. Try homeroom_demo.');
  }
  const { rows } = await pool.query(
    `SELECT 1 FROM users WHERE LOWER(username) = $1
     UNION ALL SELECT 1 FROM username_history WHERE LOWER(username) = $1
     LIMIT 1`, [name]);
  if (rows.length) fail(409, 'name_taken', 'An account has, or had, that name. Pick another.');
  return name;
}

function readScenario(raw) {
  const scenario = scenarios.scenarioOf(raw);
  if (!scenario) fail(400, 'invalid_scenario', 'There is no demo scenario with that id.');
  return scenario.id;
}

/** What an admin sees of a door: never its password's hash. */
function publicDoor(row) {
  if (!row) return null;
  const scenario = scenarios.scenarioOf(row.scenario);
  return {
    id: row.id,
    name: row.name,
    scenario: row.scenario,
    scenarioTitle: scenario ? scenario.title : null,
    poolSize: row.pool_size,
    leaseMinutes: row.lease_minutes,
    enabled: row.enabled,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function create(pool, body = {}, { actorId }) {
  const name = await readName(pool, body.name);
  const scenario = readScenario(body.scenario);
  const password = readPassword(body.password);
  const poolSize = body.poolSize == null ? 1 : readPoolSize(body.poolSize);
  const leaseMinutes = body.leaseMinutes == null ? 90 : readLease(body.leaseMinutes);
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  try {
    const { rows: [row] } = await pool.query(
      `INSERT INTO demo_doors (name, scenario, password_hash, pool_size, lease_minutes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [name, scenario, hash, poolSize, leaseMinutes, actorId]);
    return publicDoor(row);
  } catch (err) {
    if (err && err.code === '23505') fail(409, 'name_taken', 'There is already a door with that name.');
    throw err;
  }
}

async function update(pool, id, body = {}) {
  const hash = body.password !== undefined ? await bcrypt.hash(readPassword(body.password), BCRYPT_COST) : null;
  const poolSize = body.poolSize !== undefined ? readPoolSize(body.poolSize) : null;
  const leaseMinutes = body.leaseMinutes !== undefined ? readLease(body.leaseMinutes) : null;
  const enabled = body.enabled !== undefined ? body.enabled === true : null;
  const scenario = body.scenario !== undefined ? readScenario(body.scenario) : null;
  if ([hash, poolSize, leaseMinutes, enabled, scenario].every((v) => v === null)) fail(400, 'nothing_to_change', 'Nothing to change.');
  const { rows: [row] } = await pool.query(
    `UPDATE demo_doors
        SET password_hash = COALESCE($2::text, password_hash),
            pool_size = COALESCE($3::int, pool_size),
            lease_minutes = COALESCE($4::int, lease_minutes),
            enabled = COALESCE($5::boolean, enabled),
            scenario = COALESCE($6::text, scenario),
            updated_at = NOW()
      WHERE id = $1 RETURNING *`,
    [Number(id), hash, poolSize, leaseMinutes, enabled, scenario]);
  if (!row) fail(404, 'not_found', 'There is no such door.');
  return publicDoor(row);
}

async function list(pool) {
  const { rows } = await pool.query('SELECT * FROM demo_doors ORDER BY id');
  return rows.map(publicDoor);
}

module.exports = {
  DoorError, couldBeDoor, findOpen, opens, create, update, list, publicDoor, normalName,
  MIN_PASSWORD,
};
