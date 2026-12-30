'use strict';

// The platform's own tables in every new-framework database (contract
// section 4; B5, B8, B11), made by the schema step as the owner, each
// statement idempotent:
//
//   _ops              a stored answer per (operation, statement) (B5): the
//                     data service reads and writes it as <db>_fn and prunes
//                     it after an hour; `user_id` lets an erasure find a
//                     person's answers (B10). Marked staging:private (B11):
//                     it holds what statements returned, private rows too.
//   _homeroom_schema  what the schema step did (B8): one row per step, the
//                     release's normalized declarations on a `switch` row,
//                     one row per kept table or column, one per data
//                     migration statement and file. Owner's; <db>_mig (the
//                     data service's `migrate` scope) may read it and add a
//                     statement's record in the statement's own transaction
//                     (runtime/wasm/dsvc fw.rs: ('migrate', decl, seq, stmt)),
//                     which its unique key refuses twice and its guard
//                     trigger lets carry nothing else; the roles that serve
//                     requests have no grant on it.
//   _homeroom_zones   the zone names a `zone` column accepts (zones.js).
//   _homeroom_rooms   a room's saved state, by the room's name and its row
//                     (runtime/wasm/dsvc room.rs). `gen` goes up each time a
//                     runner takes the room over, and a save names the one it
//                     took, so a runner that lost the room cannot write it.
//   _homeroom_room_people  each person's key in a room: a random name for
//                     them, so a state never holds who they are, and an
//                     erasure (B10) that deletes the row leaves a key that
//                     belongs to nobody. Both are the data service's alone
//                     and marked staging:private: a preview's rooms start empty.
//
// Two trigger functions, run as the role writing (so each of them reads
// _homeroom_zones): `_homeroom_touch` keeps updated_at, and
// `_homeroom_zone` stores a zone column's canonical name, leaving an
// unknown name as sent so its foreign key refuses it (B8).
//
// `_homeroom_row_gone` runs as the owner too: a deleted row takes with it the
// state and keys of its rooms, named by the trigger's arguments.
//
// A third, `_homeroom_owner_entry`, runs as the owner: when a shared row is
// added, its owner goes on the row's people (`<table>_people`, named by the
// trigger's argument) with the role `owner`, a value that only it writes
// (model.js, sharedRules), so a person's request cannot.

const N = require('./names');

function bootstrapStatements() {
  const ops = N.table(N.OPS);
  const schema = N.table(N.SCHEMA);
  const zones = N.table(N.ZONES);
  const rooms = N.table(N.ROOMS);
  const roomPeople = N.table(N.ROOM_PEOPLE);
  return [
    `CREATE COLLATION IF NOT EXISTS public.${N.ident(N.NATURAL)} (provider = icu, locale = 'und-u-kn')`,
    `CREATE TABLE IF NOT EXISTS ${schema} (
  "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "kind" text NOT NULL,
  "release" bigint,
  "decl" text,
  "name" text,
  "seq" integer,
  "stmt" text,
  "sql" text,
  "declarations" jsonb,
  "detail" jsonb,
  "at" timestamptz NOT NULL DEFAULT pg_catalog.now()
)`,
    // The data service's record of a migration statement (runtime/wasm/dsvc
    // fw.rs MIGRATE_PUT: kind 'migrate', decl, seq, stmt), once per statement.
    `CREATE UNIQUE INDEX IF NOT EXISTS "_homeroom_schema_migrate" ON ${schema} ("decl", "seq") WHERE "kind" = 'migrate'`,
    `CREATE TABLE IF NOT EXISTS ${ops} (
  "op" text NOT NULL,
  "seq" integer NOT NULL,
  "user_id" bigint,
  "stmt" text,
  "reply" text,
  "at" timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY ("op", "seq")
)`,
    `CREATE INDEX IF NOT EXISTS "_ops_user_id" ON ${ops} ("user_id")`,
    `CREATE INDEX IF NOT EXISTS "_ops_at" ON ${ops} ("at")`,
    `COMMENT ON TABLE ${ops} IS 'staging:private'`,
    `CREATE TABLE IF NOT EXISTS ${zones} ("name" text PRIMARY KEY, "canonical" text NOT NULL)`,
    // Room to spare on each page: a save rewrites its row in place, once a second.
    `CREATE TABLE IF NOT EXISTS ${rooms} (
  "room" text NOT NULL,
  "row" bigint NOT NULL,
  "gen" bigint NOT NULL,
  "version" integer,
  "state" text,
  "at" timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY ("room", "row")
) WITH (fillfactor = 50)`,
    `COMMENT ON TABLE ${rooms} IS 'staging:private'`,
    `CREATE TABLE IF NOT EXISTS ${roomPeople} (
  "room" text NOT NULL,
  "row" bigint NOT NULL,
  "user_id" bigint NOT NULL,
  "key" text NOT NULL,
  PRIMARY KEY ("room", "row", "user_id")
)`,
    `CREATE INDEX IF NOT EXISTS "_homeroom_room_people_user_id" ON ${roomPeople} ("user_id")`,
    `COMMENT ON TABLE ${roomPeople} IS 'staging:private'`,
    `CREATE OR REPLACE FUNCTION public."_homeroom_touch"() RETURNS trigger LANGUAGE plpgsql AS $touch$
BEGIN
  NEW."updated_at" := pg_catalog.now();
  RETURN NEW;
END $touch$`,
    `CREATE OR REPLACE FUNCTION public."_homeroom_zone"() RETURNS trigger LANGUAGE plpgsql AS $zone$
DECLARE
  c text;
  v text;
  k text;
  patch jsonb := '{}';
BEGIN
  FOREACH c IN ARRAY TG_ARGV LOOP
    v := pg_catalog.to_jsonb(NEW) OPERATOR(pg_catalog.->>) c;
    IF v IS NOT NULL THEN
      k := (SELECT z."canonical" FROM public."_homeroom_zones" z WHERE z."name" OPERATOR(pg_catalog.=) v);
      IF k IS NOT NULL AND k OPERATOR(pg_catalog.<>) v THEN
        patch := patch OPERATOR(pg_catalog.||) pg_catalog.jsonb_build_object(c, k);
      END IF;
    END IF;
  END LOOP;
  IF patch OPERATOR(pg_catalog.<>) '{}'::jsonb THEN
    NEW := pg_catalog.jsonb_populate_record(NEW, patch);
  END IF;
  RETURN NEW;
END $zone$`,
    `CREATE OR REPLACE FUNCTION public."_homeroom_owner_entry"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $owner$
BEGIN
  IF NEW."owner_id" IS NOT NULL THEN
    EXECUTE pg_catalog.format('INSERT INTO public.%I ("owner_id", "row", "person", "role") VALUES ($1, $2, $1, ''owner'')', TG_ARGV[0])
      USING NEW."owner_id", NEW."id";
  END IF;
  RETURN NULL;
END $owner$`,
    `CREATE OR REPLACE FUNCTION public."_homeroom_row_gone"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $gone$
BEGIN
  DELETE FROM ${rooms} r WHERE r."room" = ANY (TG_ARGV) AND r."row" = OLD."id";
  DELETE FROM ${roomPeople} p WHERE p."room" = ANY (TG_ARGV) AND p."row" = OLD."id";
  RETURN NULL;
END $gone$`,
    // <db>_mig may add a statement's record and nothing else: every other
    // kind (a switch with its declarations, a kept table, a finished file)
    // is the schema step's, written as the owner, so a data migration
    // cannot write a record that changes what a later step does.
    `CREATE OR REPLACE FUNCTION public."_homeroom_schema_guard"() RETURNS trigger LANGUAGE plpgsql AS $guard$
BEGIN
  IF NOT pg_catalog.pg_has_role(CURRENT_USER, (SELECT c."relowner" FROM pg_catalog.pg_class c WHERE c."oid" OPERATOR(pg_catalog.=) TG_RELID), 'USAGE')
     AND (NEW."kind" IS DISTINCT FROM 'migrate' OR NEW."release" IS NOT NULL OR NEW."name" IS NOT NULL OR NEW."sql" IS NOT NULL
          OR NEW."declarations" IS NOT NULL OR NEW."detail" IS NOT NULL) THEN
    RAISE EXCEPTION 'only a data migration statement''s record may be written here' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $guard$`,
    `CREATE OR REPLACE TRIGGER "hr_guard" BEFORE INSERT ON ${schema} FOR EACH ROW EXECUTE FUNCTION public."_homeroom_schema_guard"()`,
    `REVOKE ALL ON FUNCTION public."_homeroom_touch"() FROM PUBLIC`,
    `REVOKE ALL ON FUNCTION public."_homeroom_zone"() FROM PUBLIC`,
    `REVOKE ALL ON FUNCTION public."_homeroom_schema_guard"() FROM PUBLIC`,
    `REVOKE ALL ON FUNCTION public."_homeroom_owner_entry"() FROM PUBLIC`,
    `REVOKE ALL ON FUNCTION public."_homeroom_row_gone"() FROM PUBLIC`,
  ];
}

/**
 * The platform tables' grants (B3, B11), written again at every switch.
 * `rooms`: false for a copy of a database made before it had rooms' tables.
 */
function grantStatements(db, { rooms = true } = {}) {
  const r = N.roles(db);
  const fn = N.ident(r.fn);
  const tbl = N.ident(r.tbl);
  const call = N.ident(r.call);
  const mig = N.ident(r.mig);
  // <db>_mig holds what <db>_fn holds, and the migration records (contract
  // section 4); no role that serves requests has a grant on
  // _homeroom_schema, and <db>_tbl and <db>_call have none on _ops: a stored
  // answer is the data service's, never a statement's of the app.
  return [
    `REVOKE ALL ON ${N.table(N.OPS)}, ${N.table(N.SCHEMA)}, ${N.table(N.ZONES)} FROM PUBLIC, ${N.servingRoles(db)}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${N.table(N.OPS)} TO ${fn}, ${mig}`,
    `GRANT SELECT ON ${N.table(N.ZONES)} TO ${fn}, ${tbl}, ${call}, ${mig}`,
    `GRANT SELECT, INSERT ON ${N.table(N.SCHEMA)} TO ${mig}`,
    ...(rooms ? [
      `REVOKE ALL ON ${N.table(N.ROOMS)}, ${N.table(N.ROOM_PEOPLE)} FROM PUBLIC, ${N.servingRoles(db)}`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${N.table(N.ROOMS)}, ${N.table(N.ROOM_PEOPLE)} TO ${fn}`,
    ] : []),
  ];
}

/**
 * Fill `_homeroom_zones` from the server's list and the shipped links
 * ($1: a JSON array of [name, canonical], zones.zoneRows), then rewrite the
 * stored names of every zone column whose canonical name changed.
 */
const ZONES_FILL_SQL = `INSERT INTO public."_homeroom_zones" ("name", "canonical")
SELECT z->>0, z->>1 FROM pg_catalog.jsonb_array_elements($1::jsonb) z
ON CONFLICT ("name") DO UPDATE SET "canonical" = EXCLUDED."canonical"
 WHERE "_homeroom_zones"."canonical" IS DISTINCT FROM EXCLUDED."canonical"`;

function zoneRewriteStatement(tableName, column) {
  const c = N.ident(column);
  return `UPDATE ${N.table(tableName)} t SET ${c} = z."canonical" FROM ${N.table(N.ZONES)} z
 WHERE t.${c} = z."name" AND z."canonical" <> z."name"`;
}

module.exports = { bootstrapStatements, grantStatements, ZONES_FILL_SQL, zoneRewriteStatement };
