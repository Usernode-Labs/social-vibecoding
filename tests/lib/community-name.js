'use strict';

// For a suite that builds its own few tables: `community_name(app id)`, what a
// query calls a community by, exactly as the migration makes it. It reads
// apps (id, name, community_id, home_app_id) and communities (id, name), so
// run it after both exist.

const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../../src/db/migrations/community-names.sql'), 'utf8');
const [COMMUNITY_NAME_SQL] = migration.match(/CREATE OR REPLACE FUNCTION community_name[\s\S]*?\$\$;/);

module.exports = { COMMUNITY_NAME_SQL };
