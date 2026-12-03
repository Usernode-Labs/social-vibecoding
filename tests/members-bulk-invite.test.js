'use strict';

// Invite several, in "Members & approvals" (#7325).
//
// A person pasted twenty names, some were invited and the rest vanished with
// no word. The box under the one-name invite sends every pasted username as
// its own single invite to the existing route, then lists each name with its
// result: Invited, Already in (with why) or Not sent (with why), keeps only
// the names that were not sent in the box, and turns the button into Retry
// failed.
//
// The module is the real frontend/src/features/dialogs/members-controller.js,
// evaluated in a vm the way the shell's island runs it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const SRC = `(function () {\n${
  fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'src', 'features', 'dialogs', 'members-controller.js'),
    'utf8',
  ).replace(/^export \{[^}]*\};$/gm, '').replace(/^export /gm, '')
}\nreturn { init, MembersDialog, splitInviteNames, bulkInviteOutcome };\n})()`;

function makeEl({ className = '', value = '' } = {}) {
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  return {
    value,
    textContent: '',
    innerHTML: '',
    disabled: false,
    className,
    classList: {
      add: (c) => { classes.add(c); },
      remove: (c) => { classes.delete(c); },
      contains: (c) => classes.has(c),
      toggle: (c, on) => {
        if (on === undefined ? !classes.has(c) : on) classes.add(c);
        else classes.delete(c);
      },
    },
  };
}

function makeSandbox(fetchImpl) {
  const els = {
    'members-bulk-input': makeEl(),
    'members-bulk-status': makeEl({ className: 'text-sm' }),
    'members-bulk-send': makeEl({ className: 'w-full' }),
    'members-bulk-results': makeEl({ className: 'hidden' }),
  };
  const calls = [];
  const state = { loaded: 0 };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Promise,
    PlatformI18n: englishPlatformI18n(),
    fetch: (url, opts) => {
      const username = JSON.parse(opts.body).username;
      calls.push({ url, username });
      return fetchImpl(username);
    },
    document: {
      getElementById: (id) => els[id] || null,
      addEventListener() {},
    },
    window: { AppView: {}, App: { user: { id: 1 } }, PlatformUI: {}, Home: {} },
  };
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);
  const mod = vm.runInContext(SRC, sandbox);
  mod.init();
  sandbox.window.AppView.appData = { slug: 'page-turners', can_manage: true };
  sandbox.window.AppView.loadCollaborators = async () => { state.loaded += 1; };
  return { AppView: sandbox.window.AppView, els, calls, state, mod };
}

const answer = (status, body) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test('pasted names split on lines, commas, semicolons and spaces, once each', () => {
  const { mod } = makeSandbox(async () => answer(201, { ok: true }));
  const split = mod.splitInviteNames;
  assert.deepEqual([...split('ava\nsam,priya;liam marta')], ['ava', 'sam', 'priya', 'liam', 'marta']);
  assert.deepEqual([...split('  @ava ,\n\n@sam  ')], ['ava', 'sam'], 'a leading @ is dropped and blanks skipped');
  assert.deepEqual([...split('Ava\nava\nAVA')], ['Ava'], 'a repeat is one name, keeping the first spelling');
  assert.deepEqual([...split('')], []);
  assert.deepEqual([...split(null)], []);
});

test('each answer from the invite route becomes invited, already in or not sent', () => {
  const { mod } = makeSandbox(async () => answer(201, { ok: true }));
  const outcome = mod.bulkInviteOutcome;
  assert.equal(outcome({ ok: true, status: 201 }, { ok: true }).status, 'invited');
  assert.deepEqual({ ...outcome({ ok: false, status: 400 }, { code: 'self' }) }, {
    status: 'already', reasonId: 'dialogs:members.bulk.reason.self',
  });
  assert.equal(outcome({ ok: false, status: 409 }, { code: 'already_member' }).reasonId,
    'dialogs:members.bulk.reason.alreadyMember');
  assert.equal(outcome({ ok: false, status: 409 }, { code: 'already_invited' }).reasonId,
    'dialogs:members.bulk.reason.alreadyInvited');
  assert.equal(outcome({ ok: false, status: 404 }, { code: 'unknown_user' }).reasonId,
    'dialogs:members.bulk.reason.unknownUser');
  assert.equal(outcome({ ok: false, status: 403 }, { code: 'contact_restricted' }).reasonId,
    'dialogs:members.invite.contactRestricted');
  assert.deepEqual({ ...outcome({ ok: false, status: 400 }, { error: 'Everyone can already collaborate on this app' }) }, {
    status: 'failed', reasonText: 'Everyone can already collaborate on this app',
  });
  assert.equal(outcome({ ok: false, status: 500 }, {}).reasonId, 'dialogs:members.bulk.reason.generic');
  assert.equal(outcome(null, null).reasonId, 'dialogs:members.bulk.reason.generic', 'a network error is one name not sent');
});

test('a run lists every name with its result and keeps only the unsent ones', async () => {
  const answers = {
    ava: answer(201, { ok: true, username: 'Ava' }),
    sam: answer(409, { code: 'already_member', error: '@sam is already a collaborator' }),
    marta_k: answer(404, { code: 'unknown_user', error: 'User not found' }),
    priya: answer(403, { code: 'contact_restricted' }),
    liam: async () => { throw new Error('network down'); },
  };
  const { AppView, els, calls, state } = makeSandbox((name) => answers[name]());
  els['members-bulk-input'].value = '@ava, sam\nmarta_k  priya\nliam ava';

  await AppView.sendBulkInvites();

  assert.deepEqual(calls.map((c) => c.username), ['ava', 'sam', 'marta_k', 'priya', 'liam']);
  assert.equal(calls[0].url, '/api/apps/page-turners/invites');

  assert.equal(els['members-bulk-status'].textContent, message('dialogs:members.bulk.summary', {
    invited: 1, notSent: 3, already: 1,
  }));

  const html = els['members-bulk-results'].innerHTML;
  assert.match(html, /@ava<\/span> <span class="import-status--ok">Invited</);
  assert.match(html, new RegExp(`@sam</span> <span class="text-zinc-500 dark:text-zinc-400">${
    message('dialogs:members.bulk.status.already')}</span><div class="text-xs[^"]*">${
    message('dialogs:members.bulk.reason.alreadyMember')}`));
  assert.match(html, new RegExp(`${message('dialogs:members.bulk.status.failed')}</span><div class="text-xs[^"]*">${
    message('dialogs:members.bulk.reason.unknownUser')}`));
  assert.match(html, new RegExp(message('dialogs:members.invite.contactRestricted').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(html, new RegExp(message('dialogs:members.bulk.reason.generic')));
  assert.match(html, /@liam/, 'a name that never reached the server is still listed');

  assert.equal(els['members-bulk-input'].value, 'marta_k\npriya\nliam',
    'only the names that were not sent stay in the box');
  assert.equal(els['members-bulk-send'].textContent, message('dialogs:members.bulk.retry'));
  assert.equal(els['members-bulk-send'].disabled, false);
  assert.equal(state.loaded, 1, 'the Members list is refreshed once, after the run');

  // Retry sends exactly what the box holds, and the button goes back.
  const kept = calls.length;
  Object.keys(answers).forEach((name) => { answers[name] = answer(201, { ok: true, username: name }); });
  await AppView.sendBulkInvites();
  assert.deepEqual(calls.slice(kept).map((c) => c.username), ['marta_k', 'priya', 'liam']);
  assert.equal(els['members-bulk-input'].value, '');
  assert.equal(els['members-bulk-send'].textContent, message('dialogs:members.bulk.send'));
  assert.equal(els['members-bulk-status'].textContent, message('dialogs:members.bulk.summary', {
    invited: 3, notSent: 0, already: 0,
  }));
});

test('an empty box sends nothing and says so', async () => {
  const { AppView, els, calls } = makeSandbox(async () => answer(201, { ok: true }));
  els['members-bulk-input'].value = '  ,\n ';
  await AppView.sendBulkInvites();
  assert.equal(calls.length, 0);
  assert.equal(els['members-bulk-status'].textContent, message('dialogs:members.bulk.empty'));
});

test('more than fifty names sends nothing and says the limit', async () => {
  const { AppView, els, calls } = makeSandbox(async () => answer(201, { ok: true }));
  els['members-bulk-input'].value = Array.from({ length: 51 }, (_, i) => `name${i}`).join('\n');
  await AppView.sendBulkInvites();
  assert.equal(calls.length, 0);
  assert.equal(els['members-bulk-status'].textContent, message('dialogs:members.bulk.tooMany', { max: 50 }));
});

test('opening Members again shuts and empties the box', () => {
  const { AppView, els } = makeSandbox(async () => answer(201, { ok: true }));
  els['members-bulk-input'].value = 'marta_k';
  els['members-bulk-send'].textContent = message('dialogs:members.bulk.retry');
  AppView._bulkRetry = true;
  AppView._resetBulkInvite();
  assert.equal(els['members-bulk-input'].value, '');
  assert.equal(els['members-bulk-results'].innerHTML, '');
  assert.equal(els['members-bulk-send'].textContent, message('dialogs:members.bulk.send'));
  assert.ok(els['members-bulk-results'].classList.contains('hidden'));
});
