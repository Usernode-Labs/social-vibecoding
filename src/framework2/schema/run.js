'use strict';

// The one place this generator sends SQL: every statement it runs is built
// from checked names and literals (names.js), or is one of its own fixed
// texts, and goes through here on a node-postgres client the caller owns.

async function run(client, sql, params) {
  return params === undefined ? client.query(sql) : client.query(sql, params);
}

module.exports = { run };
