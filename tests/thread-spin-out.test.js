'use strict';

// 1 Dec 2026: a change still open when its request closes goes on in a
// thread of its own (services/thread-spin-out.js; the database half is
// tests/thread-spin-out-postgres.test.js). This holds the wiring: the sweep
// that runs it, the closes that still reach a change that went on, the two
// pages' words, and the change page's line back to its request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('the thread-moves clock runs the spin-out after its moves, and every close of a request reaches it', () => {
  const moves = read('src/services/thread-moves.js');
  assert.match(moves, /if \(deps\.spinOut !== false\) await require\('\.\/thread-spin-out'\)\.spinOutClosed\(pool\);\s*return \{ applied, refused: refused \|\| 0 \};/);
  const spin = read('src/services/thread-spin-out.js');
  // Only what is still in play moves; never a merged change, never a thread already spun out.
  assert.match(spin, /WHERE s\.status IN \('active', 'paused', 'promoted'\)/);
  assert.match(spin, /AND t\.merged_into IS NULL AND t\.spun_out_of IS NULL/);
  assert.match(spin, /AND r\.state = 'closed'/);
  // Checked again under the row's lock, in its own transaction.
  assert.match(spin, /FROM chat_sessions WHERE id = \$1 FOR UPDATE/);
  assert.match(spin, /await client\.query\('BEGIN'\);[\s\S]*await client\.query\('COMMIT'\);/);
  // It writes no line anywhere: the pages say what happened.
  assert.doesNotMatch(spin, /sendSystemMessage/);
  // A rival that went on before its close vote's work ran still loses to it.
  const threads = read('src/services/threads.js');
  assert.equal((threads.match(/thread_id IN \(SELECT id FROM threads WHERE spun_out_of = \$[12]\)/g) || []).length, 2);
  assert.match(threads, /\.\.\.\(await require\('\.\/thread-spin-out'\)\.spinOutFacts\(db, \{ thread, viewerId \}\)\),/);
});

test('a spun-out change stays home when it is relinked (the migration)', () => {
  const sql = read('src/db/migrations/request-closed-changes-spin-out.sql');
  assert.match(sql, /ALTER TABLE threads ADD COLUMN IF NOT EXISTS spun_out_of BIGINT REFERENCES threads\(id\) ON DELETE SET NULL;/);
  assert.match(sql, /IF EXISTS \(SELECT 1 FROM threads t WHERE t\.id = p_session\.thread_id AND t\.spun_out_of IS NOT NULL\) THEN\s*RETURN TRUE;/);
  const manifest = JSON.parse(read('src/db/migrations/manifest.json'));
  assert.ok(manifest.migrations.some((m) => m.id === 'request-closed-changes-spin-out'));
});

test("the change's own page says which request it was for, and links to it", () => {
  const items = read('frontend/src/features/dev-board/topic/thread-items.tsx');
  assert.match(items, /const spunOutOf = data && here\.type === 'change' \? data\.spunOutOf \|\| null : null;/);
  assert.match(items, /id=\{date \? 'project:topic\.thread\.spunOutOf' : 'project:topic\.thread\.spunOutOfOpen'\}/);
  assert.match(items, /openTopic\(\{ kind: 'issue', id: of\.number \}\);/);
  assert.match(items, /data-thread-spun-out-of=\{of\.number\}/);
  assert.equal(
    message('project:topic.thread.spunOutOf', { number: 7081, date: 'Nov 26' }),
    'This change was made for <0>#7081</0>, which closed on Nov 26. It goes on here, in its own thread.',
  );
  assert.equal(message('project:topic.rail.spunOutPr', { number: 7082 }), 'Change PR 7082 goes on in its own thread');
});
