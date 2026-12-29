'use strict';

const dbManager = require('../services/db-manager');
const production = require('../services/wasm-production');
const previews = require('../services/wasm-previews');
const S = require('../framework2/schema');
const { run } = require('../framework2/schema/run');
const data = require('./data-client');

// Work from the registered app and serving previews. Names are derived or
// checked before selecting an administrative connection to either server.
async function databases(pool, appId = null) {
  const { rows } = await pool.query(
    `SELECT a.id, a.slug, NULL::integer AS session, NULL::text AS twin FROM apps a
       WHERE a.framework = 2 AND ($1::integer IS NULL OR a.id = $1)
     UNION ALL
     SELECT a.id, a.slug, s.id, s.wasm_twin->>'db' FROM apps a JOIN chat_sessions s ON s.app_id = a.id
       WHERE a.framework = 2 AND s.release_seq IS NOT NULL AND ($1::integer IS NULL OR a.id = $1)
     UNION ALL
     SELECT app_id, NULL, session_id, draft_db FROM first_build_drafts
       WHERE cleaned_at IS NULL AND ready_at IS NOT NULL AND ($1::integer IS NULL OR app_id = $1)
     ORDER BY id, session NULLS FIRST`, [appId]);
  return rows.map(({ id, slug, session, twin }) => {
    const db = session == null ? production.productionDb(slug) : twin;
    if (session == null ? !production.isProductionDb(db) : !previews.isTwinDb(db)) throw new Error('Invalid framework 2 database');
    return { appId: id, sessionId: session, db, server: session == null ? dbManager.PRIMARY_SERVER : dbManager.PREVIEW_SERVER };
  });
}

async function visit(target, fn) {
  try {
    await dbManager.withAdminClient(target.db, async (client) => {
      const { rows: [r] } = await run(client, `SELECT to_regclass('public._homeroom_schema') IS NOT NULL AS prepared`);
      if (r.prepared) await fn(client);
    }, { server: target.server });
  } catch (err) {
    // A new app can have no database yet; a preview can retire after enumeration.
    if (err.code !== '3D000' || await dbManager.databaseExists(target.db, { strict: true })) throw err;
  }
}

async function erasePerson(pool, config, appId, userId) {
  for (const target of await databases(pool, appId)) {
    await visit(target, (client) => S.apply.asOwner(client, target.db, async () => {
      await run(client, 'BEGIN');
      try {
        await run(client, 'LOCK TABLE public."_homeroom_schema" IN SHARE MODE');
        const { rows: [serving] } = await run(client, `SELECT declarations, decl FROM public."_homeroom_schema"
          WHERE kind = 'switch' ORDER BY id DESC LIMIT 1`);
        const kept = await S.personData.readKept(client);
        const statements = S.personData.eraseStatements(serving?.declarations || { tables: {} }, kept);
        for (const { sql } of statements.kept) await run(client, sql, [userId]);
        if (serving) await data.erase(config, target, statements.live, userId, serving.decl);
        await run(client, 'COMMIT');
      } catch (err) {
        await run(client, 'ROLLBACK');
        throw err;
      }
    }));
  }
}

/** `work(client, target)` in every app's database, one that fails holding back no other. */
async function everywhere(pool, shouldStop, what, work) {
  if (process.env.USERNODE_ENV === 'staging') return;
  const errors = [];
  for (const target of await databases(pool)) {
    if (shouldStop()) break;
    try {
      await visit(target, (client) => work(client, target));
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, `${what} failed for ${errors.length} databases`);
}

const expireKept = (pool, shouldStop = () => false) => everywhere(pool, shouldStop, 'Kept-data cleanup',
  (client, { db }) => S.apply.removeExpiredKept(client, { db }));

/** Lets visitors read what every member reads, in the databases made before they could (schema/apply.js). */
const openToVisitors = (pool, shouldStop = () => false) => everywhere(pool, shouldStop, 'Opening to visitors',
  (client, { db }) => S.apply.openToVisitors(client, { db }));

module.exports = { erasePerson, expireKept, openToVisitors };
