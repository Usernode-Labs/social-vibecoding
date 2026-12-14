'use strict';

// #7755: a member of Homeroom Maps, a project whose building is by
// invitation (collab_visibility 'private'), asked Homeroom bot to post a
// comment on one of its requests and was told they were "not a member of
// Homeroom Maps". They were a member; what they were not was one of its
// collaborators, which the request's discussion (ws.js canWriteChat) also
// requires. The bot now says which of the two stops them.
//
// Run with: node --test tests/homeroom-bot-invite-only-refusal.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mayor = require('../src/services/homeroom-bot-mayor');

const MAPS = {
  id: 1920, slug: 'homeroom-maps-198250', name: 'Homeroom Maps', community_id: 57,
  collab_visibility: 'private', view_visibility: 'public', moderation_suspended_at: null,
};

// A pool that answers the few reads the gates make: the app by slug, a
// block, a collaborator row, a community membership and a request.
function fakePool({ app = MAPS, collaborator = false, member = false } = {}) {
  return {
    async query(sql) {
      if (/FROM user_app_blocks/.test(sql)) return { rows: [] };
      if (/FROM app_collaborators/.test(sql)) return { rows: collaborator ? [{ '?column?': 1 }] : [] };
      if (/JOIN community_members m/.test(sql)) return { rows: member ? [{ '?column?': 1 }] : [] };
      if (/FROM issues WHERE app_id/.test(sql)) return { rows: [{ '?column?': 1 }] };
      if (/FROM apps\s+WHERE slug = LOWER/.test(sql)) return { rows: [app] };
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
}

const flush = { id: 42, username: 'flushthefashion', isAdmin: false };

test('#7755: fileRefusal tells a member who is not a collaborator from somebody who has not joined', async () => {
  assert.equal(await mayor.fileRefusal(fakePool({ member: true }), MAPS, flush), 'collab');
  assert.equal(await mayor.canFile(fakePool({ member: true }), MAPS, flush), false);
  assert.equal(await mayor.fileRefusal(fakePool({ member: true, collaborator: true }), MAPS, flush), null);
  assert.equal(await mayor.canFile(fakePool({ member: true, collaborator: true }), MAPS, flush), true);
  const open = { ...MAPS, collab_visibility: 'public' };
  assert.equal(await mayor.fileRefusal(fakePool({ app: open }), open, flush), 'member');
  assert.equal(await mayor.fileRefusal(fakePool({ app: open, member: true }), open, flush), null);
});

test('#7755: comment_on_request no longer tells a member of an invite-only project they are not a member', async () => {
  const ctx = { user: flush, deps: {}, userText: 'please add this', cards: [], appIds: new Set() };
  const asMember = await mayor.commentOnRequest(fakePool({ member: true }), ctx, {
    project: MAPS.slug, number: 3, comment: 'Location settings never open',
  });
  assert.equal(asMember.ok, false);
  assert.doesNotMatch(asMember.error, /not a member/);
  assert.equal(asMember.error,
    'Building on Homeroom Maps is by invitation, and they are not one of its collaborators, so they cannot post on its requests, '
    + 'even as a member. Whoever made it or one of its admins can invite them to build. Nothing was posted.');

  const open = { ...MAPS, collab_visibility: 'public' };
  const notJoined = await mayor.commentOnRequest(fakePool({ app: open }), ctx, {
    project: open.slug, number: 3, comment: 'Location settings never open',
  });
  assert.match(notJoined.error, /^They are not a member of Homeroom Maps, so they cannot post on its requests\./);
});

test('#7755: the Post it tap and the post itself say the same', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'services', f), 'utf8');
  assert.match(src('homeroom-bot-mayor.js'),
    /if \(refused === 'collab'\) \{\n\s+return failed\('collab_required', `I couldn't post it: building on \$\{name\} is by invitation/);
  assert.match(src('homeroom-bot-dm.js'),
    /posted\?\.code === 'not_collaborator'\n\s+\? `building on \$\{app\.name \|\| app\.slug\} is by invitation, and you are not one of its collaborators`/);
});
