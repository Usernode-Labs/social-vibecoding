'use strict';

// Before/after shots: the pure checks behind every file the shots agent
// saves (src/services/shots-files.js), and the fold of everything
// saved into one result per declared change. Nothing here touches a
// database, a browser or the network.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const contract = require('../src/services/visible-changes');
const shots = require('../src/services/shots-files');
const fixtures = require('./fixtures/shots');

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// The stored intent is always the parsed one (defaults filled in), exactly as
// RunControl holds it.
const stillIntent = () => contract.parseIntent(fixtures.intent());
const motionIntent = () => contract.parseIntent(fixtures.motionIntent());

// A still change declared on two screens, so "every screen" means something.
function twoScreenIntent() {
  const raw = fixtures.intent();
  raw.stories[0].viewports.push({ name: 'mobile', width: 390, height: 844 });
  return contract.parseIntent(raw);
}

// A before and an after that differ, as the shots of a real change do: the
// same image on both sides is its own case (see the tests at the end).
const sideShot = (side) => fixtures.png({ shade: side === 'after' ? 200 : 0 });

// Save one file into a slot map the way RunControl does.
function save(saved, intent, raw, buffer) {
  const target = shots.shotTarget(intent, raw);
  const info = target.media === 'webm' ? shots.inspectClip(buffer) : shots.inspectImage(buffer);
  saved.set(shots.slotKey(target), shots.stored(target, buffer, info));
  return target;
}

function refusal(code, status = 400) {
  return (error) => {
    assert.ok(error instanceof shots.ShotError, `expected a ShotError, got ${error?.name}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  };
}

test('one complete PNG is accepted with its dimensions, size and digest', () => {
  const image = fixtures.png({ width: 7, height: 5 });
  assert.deepEqual(shots.inspectImage(image), {
    width: 7, height: 5, bytes: image.length, sha256: sha256(image),
  });
  // The edge limit is inclusive; a real 8192-wide PNG still passes.
  const wide = fixtures.png({ width: 8192, height: 1 });
  assert.equal(shots.inspectImage(wide).width, 8192);
});

test('anything but one whole PNG within bounds is refused with a code', () => {
  const image = fixtures.png();
  assert.throws(() => shots.inspectImage(image.subarray(0, image.length - 1)), refusal('invalid_shot_image'),
    'a truncated PNG has no terminator');
  assert.throws(() => shots.inspectImage(image.subarray(0, 40)), refusal('invalid_shot_image'));
  assert.throws(() => shots.inspectImage(Buffer.from('x'.repeat(64))), refusal('invalid_shot_image'));
  assert.throws(() => shots.inspectImage(fixtures.webm()), refusal('invalid_shot_image'));
  assert.throws(() => shots.inspectImage(image.toString('latin1')), refusal('invalid_shot_image'),
    'only a Buffer is read');
  assert.throws(() => shots.inspectImage(Buffer.alloc(0)), refusal('invalid_shot_image'));
  assert.throws(() => shots.inspectImage(fixtures.png({ width: 8193, height: 1 })), (error) => {
    refusal('invalid_shot_image')(error);
    assert.match(error.message, /unsupported dimensions/);
    return true;
  });
  const zeroWide = Buffer.from(image);
  zeroWide.writeUInt32BE(0, 16);
  assert.throws(() => shots.inspectImage(zeroWide), refusal('invalid_shot_image'));
  // Size is checked before anything is parsed, and it is its own code so the
  // agent knows to shoot the visible screen rather than the full page.
  assert.throws(() => shots.inspectImage(Buffer.alloc(shots.MAX_IMAGE_BYTES + 1)),
    refusal('shot_too_large', 413));
  assert.equal(shots.MAX_IMAGE_BYTES, 6 * 1024 * 1024);
  // A run taken at device density has room for a 2x desktop screen of a busy page.
  assert.equal(shots.MAX_DENSE_IMAGE_BYTES, 12 * 1024 * 1024);
  assert.throws(() => shots.inspectImage(Buffer.alloc(shots.MAX_DENSE_IMAGE_BYTES + 1), { maxBytes: shots.MAX_DENSE_IMAGE_BYTES }),
    refusal('shot_too_large', 413));
});

test('a clip must be a browser WebM between 1 KB and 20 MB', () => {
  const clip = fixtures.webm();
  assert.deepEqual(shots.inspectClip(clip), {
    width: null, height: null, bytes: clip.length, sha256: sha256(clip),
  });
  assert.equal(shots.inspectClip(fixtures.webm(1024)).bytes, 1024);
  assert.throws(() => shots.inspectClip(fixtures.webm(1023)), refusal('invalid_clip'));
  assert.throws(() => shots.inspectClip(Buffer.alloc(4096, 7)), refusal('invalid_clip'),
    'no EBML header means it is not the recording');
  assert.throws(() => shots.inspectClip(fixtures.png({ width: 64, height: 64 })), refusal('invalid_clip'));
  assert.throws(() => shots.inspectClip('not a buffer'), refusal('invalid_clip'));
  assert.equal(shots.inspectClip(fixtures.webm(shots.MAX_CLIP_BYTES)).bytes, shots.MAX_CLIP_BYTES);
  assert.throws(() => shots.inspectClip(fixtures.webm(shots.MAX_CLIP_BYTES + 1)),
    refusal('clip_too_large', 413));
  assert.equal(shots.MAX_CLIP_BYTES, 20 * 1024 * 1024);
});

test('a shot is addressed to a declared change, one of its screens, a side and a kind', () => {
  const intent = motionIntent();
  const target = (raw) => shots.shotTarget(intent, raw);
  // People and the agent say before/after; the stored sides stay base/head.
  // Light is the theme every shot keeps unless it says dark.
  assert.deepEqual(target({ change: 'invite-suggestions', screen: 'desktop', side: 'before' }), {
    storyId: 'invite-suggestions', viewport: 'desktop', side: 'base', variant: 'context', media: 'png',
    theme: 'light',
  });
  assert.deepEqual(target({ change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'screen' }), {
    storyId: 'invite-suggestions', viewport: 'desktop', side: 'head', variant: 'context', media: 'png',
    theme: 'light',
  });
  assert.deepEqual(target({ change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'element' }), {
    storyId: 'invite-suggestions', viewport: 'desktop', side: 'head', variant: 'focus', media: 'png',
    theme: 'light',
  });
  assert.deepEqual(target({ change: 'saved-toast', screen: 'desktop', side: 'before', kind: 'clip' }), {
    storyId: 'saved-toast', viewport: 'desktop', side: 'base', variant: 'animation', media: 'webm',
    theme: 'light',
  });

  assert.throws(() => target({ change: 'someone-elses-change', screen: 'desktop', side: 'after' }),
    refusal('unknown_change'));
  assert.throws(() => target({ screen: 'desktop', side: 'after' }), refusal('unknown_change'));
  assert.throws(() => target({ change: 'invite-suggestions', screen: 'phone', side: 'after' }), (error) => {
    refusal('unknown_screen')(error);
    assert.match(error.message, /use desktop/, 'the refusal names the declared screens');
    return true;
  });
  assert.throws(() => target({ change: 'invite-suggestions', side: 'after' }), refusal('unknown_screen'));
  assert.throws(() => target({ change: 'invite-suggestions', screen: 'desktop', side: 'middle' }),
    refusal('invalid_side'));
  assert.throws(() => target({ change: 'invite-suggestions', screen: 'desktop' }), refusal('invalid_side'));
  assert.throws(() => target({ change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'video' }),
    refusal('invalid_kind'));
  // A clip only for a change declared as motion.
  assert.throws(() => target({ change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'clip' }),
    refusal('clip_not_needed'));
});

test('a slot is one change, screen, side and kind', () => {
  const intent = motionIntent();
  const keys = new Set([
    { change: 'invite-suggestions', screen: 'desktop', side: 'before' },
    { change: 'invite-suggestions', screen: 'desktop', side: 'after' },
    { change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'element' },
    { change: 'saved-toast', screen: 'desktop', side: 'after' },
    { change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' },
  ].map((raw) => shots.slotKey(shots.shotTarget(intent, raw))));
  assert.equal(keys.size, 5);
  assert.equal(
    shots.slotKey(shots.shotTarget(intent, { change: 'saved-toast', screen: 'desktop', side: 'before' })),
    shots.slotKey(shots.shotTarget(intent, { change: 'saved-toast', screen: 'desktop', side: 'base', kind: 'screen' })),
  );
});

// A dark slot is a whole-screen shot taken with the page in dark mode
// (#4459): its key extends the light one, so every light key and every
// reader of one is untouched, and the light and dark copies of one slot
// live side by side.
test('a dark shot is the whole screen only, beside its light slot', () => {
  const intent = motionIntent();
  const target = (raw) => shots.shotTarget(intent, raw);
  assert.deepEqual(target({ change: 'saved-toast', screen: 'desktop', side: 'after', theme: 'dark' }), {
    storyId: 'saved-toast', viewport: 'desktop', side: 'head', variant: 'context', media: 'png',
    theme: 'dark',
  });
  assert.deepEqual(target({ change: 'saved-toast', screen: 'desktop', side: 'after', theme: '' }), {
    storyId: 'saved-toast', viewport: 'desktop', side: 'head', variant: 'context', media: 'png',
    theme: 'light',
  }, 'an empty theme is light, as every older caller sent');
  // Element shots and clips stay light.
  assert.throws(() => target({ change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'element', theme: 'dark' }),
    refusal('dark_screen_only'));
  assert.throws(() => target({ change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip', theme: 'dark' }),
    refusal('dark_screen_only'));
  assert.throws(() => target({ change: 'saved-toast', screen: 'desktop', side: 'after', theme: 'midnight' }),
    refusal('invalid_theme'));

  // The light keys are byte for byte what they were before dark existed.
  const light = shots.slotKey(target({ change: 'saved-toast', screen: 'desktop', side: 'after' }));
  const dark = shots.slotKey(target({ change: 'saved-toast', screen: 'desktop', side: 'after', theme: 'dark' }));
  assert.ok(!light.includes('dark'), 'a light key says nothing about themes');
  assert.equal(dark, `${light}\u0000dark`);
  assert.equal(dark !== light, true);
});

test('a missing dark shot never holds a change back, and a dark one is published with it', () => {
  const intent = motionIntent();
  const saved = new Map();
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side }, sideShot(side));
  }
  const lightOnly = shots.summarize(intent, saved);
  assert.deepEqual(lightOnly.stories.find((story) => story.id === 'invite-suggestions'),
    { id: 'invite-suggestions', status: 'ready', files: 2 },
    'no dark shot, and the change is as ready as ever');
  assert.ok(lightOnly.files.every((file) => file.theme === 'light'));

  // A dark copy of each side is saved beside them.
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side, theme: 'dark' },
      fixtures.png({ shade: side === 'after' ? 210 : 10 }));
  }
  const summary = shots.summarize(intent, saved);
  assert.equal(summary.stories[0].files, 2, 'dark shots do not count toward a change\'s files');
  assert.equal(summary.files.length, 4, 'the ready change publishes its dark shots too');
  assert.deepEqual(summary.files.map((file) => [file.side, file.theme]), [
    ['base', 'light'], ['head', 'light'], ['base', 'dark'], ['head', 'dark'],
  ]);
  assert.ok(summary.manifestHash !== lightOnly.manifestHash, 'a published dark shot is part of the manifest');

  // A skipped change's dark shots publish nothing, as its light ones do not.
  const darkOnly = new Map();
  for (const side of ['before', 'after']) {
    save(darkOnly, intent, { change: 'saved-toast', screen: 'desktop', side, theme: 'dark' }, fixtures.png());
  }
  const mixed = shots.summarize(intent, new Map([...saved, ...darkOnly]));
  assert.equal(mixed.files.filter((file) => file.storyId === 'saved-toast').length, 0);
});

test('a skip reason is trimmed, bounded and required', () => {
  assert.equal(shots.reason('  The list needs an owner.  '), 'The list needs an owner.');
  assert.equal(shots.reason('x'.repeat(1500)).length, 1000);
  for (const empty of ['', '   ', null, undefined, 42, { reason: 'x' }]) {
    assert.throws(() => shots.reason(empty), refusal('reason_required'));
  }
});

test('a stored file carries its slot, type, bytes and digest', () => {
  const intent = motionIntent();
  const image = fixtures.png({ width: 5, height: 2 });
  const shot = shots.stored(
    shots.shotTarget(intent, { change: 'invite-suggestions', screen: 'desktop', side: 'after' }),
    image, shots.inspectImage(image));
  assert.deepEqual({ ...shot, data: shot.data === image }, {
    storyId: 'invite-suggestions', viewport: 'desktop', side: 'head', variant: 'context', media: 'png',
    theme: 'light',
    contentType: 'image/png', data: true, width: 5, height: 2, bytes: image.length, sha256: sha256(image),
    density: 1, dense: null,
    focusRect: null, stageLabels: null,
  });
  // A still of a run taken at device density keeps its original beside the
  // 1x copy it is stored as.
  const original = fixtures.png({ width: 15, height: 6 });
  const dense = shots.stored(
    shots.shotTarget(intent, { change: 'invite-suggestions', screen: 'desktop', side: 'after' }),
    image, shots.inspectImage(image), { density: 3, data: original, ...shots.inspectImage(original) });
  assert.deepEqual([dense.width, dense.density, dense.dense.width, dense.dense.height, dense.dense.data === original],
    [5, 3, 15, 6, true]);
  const clip = fixtures.webm();
  const recording = shots.stored(
    shots.shotTarget(intent, { change: 'saved-toast', screen: 'desktop', side: 'before', kind: 'clip' }),
    clip, shots.inspectClip(clip));
  assert.equal(recording.contentType, 'video/webm');
  assert.equal(recording.width, null);
  assert.equal(recording.sha256, sha256(clip));
});

test('a change is ready only with a before and an after screen shot on every screen', () => {
  const intent = twoScreenIntent();
  const saved = new Map();
  const shot = (screen, side, kind) => save(saved, intent,
    { change: 'invite-suggestions', screen, side, kind }, fixtures.png({ shade: saved.size }));

  let summary = shots.summarize(intent, saved);
  assert.deepEqual(summary.stories, [{
    id: 'invite-suggestions',
    status: 'skipped',
    reason: 'The shots agent did not save the before shot on desktop, the after shot on desktop, '
      + 'the before shot on mobile, the after shot on mobile.',
  }]);
  assert.equal(summary.readyCount, 0);
  assert.deepEqual(summary.files, []);
  assert.deepEqual(summary.verdict, { passed: false, mode: 'shots', runs: 1, stories: summary.stories });

  shot('desktop', 'before');
  shot('desktop', 'after');
  shot('mobile', 'after');
  // An element shot is an optional extra; it never stands in for a screen.
  shot('mobile', 'before', 'element');
  summary = shots.summarize(intent, saved);
  assert.equal(summary.stories[0].status, 'skipped');
  assert.equal(summary.stories[0].reason, 'The shots agent did not save the before shot on mobile.');
  assert.deepEqual(summary.files, []);

  shot('mobile', 'before');
  summary = shots.summarize(intent, saved);
  assert.deepEqual(summary.stories, [{ id: 'invite-suggestions', status: 'ready', files: 5 }]);
  assert.equal(summary.readyCount, 1);
  assert.equal(summary.files.length, 5);
  assert.deepEqual(summary.verdict, { passed: true, mode: 'shots', runs: 1, stories: summary.stories });
});

test('a motion change also needs a before and an after clip', () => {
  const intent = motionIntent();
  const saved = new Map();
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'saved-toast', screen: 'desktop', side }, sideShot(side));
  }
  let toast = shots.summarize(intent, saved).stories.find((story) => story.id === 'saved-toast');
  assert.deepEqual(toast, {
    id: 'saved-toast',
    status: 'skipped',
    reason: 'The shots agent did not save the before clip on desktop, the after clip on desktop.',
  });
  save(saved, intent, { change: 'saved-toast', screen: 'desktop', side: 'before', kind: 'clip' }, fixtures.webm());
  save(saved, intent, { change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' }, fixtures.webm(4096));
  toast = shots.summarize(intent, saved).stories.find((story) => story.id === 'saved-toast');
  assert.deepEqual(toast, { id: 'saved-toast', status: 'ready', files: 4 });
});

// A project's first version: its before build is the starter template's
// placeholder (services/shots-starter.js), so there is no before to take.
test('a first version\'s change is ready with its after shots alone, and publishes nothing from before', () => {
  const intent = twoScreenIntent();
  const saved = new Map();
  const shot = (screen, side, kind) => save(saved, intent,
    { change: 'invite-suggestions', screen, side, kind }, sideShot(side));

  let summary = shots.summarize(intent, saved, new Map(), { afterOnly: true });
  assert.equal(summary.stories[0].reason,
    'The shots agent did not save the after shot on desktop, the after shot on mobile.',
    'only the after side is missing');
  shot('desktop', 'after');
  shot('mobile', 'after');
  shot('mobile', 'after', 'element');
  summary = shots.summarize(intent, saved, new Map(), { afterOnly: true });
  assert.deepEqual(summary.stories, [{ id: 'invite-suggestions', status: 'ready', files: 3 }]);
  assert.deepEqual(summary.verdict, {
    passed: true, mode: 'shots', runs: 1, stories: summary.stories, afterOnly: true,
  });

  // Even a before shot that got saved is not published.
  shot('desktop', 'before');
  summary = shots.summarize(intent, saved, new Map(), { afterOnly: true });
  assert.deepEqual(summary.files.map((file) => file.side), ['head', 'head', 'head']);
  // An ordinary run still needs both sides.
  assert.equal(shots.summarize(intent, saved).stories[0].status, 'skipped');
  assert.equal('afterOnly' in shots.summarize(intent, saved).verdict, false);

  // A motion change needs its after clip, and no before clip.
  const motion = motionIntent();
  const clips = new Map();
  save(clips, motion, { change: 'saved-toast', screen: 'desktop', side: 'after' }, sideShot('after'));
  assert.equal(shots.summarize(motion, clips, new Map(), { afterOnly: true }).stories
    .find((story) => story.id === 'saved-toast').reason,
  'The shots agent did not save the after clip on desktop.');
  save(clips, motion, { change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' }, fixtures.webm());
  assert.deepEqual(shots.summarize(motion, clips, new Map(), { afterOnly: true }).stories
    .find((story) => story.id === 'saved-toast'), { id: 'saved-toast', status: 'ready', files: 2 });
});

test('the agent\'s own skip reason is shown instead of the list of what is missing', () => {
  const intent = motionIntent();
  const saved = new Map();
  save(saved, intent, { change: 'saved-toast', screen: 'desktop', side: 'after' }, fixtures.png());
  const reasons = new Map([
    ['saved-toast', 'Members cannot save a list on these builds.'],
    ['invite-suggestions', 'The invite dialog needs a second member.'],
  ]);
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side }, sideShot(side));
  }
  const summary = shots.summarize(intent, saved, reasons);
  assert.deepEqual(summary.stories, [
    // Skipping a change by name withdraws what was saved for it: this is how
    // the agent keeps shots it found do not show the change off the proposal.
    { id: 'invite-suggestions', status: 'skipped', reason: 'The invite dialog needs a second member.' },
    { id: 'saved-toast', status: 'skipped', reason: 'Members cannot save a list on these builds.' },
  ]);
  assert.equal(summary.verdict.passed, false);
  assert.deepEqual(summary.files, [], 'nothing of a skipped change is published');

  // One unreachable change never hides the ones that were shot.
  const oneSkipped = shots.summarize(intent, saved, new Map([['saved-toast', 'No list.']]));
  assert.deepEqual(oneSkipped.stories.map(({ id, status }) => [id, status]),
    [['invite-suggestions', 'ready'], ['saved-toast', 'skipped']]);
  assert.equal(oneSkipped.verdict.passed, true);
  assert.equal(oneSkipped.readyCount, 1);
});

test('a skip of everything explains only the changes that are not ready', () => {
  const intent = motionIntent();
  const saved = new Map();
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side }, sideShot(side));
  }
  const summary = shots.summarize(intent, saved, new Map(), { fallbackReason: 'Every other screen is a sign-in page.' });
  assert.deepEqual(summary.stories, [
    { id: 'invite-suggestions', status: 'ready', files: 2 },
    { id: 'saved-toast', status: 'skipped', reason: 'Every other screen is a sign-in page.' },
  ]);
});

test('a ready change carries the agent\'s note on what its shots leave out', () => {
  const intent = motionIntent();
  const saved = new Map();
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side }, sideShot(side));
  }
  const notes = new Map([
    ['invite-suggestions', 'The "Show more" fold needs a member with a hidden app.'],
    ['saved-toast', 'Not shot, so this is never shown.'],
  ]);
  const summary = shots.summarize(intent, saved, new Map(), { notes });
  assert.deepEqual(summary.stories[0],
    { id: 'invite-suggestions', status: 'ready', files: 2, note: 'The "Show more" fold needs a member with a hidden app.' });
  assert.equal(summary.stories[1].status, 'skipped');
  assert.equal(Object.hasOwn(summary.stories[1], 'note'), false, 'a change that is not ready has no note');
  assert.equal(shots.note('  Leaves out the fold.  '), 'Leaves out the fold.');
  assert.equal(shots.note('x'.repeat(900)).length, 500);
  for (const empty of ['', '   ', null, 42]) {
    assert.throws(() => shots.note(empty), { code: 'note_required', status: 400 });
  }
});

test('a problem noticed on the after build names a declared change and one of its screens', () => {
  const intent = twoScreenIntent();
  assert.deepEqual(shots.notice(intent, {
    change: 'invite-suggestions', screen: 'mobile', problem: '  The table is cut off at the right edge.  ',
    alsoBefore: false, shot: 'screen',
  }), {
    text: 'The table is cut off at the right edge.', change: 'invite-suggestions', screen: 'mobile',
    shot: 'screen', alsoBefore: false,
  });
  // The shot is optional, and so is whether the before build has it.
  const bare = shots.notice(intent, { change: 'invite-suggestions', screen: 'desktop', problem: 'Overlap.' });
  assert.equal(bare.shot, null);
  assert.equal(bare.alsoBefore, 'unknown');
  // One short sentence: longer text is cut at the cap.
  assert.equal(shots.notice(intent, {
    change: 'invite-suggestions', screen: 'desktop', problem: 'x'.repeat(900),
  }).text.length, shots.MAX_NOTICE);
  assert.equal(shots.MAX_NOTICE, 300);

  for (const value of [true, 'true']) assert.equal(shots.alsoBefore(value), true);
  for (const value of [false, 'false']) assert.equal(shots.alsoBefore(value), false);
  for (const value of [undefined, null, '', 'unknown']) assert.equal(shots.alsoBefore(value), 'unknown');
  assert.throws(() => shots.alsoBefore('maybe'), refusal('invalid_also_before'));

  const base = { change: 'invite-suggestions', screen: 'desktop', problem: 'Overlap.' };
  assert.throws(() => shots.notice(intent, { ...base, problem: '  ' }), refusal('problem_required'));
  assert.throws(() => shots.notice(intent, { ...base, problem: 42 }), refusal('problem_required'));
  assert.throws(() => shots.notice(intent, { ...base, change: 'someone-elses' }), refusal('unknown_change'));
  assert.throws(() => shots.notice(intent, { ...base, screen: 'tablet' }), refusal('unknown_screen'));
  assert.throws(() => shots.notice(intent, { ...base, shot: 'clip' }), refusal('invalid_kind'));
  assert.throws(() => shots.notice(intent, { ...base, alsoBefore: 'yes' }), refusal('invalid_also_before'));
});

test('noticed problems ride beside the results and never change a change\'s status', () => {
  const intent = motionIntent();
  const saved = new Map();
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side }, sideShot(side));
  }
  const without = shots.summarize(intent, saved);
  assert.deepEqual(without.notices, []);
  assert.equal(Object.hasOwn(without.verdict, 'notices'), false, 'a run without notices stores none');

  const notices = [
    { text: 'The sort control overlaps a heading.', change: 'invite-suggestions', screen: 'desktop', shot: 'screen', alsoBefore: true },
    // The element shot was never saved, so the notice cannot point at it.
    { text: 'A broken image.', change: 'invite-suggestions', screen: 'desktop', shot: 'element', alsoBefore: 'unknown' },
    // A change that is not ready keeps its notice, without a shot to show it.
    { text: 'The toast covers the button.', change: 'saved-toast', screen: 'desktop', shot: 'screen', alsoBefore: false },
  ];
  const summary = shots.summarize(intent, saved, new Map(), { notices });
  assert.deepEqual(summary.stories, without.stories, 'the results are exactly what they were without notices');
  assert.equal(summary.verdict.passed, without.verdict.passed);
  assert.equal(summary.manifestHash, without.manifestHash, 'notices publish no file');
  assert.deepEqual(summary.verdict.notices, [
    { ...notices[0] },
    { ...notices[1], shot: null },
    { ...notices[2], shot: null },
  ]);
  assert.deepEqual(summary.notices, summary.verdict.notices);

  // A run whose only change failed keeps its notices too, still advisory.
  const failed = shots.summarize(intent, new Map(), new Map([['invite-suggestions', 'Saving answered 500.'], ['saved-toast', 'x']]), {
    failed: new Set(['invite-suggestions']), notices: notices.slice(0, 1),
  });
  assert.equal(failed.verdict.passed, false);
  assert.equal(failed.failedCount, 1);
  assert.equal(failed.verdict.notices.length, 1);

  // Never more than the cap, whatever the caller hands in.
  const many = Array.from({ length: 9 }, (_, i) => ({ ...notices[0], text: `Problem ${i}.` }));
  assert.equal(shots.summarize(intent, saved, new Map(), { notices: many }).verdict.notices.length, shots.MAX_NOTICES);
  assert.equal(shots.MAX_NOTICES, 5);
});

test('only the files of ready changes are published, and the manifest hash names them', () => {
  const intent = motionIntent();
  const entries = [
    [{ change: 'invite-suggestions', screen: 'desktop', side: 'before' }, fixtures.png({ shade: 1 })],
    [{ change: 'invite-suggestions', screen: 'desktop', side: 'after' }, fixtures.png({ shade: 2 })],
    [{ change: 'invite-suggestions', screen: 'desktop', side: 'after', kind: 'element' }, fixtures.png({ shade: 3 })],
  ];
  const build = (list) => {
    const saved = new Map();
    for (const [raw, buffer] of list) save(saved, intent, raw, buffer);
    return saved;
  };
  const forward = shots.summarize(intent, build(entries));
  assert.deepEqual(forward.files.map((file) => [file.storyId, file.side, file.variant]), [
    ['invite-suggestions', 'base', 'context'],
    ['invite-suggestions', 'head', 'context'],
    ['invite-suggestions', 'head', 'focus'],
  ]);
  assert.match(forward.manifestHash, /^[0-9a-f]{64}$/);
  assert.equal(shots.summarize(intent, build([...entries].reverse())).manifestHash, forward.manifestHash,
    'the order files were saved in does not change the hash');

  // A skipped change's partial files are not published and do not move the hash.
  const partial = build([...entries,
    [{ change: 'saved-toast', screen: 'desktop', side: 'before' }, fixtures.png({ shade: 4 })],
    [{ change: 'saved-toast', screen: 'desktop', side: 'after' }, fixtures.png({ shade: 5 })],
    [{ change: 'saved-toast', screen: 'desktop', side: 'after', kind: 'clip' }, fixtures.webm()],
  ]);
  const withPartial = shots.summarize(intent, partial);
  assert.equal(withPartial.files.length, 3);
  assert.ok(withPartial.files.every((file) => file.storyId === 'invite-suggestions'));
  assert.equal(withPartial.manifestHash, forward.manifestHash);

  // A retaken shot with different bytes is a different manifest.
  const retaken = build([entries[0], [entries[1][0], fixtures.png({ shade: 9 })], entries[2]]);
  assert.notEqual(shots.summarize(intent, retaken).manifestHash, forward.manifestHash);
  // So is a published file more or fewer.
  assert.notEqual(shots.summarize(intent, build(entries.slice(0, 2))).manifestHash, forward.manifestHash);
  // And the same files published against a different declaration.
  const reworded = contract.parseIntent(fixtures.motionIntent({ rationale: 'A different rationale.' }));
  const rewordedSaved = new Map();
  for (const [raw, buffer] of entries) save(rewordedSaved, reworded, raw, buffer);
  assert.notEqual(shots.summarize(reworded, rewordedSaved).manifestHash, forward.manifestHash);
});

// A change whose visible result is a helper model's fixed reply: the
// request, its method and the author's JSON, with the label as step one.
function replyIntent() {
  const raw = fixtures.intent();
  raw.stories[0].intent.steps = [contract.CONTROLLED_REPLY_LABEL, 'Type what it should do', 'Tab to the name'];
  raw.stories[0].intent.controlledReply = {
    path: '/api/apps/suggest-name', method: 'POST', body: { name: 'Swimming Spots Map' },
  };
  return contract.parseIntent(raw);
}

test('a request answered is recorded only when it is the change\'s own declared reply', () => {
  const intent = replyIntent();
  const reply = intent.stories[0].intent.controlledReply;
  const raw = (overrides = {}) => ({
    change: 'invite-suggestions', kind: 'request_answered',
    request: reply.path, method: reply.method, body: reply.body, ...overrides,
  });
  assert.deepEqual(shots.condition(intent, raw()), {
    change: 'invite-suggestions', kind: 'request_answered',
    request: '/api/apps/suggest-name', method: 'POST', body: '{"name":"Swimming Spots Map"}',
  });
  assert.deepEqual(shots.condition(intent, raw({ afterHits: 2 })).afterHits, 2);
  // Another request, another method, or a reply the agent made up is refused.
  for (const impostor of [{ request: '/api/apps/other' }, { method: 'GET' },
    { body: { name: 'Somewhere Else' } }, { request: '/api/apps/suggest-name?cache=1' }]) {
    assert.throws(() => shots.condition(intent, raw(impostor)), refusal('invalid_condition'), JSON.stringify(impostor));
  }
  assert.throws(() => shots.condition(intent, raw({ afterHits: -1 })), refusal('invalid_condition'));
  // A change with no declared reply cannot record one at all.
  assert.throws(() => shots.condition(stillIntent(), raw()), refusal('invalid_condition'));
});

test('a change whose declared reply the after build never sent is skipped, with the reason', () => {
  const intent = replyIntent();
  const saved = new Map();
  for (const side of ['before', 'after']) {
    save(saved, intent, { change: 'invite-suggestions', screen: 'desktop', side }, sideShot(side));
  }
  const reason = 'The declared request (POST /api/apps/suggest-name) was never sent on the after build, '
    + 'so these shots cannot show its reply.';
  // The shots are there, but no after hit: the reply was never used.
  const withoutHits = shots.summarize(intent, saved, new Map(), {
    conditions: new Map([['invite-suggestions', [{ kind: 'request_answered',
      request: '/api/apps/suggest-name', method: 'POST', body: '{"name":"Swimming Spots Map"}' }]]]),
  });
  assert.deepEqual(withoutHits.stories[0].status, 'skipped');
  assert.equal(withoutHits.stories[0].reason, reason);
  assert.equal(withoutHits.verdict.passed, false);
  assert.equal(shots.summarize(intent, saved).stories[0].reason, reason, 'no condition at all is the same');

  // One after hit shows the reply arrived on the after build.
  const withHits = shots.summarize(intent, saved, new Map(), {
    conditions: new Map([['invite-suggestions', [{ kind: 'request_answered',
      request: '/api/apps/suggest-name', method: 'POST', body: '{"name":"Swimming Spots Map"}', afterHits: 1 }]]]),
  });
  assert.equal(withHits.stories[0].status, 'ready');
  assert.deepEqual(withHits.stories[0].conditions, [{ kind: 'request_answered',
    request: '/api/apps/suggest-name', method: 'POST', body: '{"name":"Swimming Spots Map"}', afterHits: 1 }]);

  // The agent's own skip still wins, with its own words.
  const agentSkipped = shots.summarize(intent, saved, new Map([['invite-suggestions', 'The name field is gone.']]));
  assert.deepEqual(agentSkipped.stories[0], { id: 'invite-suggestions', status: 'skipped', reason: 'The name field is gone.' });
});

test('cleaned conditions keep a declared reply\'s method and body, and drop a credential', () => {
  const entry = { kind: 'request_answered', request: '/api/apps/suggest-name', method: 'POST', body: '{"name":"One"}' };
  assert.deepEqual(shots.cleanConditions([entry, { ...entry, kind: 'request_held' }]), [
    { ...entry, method: 'POST' },
    { kind: 'request_held', request: '/api/apps/suggest-name' },
  ]);
  for (const bad of [
    { ...entry, method: 'PUT' },
    { ...entry, body: 'not json' },
    { ...entry, body: '{"token":"ghp_abcdefghijklmnop"}' },
    { ...entry, body: JSON.stringify({ text: 'x'.repeat(contract.MAX_REPLY_BYTES) }) },
  ]) assert.deepEqual(shots.cleanConditions([bad]), [], JSON.stringify(bad).slice(0, 80));
});

test('a shots verdict is recognised by its mode alone', () => {
  const verdict = shots.summarize(stillIntent(), new Map()).verdict;
  assert.equal(shots.SHOTS_MODE, 'shots');
  assert.equal(shots.isShotsVerdict(verdict), true);
  assert.equal(shots.isShotsVerdict({ ...verdict, passed: true }), true);
  for (const other of [null, undefined, 'shots', { passed: true }, { mode: 'replay', passed: true }]) {
    assert.equal(shots.isShotsVerdict(other), false);
  }
});

test('a ready change whose before and after are the same image says so in its note', () => {
  const intent = twoScreenIntent();
  const saved = new Map();
  for (const screen of ['desktop', 'mobile']) {
    for (const side of ['before', 'after']) {
      save(saved, intent, { change: 'invite-suggestions', screen, side }, fixtures.png());
    }
  }
  let story = shots.summarize(intent, saved).stories[0];
  assert.deepEqual(story, {
    id: 'invite-suggestions', status: 'ready', files: 4, unchanged: true, note: shots.UNCHANGED_NOTE,
  }, 'still published, people judge the shots, but the card says they show no difference');

  // The agent's own note is kept, with the sentence after it.
  const notes = new Map([['invite-suggestions', 'The fold needs a hidden app.']]);
  story = shots.summarize(intent, saved, new Map(), { notes }).stories[0];
  assert.equal(story.note, 'The fold needs a hidden app. The before and after screens came out the same.');

  // One screen size that differs is enough: the change shows there.
  save(saved, intent, { change: 'invite-suggestions', screen: 'mobile', side: 'after' }, fixtures.png({ shade: 9 }));
  story = shots.summarize(intent, saved).stories[0];
  assert.deepEqual(story, { id: 'invite-suggestions', status: 'ready', files: 4 });
});

test('markUnchanged only marks ready changes, once', () => {
  const stories = [
    { id: 'a', status: 'ready', files: 2 },
    { id: 'b', status: 'skipped', reason: 'No data.' },
  ];
  const marked = shots.markUnchanged(stories, new Set(['a', 'b']));
  assert.deepEqual(marked, [
    { id: 'a', status: 'ready', files: 2, unchanged: true, note: shots.UNCHANGED_NOTE },
    { id: 'b', status: 'skipped', reason: 'No data.' },
  ]);
  assert.deepEqual(shots.markUnchanged(marked, new Set(['a'])), marked, 'a second pass adds nothing');
  assert.deepEqual(shots.markUnchanged(stories, new Set()), stories);
});

test('markFolded says a change shares a screen only when its own after is not the one shown, once', () => {
  const stories = [
    { id: 'a', status: 'ready', files: 2 },
    { id: 'b', status: 'ready', files: 2, note: 'The fold needs a hidden app.' },
    { id: 'c', status: 'skipped', reason: 'No data.' },
  ];
  const marked = shots.markFolded(stories, new Set(['a', 'b', 'c']));
  assert.deepEqual(marked, [
    { id: 'a', status: 'ready', files: 2, folded: true, note: shots.FOLDED_NOTE },
    {
      id: 'b', status: 'ready', files: 2, folded: true,
      note: 'The fold needs a hidden app. Its own after screen is not the one shown: another change shares this screen.',
    },
    { id: 'c', status: 'skipped', reason: 'No data.' },
  ], 'only ready changes are marked, and an agent note is kept');
  assert.equal(shots.FOLDED_NOTE, 'its own after screen. Another change shares this screen, and that change\'s after screen is the one shown.');
  assert.deepEqual(shots.markFolded(marked, new Set(['a', 'b'])), marked, 'a second pass adds nothing');
  assert.deepEqual(shots.markFolded(stories, new Set()), stories);
  const long = shots.markFolded([{ id: 'd', status: 'ready', note: 'x'.repeat(500) }], new Set(['d']));
  assert.ok(long[0].note.length <= 500, 'the note stays within its cap');
});

// The verdict keeps an unchanged change ready (its shots publish and count
// toward the run); every result read off it says unchanged, so a change
// whose before and after came out the same is not read as plain ready.
test('a result reads unchanged for a ready change marked unchanged, and keeps the other three', () => {
  assert.deepEqual(shots.RESULT_STATUSES, ['ready', 'unchanged', 'skipped', 'failed']);
  const [unchanged] = shots.markUnchanged([{ id: 'a', status: 'ready', files: 2 }], new Set(['a']));
  assert.equal(unchanged.status, 'ready', 'the verdict itself is as it was');
  assert.equal(shots.resultStatus(unchanged), 'unchanged');
  assert.equal(shots.resultStatus({ id: 'a', status: 'ready', files: 2 }), 'ready');
  assert.equal(shots.resultStatus({ id: 'a', status: 'ready', unchanged: 'yes' }), 'ready', 'only the flag the fold sets');
  assert.equal(shots.resultStatus({ id: 'a', status: 'failed', reason: 'A 500.' }), 'failed');
  for (const other of [{ status: 'skipped' }, { status: 'published' }, { status: 'skipped', unchanged: true }, {}, null]) {
    assert.equal(shots.resultStatus(other), 'skipped', JSON.stringify(other));
  }
  const verdict = shots.summarize(stillIntent(), new Map()).verdict;
  assert.ok(verdict.stories.every((story) => shots.RESULT_STATUSES.includes(shots.resultStatus(story))));
});

test('an element shot must fit the screen it was taken on', () => {
  const intent = twoScreenIntent();
  const story = intent.stories[0];
  const target = (screen, kind = 'element') => shots.shotTarget(intent,
    { change: 'invite-suggestions', screen, side: 'before', kind });
  const size = (width, height) => ({ width, height });

  assert.doesNotThrow(() => shots.checkElementSize(story, target('mobile'), size(390, 1688)));
  // Wider than the phone: a page laid out at desktop size, then resized.
  assert.throws(() => shots.checkElementSize(story, target('mobile'), size(1206, 640)),
    refusal('element_shot_too_wide'));
  // More than two screens tall: a tiled capture of a whole grid.
  assert.throws(() => shots.checkElementSize(story, target('desktop'), size(1206, 3679)),
    refusal('element_shot_too_tall'));
  // A screen shot taken at 2x says the element may be twice as large too.
  const doubled = { width: 780, height: 1688 };
  assert.doesNotThrow(() => shots.checkElementSize(story, target('mobile'), size(760, 2000), doubled));
  // A screen shot at some other width is the wrong size, not a scale.
  assert.throws(() => shots.checkElementSize(story, target('mobile'), size(1206, 640), { width: 1280, height: 800 }),
    refusal('element_shot_too_wide'));
  // Screen shots and clips are not element shots.
  assert.doesNotThrow(() => shots.checkElementSize(story, target('mobile', 'screen'), size(390, 5000)));
  // Saved before its screen shot in a run taken at device density, an
  // element may be as dense as the screen's browser saves: 3x on a phone
  // screen and on a desktop one. Any other run's browsers save at 1x.
  const dense = { deviceDensity: true };
  assert.doesNotThrow(() => shots.checkElementSize(story, target('mobile'), size(1100, 300), null, dense));
  assert.doesNotThrow(() => shots.checkElementSize(story, target('desktop'), size(3800, 300), null, dense));
  assert.throws(() => shots.checkElementSize(story, target('desktop'), size(3900, 300), null, dense),
    refusal('element_shot_too_wide'));
  assert.throws(() => shots.checkElementSize(story, target('mobile'), size(1100, 300)), refusal('element_shot_too_wide'));
  // A 3x screen shot, and the message speaks in the screen's CSS pixels.
  assert.throws(() => shots.checkElementSize(story, target('mobile'), size(1206, 300), { width: 1170, height: 2532 }),
    (error) => error.code === 'element_shot_too_wide' && /is 402 px wide, wider than the mobile screen \(390 px\)/.test(error.message));
});

test('a still\'s density is a whole multiple of its screen\'s width, else 1', () => {
  assert.equal(shots.densityFor(390, 390), 1);
  assert.equal(shots.densityFor(1170, 390), 3);
  assert.equal(shots.densityFor(2560, 1280), 2);
  assert.equal(shots.densityFor(1179, 393), 3);
  for (const [image, screen] of [[1280, 390], [600, 390], [390, 0], [390, undefined], [null, 390], [390 * 5, 390]]) {
    assert.equal(shots.densityFor(image, screen), 1, `${image}/${screen}`);
  }
  assert.deepEqual([shots.PHONE_DENSITY, shots.DESKTOP_DENSITY], [3, 3]);
});

test('a screen shot is the declared screen\'s width at 1x, 2x, 3x or 4x, and nothing else', () => {
  assert.equal(shots.screenDensityOf(390, 390), 1);
  assert.equal(shots.screenDensityOf(780, 390), 2);
  assert.equal(shots.screenDensityOf(1170, 390), 3);
  assert.equal(shots.screenDensityOf(1560, 390), 4);
  // The same 2 percent the density check allows.
  assert.equal(shots.screenDensityOf(1179, 393), 3);
  assert.equal(shots.screenDensityOf(4322, 1440), 3);
  for (const [image, screen] of [[3840, 1440], [1280, 1440], [390 * 5, 390], [390, 0], [null, 390], [390, undefined]]) {
    assert.equal(shots.screenDensityOf(image, screen), null, `${image}/${screen}`);
  }
});

test('a screen shot taken at another screen size is refused with the size to retake at', () => {
  const intent = twoScreenIntent();
  const story = intent.stories[0];
  const target = (screen, kind = 'screen', side = 'after') => shots.shotTarget(intent,
    { change: 'invite-suggestions', screen, side, kind });
  const wide = { name: 'desktop', width: 1440, height: 1300 };
  // A browser left at its default window: 3840 wide for a 1440 screen.
  assert.throws(() => shots.checkScreenSize({ viewports: [wide] }, target('desktop'), { width: 3840, height: 2160 }),
    (error) => error.code === 'screen_size_mismatch' && error.status === 400
      && /This shot is 3840 px wide; the desktop screen is 1440 px wide/.test(error.message)
      && /browser_resize on this browser to 1440×1300/.test(error.message)
      && /open the start path again/.test(error.message));
  assert.doesNotThrow(() => shots.checkScreenSize({ viewports: [wide] }, target('desktop'), { width: 4320, height: 3900 }));
  assert.doesNotThrow(() => shots.checkScreenSize({ viewports: [wide] }, target('desktop'), { width: 1440, height: 1300 }));
  // A full-page still is taller than the screen but just as wide.
  assert.doesNotThrow(() => shots.checkScreenSize({ viewports: [wide] }, target('desktop'), { width: 1440, height: 4000 }));
  // Element shots keep their own check, and a clip has no size to check.
  assert.doesNotThrow(() => shots.checkScreenSize({ viewports: [wide] }, target('desktop', 'element'), { width: 9, height: 9 }));
  assert.doesNotThrow(() => shots.checkScreenSize({ viewports: [wide] }, { viewport: 'desktop', variant: 'animation' },
    { width: null, height: null }));
});

test('an element shot\'s recorded box is kept only when it lies inside its screen shot', () => {
  const desktop = { name: 'desktop', width: 1280, height: 800 };
  const screen = { width: 1280, height: 800, media: 'png' };
  // PR 6958's top bar, 1280 by 52 at the top of a 1280 by 800 screen.
  assert.deepEqual(shots.elementFrame({ focus: '0,0,1280,52', focusPage: '0,0,1280,52' }, screen, desktop),
    { x: 0, y: 0, w: 1280, h: 52 });
  // Rounding may leave one pixel over the screen's edge: that pixel is cut.
  assert.deepEqual(shots.elementFrame({ focus: '0,748,1281,53' }, screen, desktop), { x: 0, y: 748, w: 1280, h: 52 });
  // A screen shot saved at 3x is measured in its CSS pixels.
  assert.deepEqual(shots.elementFrame({ focus: '20,700,400,100' }, { width: 3840, height: 2400 }, desktop),
    { x: 20, y: 700, w: 400, h: 100 });
  // A full-page screen shot (taller than the screen) takes the page's box.
  assert.deepEqual(shots.elementFrame({ focus: '20,100,400,60', focusPage: '20,1300,400,60' },
    { width: 1280, height: 2000 }, desktop), { x: 20, y: 1300, w: 400, h: 60 });
  // Anything else is dropped, and the element shot is saved without one.
  for (const odd of [
    {}, { focus: '' }, { focus: 'a,b,c,d' }, { focus: '1.5,0,10,10' }, { focus: '0,0,10' }, { focus: '0,0,10,10,10' },
    { focus: '-4,0,100,52' }, { focus: '0,-1,100,52' }, { focus: '0,0,0,52' }, { focus: '0,0,100,0' },
    { focus: '1200,0,100,52' }, { focus: '0,780,100,52' }, { focus: '1280,0,10,10' },
    { focus: `${'1'.repeat(70)}` }, { focus: ['0,0,10,10'] },
  ]) {
    assert.equal(shots.elementFrame(odd, screen, desktop), null, JSON.stringify(odd));
  }
  // No screen shot of the same state to check it against: none.
  assert.equal(shots.elementFrame({ focus: '0,0,1280,52' }, null, desktop), null);
  assert.equal(shots.elementFrame({ focus: '0,0,1280,52' }, screen, null), null);
});
