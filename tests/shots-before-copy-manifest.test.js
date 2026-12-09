'use strict';

// The before & after shots runner writes the change's own staging seeds into
// the BEFORE copy from the AFTER copy's image (src/db/seed-other-copy.js,
// scripts/shots-before-seeds.js). seedSelfApp writes the self-app row from
// the running checkout's dapp.json (its name, icon, governance and topics)
// and GIT_SHA, so run there it wrote the head revision's manifest into the
// before copy: a change to dapp.json's topics or name showed in the before
// shots too (found building PR #7552). The before copy's own boot has
// already run seedSelfApp from the base revision, so the runner leaves it
// out (`ownCopyOnly`) and the before copy keeps the base's own manifest.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { STAGING_SEEDS, runStagingSeeds } = require('../src/db/migrate');
const { runSeedWithOutcome } = require('../src/db/staging-seed-outcome');

const HEAD_MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'dapp.json'), 'utf8'));
const CONFIG = { selfAppSlug: 'usernode-2d5619', platformRepoUrl: 'https://github.com/Usernode-Labs/social-vibecoding' };

// A database that holds one apps row, as the base revision's boot wrote it,
// and applies the self-app upsert the way PostgreSQL would.
function copyWithBaseRow() {
  const row = {
    slug: CONFIG.selfAppSlug, name: 'Homeroom (base)', main_sha: 'b'.repeat(40),
    manifest_snapshot: { name: 'Homeroom (base)', topics: [{ handle: 'base-topic' }] },
  };
  const statements = [];
  const pool = {
    async query(sql, params = []) {
      statements.push(String(sql));
      if (/INSERT INTO apps/.test(sql)) {
        row.main_sha = params[2] || row.main_sha;
        row.manifest_snapshot = JSON.parse(params[3]);
        // No row back, so the name, icon, governance and topics reconciles
        // that follow are not reached by this fake.
        return { rows: [], rowCount: 1, command: 'INSERT' };
      }
      return { rows: [], rowCount: 0, command: 'SELECT' };
    },
  };
  return { row, pool, statements };
}

const selfApp = STAGING_SEEDS.find((entry) => entry.name === 'seedSelfApp');

test('the seed that writes the running revision\'s manifest is the copy\'s own', () => {
  assert.ok(selfApp, 'seedSelfApp is a staging seed');
  assert.equal(selfApp.ownCopyOnly, true);
});

test('the before copy keeps the base\'s own manifest when the change\'s seeds are written to it', async () => {
  const previousSha = process.env.GIT_SHA;
  process.env.GIT_SHA = 'a'.repeat(40);
  try {
    // The runner's path (seed-other-copy.js): every seed through `each`.
    const before = copyWithBaseRow();
    const ran = [];
    await runStagingSeeds(null, CONFIG, {
      seeds: [selfApp],
      each: async (entry) => { ran.push(entry.name); await runSeedWithOutcome(entry, before.pool, CONFIG); },
    });
    assert.deepEqual(ran, []);
    assert.equal(before.statements.some((sql) => /INSERT INTO apps/.test(sql)), false);
    assert.equal(before.row.name, 'Homeroom (base)');
    assert.equal(before.row.main_sha, 'b'.repeat(40));
    assert.deepEqual(before.row.manifest_snapshot.topics, [{ handle: 'base-topic' }]);

    // A copy's own boot still writes its own revision's manifest and commit.
    const own = copyWithBaseRow();
    await runSeedWithOutcome(selfApp, own.pool, CONFIG);
    assert.equal(own.row.main_sha, 'a'.repeat(40));
    assert.equal(own.row.manifest_snapshot.name, HEAD_MANIFEST.name ?? null);
  } finally {
    if (previousSha === undefined) delete process.env.GIT_SHA;
    else process.env.GIT_SHA = previousSha;
  }
});
