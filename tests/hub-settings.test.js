// A project's settings, on its hub (16 Dec 2026): the ⋯'s Settings row opens
// them under the banner, in place of the hub's cards
// (frontend/src/features/dev-board/workshop/hub-settings.tsx).
//
// Run with: node --test tests/hub-settings.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const PAGE = 'frontend/src/features/dev-board/workshop/hub-settings.tsx';
const { HubSettings } = loadTsx(PAGE);

const APP = { slug: 'garden', name: 'Garden', can_manage: true, can_toggle_copy: true, allow_copying: true, can_delete: true };
const DATA = {
  slug: 'garden', name: 'Garden', can_manage: true, is_member: true, is_creator: true, member_count: 2,
  members: [{ username: 'ada' }], audience: 'open', visibility: { build: 'public', view: 'public' }, who_decides_change: null,
  approval: { policy: 'anyone', approvals_required: null, electorate: 2, required: 2, mode: 'columns', preset: 'group_vote', rules: null, groups: [], appGroups: [], creator: { id: 1, username: 'ada' } },
};
const draw = (over = {}) => renderToHtml(createElement(HubSettings, {
  slug: 'garden', name: 'Garden', app: APP, data: DATA, selfHosted: false, showsMembers: true, canManageIllustration: true, onClose() {}, ...over,
}));
const cards = (html) => [...html.matchAll(/data-ws-settings-card="([a-z]+)"/g)].map((m) => m[1]);
const rows = (html) => [...html.matchAll(/data-ws-setting="([a-z-]+)"/g)].map((m) => m[1]);

test('whoever manages the project gets every card, each saying when it applies', () => {
  const html = draw();
  assert.deepEqual(cards(html), ['general', 'people', 'activity', 'access', 'copying', 'technical', 'danger']);
  assert.deepEqual(rows(html), ['rename', 'featured-illustration', 'members', 'invite', 'topics', 'usage',
    'visibility', 'who-decides', 'own-rules', 'copying', 'domain', 'secrets', 'delete']);
  assert.match(html, /data-ws-settings-when="vote"/);
  assert.match(html, /data-ws-settings-when="now"/);
  // Nothing is proposed until something differs.
  assert.match(html, /<button[^>]*disabled=""[^>]*data-ws-settings-propose=""|<button[^>]*data-ws-settings-propose=""[^>]*disabled=""/);
  // The hub's own two columns, so a wide window and a phone are its rules.
  assert.match(html, /data-ws-hub-cols="two"/);
});

test('a member who does not manage it reads who can see it, and cannot change or delete it', () => {
  const html = draw({
    app: { slug: 'garden', name: 'Garden', can_manage: false }, data: { ...DATA, can_manage: false, is_creator: false },
    showsMembers: false, canManageIllustration: false,
  });
  assert.deepEqual(rows(html), ['rename', 'invite', 'topics', 'usage', 'visibility', 'who-decides', 'secrets']);
  assert.doesNotMatch(html, /data-ws-settings-propose=|role="radio"/);
});

test('Homeroom’s own project has no app of its own to measure, address, copy or delete', () => {
  const html = draw({ selfHosted: true, canManageIllustration: false, data: { ...DATA, can_manage: false } });
  for (const row of ['usage', 'domain', 'copying', 'delete']) assert.ok(!rows(html).includes(row), row);
  assert.match(html, new RegExp(message('project:menu.secrets.platformTitle')));
});

test('the secrets count stays an empty leaf for AppView to fill', () => {
  assert.match(read(PAGE), /id="dc-secrets-state"[^>]*><\/span>/);
});

test('the banner stays, only the cards under it change, and the Hub stays lit', () => {
  const lander = read('frontend/src/features/dev-board/workshop/workshop.tsx');
  const hub = lander.slice(lander.indexOf('{hubUp ? ('));
  assert.ok(hub.indexOf('<CommunityCard') < hub.indexOf('{settingsUp ? ('), 'the banner is drawn for both');
  assert.ok(hub.indexOf('<HubSettings') < hub.indexOf('<ForYouCard'));
  assert.match(lander, /const settingsUp = tab === 'settings' && !!slug && !actions\.readOnly;/);
  assert.match(lander, /onClose=\{\(\) => upTab\('status'\)\}/);
  const places = loadTsx('frontend/src/features/dev-board/workshop/places.ts');
  assert.equal(places.litPlace('settings'), 'status');
});

test('a name, and who decides, are proposals; copying and deleting act at once', () => {
  const acts = read('frontend/src/features/apps/app-acts.ts');
  assert.match(acts, /export async function proposeAppName\(/);
  assert.match(acts, /export async function setAppCopying\(/);
  assert.match(acts, /export async function deleteApp\(/);
  const page = read(PAGE);
  assert.match(page, /proposeWhoDecides\(slug, \{/);
  assert.match(page, /window\.UsernodeReact\?\.dialogs\?\.topics\?\.open\(\{ slug \}\)/);
});
