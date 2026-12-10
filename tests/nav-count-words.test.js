'use strict';

// #7546: every count on the phone's bar and the desktop sidebar says what it
// counts, as a tooltip and as its accessible name, with the real number even
// when the badge reads "99+". The badges themselves look the same.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ui = loadTsx('tests/fixtures/tab-bar-api.ts');

function badge(html, id) {
  const at = html.indexOf(`id="${id}"`);
  assert.ok(at > 0, `#${id} renders`);
  return html.slice(html.lastIndexOf('<span', at), html.indexOf('</span>', at) + 7);
}

function drawTabs(nav) {
  const before = ui.navStore.get();
  ui.navStore.set({ ...before, ...nav });
  try {
    return renderToHtml(createElement(ui.PlatformTabs, {}));
  } finally {
    ui.navStore.set(before);
  }
}

test('the phrases count with the number, one and many', () => {
  assert.equal(message('core:tabs.unreadConversationsCount', { count: 1 }), '1 unread conversation');
  assert.equal(message('core:tabs.unreadConversationsCount', { count: 120 }), '120 unread conversations');
  assert.equal(message('core:tabs.unreadChannelsCount', { count: 1 }), '1 channel with unread messages');
  assert.equal(message('core:tabs.unreadChannelsCount', { count: 3 }), '3 channels with unread messages');
  assert.equal(ui.messagesUnreadWords(0), undefined, 'zero says nothing');
  assert.equal(ui.messagesUnreadWords(2), '2 unread conversations');
  assert.equal(ui.communitiesUnreadWords(0, 0), undefined);
  assert.equal(ui.communitiesUnreadWords(3, 0), '3 channels with unread messages');
  assert.equal(ui.communitiesUnreadWords(0, 1), '1 unread message from the Homeroom bot');
  const both = ui.communitiesUnreadWords(2, 5);
  assert.match(both, /^2 channels with unread messages.+5 unread messages from the Homeroom bot$/, 'each part said');
});

test('Messages\' and Communities\' grey counts carry their words as tooltip and name', () => {
  const html = drawTabs({ messages: 2, communities: 1, ai: 4 });
  const messages = badge(html, 'platform-tabs-badge');
  assert.match(messages, /aria-label="2 unread conversations"/);
  assert.match(messages, /title="2 unread conversations"/);
  assert.match(messages, />2<\/span>$/, 'the badge still shows the bare number');
  const communities = badge(html, 'platform-tabs-badge-communities');
  assert.match(communities, /title="1 channel with unread messages.+4 unread messages from the Homeroom bot"/);
  assert.match(communities, />5<\/span>$/);
});

test('at zero the badges keep the prerender\'s constant name and no tooltip', () => {
  const html = drawTabs({ messages: 0, communities: 0, ai: 0 });
  const messages = badge(html, 'platform-tabs-badge');
  assert.match(messages, new RegExp(`aria-label="${message('core:tabs.unreadConversations')}"`));
  assert.doesNotMatch(messages, /title=/);
  assert.doesNotMatch(badge(html, 'platform-tabs-badge-communities'), /title=/);
});

test('the blue counts say their votes when pointed at, on the tab and on a community\'s row', () => {
  assert.match(read('frontend/src/features/nav/tab-bar.tsx'),
    /className="platform-tab-votes" aria-label=\{t\('core:tabs\.votesWaiting', \{ count \}\)\} title=\{t\('core:tabs\.votesWaiting', \{ count \}\)\}/);
  assert.match(read('frontend/src/features/nav/rail-communities.tsx'),
    /className="platform-rail-votes" aria-hidden="true" title=\{t\('core:tabs\.votesWaiting', \{ count: votes \}\)\}/);
});
