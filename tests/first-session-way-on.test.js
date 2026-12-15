'use strict';

// ONE WAY ON (#7827): the first session's made screen has one status line,
// one main button, a logo that goes Home, and a larger picture that opens
// full screen. From Create the screen is as it was.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DIR = 'frontend/src/features/first-session';
const MADE_SRC = read(`${DIR}/made.tsx`);
const CODE = MADE_SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

const made = loadTsx(`${DIR}/made.tsx`);
const { NotifyLine, notifyLineOf } = loadTsx('frontend/src/features/notify-ask/notify-line.tsx');
const { decideNotifyAsk } = loadTsx('frontend/src/features/notify-ask/decide.ts');

const CLUB = { slug: 'club-votes', name: 'Club Votes', emoji: '🗳️', description: null, example: null, conversationId: 12 };
const NO_BOT = { ...CLUB, conversationId: null };
const draw = (props = {}) => renderToHtml(createElement(made.MadeScreen, { made: CLUB, me: 'evan', onContinue() {}, onOpenChat() {}, ...props }));

const BASE = {
  checking: false, asked: null, stalled: null, holds: false, settingUp: false, readyMade: false, botBuilds: true,
  appStatus: 'running', imported: false, line: 'building', named: { words: null, note: null },
  plan: null, making: true, fvReady: false, fv: null, left: null,
};
const wayOn = (over = {}) => made.madeWayOn({ ...BASE, ...over });

test('madeWayOn: every state gives its status, second line, main button and logo', () => {
  assert.deepEqual(wayOn({ stalled: 'failed', holds: true }), {
    kind: 'setup-failed', status: message('onboarding:firstSession.made.line.failed'),
    second: 'Try again', button: 'home', logo: true,
  });
  assert.deepEqual(wayOn({ stalled: 'needs-secrets', holds: true }), {
    kind: 'needs-secrets', status: message('onboarding:firstSession.made.line.needsSecrets'),
    second: null, button: 'home', logo: true,
  });
  assert.deepEqual(wayOn({ asked: [{}], checking: true, holds: true }), {
    kind: 'questions', status: null, second: null, button: 'submit', logo: false,
  });
  assert.deepEqual(wayOn({ checking: true, holds: true }), {
    kind: 'checking', status: 'Checking for questions', second: null, button: 'none', logo: false,
  });
  assert.deepEqual(wayOn({ readyMade: true, appStatus: 'creating', holds: true }), {
    kind: 'ready-made', status: 'Setting it up…', second: null, button: 'off', logo: true,
  });
  assert.deepEqual(wayOn({ readyMade: true, appStatus: 'running', holds: false, botBuilds: false }), {
    kind: 'ready-made', status: 'Ready to use.', second: null, button: 'app', logo: true,
  });
  assert.deepEqual(wayOn({ holds: true, settingUp: true, line: 'planning' }), {
    kind: 'setting-up', status: 'Starting the build', second: null, button: 'off', logo: true,
  });
  // Two minutes pass while setup is still running: Go to Home, same status.
  assert.deepEqual(wayOn({ holds: false, settingUp: true, line: 'planning' }), {
    kind: 'setting-up', status: 'Starting the build', second: null, button: 'home', logo: true,
  });
  assert.deepEqual(wayOn({ line: 'question' }), {
    kind: 'asks', status: 'Homeroom bot has a question for you', second: null, button: 'chat', logo: true,
  });
  assert.deepEqual(wayOn({ line: 'plan' }), {
    kind: 'plan', status: 'Your plan is ready to review', second: null, button: 'chat', logo: true,
  });
  assert.equal(wayOn({ line: null, plan: { bullets: ['a'], questions: [], actionId: 1, messageId: null, conversationId: 2 } }).kind, 'plan');
  assert.deepEqual(wayOn({ line: 'stopped' }), {
    kind: 'stopped', status: 'Stopped', second: null, button: 'chat', logo: true,
  });
  assert.deepEqual(wayOn({ line: 'live', making: false }), {
    kind: 'live', status: 'Live', second: null, button: 'app', logo: true,
  });
  assert.equal(wayOn({ line: null, making: false }).kind, 'live');
  assert.deepEqual(wayOn({ line: 'ready' }), {
    kind: 'ready', status: 'Ready to try', second: null, button: 'home', logo: true,
  });
  assert.equal(wayOn({ line: 'planning', fvReady: true }).kind, 'ready');

  // Building: the phase's own words with its note, else the line with the time left.
  assert.deepEqual(wayOn({ line: 'building', named: { words: 'Working out the details', note: 'about 18 min left' } }), {
    kind: 'building', status: 'Working out the details · about 18 min left',
    second: 'You can leave. It keeps building.', button: 'home', logo: true,
  });
  assert.equal(wayOn({ line: 'building', left: 'about 18 min left' }).status, 'Building it · about 18 min left');
  assert.equal(wayOn({ line: 'planning', left: null }).status, 'Homeroom bot is planning it');
  assert.equal(wayOn({ line: 'building', left: 'taking a little longer than usual' }).status, 'Building it · taking a little longer than usual');
  // Answered on this screen, the old waiting plan is not shown as plan.
  assert.match(CODE, /plan: answered \? null : plan/);
  // A project the bot does not build falls back to its own line.
  assert.equal(wayOn({ botBuilds: false, making: true, appStatus: 'creating', holds: false, line: null, fv: null }).button, 'home');
  assert.equal(wayOn({ botBuilds: false, making: false, appStatus: 'running', holds: false, line: null, fv: null }).button, 'app');
});

test('the first session screen: no community, seats, switch, first look or invite buttons', () => {
  const html = draw();
  assert.doesNotMatch(html, /data-first-session-people=|Your new community|data-first-session-card-switch|data-made-first-look=|data-first-session-hint=/);
  assert.doesNotMatch(html, /Share invite|Share again|Invite people later/);
  assert.match(html, /<h1 id="first-session-made-title" class="sr-only">Club Votes<\/h1>/);
  assert.match(html, /data-first-session-checking=""/);
  assert.match(html, />Checking for questions<\/p>/);
  // Checking: no main button, the logo is not a button.
  assert.doesNotMatch(html, /data-first-session-continue|data-first-session-made-home/);
  // The larger picture band, with the phone outline until a picture exists.
  assert.match(html, /h-\[400px\]/);
  assert.match(html, /data-made-first-look-phone="drawing"/);
  assert.match(html, /motion-safe:animate-card-sweep/);
  const { APP_BAND_LARGE, APP_PHONE_LARGE } = made;
  assert.equal(APP_BAND_LARGE, 'h-[400px]');
  assert.match(APP_PHONE_LARGE, /h-\[360px\] w-\[166px\]/);
});

test('the first session at setup: one main button, and the logo goes Home', () => {
  const html = draw({ made: NO_BOT });
  assert.equal((html.match(/data-first-session-continue=/g) || []).length, 1);
  assert.match(html, /data-first-session-continue="" data-way-on="off" disabled=""/);
  assert.match(html, />Getting it ready…<\/button>/);
  assert.match(html, /<button type="button" data-first-session-made-home="" aria-label="Go to Home"/);
  assert.match(html, /data-first-session-status="setting-up"/);
  assert.match(html, />Starting the build<\/span><\/p>/);
  assert.doesNotMatch(html, /Getting it ready…<\/p>/, 'setup card is gone');
  // The title is the screen\'s hidden heading; the mark carries the link\'s label.
  assert.match(html, /role="dialog" aria-labelledby="first-session-made-title"/);
});

test('the picture is larger, and only a saved image opens full screen', () => {
  const LOOK = '/api/apps/plant-pal/first-version/screens/first_look/0?v=3';
  const DRAWN = '/api/apps/plant-pal/first-version/first-look/drawn?v=3';
  const band = (picture, example = false) => renderToHtml(createElement(made.LargeAppBand, {
    picture: picture ? { src: picture, example } : null,
    name: 'Plant Pal',
    onOpen() {},
  }));
  const own = band(LOOK);
  assert.match(own, /data-first-session-picture-open=""/);
  assert.match(own, /aria-label="Open the picture larger"/);
  assert.match(own, /<img src="\/api\/apps\/plant-pal\/first-version\/screens\/first_look\/0\?v=3" alt="The first look at Plant Pal&#x27;s main screen"/);
  const drawn = band(DRAWN);
  assert.doesNotMatch(drawn, /data-first-session-picture-open/);
  assert.match(drawn, /data-first-look-drawn=""/);
  const example = band('/example.png', true);
  assert.match(example, /data-first-session-picture-open=""/);
  assert.match(example, /data-first-session-example-tag=""/);
  assert.match(example, />Example<\/span>/);
  const none = band(null);
  assert.doesNotMatch(none, /data-first-session-picture-open|<img /);
  assert.match(none, /data-made-first-look-phone="drawing"/);
});

test('MadeStatus: status, second line or Try again, and NotifyLine only while building', () => {
  const status = (props) => renderToHtml(createElement(made.MadeStatus, {
    kind: 'building', status: 'Building it · about 18 min left', second: 'You can leave. It keeps building.',
    busy: true, ...props,
  }));
  const building = status({});
  assert.match(building, /role="status" data-first-session-status="building"/);
  assert.match(building, /class="status-dot creating" aria-hidden="true"/);
  assert.match(building, />Building it · about 18 min left<\/span><\/p>/);
  assert.match(building, />You can leave\. It keeps building\.<\/p>/);
  assert.match(CODE, /\{kind === 'building' \? <NotifyLine \/> : null\}/, 'NotifyLine is drawn only while building');
  const failed = status({ kind: 'setup-failed', status: 'Setting it up didn’t finish.', second: 'Try again', busy: false });
  assert.doesNotMatch(failed, /data-notify-line|status-dot/);
  assert.match(failed, /<button type="button" data-first-session-retry=""[^>]*>Try again<\/button>/);
  const ready = status({ kind: 'ready', status: 'Ready to try', second: null, busy: false });
  assert.doesNotMatch(ready, /data-notify-line|status-dot/);
  assert.match(ready, />Ready to try<\/span><\/p>/);
});

test('NotifyLine: four plan outcomes give the right line, or nothing', () => {
  const state = (over = {}) => ({ asks: [], phone: false, email: true, ...over });
  const web = (over = {}) => decideNotifyAsk({ moment: 'app_building', state: state(), native: false, appToGet: true, ...over });
  const app = decideNotifyAsk({
    moment: 'app_building', state: state(), native: true, permission: 'undetermined', canRequest: true,
  });
  assert.equal(notifyLineOf(app), 'app');
  assert.equal(notifyLineOf(web({ state: state({ email: true }) })), 'email');
  assert.equal(notifyLineOf(web({ state: state({ email: false }) })), 'web');
  assert.equal(notifyLineOf(web({ state: state({ phone: true }) })), null, 'a phone of theirs takes the push');
  assert.equal(notifyLineOf(web({ state: state({ asks: [{ surface: 'web', moment: 'app_building', answer: 'yes' }] }) })), null, 'already answered');
  assert.equal(notifyLineOf(web({ state: null })), null);

  // Renders nothing until its read lands, so the prerender stays empty.
  assert.equal(renderToHtml(createElement(NotifyLine)), '');
  const SRC = read('frontend/src/features/notify-ask/notify-line.tsx');
  assert.match(SRC, /claimAsk\('app_building'\)/);
  assert.match(SRC, /notifications:ask\.notifyMe/);
  assert.match(SRC, /notifications:ask\.line\.emailLive/);
  assert.match(SRC, /notifications:ask\.web\.getApp/);
  assert.match(SRC, /notifications:ask\.web\.title\.app_building/);
  assert.doesNotMatch(SRC, /notifications:ask\.notNow/, 'no Not now on the line');
  assert.equal(message('notifications:ask.line.emailLive'), 'We’ll email you when it’s live.');
  assert.equal(message('notifications:ask.web.title.app_building'), 'Get the app to hear when it’s ready');
  assert.equal(message('notifications:ask.notifyMe'), 'Notify me');
  assert.equal(message('notifications:ask.web.getApp'), 'Get the app');
});

test('the new words are whole catalog messages with descriptions, in English only', () => {
  const onboarding = JSON.parse(read('frontend/locales/en/onboarding.json'));
  const notifications = JSON.parse(read('frontend/locales/en/notifications.json'));
  for (const [id, text] of [
    ['firstSession.made.way.checking', 'Checking for questions'],
    ['firstSession.made.way.keepsBuilding', 'You can leave. It keeps building.'],
    ['firstSession.made.way.goHome', 'Go to Home'],
    ['firstSession.made.way.openPicture', 'Open the picture larger'],
  ]) {
    assert.equal(onboarding[id].text, text, id);
    assert.ok(onboarding[id].description, id);
    assert.doesNotMatch(text, /!|—/, id);
  }
  assert.equal(notifications['ask.line.emailLive'].text, 'We’ll email you when it’s live.');
  assert.ok(notifications['ask.line.emailLive'].description);
  // The code asks for them as literals.
  for (const id of ['way.checking', 'way.keepsBuilding', 'way.goHome', 'way.openPicture']) {
    assert.match(CODE, new RegExp(`'onboarding:firstSession\\.made\\.${id.replace('.', '\\.')}'`));
  }
});

test('from Create the screen is unchanged: switch, first look, invite buttons and its pop-up', () => {
  const html = draw({ entry: 'create', made: NO_BOT });
  assert.match(html, /Your new community/);
  assert.match(html, /data-first-session-people=/);
  assert.match(html, /Share invite/);
  assert.match(CODE, /useEffect\(\(\) => \{ if \(fromCreate && botBuilds\) askForPingWhileBotBuilds\(\); \}, \[fromCreate, botBuilds\]\);/);
  assert.match(CODE, /\{fromCreate && botBuilds && busy && !stalled && !asked && !checking \? <NotifyAsk moment="app_building"/);
  // First session: no ping modal, no invite sheet from its buttons.
  assert.match(CODE, /\{inviting && typeof document !== 'undefined' \? createPortal\(/);
  assert.match(CODE, /if \(fromCreate && inviting\) noteMoment\(made\.slug, 'share_invite_tapped'/);
});
