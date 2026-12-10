'use strict';
// node --test runtime/wasm/runner/analyzer/analyze.test.js (after npm ci here).
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('./analyze.js');

const one = (src) => analyze({ files: { 'functions/f.js': src } }).warnings;

test('two writes outside db.tx warn, naming the file and the lines', () => {
  const w = one(`export default async (input, ctx) => {
  await ctx.db.query('INSERT INTO a (x) VALUES ($1)', [1]);
  await ctx.db.query(\`UPDATE b SET n = n - 1 WHERE id = \${'$'}1\`, [2]);
};`);
  assert.strictEqual(w.length, 1);
  assert.match(w[0], /^functions\/f\.js: 2 writes outside db\.tx \(lines 2, 3\)/);
});

test('writes inside db.tx, reads, one write and a writing WITH', () => {
  assert.deepStrictEqual(one(`export default async (i, ctx) => {
  const { rows } = await ctx.db.query('SELECT 1');
  await ctx.db.tx(async (tx) => {
    await tx.query('INSERT INTO a VALUES (1)');
    await tx.query('DELETE FROM b');
  });
  await ctx.db.query('UPDATE c SET x = 1');
};`), []);
  assert.strictEqual(one(`module.exports = async (i, { db }) => {
  await db.query('/* note */ WITH x AS (SELECT 1) INSERT INTO a SELECT * FROM x');
  await db.query('merge into a using b on true when matched then do nothing');
};`).length, 1);
  assert.deepStrictEqual(one('this is not javascript'), []);
});
