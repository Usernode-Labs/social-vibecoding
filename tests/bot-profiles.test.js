'use strict';

// 5 Nov 2026 (docs/plans/bot-one-model.md, step 5): threads as the unit.
// Each thread kind has one profile (src/services/bot-profiles.js): the
// surface that runs its turn, its tool scope and tools, its limits, its
// prompt section and, on a project's thread, when it speaks. One entry
// (src/services/thread-bot.js) runs a message by its kind.
//
// What this pins:
//   1. Every kind has a profile; every project-thread place type has a kind;
//      a message in a person's chat is private. 14 Nov 2026: Main Chat is
//      gone, and so is its kind `main`: every message there is in a thread,
//      and no tool exists only to open one from Main. Step 6 (19 Nov 2026):
//      a design and a live draft are the private profile's capabilities,
//      not kinds of their own.
//   2. No surface offers a tool its kinds' profiles (and, in a private
//      thread, the capabilities' lists) do not list, and every rule a
//      profile names is one the voice's gate runs.
//   3. The surfaces' limits are their profiles' (nothing changed in value),
//      and a private thread's turn grows to a capability's only while it is
//      loaded.
//   4. The entry runs each kind on its surface, and the callers use it.
//
// Run with: node --test tests/bot-profiles.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const profiles = require('../src/services/bot-profiles');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('every thread kind has its profile, and every place its kind', () => {
  assert.deepEqual(profiles.KINDS, ['private', 'request', 'change', 'channel', 'reply']);
  assert.ok(!('main' in profiles.PROFILES), 'Main Chat\'s profile is retired');
  for (const kind of ['design', 'draft']) assert.ok(!(kind in profiles.PROFILES), `step 6: ${kind} is a capability, not a kind`);
  for (const kind of profiles.KINDS) {
    const p = profiles.profileOf(kind);
    assert.equal(p.kind, kind);
    assert.ok(['chat', 'thread'].includes(p.surface), kind);
    assert.ok(['main', 'thread'].includes(p.scope), kind);
    assert.ok(p.tools.length && p.limits && p.prompt, kind);
  }
  // Step 6: what a private thread's turn adds by the thread's state. A
  // draft's tools are its own (live-draft-bot.js TOOLS), none of src/services/bot-tools/.
  // Artifacts, stage 2: and a plain page's (the artifact capability).
  assert.deepEqual(profiles.profileOf('private').capabilities, ['design', 'draft', 'artifact']);
  for (const name of profiles.profileOf('private').capabilities) {
    const cap = profiles.capabilityOf(name);
    assert.equal(cap.capability, name);
    assert.ok(['design', 'draft', 'artifact'].includes(cap.scope), name);
    assert.ok(cap.tools.length && cap.limits && cap.prompt, name);
  }
  assert.throws(() => profiles.capabilityOf('elsewhere'), /no capability elsewhere/);
  for (const [type, kind] of Object.entries({ issue: 'request', session: 'change', chat: 'channel', category: 'channel', message: 'reply' })) {
    assert.equal(profiles.kindOfPlace({ type, ref: 1 }), kind, type);
    assert.ok(profiles.profileOf(kind).places.includes(type));
  }
  assert.equal(profiles.kindOfPlace({ type: 'nowhere' }), null);
  assert.equal(profiles.kindInChat({}), 'private', 'never Main: a message in no other thread is its own thread\'s first');
  assert.equal(profiles.kindInChat({ threadRootId: 9 }), 'private');
  assert.equal(profiles.kindInChat({ threadRequest: { appId: 1, issueNumber: 2 } }), 'private', 'a request card\'s thread from before');
  assert.equal(profiles.kindInChat({ threadDesign: { rootId: 9 } }), 'private', 'a design thread is private, with the design capability');
  assert.equal(profiles.kindInChat({ threadLiveDraft: { id: 3 } }), 'private');
  assert.deepEqual(profiles.capabilitiesInChat({}), []);
  assert.deepEqual(profiles.capabilitiesInChat({ threadDesign: { rootId: 9 } }), ['design']);
  assert.deepEqual(profiles.capabilitiesInChat({ threadLiveDraft: { id: 3 }, threadDesign: { rootId: 9 } }), ['design', 'draft']);
  // A thread's artifact is opened by its kind: a design's tools, or a plain page's.
  assert.deepEqual(profiles.capabilitiesInChat({ threadDesign: { rootId: 9, artifactKind: 'design' } }), ['design']);
  assert.deepEqual(profiles.capabilitiesInChat({ threadDesign: { rootId: 9, artifactKind: 'page' } }), ['artifact']);
  assert.throws(() => profiles.profileOf('elsewhere'), /no thread kind elsewhere/);
});

test('no surface offers a tool its profile does not list, and every rule named is run', () => {
  const voice = require('../src/services/homeroom-bot-voice');
  const flags = [{}, { ownChange: true, requestChange: true, openChangeCount: 2, platform: true, planWaiting: true }, { otherChange: true }];
  for (const type of ['issue', 'session', 'chat', 'category', 'message']) {
    const listed = profiles.profileOfPlace({ type }).tools;
    for (const f of flags) {
      for (const t of voice.toolsFor({ type, ref: 1 }, f)) assert.ok(listed.includes(t.function.name), `${type}: ${t.function.name}`);
    }
  }
  const chat = profiles.profileOf('private').tools;
  const mayorTools = require('../src/services/homeroom-bot-mayor').TOOLS.map((t) => t.function.name);
  for (const name of mayorTools) assert.ok(chat.includes(name), `private: ${name}`);
  // What Main could do, a thread still can: draft a request, start a
  // project, draw a screen, answer a question. Only the tool that opened a
  // thread from Main is gone. Step 6: a screen is started (start_design),
  // never handed to a designer, and a waiting plan is changed (change_plan).
  for (const name of ['offer_request', 'offer_new_project', 'start_design', 'answer_question', 'change_plan', 'my_work', 'close_thread', 'reply']) {
    assert.ok(mayorTools.includes(name) && chat.includes(name), name);
  }
  assert.ok(!mayorTools.includes('start_project_thread') && !chat.includes('start_project_thread'));
  assert.ok(!mayorTools.includes('draw_screen') && !chat.includes('draw_screen'), 'nothing hands a screen to a designer');
  // Step 6: a capability lists exactly what its session offers the turn.
  const design = profiles.capabilityOf('design').tools;
  const designTools = require('../src/services/design-bot').TOOLS.map((t) => t.function.name);
  for (const name of designTools) assert.ok(design.includes(name), `design: ${name}`);
  for (const name of design) assert.ok(designTools.includes(name), `design lists ${name}, which its session offers`);
  const draft = profiles.capabilityOf('draft').tools;
  const draftTools = require('../src/services/live-draft-bot').TOOLS.map((t) => t.function.name);
  for (const name of draftTools) assert.ok(draft.includes(name), `draft: ${name}`);
  for (const name of draft) assert.ok(draftTools.includes(name), `draft lists ${name}, which its session offers`);
  // The chat's own reply, close_thread and offer_request serve both: no
  // capability declares a second one.
  for (const name of ['reply', 'close_thread', 'offer_request']) {
    assert.ok(!design.includes(name) && !draft.includes(name), `${name} is the chat's own`);
  }
  for (const kind of ['request', 'change', 'channel', 'reply']) {
    const speaks = profiles.profileOf(kind).speaks;
    assert.deepEqual(speaks.slice(0, profiles.THREAD_CHECKS.length), profiles.THREAD_CHECKS, `${kind}: the common checks first`);
    for (const rule of speaks) assert.equal(typeof voice.SPEAK_RULES[rule], 'function', `${kind}: ${rule}`);
  }
});

// 20 Nov 2026 (live-draft review, E): the chat searches the web, a few times
// a turn at most; a project's thread does not.
test('E: a private thread may search the web, up to its profile\'s cap; no project thread does', () => {
  assert.ok(profiles.profileOf('private').tools.includes('web_search'));
  for (const kind of ['request', 'change', 'channel', 'reply']) assert.ok(!profiles.profileOf(kind).tools.includes('web_search'), kind);
  for (const name of profiles.profileOf('private').capabilities) {
    assert.ok(!profiles.capabilityOf(name).tools.includes('web_search'), `${name}: the chat's own, in every capability`);
  }
  assert.equal(profiles.CHAT_LIMITS.searchesPerTurn, 3);
  assert.equal(require('../src/services/bot-web-search').SEARCHES_PER_TURN, profiles.CHAT_LIMITS.searchesPerTurn);
  const tools = require('../src/services/bot-tools');
  assert.equal(tools.toolsFor(['web_search'], 'main')[0].function.name, 'web_search');
  assert.ok(!tools.offers('web_search', 'thread') && !tools.offers('web_search', 'design'));
  assert.match(read('src/services/homeroom-bot-mayor.js'), /const webTools = ctx\.webSearch \? botTools\.toolsFor\(\['web_search'\], 'main'\) : \[\];/);
});

test('#6389: the change thread may make its own version of somebody else\'s change', () => {
  assert.ok(profiles.profileOf('change').tools.includes('make_own_version'));
  const voice = require('../src/services/homeroom-bot-voice');
  const names = (f) => voice.toolsFor({ type: 'session', ref: 1 }, f).map((t) => t.function.name);
  assert.ok(names({ otherChange: true }).includes('make_own_version'));
  assert.ok(!names({ ownChange: true }).includes('make_own_version'), 'never on the bot\'s own change');
});

test('#6384: a plan is read in the chat, on a request and on a change, and nowhere else', () => {
  for (const kind of ['private', 'request', 'change']) {
    assert.ok(profiles.profileOf(kind).tools.includes('get_spec'), kind);
  }
  for (const kind of ['channel', 'reply']) {
    assert.ok(!profiles.profileOf(kind).tools.includes('get_spec'), `${kind} posts no plans`);
  }
  assert.ok(!profiles.capabilityOf('design').tools.includes('get_spec'), 'the design adds no plan reads of its own');
  const voice = require('../src/services/homeroom-bot-voice');
  const names = (place) => voice.toolsFor(place, { platform: true }).map((t) => t.function.name);
  for (const type of ['issue', 'session']) assert.ok(names({ type, ref: 1 }).includes('get_spec'), type);
  for (const type of ['chat', 'category', 'message']) assert.ok(!names({ type, ref: 1 }).includes('get_spec'), type);
});

// 6 Nov 2026 (#6395): a plain "Go ahead" on a request is heard after the
// rules that already answer a person, and before the silence.
test('the request profile hears a plain Go ahead right after a followed post', () => {
  const speaks = profiles.profileOf('request').speaks;
  assert.equal(speaks[speaks.indexOf('followed_a_post') + 1], 'go_ahead_reply');
  assert.ok(speaks.indexOf('go_ahead_reply') < speaks.indexOf('addressed_or_stop'));
});

// #6539: a change's thread hears the follow-up straight after the bot's post,
// after the words already passed on as an ask and the bot's own change, and
// before the silence that needs an @.
test('the change profile hears a follow-up after the bot\'s post, before the silence', () => {
  const speaks = profiles.profileOf('change').speaks;
  assert.equal(speaks[speaks.indexOf('followed_change_post') - 1], 'own_change');
  assert.equal(speaks[speaks.indexOf('followed_change_post') + 1], 'addressed');
  assert.ok(speaks.indexOf('not_queued_as_ask') < speaks.indexOf('followed_change_post'));
  assert.ok(!profiles.profileOf('request').speaks.includes('followed_change_post'), 'a request keeps its own rule');
});

test('the surfaces\' limits are their profiles\'', () => {
  const mayor = require('../src/services/homeroom-bot-mayor');
  const voice = require('../src/services/homeroom-bot-voice');
  assert.deepEqual([mayor.MAX_ROUNDS, mayor.MAX_OFFERS], [16, 3]);
  assert.equal(mayor.MAX_ROUNDS, profiles.CHAT_LIMITS.rounds);
  assert.deepEqual([voice.MAX_ROUNDS, voice.MAX_READS_PER_TURN], [12, 8]);
  assert.equal(voice.MAX_ROUNDS, profiles.THREAD_LIMITS.rounds);
  for (const [file, name] of [
    ['src/services/homeroom-bot-mayor.js', 'CHAT_LIMITS'], ['src/services/homeroom-bot-voice.js', 'THREAD_LIMITS'],
    ['src/services/design-bot.js', 'DESIGN_LIMITS'], ['src/services/live-draft-bot.js', 'DRAFT_LIMITS'],
  ]) {
    assert.match(read(file), new RegExp(`const MAX_ROUNDS = ${name}\\.rounds;`), file);
  }
});

// #6358: a design turn gets four times the room and twice the retry, and three
// minutes a step, so a long page is drawn to the end. Chat is unchanged.
test('#6358: a design turn draws a whole screen within its budget', () => {
  assert.deepEqual(
    [profiles.DESIGN_LIMITS.rounds, profiles.DESIGN_LIMITS.outputTokens, profiles.DESIGN_LIMITS.retryOutputTokens,
      profiles.DESIGN_LIMITS.requestTimeoutMs],
    [12, 16000, 32000, 180_000],
  );
  assert.deepEqual(
    [profiles.CHAT_LIMITS.outputTokens, profiles.CHAT_LIMITS.retryOutputTokens, profiles.CHAT_LIMITS.requestTimeoutMs],
    [8000, 16000, 90_000],
  );
  const design = require('../src/services/design-bot');
  assert.equal(design.DESIGN_OUTPUT_TOKENS, 16000);
  // Step 6: the chat's turn asks with the design's room and clock while its
  // tools are loaded (turnLimits), and with its own otherwise.
  assert.deepEqual(profiles.turnLimits(['design']), { rounds: 16, outputTokens: 16000, retryOutputTokens: 32000, requestTimeoutMs: 180_000 });
  assert.deepEqual(profiles.turnLimits([]), { rounds: 16, outputTokens: 8000, retryOutputTokens: 16000, requestTimeoutMs: 90_000 });
  assert.deepEqual(profiles.turnLimits(['draft']).rounds, 18);
  // 20 Nov 2026 (live-draft review, A): a draft turn looks at its preview at
  // most twice (look_at_preview), counted by its session.
  assert.equal(profiles.DRAFT_LIMITS.looksPerTurn, 2);
  assert.ok(profiles.DRAFT_TOOLS.includes('look_at_preview'));
  assert.equal(require('../src/services/live-draft-bot').MAX_LOOKS, profiles.DRAFT_LIMITS.looksPerTurn);
  assert.match(read('src/services/live-draft-bot.js'), /const MAX_LOOKS = DRAFT_LIMITS\.looksPerTurn;/);
  const src = read('src/services/homeroom-bot-mayor.js');
  assert.match(src, /maxOutputTokens: room\.outputTokens, retryOutputTokens: room\.retryOutputTokens, timeoutMs: room\.requestTimeoutMs,/);
  // #7493: the round that offers write_artifact runs with the artifact's room
  // and clock before the call that opens the page, not after it.
  assert.deepEqual(profiles.capabilitiesForRound([], [{ function: { name: 'write_artifact' } }]), ['artifact']);
  assert.deepEqual(profiles.capabilitiesForRound([], [{ function: { name: 'reply' } }]), []);
  assert.deepEqual(profiles.capabilitiesForRound(['draft'], [{ function: { name: 'reply' } }]), ['draft']);
  assert.deepEqual(profiles.capabilitiesForRound(['artifact'], [{ function: { name: 'write_artifact' } }]), ['artifact'],
    'the capability is never added twice');
  assert.deepEqual(profiles.turnLimits(profiles.capabilitiesForRound([], [{ function: { name: 'write_artifact' } }])),
    { rounds: 16, outputTokens: 16000, retryOutputTokens: 32000, requestTimeoutMs: 180_000 });
  assert.match(src, /const room = turnLimits\(capabilitiesForRound\(loaded\(\), options\.tools\)\);/);
});

test('the one entry runs each kind on its surface, and the callers use it', async () => {
  const threadBot = require('../src/services/thread-bot');
  const ran = [];
  const deps = {
    mayor: { runDmTurn: async (_p, _c, args) => { ran.push(['chat', args.conversationId, !!args.deps?.threadDesign]); return 'chat'; } },
    voice: { runTurn: async (_p, _c, args) => { ran.push(['thread', args.place.type]); return 'thread'; } },
  };
  await assert.rejects(threadBot.answer({}, {}, { kind: 'main', conversationId: 5, deps }), /no thread kind main/);
  assert.equal(await threadBot.answer({}, {}, { kind: 'private', conversationId: 5, deps }), 'chat');
  // Step 6: a design thread is the same private turn, told its design.
  assert.equal(await threadBot.answer({}, {}, { kind: 'private', conversationId: 6, deps: { ...deps, threadDesign: { rootId: 9 } } }), 'chat');
  await assert.rejects(threadBot.answer({}, {}, { kind: 'design', design: { rootId: 9 }, deps }), /no thread kind design/);
  await assert.rejects(threadBot.answer({}, {}, { kind: 'draft', draft: { id: 3 }, deps }), /no thread kind draft/);
  assert.equal(await threadBot.answer({}, {}, { kind: 'request', place: { type: 'issue', ref: 4 }, deps }), 'thread');
  assert.deepEqual(ran, [['chat', 5, false], ['chat', 6, true], ['thread', 'issue']]);
  await assert.rejects(threadBot.answer({}, {}, { kind: 'nowhere', deps }), /no thread kind/);
  const dm = read('src/services/homeroom-bot-dm.js');
  assert.doesNotMatch(dm, /kind: 'design',|kind: 'draft',/, 'nothing routes a private thread to another speaker');
  assert.match(dm, /kind: require\('\.\/bot-profiles'\)\.kindInChat\(turnDeps\)/);
  assert.match(read('src/workflow/bot-voice/services.ts'), /legacy\('services\/thread-bot'\)\.answer\(pool, config, \{\s+kind: legacy\('services\/bot-profiles'\)\.kindOfPlace\(input\.place\)/);
});

test('24 Nov 2026: a draft turn reads where its preview stands three times at most, and has the history tools', () => {
  assert.equal(profiles.DRAFT_LIMITS.statusPerTurn, 3);
  assert.equal(require('../src/services/live-draft-bot').MAX_STATUS, profiles.DRAFT_LIMITS.statusPerTurn);
  for (const name of ['preview_status', 'draft_changes']) assert.ok(profiles.DRAFT_TOOLS.includes(name), name);
});
