'use strict';

// The look an app may ask for (src/services/app-mail/look.js): what is
// accepted, what is refused with a reason, and that a layout made from it is
// one the email safety gate passes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkLook, layoutOf, inkOf, TYPES } = require('../src/services/app-mail/look');
const { toHtml, toText, picturesIn } = require('../src/services/app-mail/body');
const { validateEmailHtml } = require('../src/services/mail/html-safety');
const { USERNODE_DOMAIN } = require('../src/services/caddy');

const PICTURE = `https://${USERNODE_DOMAIN}/app-files/${'a'.repeat(32)}`;
const LOOK = { name: 'Maple Street', colors: { page: '#FBF5EC', header: '#FAD3AC', ink: '#2B211C', link: '#B94A28' } };
const withColour = (key, value) => ({ ...LOOK, colors: { ...LOOK.colors, [key]: value } });

test('no look is Homeroom\'s own frame, and a whole one is kept as checked', () => {
  assert.deepEqual(checkLook(undefined), { ok: true, look: null });
  assert.deepEqual(checkLook(null), { ok: true, look: null });
  const { look } = checkLook({ ...LOOK, name: '  Maple \n Street ', picture: PICTURE, type: 'rounded', extra: 'x' });
  assert.deepEqual(look, {
    name: 'Maple Street', type: 'rounded', picture: PICTURE,
    colors: { page: '#fbf5ec', header: '#fad3ac', ink: '#2b211c', link: '#b94a28' },
  });
});

test('what cannot be drawn or read is refused with what is wrong', () => {
  const says = (input, words) => {
    const out = checkLook(input);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'bad_look');
    assert.match(out.message, words);
  };
  says('porch', /must be an object/);
  says([], /must be an object/);
  says({ ...LOOK, name: ' ' }, /look\.name/);
  says({ ...LOOK, name: 'x'.repeat(81) }, /look\.name/);
  says({ name: 'x' }, /look\.colors\.page/);
  says(withColour('link', 'red;background:url(x)'), /look\.colors\.link/);
  says(withColour('ink', '#D9B791'), /too close/);
  says(withColour('header', '#2B2B2B'), /too close/);
  says({ name: 'x', colors: { page: '#111111', header: '#FFFFFF', ink: '#777777', link: '#FFFFFF' } }, /too close|light colour/);
  says({ ...LOOK, type: 'comic' }, /look\.type/);
  says({ ...LOOK, type: 'constructor' }, /look\.type/);
  for (const picture of ['https://elsewhere.test/a.png', `${PICTURE}?who=ada`, PICTURE.replace('https', 'http'), 7]) says({ ...LOOK, picture }, /file storage/);
});

test('every type makes a document the email safety gate passes', () => {
  for (const type of Object.keys(TYPES)) {
    for (const picture of [undefined, PICTURE]) {
      const { look } = checkLook({ ...LOOK, type, picture });
      const { html, text } = layoutOf(look);
      assert.equal(text, '{{content}}');
      const checked = validateEmailHtml(html);
      assert.equal(checked.ok, true, `${type}: ${checked.reason}`);
      assert.match(toHtml('# Hi', inkOf(look)), /color:#2b211c/);
    }
  }
});

test('a picture stands on a line of its own, and its address never reaches the plain text', () => {
  const body = `Hello ![no](${PICTURE}) there\n\n![A "shelf"](${PICTURE})\n\n![](${PICTURE})`;
  assert.deepEqual(picturesIn(body), [PICTURE, PICTURE]);
  const html = toHtml(body);
  assert.equal(html.match(/<img /g).length, 2);
  assert.ok(html.includes('alt="A &quot;shelf&quot;"'));
  assert.ok(toText(body).endsWith('A "shelf"'));
});
