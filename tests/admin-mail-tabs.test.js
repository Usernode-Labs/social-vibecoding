// Admin → Email delivery, drawn as tabs (Dec 2026).
//
// The section was one long column of five differently drawn cards. It is now
// the SMS section's shape: a health line, figures, then five tabs by job,
// built from the console kit (topochain/ui.tsx). This file pins that shape,
// and the two things the declared checks in dapp.json depend on:
//
//   - every panel is mounted whichever tab is up, so the ids the checks select
//     on (#admin-mail-status ~ #admin-mail-provider, #admin-mail-activity,
//     #admin-mail-reports) are in the document on the first paint;
//   - the words they read are visible on the FIRST tab: "Recent email
//     activity" is that tab's name, and "Email is sent by" opens the health
//     line above the tabs in every state.
//
// Run with: node --test tests/admin-mail-tabs.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FILE = 'frontend/src/features/admin/admin-mail.tsx';
const src = fs.readFileSync(path.join(ROOT, FILE), 'utf8');

function load() {
  const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx.js');
  const mod = loadTsx(FILE, {
    stubs: {
      './admin-console.js': {
        AdminUI: new Proxy({}, {
          get: (_t, key) => (['btn', 'badge'].includes(key)
            ? new Proxy({}, { get: (_u, k) => `${key}-${String(k)}` })
            : String(key)),
        }),
      },
      '../../lib/legacy-portals': { mountLegacyPortal() {}, unmountLegacyPortal() {} },
    },
  });
  return { mod, renderToHtml, createElement };
}

// The visible text of one element: what a check's expectText could read.
const textOf = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ');

test('the section is five tabs by job, Recent email activity first', () => {
  const { mod, renderToHtml, createElement } = load();
  const html = renderToHtml(createElement(mod.MailSection));
  const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*id="admin-mail-tabs-tab-(\w+)"[^>]*aria-selected="(\w+)"[^>]*>([^<]*)</g)]
    .map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(tabs, [
    ['activity', 'true', 'Recent email activity'],
    ['engagement', 'false', 'Engagement'],
    ['apps', 'false', 'From apps'],
    ['test', 'false', 'Send a test email'],
    ['settings', 'false', 'Settings'],
  ]);
  // Every panel is mounted, the first one shown and the rest hidden by the
  // attribute, so no panel's ids depend on which tab is up.
  for (const key of ['activity', 'engagement', 'apps', 'test', 'settings']) {
    assert.match(html, new RegExp(`id="admin-mail-tabs-panel-${key}" role="tabpanel"${key === 'activity' ? '>' : ' hidden=""'}`),
      `the ${key} panel is mounted`);
  }
  for (const id of ['admin-mail-health', 'admin-mail-figures', 'admin-mail-activity', 'admin-mail-filter',
    'admin-mail-refresh', 'admin-mail-reports', 'admin-mail-result', 'admin-mail-status']) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} is rendered on the first paint`);
  }
});

test('each id lives on the tab that does its job', () => {
  const { mod, renderToHtml, createElement } = load();
  const html = renderToHtml(createElement(mod.MailSection));
  const panel = (key) => {
    const at = html.indexOf(`id="admin-mail-tabs-panel-${key}"`);
    const next = html.indexOf('id="admin-mail-tabs-panel-', at + 10);
    return html.slice(at, next === -1 ? undefined : next);
  };
  assert.match(panel('activity'), /id="admin-mail-activity"/);
  assert.match(panel('engagement'), /id="admin-mail-reports"/);
  assert.match(panel('test'), /id="admin-mail-result"/);
  assert.match(panel('settings'), /id="admin-mail-status"/);
  // The health line and the figures sit above the tabs, on every tab.
  assert.ok(html.indexOf('id="admin-mail-health"') < html.indexOf('id="admin-mail-tabs"'));
  assert.ok(html.indexOf('id="admin-mail-figures"') < html.indexOf('id="admin-mail-tabs"'));
});

test('the status and who sends stay siblings, in that order, on the Settings tab', () => {
  // dapp.json: "#admin-mail-status ~ #admin-mail-provider input[type=radio]".
  const settings = src.slice(src.indexOf('tab="settings" active='));
  const status = settings.indexOf('<div id="admin-mail-status"');
  const provider = settings.indexOf('<ProviderCard status={status} write={write} onSaved={providerSaved} />');
  assert.ok(status > -1 && provider > status, 'the status comes first, then the provider card');
  // Nothing but the status's own close and the provider card's guard between
  // them, and the card's root is #admin-mail-provider itself: a wrapper
  // anywhere here would break the sibling selector.
  assert.match(settings.slice(status),
    /^<div id="admin-mail-status" className="mb-4">\s*<StatusCard status=\{status\} failed=\{statusFailed\} \/>\s*<\/div>\s*\{status && !statusFailed && \(status\.providers \|\| \[\]\)\.length \? \(\s*<ProviderCard /);
  const card = src.slice(src.indexOf('function ProviderCard('));
  assert.match(card.slice(card.indexOf('return (')), /^return \(\s*<div id="admin-mail-provider">/);
  const dapp = JSON.parse(fs.readFileSync(path.join(ROOT, 'dapp.json'), 'utf8'));
  const checks = dapp.tests.filter((t) => t.path === '/#admin/mail');
  assert.deepEqual(checks.map((t) => t.expectText).sort(), ['Email is sent by', 'Recent email activity']);
});

test('the health line says who sends in every state, in the words a check reads', () => {
  const { mod, renderToHtml, createElement } = load();
  const draw = (status, failed = false) => textOf(renderToHtml(
    createElement(mod.MailHealth, { status, failed, onSettings() {} })));
  const providers = [{ name: 'brevo', label: 'Brevo', ready: true }];
  const working = draw({ configured: true, provider: 'brevo', from: 'hello@example.invalid', providers });
  assert.match(working, /Email is sent by Brevo , as hello@example\.invalid \./);
  assert.match(working, /Working/);
  assert.match(draw({ stagingLogOnly: true, provider: 'log', providers }), /Email is sent by nobody on this staging preview/);
  const broken = draw({ configured: false, providers });
  assert.match(broken, /Email is sent by nobody/);
  assert.match(broken, /How to fix it/, 'a broken mailer points at the Settings tab');
  assert.match(draw(null, true), /Could not load the mail configuration\./);
});

test('the section is drawn with the kit, not with parts of its own', () => {
  assert.match(src, /from '\.\/topochain\/ui\.tsx'/);
  for (const part of ['ScreenHeader', 'Figures', 'Tabs', 'TabPanel', 'Toolbar', 'Segmented', 'List', 'Badge', 'Panel']) {
    assert.match(src, new RegExp(`<${part}[\\s<>]`), `the section draws ${part}`);
  }
  // The ledger and the reports are the kit's List, with what is read now and
  // then behind each row's arrow; no hand-written <table> is left.
  assert.doesNotMatch(src, /<table/);
  assert.match(src, /details=\{\(r\) => <DeliveryDetails r=\{r\} \/>\}/);
  // A tracked link is API-supplied, so it is text, never an anchor.
  assert.doesNotMatch(src, /<a\s/);
});
