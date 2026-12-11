'use strict';

// #6510 (item 6, screen reader support): the fields, the frame and the list
// of links that had no accessible name. A field whose only words are its
// placeholder, a <label> that sits beside its field without naming it, a
// frame with no title and a second <nav> with no name are all read as
// "edit text", "frame" or "navigation" and nothing else.
//
// This pins the name where each one is drawn, and that the catalog has the
// words. It reads the sources, as the suites beside it do: half of these are
// drawn only once their dialog or pane opens, so the prerendered shell does
// not hold them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The opening tag that carries `marker`, from its `<` to its closing `>`. */
function openingTag(source, marker) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `${marker} is drawn`);
  const start = source.lastIndexOf('<', at);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    const c = source[i];
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (c === '>' && depth === 0 && source[i - 1] !== '=') return source.slice(start, i + 1);
  }
  throw new Error(`${marker}: its tag never closes`);
}

// [file, what marks the element, the attribute that names it, the message id, its English]
const NAMED = [
  ['frontend/src/features/staging/staging-overlay.tsx', 'id="staging-iframe"', 'title', 'devchat:staging.frameTitle', 'Preview of the change'],
  ['frontend/src/features/dev-console/index.tsx', 'id="dev-console-filter"', 'aria-label', 'devchat:console.filter.label', 'Show messages'],
  ['frontend/src/features/dialogs/members.tsx', 'id="members-approvals-n"', 'aria-label', 'dialogs:members.governance.approvalsCount', 'Number of approvals needed'],
  ['frontend/src/features/dialogs/members.tsx', 'id="members-initial-approver-input"', 'aria-label', 'dialogs:members.initialApprovers.fieldName', 'Username of an approver to invite'],
  ['frontend/src/features/dialogs/members.tsx', 'id="members-approver-invite-input"', 'aria-label', 'dialogs:members.approvers.inviteFieldName', 'Username of an approver to invite'],
  ['frontend/src/features/dialogs/members.tsx', 'id="members-appadmins-input"', 'aria-label', 'dialogs:members.appAdmins.fieldName', 'Username of an admin to add'],
  ['frontend/src/features/app-context/app-context-sheet.tsx', 'id="switcher-nav"', 'aria-label', 'agent:appContext.navLabel', 'Menu options'],
  ['frontend/src/features/settings/sections/language.tsx', 'id="settings-locale"', 'aria-label', 'settings:language.title', 'Language'],
  ['frontend/src/features/settings/sections/language.tsx', 'id="settings-timezone"', 'aria-label', 'settings:timezone.title', 'Time zone'],
  ['frontend/src/features/messages/design-pane.tsx', "placeholder={t('messages:design.pane.pinPlaceholder')}", 'aria-label', 'messages:design.pane.pinLabel', 'Your comment'],
  ['frontend/src/features/staging/preview-pin.tsx', "placeholder={t('messages:previewPin.placeholder')}", 'aria-label', 'messages:previewPin.label', 'Your comment'],
];

for (const [file, marker, attribute, id, english] of NAMED) {
  test(`${marker} in ${path.basename(file)} has a name a screen reader says`, () => {
    const tag = openingTag(read(file), marker);
    assert.ok(tag.includes(`${attribute}={t('${id}')}`), `${attribute} reads ${id}`);
    assert.equal(message(id), english);
  });
}

test('the group members dialog ties each label to its field', () => {
  const source = read('frontend/src/features/messages/members-dialog.tsx');
  for (const [labelId, words] of [['noteId', 'messages:members.inviteNote'], ['peopleId', 'messages:members.invitePeople']]) {
    assert.ok(source.includes(`const ${labelId} = useId();`), `${labelId} is made once`);
    assert.ok(source.includes(`<label htmlFor={${labelId}} `), `a label points at ${labelId}`);
    assert.ok(source.includes(`<Input id={${labelId}} `), `a field carries ${labelId}`);
    assert.ok(source.includes(`htmlFor={${labelId}} className="block text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-1">{t('${words}')}</label>`), `${words} is that label`);
  }
  // No bare <label> is left in the dialog: one with no field names nothing.
  assert.equal((source.match(/<label(?![^>]*htmlFor)[^>]*>/g) || []).length, 0);
});
