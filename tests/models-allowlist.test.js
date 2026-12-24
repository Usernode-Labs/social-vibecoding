// Tests for the model allowlist (src/services/models.js). Locks in the
// resolve() fallback contract (a genuinely unknown model id — including
// the now-removed Haiku 4.5 — coerces to DEFAULT_MODEL, Opus 5.6), the
// exact set list() exposes to GET /api/models after the #800 Haiku
// removal, and the presence of the selector's `changeSize` guidance on
// every entry.
//
// Run with: node --test tests/models-allowlist.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('../src/services/models');

test('Fable 5.1 is an allowed model', () => {
  assert.equal(models.isAllowed('claude-fable-5-1'), true);
});

test('an allowed Fable 5.1 selection resolves to itself', () => {
  assert.equal(models.resolve('claude-fable-5-1'), 'claude-fable-5-1');
});

test('an unknown model id resolves to the default model (Opus 5.6)', () => {
  assert.equal(models.resolve('claude-nope'), 'claude-opus-5-6');
});

// Opus 5.6 replaced Opus 5.5, which replaced Opus 5 (#2818). A stored pick
// of a retired id is no longer allowed, and resolves to the Opus offered now
// BY NAME and in one step, so the mapping does not depend on which model
// happens to be the default.
test('the retired Opus ids resolve to Opus 5.6 (#2818)', () => {
  for (const retired of ['claude-opus-5', 'claude-opus-5-5']) {
    assert.equal(models.isAllowed(retired), false);
    assert.equal(models.resolve(retired), 'claude-opus-5-6');
    assert.equal(models.RETIRED_MODELS[retired], 'claude-opus-5-6');
  }
  assert.equal(models.DEFAULT_MODEL, 'claude-opus-5-6');
  for (const successor of Object.values(models.RETIRED_MODELS)) {
    assert.equal(models.isAllowed(successor), true, `${successor} must be offered`);
  }
});

// #3579: the Sonnets, the same way. The picker offers 5.6 only; a session,
// browser or setting that saved an older one runs on 5.6.
test('the retired Sonnet ids resolve to Sonnet 5.6 (#3579)', () => {
  assert.equal(models.isAllowed('claude-sonnet-5-6'), true);
  assert.equal(models.resolve('claude-sonnet-5-6'), 'claude-sonnet-5-6');
  for (const retired of ['claude-sonnet-5', 'claude-sonnet-5-5']) {
    assert.equal(models.isAllowed(retired), false);
    assert.equal(models.resolve(retired), 'claude-sonnet-5-6');
    assert.equal(models.RETIRED_MODELS[retired], 'claude-sonnet-5-6');
    assert.equal(models.MODELS[retired], undefined, 'not offered beside its successor');
  }
  assert.equal(models.MODELS['claude-sonnet-5-6'].label, 'Sonnet 5.6');
  assert.equal(models.MODELS['claude-sonnet-5-6'].tier, 'sonnet');
  assert.equal(models.MODELS['claude-sonnet-5-6'].outputCostPerMTok, 10);
});

test('the platform runs no call of its own on a retired model, but the one that was tested on it (#3579)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const llm = require('../src/services/llm');
  assert.equal(llm.WORKSHOP_THEME_MODEL, 'claude-sonnet-5-6');
  assert.equal(llm.PR_METADATA_MODEL, 'claude-sonnet-5-6');
  // A retired id may appear only where it is mapped or priced for recorded
  // history: the RETIRED_MODELS map and RETIRED_PRICING.
  const root = path.join(__dirname, '..');
  const retired = /claude-(?:opus|sonnet)-5(?:[-.]5)?(?![-.\w])/;
  const allowed = {
    'src/services/models.js': /^\s*'claude-(opus|sonnet)-5(?:-5)?': 'claude-\1-5-6',$/,
    'src/services/model-costs.js': /^\s*'claude-(?:opus|sonnet)-5(?:-5)?': \{ inputPricePerMillion: [\d.]+, outputPricePerMillion: [\d.]+, cacheReadPricePerMillion: [\d.]+, cacheWritePricePerMillion: [\d.]+ \},$/,
  };
  const files = [
    'src/services/models.js', 'src/services/llm.js', 'src/services/model-costs.js',
    'src/services/sync-main.js', 'src/services/language-sync.js', 'src/services/user-content-translations.js',
    'src/services/first-version-early-look.js', 'src/services/shots-agent.js', 'src/config.js',
    'frontend/src/lib/platform-models.js', 'worker/run-cc.sh',
  ];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!retired.test(line)) return;
      assert.ok(allowed[file] && allowed[file].test(line), `${file}:${i + 1} still names a retired model: ${line.trim()}`);
    });
  }
  // Who sees and changes a first version's data: chosen on a test of Opus 5.5
  // that has not been run on 5.6 (rules-question.js), and still served.
  assert.equal(require('../src/framework2-creation/rules-question').MODEL, 'claude-opus-5-5');
});

test('the platform LLM default is the picker\'s (#2818); there is no Fable fallback to configure', () => {
  const llm = require('../src/services/llm');
  assert.equal(llm.DEFAULT_MODEL, models.DEFAULT_MODEL);
  // The server-side refusal fallback was a beta of Anthropic's own API. The
  // platform's calls go to OpenRouter since task 2275, so it is gone, and
  // with it every setting #2818 once got wrong.
  for (const gone of ['FALLBACK_MODE', 'FALLBACK_BETA', 'FALLBACK_TARGET_MODEL', 'FABLE_MODEL']) {
    assert.equal(llm[gone], undefined, gone);
  }
});

test('Opus 5.6 and 5.5 are billed at their own $4/$20 rate, and a recorded Opus 5 turn at $5/$25', () => {
  const llm = require('../src/services/llm');
  const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
  for (const id of ['claude-opus-5-6', 'anthropic/claude-opus-5.6', 'claude-opus-5-5']) {
    assert.equal(Math.round(llm.estimateCostCents(usage, id)), 2400, id);
  }
  assert.equal(Math.round(llm.estimateCostCents(usage, 'claude-sonnet-5-6')), 1200);
  assert.equal(Math.round(llm.estimateCostCents(usage, 'claude-opus-5')), 3000);
  assert.equal(models.MODELS['claude-opus-5-6'].outputCostPerMTok, 20);
});

// #800: Haiku 4.5 is no longer user-selectable. The platform still calls
// it directly for titling/estimates, but it must not survive the
// allowlist gate — a stale stored selection has to coerce to the default.
test('Haiku 4.5 is no longer an allowed model (#800)', () => {
  assert.equal(models.isAllowed('claude-haiku-4-5'), false);
  assert.equal(models.resolve('claude-haiku-4-5'), 'claude-opus-5-6');
});

test('list() exposes exactly the three model ids', () => {
  const ids = models.list().map((m) => m.id).sort();
  assert.deepEqual(ids, [
    'claude-fable-5-1',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
  ]);
});

test('every model carries recommended change-size guidance (#800)', () => {
  for (const m of models.list()) {
    assert.ok(m.changeSize, `${m.id} has no changeSize`);
    assert.equal(typeof m.changeSize.short, 'string');
    assert.equal(typeof m.changeSize.long, 'string');
    assert.ok(m.changeSize.short.length > 0, `${m.id} changeSize.short is empty`);
    assert.ok(m.changeSize.long.length > 0, `${m.id} changeSize.long is empty`);
  }
});

test('every model still declares a tier the stats aggregate can key on', () => {
  const tiers = models.list().map((m) => m.tier).sort();
  assert.deepEqual(tiers, ['fable', 'opus', 'sonnet']);
});
