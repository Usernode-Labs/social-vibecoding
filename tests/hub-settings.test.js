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
  assert.deepEqual(cards(html), ['general', 'people', 'activity', 'access', 'copying', 'template', 'technical', 'danger']);
  assert.deepEqual(rows(html), ['rename', 'featured-illustration', 'members', 'invite', 'topics', 'usage',
    'visibility', 'who-decides', 'own-rules', 'copying', 'template', 'domain', 'secrets', 'delete']);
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
  // Offering it as a template is a proposal, so it is anybody's to put up, as
  // a version's Updates row is: the vote decides.
  assert.deepEqual(rows(html), ['rename', 'invite', 'topics', 'usage', 'visibility', 'who-decides', 'template', 'secrets']);
  assert.doesNotMatch(html, /data-ws-settings-propose=|role="radio"/);
});

test('Homeroom’s own project has no app of its own to measure, address, copy or delete', () => {
  const html = draw({ selfHosted: true, canManageIllustration: false, data: { ...DATA, can_manage: false } });
  for (const row of ['usage', 'domain', 'copying', 'template', 'delete']) assert.ok(!rows(html).includes(row), row);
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

// ── Offer as a template ──────────────────────────────────────────────────

const templateCard = (html) => {
  const at = html.indexOf('data-ws-settings-card="template"');
  return at < 0 ? '' : html.slice(at, html.indexOf('</section>', at));
};

test('Template: a switch directly under the copying card, showing how it is now, and going to a vote', () => {
  const html = draw();
  const all = cards(html);
  assert.equal(all[all.indexOf('copying') + 1], 'template', 'directly under the copying card');
  const card = templateCard(html);
  assert.match(card, />Template<\/h2><span class="dev-ws-settings-when" data-ws-settings-when="vote">Goes to a vote<\/span>/);
  assert.match(card, /<label class="[^"]*dev-ws-foryou-row" data-ws-setting="template">/);
  assert.match(card, />Offer as a template<\/span>/);
  assert.match(card, />Listed in Discover under Templates\. People try it, then make their own version\.<\/span>/);
  // Off for a project whose record names no template block, on for one that does.
  assert.match(card, /<input type="checkbox" class="un-switch"\/>/);
  for (const off of [null, undefined, false, true, 'yes']) {
    assert.match(templateCard(draw({ app: { ...APP, template: off } })), /<input type="checkbox" class="un-switch"\/>/, String(off));
  }
  assert.match(templateCard(draw({ app: { ...APP, template: { enabled: true, options: [] } } })), /<input type="checkbox" class="un-switch" checked=""\/>/);
  // Nothing is said about a proposal until the switch is pressed.
  assert.doesNotMatch(card, /data-ws-template-proposed/);
  for (const id of ['project:settings.template.heading', 'project:settings.template.title', 'project:settings.template.sub', 'project:settings.template.failed']) {
    assert.ok(message(id), id);
    assert.doesNotMatch(message(id), /remix|\bcopy\b|\bfork|—/i, id);
  }
});

test('Template: not on a version (it is never a template itself), and not on Homeroom\'s own project', () => {
  const version = draw({ app: { ...APP, upstream_link: { slug: 'organizer', name: 'Community Organizer', following: true, linkable: true } } });
  const page = read(PAGE);
  assert.match(page, /\{app && !selfHosted && !versionOf \? <TemplateCard key=\{`template:\$\{slug\}`\} slug=\{slug\} app=\{app\} \/> : null\}/);
  // A version has the Updates row and no Template card.
  assert.ok(rows(version).includes('updates'));
  assert.ok(!rows(version).includes('template'));
  assert.ok(!rows(draw({ selfHosted: true })).includes('template'));
  assert.ok(!rows(draw({ app: null })).includes('template'), 'no record yet');
  // Under the copying card in the source too, whether or not that card is drawn.
  assert.ok(page.indexOf('<CopyingCard key={slug}') < page.indexOf('<TemplateCard key='));
  assert.ok(page.indexOf('<TemplateCard key=') < page.indexOf('<Card name="technical"'));
});

test('Template: a press asks for the vote, then the switch rests and the note links to the proposal', () => {
  const page = read(PAGE);
  const card = page.slice(page.indexOf('function TemplateCard('), page.indexOf('// ── Danger zone'));
  assert.match(card, /setProposed\(\(await proposeTemplate\(slug, next, t\('project:settings\.template\.failed'\)\)\) \|\| ''\);/);
  // The switch shows the record, never the press: it changes when the vote merges.
  assert.match(card, /checked=\{offersAsTemplate\(app\)\}/);
  assert.match(card, /disabled=\{busy \|\| proposed !== null\}/);
  assert.match(card, /\{proposed !== null \? \(\s+<p [^>]*data-ws-template-proposed="">\s+<RichMessage\s+id="project:settings\.template\.proposed"\s+components=\{\[proposed \? <a href=\{proposed\} className=\{NOTE_LINK\} \/> : <span \/>\]\}/);
  assert.match(card, /\{error \? <InlineError className="pb-3" message=\{error\} \/> : null\}/);
  assert.equal(message('project:settings.template.proposed'), 'Up for a vote now. <0>Open it</0>');
});

test('Template: POST /api/apps/:slug/template-pr {enabled}, and one already open is as good', async () => {
  const { proposeTemplate, offersAsTemplate } = loadTsx('frontend/src/features/templates/propose.ts');
  assert.equal(offersAsTemplate({ template: { enabled: true } }), true);
  for (const none of [null, undefined, {}, { template: null }, { template: true }, { template: [] }, { template: 'on' }]) assert.equal(offersAsTemplate(none), false);
  const saved = globalThis.fetch;
  const calls = [];
  const answer = (status, body) => { globalThis.fetch = async (url, init) => { calls.push([url, init]); return { ok: status < 400, status, json: async () => body }; }; };
  try {
    answer(200, { ok: true, href: '#app/garden/dev/changes/12' });
    assert.equal(await proposeTemplate('garden', true, 'failed'), '#app/garden/dev/changes/12');
    assert.equal(calls[0][0], '/api/apps/garden/template-pr');
    assert.equal(calls[0][1].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0][1].body), { enabled: true });
    assert.equal(await proposeTemplate('a b', false, 'failed'), '#app/garden/dev/changes/12');
    assert.equal(calls[1][0], '/api/apps/a%20b/template-pr');
    assert.deepEqual(JSON.parse(calls[1][1].body), { enabled: false });
    // 409: the one already up, by any of the ways the reply names it.
    answer(409, { code: 'already_open', open: { href: '#app/garden/dev/changes/9' } });
    assert.equal(await proposeTemplate('garden', true, 'failed'), '#app/garden/dev/changes/9');
    answer(409, { code: 'already_open' });
    assert.equal(await proposeTemplate('garden', true, 'failed'), null, 'up, with no address to link');
    // A refusal: the server's own sentence, else the caller's words.
    answer(403, { error: 'Join this community to take part.', code: 'join_required' });
    await assert.rejects(proposeTemplate('garden', true, 'failed'), { message: 'Join this community to take part.' });
    answer(500, {});
    await assert.rejects(proposeTemplate('garden', true, 'Could not put it up for a vote.'), { message: 'Could not put it up for a vote.' });
    answer(409, {});
    await assert.rejects(proposeTemplate('garden', true, 'failed'), { message: 'failed' });
  } finally {
    globalThis.fetch = saved;
  }
});
