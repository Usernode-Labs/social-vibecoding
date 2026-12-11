'use strict';

// #7300 — Back from a topic channel's reply thread on a phone closes the
// thread and shows the channel again. Under 768px the thread covers the
// channel (app.css hides the room behind .dev-ws-discussion-threaded), so it
// reads as a screen of its own; it wrote no history entry, and Back popped
// the channel's place with it, or left the app when the channel was the
// first page opened (a notification, a link). TopicChannel now claims the
// next Back with pushDismissible while a thread is up on a phone.
//
// Pinned here:
//   1. The claim: pushDismissible, only while a thread is open and the
//      viewport is a phone's, closing the thread when Back is pressed.
//   2. The release: closing it another way (✕, the tab's step up, leaving)
//      spends the claim, so Back never lands on a closed thread.
//   3. The breakpoint is the one app.css covers the channel at.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const PD = read('frontend/src/features/dev-board/workshop/project-discussion.tsx');
const CSS = read('public/css/app.css');

const PHONE = '(max-width: 767.98px)';

function topicChannelBody() {
  const start = PD.indexOf('function TopicChannel(');
  assert.ok(start > 0, 'TopicChannel is defined');
  return PD.slice(start);
}

test('#7300: a reply thread over a topic channel claims Back on a phone', () => {
  assert.match(PD, /import \{ pushDismissible \} from '\.\.\/\.\.\/\.\.\/lib\/back-stack';/);
  assert.match(PD, /import \{ useMediaMatch \} from '\.\.\/\.\.\/\.\.\/lib\/use-narrow';/);
  const body = topicChannelBody();
  assert.ok(body.includes('const phone = useMediaMatch(PHONE_QUERY);'), 'reads the phone breakpoint (lib/layout.ts)');
  const effect = body.match(/useEffect\(\(\) => \{\s*if \(!threadUp \|\| !phone\) return undefined;[\s\S]*?\}, \[threadUp, phone\]\);/);
  assert.ok(effect, 'the claim is an effect on [threadUp, phone], idle unless both hold');
  assert.match(effect[0], /pushDismissible\(\(\) => \{ backed = true; setThread\(null\); return true; \}\)/,
    'Back closes the thread and is consumed');
  assert.match(effect[0], /return \(\) => \{ if \(!backed\) release\(\); \};/,
    'closing it any other way releases the claim');
});

test('#7300: the breakpoint is where app.css covers the channel with the thread', () => {
  const at = CSS.indexOf('.dev-ws-discussion-threaded > .dev-ws-discussion-host { display: none; }');
  assert.ok(at > 0, 'the room is hidden while a thread is up');
  const before = CSS.slice(Math.max(0, at - 120), at);
  assert.ok(before.includes(`@media ${PHONE}`), 'under the same phone query');
});
