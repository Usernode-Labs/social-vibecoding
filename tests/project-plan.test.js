'use strict';

// #7838: Create plan before Make it. Pins the pure rules and fallbacks of
// services/project-plan.js: option/pick/roadmap caps, the roadmap written
// from the picks alone, the brief and confirmed plan shapes, and both helper
// calls falling back when AI is off or throws.
//
// Run with: node --test tests/project-plan.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const plan = require('../src/services/project-plan');

const IDEA = 'A map of our favorite swimming spots, where friends add a pin, a photo and how cold the water was.';

test('normalizeOptions caps each group, dedupes and drops blanks', () => {
  const out = plan.normalizeOptions({
    purpose: ['  Find a spot  ', 'Find a spot', '', 'A'.repeat(120), 'Log swims', 'Share', 'More', 'Six', 'Seven'],
    audience: ['Friends', 7, null, 'Friends'],
    features: 'not a list',
    look: ['Clean and simple'],
    ideas: ['One', 'Two', 'Three', 'Four', 'Five'],
  });
  assert.deepEqual(out.purpose.slice(0, 2), ['Find a spot', 'A'.repeat(60)]);
  assert.equal(out.purpose.length, 6, 'at most six in a group');
  assert.deepEqual(out.audience, ['Friends']);
  assert.deepEqual(out.features, []);
  assert.deepEqual(out.look, ['Clean and simple']);
  assert.equal(out.ideas.length, 4, 'ideas at most four');
  assert.deepEqual(plan.normalizeOptions(null), { purpose: [], audience: [], features: [], look: [], ideas: [] });
});

test('normalizePicks keeps each group within its caps', () => {
  const picks = plan.normalizePicks({ purpose: ['Find', 'Find', 'Share'], audience: ['Friends'], features: ['Map', 'Photos'], look: [], ideas: [] });
  assert.deepEqual(picks.purpose, ['Find', 'Share']);
  assert.deepEqual(picks.features, ['Map', 'Photos']);
  assert.deepEqual(plan.normalizePicks(null), { purpose: [], audience: [], features: [], look: [], ideas: [] });
});

test('normalizeRoadmap caps every part and is null when everything is empty', () => {
  assert.equal(plan.normalizeRoadmap({ scope: '  ', features: [], look: '', steps: [], result: '' }), null);
  assert.equal(plan.normalizeRoadmap(null), null);
  const big = plan.normalizeRoadmap({
    scope: 's'.repeat(900),
    features: Array.from({ length: 14 }, (_, i) => `Feature ${i} ${'x'.repeat(200)}`),
    look: 'l'.repeat(600),
    steps: Array.from({ length: 12 }, (_, i) => `Step ${i}`),
    result: 'r'.repeat(600),
  });
  assert.equal(big.scope.length, 600);
  assert.equal(big.features.length, 10);
  assert.equal(big.features[0].length, 160);
  assert.equal(big.look.length, 400);
  assert.equal(big.steps.length, 8);
  assert.equal(big.result.length, 400);
});

test('roadmapFromPicks writes every part from the idea, picks and own words', () => {
  const roadmap = plan.roadmapFromPicks({
    brief: IDEA,
    picks: { purpose: ['Find a spot to swim'], audience: ['Friends who swim together'], features: ['Pins on a map'], look: ['Fresh and watery blues'], ideas: ['"Swam here" check-ins'] },
    own: 'Water temperature with the date\nSafety notes',
  });
  assert.match(roadmap.scope, /^A map of our favorite swimming spots/);
  assert.match(roadmap.scope, /Find a spot to swim/);
  assert.match(roadmap.scope, /Friends who swim together/);
  assert.deepEqual(roadmap.features, [
    'Pins on a map',
    '"Swam here" check-ins',
    'Water temperature with the date',
    'Safety notes',
  ]);
  assert.equal(roadmap.look, 'Fresh and watery blues');
  assert.deepEqual(roadmap.steps, roadmap.features.slice(0, 8));
  assert.ok(roadmap.result.length > 0);
  // With no picks at all the idea alone still makes a plan.
  const alone = plan.roadmapFromPicks({ brief: IDEA, picks: null, own: '' });
  assert.ok(alone.scope.length > 0);
});

test('planBrief puts the idea first and fits the brief ceiling', () => {
  const roadmap = plan.roadmapFromPicks({ brief: IDEA, picks: { purpose: ['Find a spot'], audience: [], features: ['Pins on a map'], look: [], ideas: [] } });
  const brief = plan.planBrief(IDEA, roadmap);
  assert.ok(brief.length <= plan.MAX_BRIEF_CHARS);
  assert.ok(brief.startsWith(IDEA));
  assert.match(brief, /The plan its maker confirmed:\nScope: /);
  assert.match(brief, /Core features:\n- Pins on a map/);
  const long = plan.planBrief('Idea. '.repeat(1200), roadmap);
  assert.equal(long.length, plan.MAX_BRIEF_CHARS);
  assert.ok(long.startsWith('Idea. '));
});

test('confirmedPlan is a ready early plan with no questions of its own', () => {
  const roadmap = {
    scope: 'A shared map of swimming spots.',
    features: ['Pins on a map', 'Photos'],
    look: 'Clean and simple.',
    steps: ['Pins on a map', 'Photos'],
    result: 'See every spot.',
  };
  const early = plan.confirmedPlan(roadmap);
  assert.deepEqual(early.bullets, ['Pins on a map', 'Photos']);
  assert.deepEqual(early.questions, []);
  assert.equal(early.fromPlan, true);
  assert.equal(early.model, null);
  assert.match(early.buildNote, /The first version is built from the plan its maker confirmed:/);
  assert.match(early.buildNote, /Scope: A shared map of swimming spots\./);
});

test('roadmapFromPicks has no line as undefined when own is missing', () => {
  const roadmap = plan.roadmapFromPicks({ brief: IDEA, picks: { purpose: ['Find a spot'], audience: [], features: [], look: [], ideas: [] }, own: undefined });
  assert.ok(Array.isArray(roadmap.features));
  assert.equal(roadmap.features.length, 0);
});

test('suggestOptions falls back with no AI or a throwing helper, and normalizes a model reply', async () => {
  const off = await plan.suggestOptions({ name: 'Spots', brief: IDEA, deps: { llm: { isEnabled: () => false } } });
  assert.deepEqual(off, { options: null, source: 'fallback', usage: null, model: null });
  const down = await plan.suggestOptions({
    name: 'Spots', brief: IDEA,
    deps: { llm: { isEnabled: () => true, async generatePlanOptions() { throw new Error('down'); } } },
  });
  assert.equal(down.options, null);
  assert.equal(down.source, 'fallback');
  const ok = await plan.suggestOptions({
    name: 'Spots', brief: IDEA,
    deps: {
      llm: {
        isEnabled: () => true,
        async generatePlanOptions() {
          return { options: { purpose: ['Find a spot', 'Find a spot'], audience: ['Friends'], features: ['Pins'], look: ['Blue'], ideas: ['Check-ins'] }, usage: { input_tokens: 10, output_tokens: 5 }, model: 'm' };
        },
      },
    },
  });
  assert.equal(ok.source, 'model');
  assert.deepEqual(ok.options.purpose, ['Find a spot']);
  assert.deepEqual(ok.usage, { input_tokens: 10, output_tokens: 5 });
  assert.equal(ok.model, 'm');
});

test('writeRoadmap falls back to the picks when AI is off or throws, and keeps an empty model plan as null', async () => {
  const args = { name: 'Spots', brief: IDEA, picks: { features: ['Pins on a map'] }, own: 'Safety notes' };
  const off = await plan.writeRoadmap({ ...args, deps: { llm: { isEnabled: () => false } } });
  assert.equal(off.source, 'fallback');
  assert.deepEqual(off.roadmap.features, ['Pins on a map', 'Safety notes']);
  const down = await plan.writeRoadmap({
    ...args,
    deps: { llm: { isEnabled: () => true, async generatePlanRoadmap() { throw new Error('down'); } } },
  });
  assert.equal(down.source, 'fallback');
  assert.ok(down.roadmap.scope.startsWith('A map of our favorite'));
  const empty = await plan.writeRoadmap({
    ...args,
    deps: {
      llm: {
        isEnabled: () => true,
        async generatePlanRoadmap() { return { roadmap: { scope: '', features: [], look: '', steps: [], result: '' }, usage: { input_tokens: 3 }, model: 'm' }; },
      },
    },
  });
  assert.equal(empty.source, 'model');
  assert.equal(empty.roadmap, null, 'an empty (declined) model plan stays null');
});
