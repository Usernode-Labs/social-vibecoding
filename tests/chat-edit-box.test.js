// EDITING A MESSAGE IN PLACE, ONE BOX FOR EVERY CHAT (Dec 2026).
//
// Messages' rows and the group chat's (a project's channel, a topic, a
// request's or a change's page) open the same React box when your own
// message is edited (frontend/src/features/message-actions/edit-box.tsx).
// The group chat's used to be built by hand by the legacy module and
// inserted into a row React draws (`GroupChat._startEdit`); its row opens the
// box from a small store now (features/group-chat/edit-store.ts). This holds
// the two looks, the one behaviour, and that the legacy editor is gone.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx, renderComponent } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const BOX = 'frontend/src/features/message-actions/edit-box.tsx';

test('one box, in each chat\'s own look', () => {
  const chat = renderComponent(BOX, 'MessageEditBox', { initial: 'Hello', look: 'chat', notice: null, onSave() {}, onCancel() {} });
  assert.match(chat, /^<div class="gc-edit"><textarea dir="auto" aria-label="[^"]+" class="gc-edit-textarea gc-composer-input" rows="1" maxLength="8000">Hello<\/textarea>/,
    'the group chat\'s box keeps its classes, which its rules draw and its tap-to-quote reads');
  assert.match(chat, /<div class="gc-edit-actions"><button type="button" class="gc-edit-save">Save<\/button><button type="button" class="gc-edit-cancel">Cancel<\/button><span class="gc-edit-notice" hidden="">/);
  const said = renderComponent(BOX, 'MessageEditBox', { initial: 'Hello', look: 'chat', notice: 'Not connected', onSave() {}, onCancel() {} });
  assert.match(said, /<span class="gc-edit-notice">Not connected<\/span>/, 'what went wrong is said in the box');
  const messages = renderComponent(BOX, 'MessageEditBox', { initial: 'Hello', look: 'messages', onSave() {}, onCancel() {} });
  assert.match(messages, /^<div class="messages-edit"><textarea dir="auto" aria-label="[^"]+" rows="2" maxLength="8000">Hello<\/textarea><div><button type="button">Save<\/button><button type="button">Cancel<\/button><\/div><\/div>$/,
    'Messages\' box keeps its markup');
});

test('one behaviour: Escape cancels, Enter saves by the boxes\' rule, an empty or unchanged box closes without sending', () => {
  const src = read(BOX);
  assert.match(src, /if \(event\.key === 'Escape'\) \{ event\.preventDefault\(\); onCancel\(\); return; \}/);
  assert.match(src, /if \(enterSends\(event\.nativeEvent\)\) \{ event\.preventDefault\(\); save\(\); \}/);
  assert.match(src, /if \(!content \|\| content === initial\.trim\(\)\) \{ onCancel\(\); return; \}/);
  assert.match(src, /el\.setSelectionRange\(el\.value\.length, el\.value\.length\)/, 'it opens with the caret after the last word');
  assert.match(src, /fitToContent\(box\.current, value, maxHeight \? \{ max: maxHeight \} : undefined\)/, 'it grows with the words');
});

test('both chats draw it', () => {
  const row = read('frontend/src/features/messages/message-row.tsx');
  assert.match(row, /<MessageEditBox look="messages" initial=\{message\.content\} busy=\{busy\} onSave=\{\(content\) => \{ void saveEdit\(content\); \}\} onCancel=\{\(\) => setEditing\(false\)\} \/>/);
  const transcript = read('frontend/src/features/group-chat/transcript.tsx');
  assert.match(transcript, /edit: \(\) => \{ if \(id != null\) startChatEdit\(id, surface\); \},/, 'the menu\'s Edit opens the box on the row it was pressed on');
  assert.match(transcript, /<MessageEditBox\s+look="chat"\s+initial=\{msg\.text \|\| ''\}\s+notice=\{editNotice\}\s+maxHeight=\{140\}/);
});

test('the legacy module builds no editor and writes nothing into a row', () => {
  const gc = read('public/js/group-chat.js');
  for (const gone of ['_startEdit(', '_cancelEdit(', '_saveEdit(', '_autoGrowTextarea(', "className = 'gc-edit'", 'gc-edit-textarea']) {
    assert.ok(!gc.includes(gone), `${gone} is gone`);
  }
  assert.match(gc, /GroupChat\._stopEdit\(messageId\);\n\s*GroupChat\._patchBody\(messageId, content, editedAt\);/, 'a broadcast of the edit closes the box');
  assert.match(gc, /if \(e\.target\.closest\('\.gc-edit'\)\) return;/, 'a tap inside the box is still not a tap-to-quote');
  assert.match(read('frontend/src/features/group-chat/mount.ts'), /stopEdit: stopChatEdit,/, 'the module reaches the store through the bridge');
});

test('the store: one message on one list, saved over the socket, kept open when it is down', () => {
  const sent = [];
  const painted = [];
  let open = true;
  const prev = globalThis.window;
  globalThis.window = { GroupChat: {
    sendEdit: (id, content) => { if (!open) return false; sent.push([id, content]); return true; },
    _patchBody: (id, content) => painted.push([id, content]),
  } };
  try {
    const store = loadTsx('frontend/src/features/group-chat/edit-store.ts');
    store.startChatEdit(7, 'thread');
    assert.deepEqual({ ...store.chatEditStore.get() }, { id: 7, surface: 'thread', notice: null });
    store.stopChatEdit(8);
    assert.equal(store.chatEditStore.get().id, 7, 'another message\'s broadcast leaves the box alone');
    open = false;
    store.saveChatEdit(7, 'New words');
    assert.equal(store.chatEditStore.get().id, 7, 'with the socket down the box stays open');
    assert.ok(store.chatEditStore.get().notice, 'and says so');
    open = true;
    store.saveChatEdit(7, 'New words');
    assert.deepEqual(sent, [[7, 'New words']]);
    assert.deepEqual(painted, [[7, 'New words']], 'the words are painted at once');
    assert.equal(store.chatEditStore.get().id, null, 'and the box closes');
  } finally {
    globalThis.window = prev;
  }
});
