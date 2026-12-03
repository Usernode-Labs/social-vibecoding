'use strict';

// tests/lib/legacy-script.js: one compile per text, a fresh context per run.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { legacyScript, legacyFile, legacySource } = require('./lib/legacy-script');

test('the same parts give the same compiled script, without joining them again', () => {
  const SRC = 'var counter = (typeof counter === "number" ? counter : 0) + 1;';
  const a = legacyScript(SRC, '\n;globalThis.out = counter;');
  assert.equal(legacyScript(SRC, '\n;globalThis.out = counter;'), a);
  assert.notEqual(legacyScript(SRC, '\n;globalThis.other = counter;'), a, 'another suffix is another script');
  assert.notEqual(legacyScript(SRC), a, 'and so is no suffix');
});

test('each context still gets its own globals: only the compiled code is shared', () => {
  const script = legacyScript('var counter = (typeof counter === "number" ? counter : 0) + 1;', '\n;globalThis.out = counter;');
  const one = vm.createContext({});
  const two = vm.createContext({});
  script.runInContext(one);
  script.runInContext(one);
  script.runInContext(two);
  assert.equal(one.out, 2, 'state carries within a context');
  assert.equal(two.out, 1, 'never across contexts');
});

test('a text that does not compile throws every time and is never cached', () => {
  assert.throws(() => legacyScript('var = ;'), SyntaxError);
  assert.throws(() => legacyScript('var = ;'), SyntaxError);
  assert.throws(() => legacyScript(42), TypeError);
});

test('legacyFile reads a repository file once and compiles it once', () => {
  const src = legacySource('public/js/merge-status.js');
  assert.equal(legacySource('public/js/merge-status.js'), src, 'the same string, read once');
  const script = legacyFile('public/js/merge-status.js', '\n;globalThis.__MS = MergeStatus;');
  assert.equal(legacyFile('public/js/merge-status.js', '\n;globalThis.__MS = MergeStatus;'), script);
  assert.equal(legacyScript(src, '\n;globalThis.__MS = MergeStatus;'), script, 'the file\'s text and its parts are one key');
  const ctx = vm.createContext({ window: {}, console });
  ctx.window = ctx;
  script.runInContext(ctx);
  assert.equal(typeof ctx.__MS, 'object');
});
