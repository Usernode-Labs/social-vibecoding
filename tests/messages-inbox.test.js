'use strict';

// Messages is one inbox (#2718).
//
// It was the `conversations` domain and nothing else. An app's own
// discussion lived on that app's board and a change in flight lived in the
// Improve panel's list, so neither was findable from the one screen somebody
// opens looking for "what was said to me". One list, a mark on the rows that
// are not a person — which is what Slack and Teams do with a channel, a DM
// and a bot thread in one sidebar.
//
// Five things are pinned, and each is a way one list becomes three stacked:
//
//   1. ONE CLOCK, newest first.
//   2. A ROW WITH NO TIMESTAMP SORTS LAST. "We do not know when" is not
//      "just now".
//   3. CHANGES ARE NOT LISTED HERE (16 Nov 2026): Messages reads nothing
//      from the Improve store. The changes in flight are listed on the
//      Homeroom bot tab, the Homeroom menu and each project's Workshop.
//   4. THE DISCUSSIONS READ FAILS QUIETLY. Conversations are this screen's
//      reason to exist; a second request must not be able to blank it.
//   5. MEMBERSHIP, NOT VISIBILITY. A public app you have never joined is
//      something to go and read, not something in your messages. (#2967
//      widens this to "an app you have taken part in", in a second "more"
//      section — still never an app you have not touched, and never one you
//      cannot open.)
//
// #2783 sectioned the list the way Discord does: the chats, then the
// CHANNELS — #general, then one per app the viewer is a member of.
//
// 16 Oct 2026: the channels live on their hubs now, and the one clock was
// split into two headed sections: Agents (the changes in flight), then
// People. The filter chips went with it. 16 Nov 2026: Agents left Messages,
// so the list is People alone, under its heading, on one clock, and nothing
// folds.

const test = require('node:test');
const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const HTML = read('public/index.html');
const SCREEN = read('frontend/src/features/messages/index.tsx');
const STORE = read('frontend/src/features/messages/store.ts');
const ROUTE = read('src/routes/messages-overview.js');

const inbox = loadTsx('frontend/src/features/messages/inbox.ts');

const at = (iso) => iso;

test('one list on one clock; the channels are not listed here: they live on their hubs', () => {
  const merged = inbox.buildInbox({
    conversations: [
      { id: 1, lastActivityAt: at('2026-01-02T00:00:00Z') },
      { id: 9, kind: 'channel', lastActivityAt: at('2026-01-09T00:00:00Z') },
      { id: 4, lastActivityAt: at('2026-01-05T00:00:00Z') },
    ],
  });
  // Messages is people. #general is the Homeroom community's channel and
  // each app's channel is its own community's, drawn on the hub
  // (features/dev-board/workshop/hub-cards.tsx), so neither is a row.
  assert.deepEqual(merged.map((e) => e.key), ['person:4', 'person:1']);
  assert.deepEqual(merged.map((e) => e.kind), ['person', 'person']);
});

test('a row with no timestamp sorts last, not first', () => {
  const merged = inbox.buildInbox({
    conversations: [
      { id: 1, lastActivityAt: null },
      { id: 2, lastActivityAt: at('2019-01-01T00:00:00Z') },
      { id: 3, lastActivityAt: at('2020-01-01T00:00:00Z') },
    ],
  });
  assert.deepEqual(merged.map((e) => e.key), ['person:3', 'person:2', 'person:1']);
});

test('two parts, Unread then Earlier, and there are no filter chips and no Agents', () => {
  assert.equal(inbox.INBOX_SECTIONS, undefined, 'the parts are the screen\'s split of one list: there is no list of them');
  // 10 Dec 2026 (MESSAGES IS THE WORKSHOP'S CARD): "DMs & groups" (audit C02,
  // desktop polish 09) went; what the rows are is the title's to say, and
  // the list is split by what waits to be read.
  assert.throws(() => message('messages:inbox.section.people'), 'DMs & groups is no heading any more');
  assert.equal(message('messages:inbox.section.unreadHead', { count: 2 }), 'Unread · 2');
  assert.equal(message('messages:inbox.section.earlier'), 'Earlier');
  assert.throws(() => message('messages:inbox.section.agents'), 'Agents is no heading of Messages any more');
  assert.equal(inbox.INBOX_FILTERS, undefined, 'the chips went: the heading says what the rows are');
  assert.equal(inbox.admits, undefined);
  assert.doesNotMatch(SCREEN, /InboxFilters|setFilter|messages-filter/);
  const people = inbox.buildInbox({
    conversations: [{ id: 1, lastActivityAt: at('2026-01-02T00:00:00Z') }, { id: 9, kind: 'channel', lastActivityAt: null }],
  });
  assert.deepEqual(people.map((e) => e.key), ['person:1'], 'a channel is no one\'s person row');
});

test('#6019: the Homeroom bot\'s DM is the AI tab, not a row of Messages', () => {
  const conversations = [
    { id: 1, lastActivityAt: at('2026-01-02T00:00:00Z') },
    { id: 2, kind: 'direct', homeroomBot: true, lastActivityAt: at('2026-01-01T00:00:00Z') },
  ];
  const merged = inbox.buildInbox({ conversations });
  assert.deepEqual(merged.map((e) => e.key), ['person:1'], 'its row left the list');
  assert.deepEqual(merged.map((e) => Object.keys(e).sort()), [['at', 'key', 'kind']], 'no section and nothing pinned');
  assert.match(SCREEN, /conversations: snap\.conversations,/, 'the screen hands the merge the summaries that carry the mark');
});

test('the discussions read fails quietly', () => {
  const fn = STORE.slice(STORE.indexOf('async function readAppDiscussions'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /if \(!response\.ok\) return;/, 'a bad status changes nothing');
  assert.match(body, /\} catch \{/, 'and neither does being offline');
  assert.doesNotMatch(body, /publish\(\{ error/, 'it never blanks the conversations');
});

// #6591: a page load that lands on Messages asked for the discussions twice
// in the same moment, the store filling at sign-in and the screen opening.
test('the discussions reads that say nothing new share one request; a read after a change asks again', () => {
  const fn = STORE.slice(STORE.indexOf('export function loadAppDiscussions'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /if \(join && discussionsRead\) return discussionsRead;/, 'a joining read takes the one in flight');
  assert.match(body, /if \(discussionsRead === read\) discussionsRead = null;/, 'and nothing is kept once it lands');
  assert.equal((STORE.match(/loadAppDiscussions\(\{ join: true \}\)/g) || []).length, 4, 'sign-in (twice) and the two opens join');
  for (const after of ['async function refreshBlockedView', 'export async function resync', '  refresh: () => {']) {
    const at = STORE.indexOf(after);
    assert.ok(at > 0, after);
    assert.match(STORE.slice(at, at + 200), /void loadAppDiscussions\(\);/, `${after.trim()} asks the server itself`);
  }
});

test('New message is the Workshop\'s New chat line over the search, and opens New message rather than a menu (10 Dec 2026)', () => {
  // #2778's "+" beside the search opened a menu of Direct message or Group
  // chat, then the create dialog. The Workshop's card (option A) puts New
  // message across the list's panel as the Workshop's New chat line, over
  // the search, and opens the pane where one To field covers both kinds.
  const toolbar = SCREEN.slice(SCREEN.indexOf('<div className="messages-toolbar">'));
  const body = toolbar.slice(0, toolbar.indexOf('</div>'));
  assert.ok(body.indexOf('<NewMessageLine />') > 0 && body.indexOf('<NewMessageLine />') < body.indexOf('id="messages-search"'),
    'New message comes first, then the search');
  assert.match(body, /<label className="messages-search dev-ws-search">/, 'the search is the Workshop\'s box');
  assert.ok(!SCREEN.includes('function InboxCompose'), 'the row of compose buttons under the strip is gone');
  assert.ok(!SCREEN.includes('id="messages-new-agent"'));
  assert.doesNotMatch(SCREEN, /function NewMessageButton|NEW_CHOICES|function startNew|messages-new-pop|createPortal/,
    'no menu: one To field covers a person and a group');

  const line = SCREEN.slice(SCREEN.indexOf('function NewMessageLine'));
  const fn = line.slice(0, line.indexOf('\n}\n'));
  assert.match(fn, /<span className="dev-ws-newchat messages-new-line" data-messages-new-line="">\s*<NewLineButton id="messages-new" label=\{t\('messages:inbox\.new\.button'\)\} onOpen=\{openNewMessage\} \/>/,
    'the Workshop\'s line, the "+"\'s id kept');
  assert.equal(message('messages:inbox.new.button'), 'New message');
  // The Workshop's New chat is the same control.
  const chat = read('frontend/src/features/ai/new-chat-button.tsx');
  assert.match(chat, /export function NewLineButton\(/);
  assert.match(chat, /<NewLineButton\s+label=\{t\('messages:newThread\.start'\)\}/);

  // Homeroom bot is not a conversation to start here: it starts new
  // conversations on its own page, and agent chats are retired.
  assert.throws(() => message('messages:inbox.new.bot.label'));
  assert.throws(() => message('messages:inbox.new.bot.hint'));
  assert.throws(() => message('messages:inbox.new.agent.label'));
  assert.throws(() => message('messages:inbox.new.direct.label'), 'the menu\'s rows went with it');
  assert.throws(() => message('messages:inbox.new.group.label'));
  assert.doesNotMatch(SCREEN, /key: 'bot'/);
  assert.doesNotMatch(SCREEN, /key: 'agent'/);
  assert.doesNotMatch(SCREEN, /hasHomeroomBot/);

  // One person is a direct message, several a group: the create dialog's
  // own two calls (store.ts startConversation), so no endpoint is new.
  const start = STORE.slice(STORE.indexOf('export async function startConversation('));
  const starter = start.slice(0, start.indexOf('\n}\n'));
  assert.match(starter, /ids\.length === 1\s*\? await api\.createConversation\(\{ kind: 'direct', userId: ids\[0\] \}\)\s*: await api\.createConversation\(\{ kind: 'group', title: groupTitle, memberIds: ids \}\)/);
  assert.match(starter, /setDraft\(scopeKey\(conversation\.id\), words\);/, 'a message that did not go waits in its box');
  assert.doesNotMatch(starter, /openBot/, 'Homeroom bot is not a new conversation to start');
  const create = read('frontend/src/features/messages/create-dialog.tsx');
  assert.match(create, /setMode\(tab === 'group' \? 'group' : 'direct'\)/);
  assert.match(create, /if \(tab === 'blocked'\) void loadBlocked\(\);/, 'the dialog stays, for the people you blocked');
});

test('the "+" asks no app first and opens no classic session any more (#2779)', () => {
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'frontend/src/features/messages/agent-dialog.tsx')), false,
    'the "which app?" dialog led to a classic dev session, which is no longer created');
  assert.doesNotMatch(SCREEN, /messagesAgent|agentSessionsEnabled/);
  const improve = read('frontend/src/features/improve/improve-controller.js');
  assert.doesNotMatch(improve, /startSessionFor/);
});

test('the endpoint lists yours then more, one row per app, never an app the viewer cannot open', () => {
  // #2967 widened #2783's members-only scope into two sections: "yours" is
  // Home's `isYours` (member and not hidden from Your apps, or favorited),
  // "more" is every other app the viewer took part in. Pinned by clause
  // here; tests/app-chat-postgres.test.js runs the SQL against the real
  // schema.
  assert.match(ROUTE, /FROM app_collaborators me\s+WHERE me\.user_id = \$1 AND me\.status = 'member'/,
    'membership is one way in');
  assert.match(ROUTE, /LEFT JOIN app_favorites fav ON fav\.app_id = a\.id AND fav\.user_id = \$1/,
    'a favorite (or a hidden-from-Your-apps opt-out) is read per viewer');
  assert.match(ROUTE, /WHEN \(member\.app_id IS NOT NULL AND NOT COALESCE\(fav\.hidden, FALSE\)\)\s+OR \(fav\.app_id IS NOT NULL AND NOT fav\.hidden\)\s+OR home_pin\.community_id IS NOT NULL\s+THEN 'yours'/,
    'yours = Home.isYours: a visible membership, or a favorite, or (One Home, #6361) its community pinned to Home');
  assert.match(ROUTE, /LEFT JOIN home_community_pins home_pin ON home_pin\.community_id = a\.community_id AND home_pin\.user_id = \$1/,
    'the Home pin is read per viewer, by the app\'s community');
  for (const [source, why] of [
    [/FROM chat_messages posted\s+WHERE posted\.user_id = \$1/, 'posted in its chat'],
    [/FROM message_reactions reaction/, 'reacted in its chat'],
    [/FROM pr_votes vote/, 'voted on a proposal'],
    [/FROM issue_votes vote/, 'voted on a governance question'],
    [/FROM chat_sessions proposed[\s\S]{0,120}is_headless = FALSE/, 'proposed a change (not an auto session)'],
    [/FROM issues filed\s+WHERE filed\.created_by = \$1/, 'filed a request'],
  ]) assert.match(ROUTE, source, `activity: ${why}`);
  // Visibility is the app routes' view rule, whatever put the app in scope.
  assert.match(ROUTE, /\(\$2::boolean OR a\.view_visibility = 'public' OR member\.app_id IS NOT NULL\)/,
    'an app gone view-private drops out for a non-member, favorite or no favorite');
  assert.match(ROUTE, /NOT a\.self_hosted OR \$2::boolean/,
    'and the platform’s own app keeps its admin gate');
  assert.match(ROUTE, /WHERE a\.moderation_suspended_at IS NULL\s+-- One discussion for a community, under its name: its first app's\.\s+AND a\.home_app_id IS NULL\s+AND \(NOT a\.self_hosted/,
    'an app suspended by moderation refuses to open, so it is no discussion either');
  assert.match(ROUTE, /AND view_visibility = 'public' AND NOT self_hosted\s+AND moderation_suspended_at IS NULL/,
    'nor a staging demo row');
  assert.match(ROUTE, /SELECT DISTINCT ON \(m\.app_id\)/, 'one row per app');
  assert.match(ROUTE, /ORDER BY m\.app_id, m\.created_at DESC, m\.id DESC/,
    'the id tiebreak matters: created_at defaults to NOW() and two messages '
    + 'in one transaction share it');
  assert.match(ROUTE, /WHERE m\.thread_type IS NULL\s+AND m\.deleted_at IS NULL/,
    'the general thread, not a card’s or a reply thread’s, and never a deleted message');
  // #2783: EVERY app in scope is a channel, including one nobody has
  // spoken in — so the latest message is joined optionally, and those sort
  // after the ones with activity.
  assert.match(ROUTE, /LEFT JOIN latest ON latest\.app_id = mine\.id/);
  assert.match(ROUTE, /ORDER BY \(mine\.section = 'yours'\) DESC,\s+latest\.created_at DESC NULLS LAST, LOWER\(mine\.name\), mine\.slug/,
    'yours before more; newest first inside each, silent last');
  // #2387 gives chat_messages a per-viewer read cursor (app_chat_reads), so
  // the count this test used to forbid is now a real one — and it is
  // computed from that cursor, not invented.
  assert.match(ROUTE, /JOIN app_chat_reads rc ON rc\.app_id = m\.app_id AND rc\.user_id = \$1/);
  assert.match(ROUTE, /m\.id > rc\.last_read_message_id/);
  assert.match(ROUTE, /m\.user_id IS NOT NULL AND m\.user_id <> \$1/,
    'from other people: your own lines and authorless system lines are not unread');
  assert.match(ROUTE, /appChat\.ensureReadCursors\(pool, req\.user\.id, missing\)/,
    'an app seen for the first time starts at zero');
});

test('the route is registered after the workshop one', () => {
  const server = read('server.js');
  assert.match(server, /const \{ messagesOverviewRoutes \} = require\('\.\/src\/routes\/messages-overview'\);/);
  assert.match(server, /app\.use\(messagesOverviewRoutes\(config\)\);/);
});

test('the search and the plus ship in the prerendered document; the filter row is gone', () => {
  for (const id of ['messages-search', 'messages-new']) {
    assert.ok(HTML.includes(`id="${id}"`), `#${id} is in the shipped shell`);
  }
  for (const id of ['messages-filters', 'messages-filter-all', 'messages-filter-people', 'messages-filter-agents',
    'messages-filter-apps', 'messages-filter-channels', 'messages-compose', 'messages-new-agent']) {
    assert.ok(!HTML.includes(`id="${id}"`), `#${id} is retired`);
  }
  assert.match(HTML, /<div class="messages-toolbar"><span class="dev-ws-newchat messages-new-line"[^>]*><button[^>]*id="messages-new"[\s\S]*?<\/span><label class="messages-search dev-ws-search">[\s\S]*?id="messages-search"/,
    'New message across the panel, then the search');
  assert.ok(!HTML.includes('id="messages-new-menu"'), 'there is no popover any more');
  assert.ok(!HTML.includes('data-inbox-section'), 'the sections draw once the rows arrive, after mount');
});

test('one row shape, under Unread and Earlier; nothing folds and nothing waits behind "older"', () => {
  assert.doesNotMatch(SCREEN, /ChangeRow|ChangeTile|SessionRow/, 'a change has no row in Messages any more');
  assert.doesNotMatch(SCREEN, /MayorSessionRow/, 'an agent chat has no row any more');
  assert.doesNotMatch(SCREEN, /<KindPill kind="app" \/>/, 'a section heading says it once');
  assert.doesNotMatch(SCREEN, /SECTION_LABELS|INBOX_SECTIONS|shownInSection|agentAsksForYou|agentsExpanded/);
  assert.doesNotMatch(SCREEN, /data-inbox-session|data-inbox-fold|data-inbox-more|messages-inbox-older|messages-section-toggle/);
  for (const name of ['shownInSection', 'sectionRuns', 'agentAsksForYou', 'AGENTS_SHOWN', 'AGENTS_RECENT_DAYS']) {
    assert.equal(inbox[name], undefined, `${name} went with Agents`);
  }
  // The headings: Unread with how many, then Earlier, in small caps, never a fold.
  const head = SCREEN.slice(SCREEN.indexOf('function SectionHead'));
  const fn = head.slice(0, head.indexOf('\n}\n'));
  assert.match(fn, /<h3 className="messages-section-head" data-inbox-section=\{section\}>\s*<span className="messages-section-name">\{section === 'unread' \? t\('messages:inbox\.section\.unreadHead', \{ count \}\) : t\('messages:inbox\.section\.earlier'\)\}<\/span>\s*<\/h3>/);
  assert.doesNotMatch(fn, /<button|onClick/, 'the heading is no button: nothing folds');
  // The rows, each part in the shared list of its own, drawn flat on the
  // panel (app.css), once there are any to show; a part with none is not drawn.
  assert.match(SCREEN, /\{foundUnread\.length \? \(\s*<>\s*<SectionHead section="unread" count=\{foundUnread\.length\} \/>\s*<GroupedList className="mx-0" data-inbox-card="unread">\s*\{foundUnread\.map\(inboxRow\)\}\s*<\/GroupedList>/);
  assert.match(SCREEN, /\{foundEarlier\.length \? \(\s*<>\s*<SectionHead section="earlier" \/>\s*<GroupedList className="mx-0" data-inbox-card="earlier">\s*\{foundEarlier\.map\(inboxRow\)\}\s*<\/GroupedList>/);
  assert.match(SCREEN, /chevron=\{false\}\s*\/\/[^\n]*\n\s*inset="none"/, 'no line between rows');
  for (const id of ['messages:inbox.older.show_one', 'messages:inbox.older.show_other', 'messages:inbox.older.hide']) {
    assert.throws(() => message(id), `${id} went with the Agents fold`);
  }
  const conversationRow = SCREEN.slice(SCREEN.indexOf('function ConversationRow'), SCREEN.indexOf('function NewMessageLine()'));
  assert.doesNotMatch(conversationRow, /KindPill/,
    'a person gets none: they are the majority, and a pill on every row says nothing');
});

test('nothing folds, so nothing about folding is remembered (16 Nov 2026)', () => {
  // Agents folded from its heading and the device remembered it
  // (usernode:messages-folded). People never folded, so with Agents gone
  // the store keeps no folded sections at all.
  assert.doesNotMatch(STORE, /usernode:messages-folded|setSectionFolded|savedFolded|FOLDABLE|folded:/,
    'the folded sections are neither read nor written');
  assert.doesNotMatch(STORE, /usernode:messages-filter/, 'nor the retired filter');
  assert.match(STORE, /publish\(\{ online: navigator\.onLine, demo: browserDemo\(\), listCollapsed, showMoreChannels \}\)/,
    'the two layout preferences still arrive after mount, so the first paint matches the prerendered shell');
});

test('the bot\'s row says what waits on you, and the title line counts the conversations unread', () => {
  // Its chat's own activity bar words, from the same store, once it has read.
  assert.match(SCREEN, /const parts = summaryParts\(stripGroups\(botWork\.work\)\);/);
  assert.match(SCREEN, /return parts\.length \? parts\.slice\(0, 2\)\.map\(\(part\) => part\.text\)\.join\(' · '\) : null;/);
  // #5392: the row stays current: again whenever the list opens and when a
  // request's stage moves (5 Nov 2026: a push, never a timer).
  assert.match(SCREEN, /if \(mounted && botConversation\) loadBotWork\(\);/, 'fresh, after mount and whenever the bot\'s last activity moves');
  assert.match(SCREEN, /useWorkChanged\(!!botConversation\);/, 'again when a request\'s stage moves');
  assert.doesNotMatch(SCREEN, /loadBotWork\(\);\s*\}, POLL_MS\)/, 'no timer');
  assert.match(SCREEN, /preview=\{conversation\.homeroomBot \? botLine : null\}/);
  // #5393: a group's preview names its last sender ahead of this; the bot's
  // own line still leads the fallback the DM rows draw. #44 (23 Nov 2026):
  // the line is put together once, in rowPreview, which the row draws and
  // the search reads.
  assert.match(SCREEN, /return ownDirection\(botLine \|\| conversation\.latestSummary \|\| ''\) \|\| t\('messages:inbox\.noMessages'\);/,
    'its last message until then — the bot\'s own line first, then a group\'s sender-prefixed one');
  assert.match(SCREEN, /subtitle=\{rowPreview\(conversation, t, preview\)\}/,
    'the row draws that line');
  assert.throws(() => message('messages:inbox.section.working', { count: 1 }), 'no Agents heading to say "1 working"');
  // 10 Dec 2026 (option A): the conversations with something unread, as blue
  // words at the end of the title line, the Workshop's ask ink; a screen
  // reader hears them in words. A zero says nothing.
  assert.throws(() => message('messages:inbox.section.unread', { count: 3 }), 'the heading\'s grey count went');
  assert.equal(message('messages:inbox.newConversations', { count: 3 }), '3 new');
  assert.equal(message('messages:inbox.newConversationsLabel', { count: 3 }), '3 conversations with unread messages');
  assert.equal(message('messages:inbox.newConversationsLabel', { count: 1 }), '1 conversation with unread messages');
  assert.match(SCREEN, /const unreadConversations = inbox\.filter\(isUnread\)\.length;/);
  const head = SCREEN.slice(SCREEN.indexOf('function ListHead('));
  assert.match(head.slice(0, head.indexOf('\n}\n')), /\{unread \? \(/, 'a zero says nothing');
  assert.match(read('public/css/app.css'), /\.messages-list-new \{\n[^}]*color: var\(--ws-ask-ink\);/);
  assert.doesNotMatch(SCREEN, /messages-section-aside-ask/);
});

test('#5393: a group row shows its members\' faces and names the person who spoke last', () => {
  // The tile is the people in it, not the title's first letters. Only
  // people who have joined count; the viewer is never one of the faces; at
  // most two are drawn, stacked in the same 44px box the `lg` square takes
  // so the row's separator inset holds.
  const faces = SCREEN.slice(SCREEN.indexOf('function GroupFaces('), SCREEN.indexOf('const ConversationRow = memo('));
  assert.ok(faces.length > 0, 'GroupFaces is defined before the row');
  assert.match(faces, /member\.status === 'member' && Number\(member\.id\) !== viewerId/,
    'joined members only, and never the viewer');
  assert.match(faces, /\.slice\(0, 2\)/, 'two faces at most');
  assert.match(faces, /<span className="messages-group-faces" aria-hidden="true">/, 'two members: the stacked pair');
  // Each face is a person, so round (UserAvatar draws a person with
  // PersonAvatar whatever shape it is asked for); `sm` is its 28px.
  assert.match(faces, /<UserAvatar user=\{others\[0\]\} size="sm" \/>/, 'each face the kit\'s own sm picture');
  // The row draws it for a group the viewer is in; a DM and an unanswered
  // invitation keep today's tile.
  const row = SCREEN.slice(SCREEN.indexOf('const ConversationRow = memo('), SCREEN.indexOf('function NewMessageLine()'));
  assert.match(row, /leading=\{conversation\.kind === 'group' && !invited\s*\? <GroupFaces conversation=\{conversation\} \/>/);
  assert.doesNotMatch(row.slice(row.indexOf('<UserAvatar')), /<GroupFaces/, 'the fallback tile is the old one');
  // The preview names its last sender, the way #general's row already does
  // (rowPreview, which the search reads too since #44): an invitation has
  // said it is one before the sender is looked at.
  const preview = SCREEN.slice(SCREEN.indexOf('function rowPreview('), SCREEN.indexOf('const ConversationRow = memo('));
  assert.ok(preview.indexOf("if (conversation.membershipStatus === 'invited') {") < preview.indexOf('const groupSender'), 'an invitation first');
  assert.match(preview, /const groupSender = conversation\.kind === 'group' \? conversation\.latestMessage\?\.sender \|\| null : null;/);
  assert.match(preview, /t\('messages:inbox\.previewYou', \{ message: ownDirection\(conversation\.latestSummary\) \}\)/, 'the viewer\'s own message reads "You: …"');
  assert.match(preview, /t\('messages:inbox\.previewBy', \{ username: groupSender\.username, message: ownDirection\(conversation\.latestSummary\) \}\)/, 'anyone else reads "@name: …"');
  assert.equal(message('messages:inbox.previewYou', { message: 'hi' }), 'You: hi');
  assert.equal(message('messages:inbox.previewBy', { username: 'ada', message: 'hi' }), '@ada: hi');
  // The pair keeps the shared row's tile geometry: a 44px box, so the row's
  // tile inset (16 + 44 + 16, ListRow's start-[4.75rem]) holds.
  const css = read('public/css/app.css');
  assert.match(css, /\.messages-group-faces \{ position: relative; flex: 0 0 44px; width: 44px; height: 44px; \}/);
  assert.match(read('frontend/@/components/ui/grouped-list.tsx'), /after:start-\[4\.75rem\]/);
  assert.match(css, /\.messages-group-faces > :last-child \{ inset-inline-end: 0; bottom: 0; box-shadow: 0 0 0 2px var\(--dc-sheet-solid, var\(--app-bg\)\); \}/);
  // The sidebar nested the latest conversations with one face each (v3)
  // until 7 Nov 2026; nothing is nested under Messages now.
  assert.doesNotMatch(SCREEN, /function railRow\(/);
  assert.doesNotMatch(css, /platform-rail-face/);
});

test('on a desktop with nothing open the list is the page, and a place lit in the sidebar wears the lit ink (v3)', () => {
  const css = read('public/css/app.css');
  // The list stood beside the strip as a 264px column of compact rows; the
  // sidebar of rows is on every desktop window now, and the list is a page.
  const P = 'html:not(.un-kb) body:has(#platform-tabs:not(.hidden):not(.platform-tabs-peek):not(.platform-tabs-folded)) #messages-screen > .messages-layout > .messages-list-pane';
  assert.ok(!css.includes(`${P} .messages-conversation-row {`), 'no compact column rows');
  assert.ok(!css.includes(`${P} {`), 'no column');
  assert.match(css, /\.messages-layout\.messages-list-page > \.messages-list-pane \{\n    flex: 1 1 auto;/);
  assert.doesNotMatch(css, /messages-more-channels/, 'the chevron row is gone');
  // A place open under a community's row is lit like a tab.
  assert.match(css, /\.platform-rail-nest :is\(\.dev-ws-place, \.platform-rail-sub\)\[aria-current="page"\] \{\n    background: var\(--lit-tint\);\n    color: var\(--lit-ink\);/);
});

test('Messages draws no change in flight, and reads nothing from the Improve store (16 Nov 2026)', () => {
  // The changes are listed on the Homeroom bot tab, the Homeroom menu and
  // each project's Workshop; Messages is conversations alone.
  assert.doesNotMatch(SCREEN, /improveStore|improve-store|improve-controller|session-row|Improve\.loadSessions/,
    'neither the store nor its load nor its row');
  assert.doesNotMatch(SCREEN, /notificationsStore|sessionUnreadIds/, 'nor the news marks a change row carried');
  assert.doesNotMatch(SCREEN, /useMessages\('agent'\)/, 'nor the words a change in flight is said in');
  assert.doesNotMatch(read('frontend/src/features/messages/inbox.ts'), /sessions\??:|'session'|ChangeInFlight/, 'the merge takes conversations alone');
  assert.doesNotMatch(STORE, /sessions:/, 'and this store holds no copy of that list');
  // Messages was the Improve store's list's last surface, so the list and
  // its row went too (tests/improve-work-order-rows.test.js).
  assert.equal(fs.existsSync(path.join(ROOT, 'frontend/src/features/improve/session-row.tsx')), false,
    'the change row has no surface left');
  assert.doesNotMatch(read('frontend/src/features/improve/improve-store.js'), /^\s+(sessions|otherSessions|sessionsLoaded|loadingSessions): /m,
    'nor does the store hold the list');
  // Their styles left with them.
  const css = read('public/css/app.css');
  for (const rule of ['.messages-inbox-session', '.messages-inbox-change-tile', '.messages-inbox-older', '.messages-section-toggle', '.messages-section-chevron', '.messages-section-aside-ask', '[data-inbox-unseen]']) {
    assert.ok(!css.includes(rule), `${rule} has no rule left`);
  }
});

// ── Channels as things a message can name (#2783) ─────────────────────

const channels = loadTsx('frontend/src/features/messages/channels.ts');
const overview = require('../src/routes/messages-overview');

test('#general and the viewer\'s apps are the channel directory, #general first', () => {
  const list = channels.channelDirectory(
    [{ id: 3, kind: 'direct', title: 'ada' }, { id: 7, kind: 'channel', title: 'general', channelKey: 'general' }],
    [{ slug: 'recipe-ab12', name: 'Recipe Box', channel: 'recipe-box' }, { slug: 'Odd_Slug', name: '42' }],
  );
  assert.deepEqual(list.map((c) => [c.handle, c.target]), [
    ['general', '#messages/7'],
    ['recipe-box', '#messages/app/recipe-ab12'],
  ], 'a handle must start with a letter, so an app whose only name is a number has none to be named by');
  assert.equal(channels.channelHref('general'), '#messages/channel/general');
});

test('#name is a channel only when the viewer has one; #123 stays an issue and PR#123 a PR', () => {
  const known = new Set(['general', 'recipe-box']);
  const segs = channels.tokenizeRefs('see #general and #recipe-box, not #todo — #123 and PR#9 @ada', known);
  assert.deepEqual(segs.filter((s) => s.type !== 'text'), [
    { type: 'channel', handle: 'general' },
    { type: 'channel', handle: 'recipe-box' },
    { type: 'ref', isPr: false, num: '123', label: '#123' },
    { type: 'ref', isPr: true, num: '9', label: 'PR#9' },
    { type: 'mention', name: 'ada' },
  ]);
  assert.equal(segs.map((s) => s.value || '').join('').includes('#todo'), true, 'an unknown #word is left as text');
  assert.deepEqual(channels.tokenizeRefs('x#general', known), [{ type: 'text', value: 'x#general' }],
    'not inside a word');
  assert.deepEqual(channels.tokenizeRefs('thanks @homeroombot', known), [
    { type: 'text', value: 'thanks ' },
    { type: 'mention', name: 'homeroombot' },
  ], 'the no-space bot handle is one mention');
  assert.equal(channels.isBotMention('HomeroomBot'), true);
  assert.equal(channels.isBotMention('homeroombot'), true);
  assert.equal(channels.isBotMention('homeroombotx'), false);
});

test('the app chat chips the same channels, as a link and not as a drawer ref', () => {
  const gc = read('public/js/group-chat.js');
  assert.match(gc, /window\.UsernodeReact\?\.messages\?\.channels\?\.\(\)/, 'it reads the Messages store\'s directory');
  assert.match(gc, /link\.className = 'gc-channel-ref';/);
  assert.match(gc, /return \{ href: `#messages\/channel\/\$\{handle\}`, handle, topic: false \};/);
  // #4417: inside a project, its topics' handles (and the ones they had
  // before a rename) come first, and link to the topic's channel there.
  assert.match(gc, /window\.UsernodeReact\?\.places\?\.topicHandles\?\.\(slug\)/);
  assert.match(gc, /href: `#app\/\$\{encodeURIComponent\(slug\)\}\/dev\/c\/\$\{topic\}`, handle: topic, topic: true/);
  assert.doesNotMatch(gc, /gc-ref gc-ref-channel/, 'never `.gc-ref`, which the chat sends to the activity drawer');
  const app = read('public/js/app.js');
  assert.match(app, /parts\[1\] === 'channel'[\s\S]{0,160}openChannel\?\.\(parts\[2\] \|\| ''\)/);
  assert.match(STORE, /export function openChannel\(raw: string\): void/);
  assert.match(STORE, /window\.location\.replace\(found\.target\)/, 'the link\'s own history entry is replaced');
});

test('an app\'s channel handle is its name folded, unique within the viewer\'s list', () => {
  assert.equal(overview.channelHandle('Recipe Box!'), 'recipe-box');
  assert.equal(overview.channelHandle('42'), null);
  const list = overview.channelHandles([
    overview.toDiscussion({ slug: 'recipe-ab12', name: 'Recipe Box' }),
    overview.toDiscussion({ slug: 'recipe-cd34', name: 'recipe box' }),
    overview.toDiscussion({ slug: 'general-99', name: 'General' }),
  ]);
  assert.deepEqual(list.map((d) => d.channel), ['recipe-box', 'recipe-cd34', 'general-99'],
    'a second "Recipe Box" and an app named General fall back to their slugs');
  // #2967: the handles stay unique across BOTH sections — a `#name` in a
  // message resolves against the whole list, not one half of it.
  const sectioned = overview.channelHandles([
    overview.toDiscussion({ slug: 'notes-a1', name: 'Notes', section: 'yours' }),
    overview.toDiscussion({ slug: 'notes-b2', name: 'Notes', section: 'more' }),
  ]);
  assert.deepEqual(sectioned.map((d) => [d.section, d.channel]), [['yours', 'notes'], ['more', 'notes-b2']]);
});

test('a discussion row carries its section and unread count (#2967, #2387)', () => {
  const row = overview.toDiscussion({
    slug: 'recipe-ab12', name: 'Recipe Box', section: 'more', unread_count: '4',
    last_message: 'hi', last_at: '2026-01-02T00:00:00Z', last_by: 'ada',
  });
  assert.equal(row.section, 'more');
  assert.equal(row.unreadCount, 4, 'COUNT(*) arrives as a number; a string one is coerced');
  const bare = overview.toDiscussion({ slug: 'x', name: 'X' });
  assert.equal(bare.section, 'yours', 'anything but "more" is yours');
  assert.equal(bare.unreadCount, 0);
});

test('an app channel opened in Messages mounts its chat after React commits, so its composer is wired', () => {
  // renderGroupChatTab mounts the chat as a portal and then looks up
  // `#gc-input` to wire send, drafts and the @ / # menus. Called inside the
  // effect, the portal could not flush and nothing typed there ever sent.
  const thread = SCREEN.slice(SCREEN.indexOf('function AppDiscussionThread'));
  const body = thread.slice(0, thread.indexOf('\n}\n'));
  assert.match(body, /const timer = window\.setTimeout\(\(\) => \{\s*if \(live\) view\?\.renderGroupChatTab\?\.\(\{ host: el, slug, name, readOnly, archived \}\);\s*\}, 0\);/);
  assert.match(body, /live = false;\s*window\.clearTimeout\(timer\);/);
});

// ── Bug h: the discussion pane's header tile is the app's own ────────────
//
// The pane header built its tile from `{ name }` alone, so `iconViewFor`
// could only ever fall through to the name's first letter: a "W" over the
// Whiteboard channel whose inbox row, one column to the left, wears the
// palette emoji. The header now draws the ROW's icon fields, and the app
// record the pane fetches when there is no row.

test('bug h: the discussion header draws the tile the inbox row draws', () => {
  const thread = SCREEN.slice(SCREEN.indexOf('function AppDiscussionThread'));
  const body = thread.slice(0, thread.indexOf('\n}\n'));
  // The row, once, feeding both the #handle and the artwork.
  assert.match(body, /const row = snap\.discussions\.find\(\(item\) => item\.slug === slug\) \|\| null;/);
  assert.match(body, /const handle = row\?\.channel \|\| null;/);
  // The row's own two fields first (the pair an app tile is drawn from)
  // and the fetched app record when there is no row.
  assert.match(body, /icon_url: row \? row\.iconUrl : \(ready \? context\.iconUrl : null\),/);
  assert.match(body, /icon_emoji: row \? row\.iconEmoji : \(ready \? context\.iconEmoji : null\),/);
  const header = body.slice(body.indexOf('<HeadRow'));
  assert.ok(header.length < body.length, 'the header is the thread\'s header frame');
  assert.match(header, /data-icon=\{appIconKind\(iconRecord as never\)\}/);
  assert.match(header, /<AppIconContent app=\{iconRecord as never\} \/>/);
  assert.doesNotMatch(header, /\{ name \} as never/, 'never the name alone again');
  // The inbox's own channel rows that drew the same pair were never
  // rendered, and went with the move onto the shared row.
  assert.doesNotMatch(SCREEN, /function (AppChannelRow|GeneralChannelRow)\b/);
});

test('bug h: the discussion context carries the app artwork, for a header with no inbox row', async () => {
  // EXECUTED against the store, with `fetch` stubbed: a discussion opened by
  // address for an app the viewer has no channel row for (a non-member
  // following a link), whose record has an emoji, and one with an uploaded
  // icon — which `/api/apps/:slug` sends as the raw row's `icon_image_id`,
  // so the store spells the platform's own `/app-icons/<id>` address, as
  // src/routes/messages-overview.js does for the row.
  const { navStore } = loadTsx('frontend/src/features/nav/nav-store.js');
  const api = {
    MessagesApiError: class MessagesApiError extends Error {},
    strictId: (value) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null),
    listConversations: async () => [],
  };
  const store = loadTsx('frontend/src/features/messages/store.ts', {
    stubs: { './api': api, '../nav/nav-store.js': { navStore } },
  });
  const { renderToHtml, createElement } = require('./lib/render-tsx');
  const APPS = {
    'karaoke-77aa': { slug: 'karaoke-77aa', name: 'Karaoke Night', icon_emoji: '🎤', icon_image_id: null, can_collaborate: false },
    'garden-12ab': { slug: 'garden-12ab', name: 'Pixel Garden', icon_emoji: null, icon_image_id: 31, can_collaborate: true },
  };
  const saved = { window: globalThis.window, fetch: globalThis.fetch };
  globalThis.window = { location: { search: '', hash: '' }, App: { user: { id: 7 } } };
  globalThis.fetch = async (url) => {
    const m = /^\/api\/apps\/([^/?]+)(?:\?manifest=summary)?$/.exec(url);
    if (m && APPS[m[1]]) return { ok: true, json: async () => ({ app: APPS[m[1]] }) };
    if (String(url).startsWith('/api/messages/app-discussions')) return { ok: true, json: async () => ({ discussions: [] }) };
    return { ok: false, json: async () => null };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  // The snapshot, read the way the pane reads it.
  const context = () => {
    let out = null;
    renderToHtml(createElement(() => { out = store.useMessagesSnapshot().discussionContext; return null; }));
    return out;
  };
  try {
    store.route(null, 'karaoke-77aa');
    await settle(); await settle(); await settle();
    assert.deepEqual({ ...context() }, {
      slug: 'karaoke-77aa', name: 'Karaoke Night', archived: false, readOnly: true, iconUrl: null, iconEmoji: '🎤',
    });
    store.route(null, 'garden-12ab');
    await settle(); await settle(); await settle();
    assert.deepEqual({ ...context() }, {
      slug: 'garden-12ab', name: 'Pixel Garden', archived: false, readOnly: false, iconUrl: '/app-icons/31', iconEmoji: null,
    });
  } finally {
    globalThis.window = saved.window;
    globalThis.fetch = saved.fetch;
  }
});

test('a new account\'s Messages says it is empty: #general is read but never listed here (sign-up test, 19 Oct 2026)', () => {
  // Every account is in #general, so the read always has it, and the list
  // leaves it out: the empty state has to ask the list, or it never shows.
  assert.deepEqual(inbox.buildInbox({ conversations: [{ id: 3, kind: 'channel', lastActivityAt: at('2026-10-19T00:00:00Z') }] }), []);
  assert.match(SCREEN, /\{!snap\.loadingList && !snap\.error && snap\.listLoaded && !inbox\.length\n\s+\? <div className="messages-empty"><h3>\{t\('messages:inbox\.empty\.title'\)\}<\/h3>/);
  assert.doesNotMatch(SCREEN, /!snap\.conversations\.length && !inbox\.length/);
  assert.equal(message('messages:inbox.empty.title'), 'No messages yet');
});


test('the jump-to-bottom shortcut shows only above the end of a visible overflowing inbox', () => {
  const { showsToEnd } = loadTsx('frontend/src/features/messages/inbox-to-end.tsx');
  assert.equal(showsToEnd({ clientHeight: 500, scrollHeight: 500, scrollTop: 0 }), false);
  assert.equal(showsToEnd({ clientHeight: 0, scrollHeight: 900, scrollTop: 0 }), false);
  assert.equal(showsToEnd({ clientHeight: 500, scrollHeight: 1200, scrollTop: 0 }), true);
  assert.equal(showsToEnd({ clientHeight: 500, scrollHeight: 1200, scrollTop: 580 }), false);
  assert.equal(showsToEnd({ clientHeight: 500, scrollHeight: 1200, scrollTop: 579 }), true);
  assert.match(SCREEN, /<InboxToEnd scroller=\{scrollRef\} \/>/);
  // Desktop polish 10: it says what it does, not where it lands. Since
  // 10 Dec 2026 it says so only as its name and tooltip: the button itself
  // is a chat's Jump to latest, a chevron with no words.
  assert.equal(message('messages:inbox.toEnd.name'), 'Jump to the bottom of the list');
  assert.throws(() => message('messages:inbox.toEnd.label'), 'the worded label went with the words');
});

// ── New message (10 Dec 2026, MESSAGES IS THE WORKSHOP'S CARD) ─────────

const newMessage = loadTsx('frontend/src/features/messages/new-message.tsx');

test('New message suggests the people of the conversations listed, newest first, each once, never the viewer, a bot or someone chosen', () => {
  const ada = { id: 2, username: 'ada', status: 'member' };
  const lin = { id: 3, username: 'lin', status: 'member' };
  const jo = { id: 4, username: 'jo', status: 'member' };
  const me = { id: 1, username: 'me', status: 'member' };
  const bot = { id: 9, username: 'homeroom_bot', status: 'member', bot: true };
  const conversations = [
    { kind: 'direct', membershipStatus: 'member', peer: ada, members: [me, ada] },
    { kind: 'direct', homeroomBot: true, membershipStatus: 'member', peer: bot, members: [me, bot] },
    { kind: 'group', membershipStatus: 'member', peer: null, members: [me, ada, lin, { id: 5, username: 'asked', status: 'invited' }] },
    { kind: 'group', membershipStatus: 'invited', peer: null, members: [jo] },
    { kind: 'channel', membershipStatus: 'member', peer: null, members: [jo] },
  ];
  const people = newMessage.suggestedPeople(conversations, 1);
  assert.deepEqual(people.map((p) => p.username), ['ada', 'lin'],
    'not the viewer, the bot, someone only asked, an invitation not answered, nor a channel');
  assert.deepEqual(newMessage.suggestedPeople(conversations, 1, [ada]).map((p) => p.username), ['lin'], 'not someone already in To');
  assert.equal(newMessage.suggestedPeople(conversations, 1, [], 1).length, 1, 'a few, not everyone');
  assert.equal(newMessage.SUGGESTED_PEOPLE, 5);
});

test('a group New message makes is named after its people, within the server\'s 80 characters', () => {
  assert.equal(newMessage.groupTitleFor([{ username: 'ada' }, { username: 'lin' }]), 'ada, lin');
  const long = newMessage.groupTitleFor(Array.from({ length: 12 }, (_, i) => ({ username: `person-number-${i}` })));
  assert.ok(long.length <= 80, long);
  assert.ok(long.endsWith('…'));
  // The server's own rule (services/conversations.js normalizeTitle).
  assert.match(read('src/services/conversations.js'), /return title && title\.length <= 80 \? title : null;/);
});

test('New message opens over the list without an address, and Back closes it first', () => {
  const store = read('frontend/src/features/messages/new-message-store.ts');
  assert.match(store, /export const newMessageStore = createStore\(\{ open: false, nonce: 0 \}\);/, 'closed in the first render');
  assert.match(STORE, /if \(state\.route\.open && !state\.route\.conversationId && !state\.route\.appSlug && closeNewMessage\(\)\) return true;/,
    'the device\'s Back closes it before leaving the screen');
  assert.match(SCREEN, /if \(snap\.route\.conversationId \|\| snap\.route\.appSlug \|\| !snap\.route\.open\) closeNewMessage\(\);/,
    'a conversation opening, or the screen going, puts it away');
  assert.match(SCREEN, /data-messages-room=\{room \|\| 'over'\}/, 'the Workshop\'s rule says where the chat stands');
  assert.match(SCREEN, /const room = useSideRoomOf\(MESSAGES_BOX\);/);
  assert.match(SCREEN, /document\.querySelector\('#messages-screen > \.dev-ws-room'\)/, 'measured on the page\'s usable width, as All workshop threads is');
});
