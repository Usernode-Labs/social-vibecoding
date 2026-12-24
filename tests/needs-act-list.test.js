'use strict';

// #7928: the Needs you page's "Waiting on you to act" list, over the same
// shared Needs you set the Communities card and All workshop threads count.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ACT = 'frontend/src/features/workshop/needs-act.tsx';

const garden = { slug: 'garden', name: 'Garden', icon_url: null, icon_emoji: null };

test('NeedsActList lists work rows and threads, each opening its own page, with Workshop stage words', () => {
  const html = renderComponent(ACT, 'NeedsActList', {
    rows: [{
      key: 'plan:7', title: 'Dark mode for the garden map', app: garden, who: 'all',
      sub: { id: 'messages:ai.row.stage', values: { project: 'Garden', number: 18 }, nested: { stage: { id: 'core:work.why.plan' } } },
      pill: null, href: '#app/garden/dev/issues/18', rootId: null, threadId: 7, unread: 0, at: null,
    }, {
      key: 'private:9', title: 'An idea', app: garden, who: 'me',
      sub: { id: 'messages:ai.row.privateDraft', values: { project: 'Garden' } },
      pill: null, href: null, rootId: 9, threadId: null, unread: 0, at: null,
    }],
    threads: [{
      threadId: 12, number: 7891, kind: 'request', title: 'Connect the outside account', app: garden,
      change: null, href: '#app/garden/dev/issues/7891', group: 'waiting',
      work: { stage: 'waiting_for_you', why: 'decide', reason: null, line: null, since: null },
      at: null,
    }],
  });
  assert.match(html, new RegExp(`>${message('communities:reel.act.title')}<`));
  assert.match(html, /aria-label="Waiting on you to act" data-needs-act=""/);
  assert.match(html, /data-needs-act-row="plan:7"/);
  assert.match(html, /data-needs-act-row="private:9"/);
  assert.match(html, /data-needs-act-row="thread:12"/);
  assert.match(html, /href="#app\/garden\/dev\/issues\/18"/);
  assert.match(html, /href="#workshop\/thread\/9"/);
  assert.match(html, /href="#app\/garden\/dev\/issues\/7891"/);
  assert.match(html, /Garden · #7891 · Waiting for you</, 'the thread says its Workshop stage words');
  assert.match(html, /Dark mode for the garden map/);
});

test('Needs you renders the act list above the review flow and skips its caught-up card when only acts wait', () => {
  const src = read('frontend/src/features/workshop/index.tsx');
  assert.match(src, /needsBand\(state\.feed/);
  assert.match(src, /filter\(\(row\) => !row\.key\.startsWith\('need:'\)\)/);
  assert.ok(src.indexOf('<NeedsActList') < src.indexOf('<ReviewFlow'), 'acts show above the review cards');
  assert.match(src, /!\(feedEmpty && hasActs\)/);
  assert.match(src, /feed: read \? read\.feed : \[\]/, 'a failed feed leaves the act list empty as before');
  // Both lists are read together, so the caught-up card never flashes before the act list.
  assert.match(src, /fetch\(`\/api\/ai\/work\$\{demo\}`/);
});
