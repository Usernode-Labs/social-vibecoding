'use strict';

// Server functions as they are read from a project's files
// (src/framework2/server-functions.js): nothing in them is run.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readDeclarations, readFunctions, stub } = require('../src/framework2/server-functions');

const MANIFEST = { tables: {
  tools: { preset: 'owner', columns: { name: { type: 'text' } } },
  loans: { preset: 'owner', viaFunctions: ['add'], columns: { tool: { type: 'ref', to: 'tools', required: true } } },
} };
const HEAD = "import { serverFunction, type Context } from 'homeroom/server';\n";
const project = (files) => [Object.keys(files), (p) => files[p]];
const read = (files, manifest = MANIFEST) => readDeclarations(manifest, ...project(files));
const problems = (source, manifest) => read({ 'src/loans.server.ts': source }, manifest).problems;

const LOANS = `${HEAD}import { left } from './limits';
export type Loan = { id: number };
export interface Asked { tool: number }
const LIMIT: number = 3;
async function count(db: Context['db']) { return LIMIT - left; }

export const borrow = serverFunction({
  input: { tool: { type: 'ref', to: 'tools', required: true }, days: { type: 'int', min: -1, max: 14 }, why: \`text\` } as const,
  allow: { loans: ['add'] },
  async run({ tool }: Asked, { db }) { return count(db); },
}), giveBack = serverFunction({ call: 'admin', run: () => null });
`;

test('functions are read from .server.ts files, with their types stripped', () => {
  const got = read({
    'src/loans.server.ts': LOANS, 'src/loans.ts': 'export const borrow = 1;',
    'src/routes/votes.server.ts': `${HEAD}export const vote = serverFunction({ async run() {} });`,
    'tests/x.server.ts': 'not read', 'src/a.server.js': 'not read',
  });
  assert.equal(got.ok, true, JSON.stringify(got.problems));
  assert.deepEqual(got.files, { borrow: 'src/loans.server.ts', giveBack: 'src/loans.server.ts', vote: 'src/routes/votes.server.ts' });
  const { borrow, giveBack, vote } = got.declarations.functions;
  assert.deepEqual(borrow.allow, { loans: ['add'] });
  assert.deepEqual(borrow.input.tool, { required: true, to: 'tools', type: 'ref' });
  assert.deepEqual(borrow.input.days, { max: 14, min: -1, required: false, type: 'int' });
  assert.equal(borrow.input.why.type, 'text');
  assert.equal(giveBack.call, 'admin');
  assert.deepEqual(vote, { call: 'members', input: {} });
});

test('a project with none declares what its dapp.json does', () => {
  const got = read({ 'src/main.tsx': '' });
  assert.deepEqual([got.ok, got.files, got.declarations.functions], [true, {}, {}]);
});

test('rights and parameters are plain values, read without running the file', () => {
  const at = (definition) => problems(`${HEAD}const RIGHTS = ['add'];\nexport const f = serverFunction({ ${definition}, run() {} });`);
  for (const definition of ['allow: { loans: RIGHTS }', 'allow: rights()', 'input: { ...RIGHTS }', 'input: { [RIGHTS]: "int" }', 'allow: { loans: [`${RIGHTS}`] }']) {
    const [problem, ...rest] = at(definition);
    assert.match(problem, /^src\/loans\.server\.ts:3: f's (allow|input) is written out/, definition);
    assert.deepEqual(rest, []);
  }
  assert.deepEqual(at('alow: {}'), ['src/loans.server.ts:3: alow is not a key of a server function (input, allow, call, run).']);
  assert.deepEqual(problems(`${HEAD}export const f = serverFunction({ call: 'admin' });`), ['src/loans.server.ts:2: f has no run.']);
});

test('a .server.ts file exports server functions and types, nothing else', () => {
  for (const line of [
    'export const LIMIT = 3;', 'export function help() {}', 'export default serverFunction({ run() {} });', "export * from './other';",
    'const f = serverFunction({ run() {} }); export { f };', 'export let f = serverFunction({ run() {} });', 'export const f = other({ run() {} });',
  ]) {
    assert.match(problems(HEAD + line)[0], /^src\/loans\.server\.ts:2: a \.server\.ts file exports only server functions/, line);
  }
  assert.match(problems(`${HEAD}export type A = string;`)[0], /exports no server function/);
  assert.match(problems(`import { db } from 'homeroom/server';\n`)[0], /is all there is to import/);
  assert.match(problems('export const = 1')[0], /^src\/loans\.server\.ts: cannot be read \(/);
  assert.match(problems('enum A { B }')[0], /cannot be read \(TypeScript enum/);
});

test('one name is one function, and dapp.json declares none', () => {
  const one = `${HEAD}export const f = serverFunction({ run() {} });`;
  assert.match(readFunctions(...project({ 'src/a.server.ts': one, 'src/b.server.ts': one })).problems[0],
    /^src\/b\.server\.ts: src\/a\.server\.ts has a server function named f too\./);
  assert.match(problems(one, { ...MANIFEST, functions: {} })[0], /^dapp\.json functions: leave this out\./);
});

test('what the declarations refuse is said of the file it is written in', () => {
  assert.deepEqual(problems(`${HEAD}export const f = serverFunction({ allow: { gone: ['add'] }, run() {} });`),
    ['src/loans.server.ts f.allow.gone: "gone" is not a declared table']);
  assert.match(problems('', { tables: { x: {} } })[0], /exports no server function/);
  assert.match(read({}, { tables: { x: { columns: 1 } } }).problems[0], /^dapp\.json tables\.x/);
});

test('the frontend gets calls by name, and none of the code', () => {
  const code = stub('src/loans.server.ts', LOANS);
  assert.deepEqual(code.trim().split('\n'), [
    'export const borrow = (input) => window.homeroom.call("borrow", input);',
    'export const giveBack = (input) => window.homeroom.call("giveBack", input);',
  ]);
  assert.throws(() => stub('src/loans.server.ts', 'export const a = 1;'), /exports only server functions/);
});
