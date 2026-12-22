'use strict';

// #7838: the optional Create plan step on the make screen
// (frontend/src/features/first-session/make-plan.tsx and plan-previews.tsx).
// Pinned here:
//   - the fixed fallback options' message ids exist in the English catalog,
//     with valid preview kinds, 2 to 5 per group;
//   - fallbackRoadmap has the five headings in order and the maker's picks;
//   - every preview kind draws, and an unknown kind falls back to spark;
//   - the options view shows the five groups, the own-words box and Skip;
//   - the plan view can be edited, shows Confirm plan until confirmed, then
//     Plan confirmed with Edit and the Make it button passed in;
//   - editing the plan clears confirmation; Write my plan posts the picks.
//
// Run with: node --test tests/first-session-make-plan.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DIR = 'frontend/src/features/first-session';

const ENGLISH_HOOK = { useMessages: () => message, RichMessage: () => null, Message: () => null };
const RUNTIME = { t: message, translate: message, getLanguage: () => 'en' };
const STUBS = { '../../lib/i18n/react': ENGLISH_HOOK, '../../lib/i18n/runtime': RUNTIME };

test('fallback options are 2 to 5 per group, their catalog ids exist, and their preview kinds are drawn', () => {
  const { FALLBACK_OPTIONS, PLAN_GROUPS } = loadTsx(`${DIR}/make-plan.tsx`, { stubs: STUBS });
  const { PREVIEW_KINDS } = loadTsx(`${DIR}/plan-previews.tsx`);
  assert.deepEqual([...PLAN_GROUPS], ['purpose', 'audience', 'features', 'look', 'ideas']);
  for (const group of PLAN_GROUPS) {
    const options = FALLBACK_OPTIONS[group];
    assert.ok(options.length >= 2 && options.length <= 5, `${group}: ${options.length} options`);
    for (const option of options) {
      assert.ok(PREVIEW_KINDS.includes(option.preview), `${option.label}: ${option.preview} is a preview kind`);
      const text = message(option.label);
      assert.ok(text.length > 0);
      assert.doesNotMatch(text, /—/);
    }
  }
  assert.equal(new Set(PLAN_GROUPS.flatMap((g) => FALLBACK_OPTIONS[g].map((o) => o.label))).size,
    PLAN_GROUPS.flatMap((g) => FALLBACK_OPTIONS[g]).length, 'every fallback label has its own entry');
});

test('fallbackRoadmap has the five headings in order and the picks in their parts', () => {
  const { fallbackRoadmap } = loadTsx(`${DIR}/make-plan.tsx`, { stubs: STUBS });
  const headings = ['scope', 'features', 'look', 'order', 'outcome']
    .map((key) => message(`onboarding:firstSession.plan.heading.${key}`));
  assert.deepEqual(headings, ['Scope', 'Core features', 'Look and feel', 'Build order', 'Expected outcome']);
  const plan = fallbackRoadmap({
    purpose: ['Find the best swims nearby'],
    audience: ['Friends who swim together'],
    features: ['Pins on a map', 'Photos of each spot'],
    look: ['Clean and simple'],
    ideas: ['Rate each spot out of five'],
  }, 'Show which spots have a lifeguard', 'A map of our favourite swimming spots. With notes on water temperature.');
  let last = -1;
  for (const heading of headings) {
    const at = plan.indexOf(`\n${heading}\n`) === -1 ? plan.indexOf(heading) : plan.indexOf(`\n${heading}\n`);
    assert.ok(at > last, `${heading} is present, after the previous heading`);
    last = at;
  }
  assert.match(plan, /Scope\nA map of our favourite swimming spots\./);
  assert.ok(plan.includes('Find the best swims nearby'));
  assert.ok(plan.includes('Friends who swim together'));
  assert.ok(plan.includes('Show which spots have a lifeguard'));
  assert.ok(plan.includes('Pins on a map'));
  assert.ok(plan.includes('Rate each spot out of five'));
  assert.ok(plan.includes('Clean and simple'));
  assert.ok(plan.includes(message('onboarding:firstSession.plan.outcomeFallback')));
  // Build order lists the core features in pick order.
  const order = plan.slice(plan.indexOf('Build order'));
  assert.ok(order.indexOf('Pins on a map') < order.indexOf('Photos of each spot'));
});

test('every preview kind draws and an unknown kind falls back to spark', () => {
  const { PREVIEW_KINDS, PlanPreview, previewKindOf } = loadTsx(`${DIR}/plan-previews.tsx`);
  assert.equal(PREVIEW_KINDS.length, 14);
  const drawn = new Set();
  for (const kind of PREVIEW_KINDS) {
    const html = renderToHtml(createElement(PlanPreview, { kind }));
    assert.match(html, /^<svg /, kind);
    assert.match(html, /aria-hidden="true"/, kind);
    assert.ok(html.includes('viewBox="0 0 44 44"'), kind);
    drawn.add(html);
  }
  assert.equal(drawn.size, PREVIEW_KINDS.length, 'each kind draws its own picture');
  const spark = renderToHtml(createElement(PlanPreview, { kind: 'spark' }));
  assert.equal(renderToHtml(createElement(PlanPreview, { kind: 'not-a-kind' })), spark);
  assert.equal(renderToHtml(createElement(PlanPreview, { kind: null })), spark);
  assert.equal(previewKindOf('nope'), 'spark');
  assert.equal(previewKindOf('map'), 'map');
});

test('the options view shows the five groups, the own-words box, Write my plan and Skip the plan', () => {
  const html = renderComponent(`${DIR}/make-plan.tsx`, 'MakePlan', {
    brief: 'A map of our favourite swimming spots.', name: 'Swimming Spots Map', busy: false,
    step: 'options', onStep() {}, plan: '', setPlan() {}, confirmed: false, setConfirmed() {}, onSkip() {},
  }, { stubs: STUBS });
  assert.ok(html.includes(message('onboarding:firstSession.plan.title')));
  assert.ok(html.includes(message('onboarding:firstSession.plan.intro')));
  assert.ok(html.includes(message('onboarding:firstSession.plan.loading')));
  for (const key of ['purpose', 'audience', 'features', 'look', 'ideas']) {
    const heading = message(`onboarding:firstSession.plan.group.${key}`).replace(/'/g, '&#x27;');
    assert.ok(html.includes(heading), key);
  }
  assert.ok(html.includes(message('onboarding:firstSession.plan.ownLabel').replace(/'/g, '&#x27;')));
  assert.ok(html.includes('data-plan-own=""'));
  assert.ok(html.includes('data-plan-write=""'));
  assert.ok(html.includes(message('onboarding:firstSession.plan.write')));
  assert.ok(html.includes('data-plan-skip=""'));
  assert.ok(html.includes(message('onboarding:firstSession.plan.skip')));
  assert.equal(html.includes('data-make-submit'), false, 'Make it is not drawn from the options view');
});

test('the plan view is editable, confirms to reveal Make it, and clears confirmation on any edit', () => {
  const base = {
    brief: 'A map of our favourite swimming spots.', name: 'Swimming Spots Map', busy: false,
    step: 'plan', onStep() {}, setPlan() {}, confirmed: true, setConfirmed() {}, onSkip() {},
  };
  const makeIt = createElement('button', { 'data-make-submit': '' }, 'Make it');
  const confirmed = renderComponent(`${DIR}/make-plan.tsx`, 'MakePlan', { ...base, plan: 'Scope\nA map.', children: makeIt }, { stubs: STUBS });
  assert.ok(confirmed.includes(message('onboarding:firstSession.plan.planTitle')));
  assert.ok(confirmed.includes(message('onboarding:firstSession.plan.planIntro')));
  assert.ok(confirmed.includes(message('onboarding:firstSession.plan.planLabel')));
  assert.match(confirmed, /<textarea[^>]*data-plan-text=""[^>]*>Scope\nA map\.<\/textarea>/);
  assert.ok(confirmed.includes(message('onboarding:firstSession.plan.confirmed')));
  assert.ok(confirmed.includes('data-plan-edit=""'));
  assert.ok(confirmed.includes('data-make-submit=""'), 'Make it appears only once confirmed');
  assert.equal(confirmed.includes('data-plan-confirm'), false);
  assert.equal(confirmed.includes(message('onboarding:firstSession.plan.write')), false, 'Write my plan belongs to the options view');
  assert.ok(confirmed.indexOf('data-plan-edit') < confirmed.indexOf('data-make-submit'), 'Make it sits below the confirmed row');
  assert.ok(confirmed.indexOf('data-make-submit') < confirmed.indexOf('data-plan-skip'), 'Skip stays under Make it');

  const unconfirmed = renderComponent(`${DIR}/make-plan.tsx`, 'MakePlan', { ...base, plan: 'Scope\nA map.', confirmed: false, children: makeIt }, { stubs: STUBS });
  assert.ok(unconfirmed.includes('data-plan-confirm=""'));
  assert.ok(unconfirmed.includes(message('onboarding:firstSession.plan.confirm')));
  assert.equal(unconfirmed.includes('data-make-submit'), false, 'no Make it before Confirm plan');
  assert.equal(unconfirmed.includes(message('onboarding:firstSession.plan.confirmed')), false);

  const src = read(`${DIR}/make-plan.tsx`);
  // Any change to the plan text clears confirmation; Edit does the same.
  assert.match(src, /onChange=\{\(e\) => \{\s*setPlan\(e\.target\.value\);\s*setConfirmed\(false\);\s*\}\}/);
  assert.match(src, /data-plan-edit=""[\s\S]{0,160}onClick=\{\(\) => setConfirmed\(false\)\}/);
  assert.match(src, /data-plan-confirm=""[\s\S]{0,260}onClick=\{\(\) => setConfirmed\(true\)\}/);
  // Write my plan posts the picks and own words, and falls back to a plan built from them.
  assert.match(src, /fetch\('\/api\/apps\/plan-options', \{/);
  assert.match(src, /fetch\('\/api\/apps\/plan-roadmap', \{/);
  assert.match(src, /body: JSON\.stringify\(\{\s*brief: brief\.slice\(0, 4000\),\s*name: name\.slice\(0, 60\),\s*language: getLanguage\(\),\s*picks: picked,\s*own: own\.slice\(0, 600\),\s*\}\)/);
  assert.match(src, /setPlan\(written \?\? fallbackRoadmap\(picked, own, brief\)\)/);
  assert.match(src, /onClick=\{onSkip\}/);
  // Late replies after Skip or unmount are ignored.
  assert.match(src, /if \(!mounted\.current \|\| mine !== seq\.current\) return;/);
});
