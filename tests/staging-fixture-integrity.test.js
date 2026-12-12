'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const votes = fs.readFileSync(path.join(root, 'src/routes/votes.js'), 'utf8');
const dapp = JSON.parse(fs.readFileSync(path.join(root, 'dapp.json'), 'utf8'));

test('staging proposal mocks have unique ids', () => {
  const start = votes.indexOf('function stagingMockProposals(viewer)');
  const end = votes.indexOf('\nfunction stagingMockMerged', start);
  const block = votes.slice(start, end);
  const ids = [...block.matchAll(/\.\.\.mk\((900\d+)/g)].map((m) => m[1]);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `duplicate staging proposal ids: ${duplicates.join(', ')}`);
});

test('testing-phase and approvals demos deep-link to separate fixtures', () => {
  const byName = new Map(dapp.tests.map((entry) => [entry.name, entry]));
  assert.match(byName.get('#4452: a testing run is one bar, the build and the checks split by how long each usually takes, with the time left').path, /9000026$/);
  assert.match(byName.get('At-least-approvals proposal: its Votes step counts the yes it still needs, and its status says the advisory one counts for nothing (#646, #4455) (one thread host, stage 5: at the item’s address, in its project’s Workshop)').path, /9000023$/);
});

test('declared checks do not require removed All Apps UI or write access from the view-only identity', () => {
  const names = new Set(dapp.tests.map((entry) => entry.name));
  assert.equal(names.has('All Apps tiles carry the drag-to-add grab cursor (#746)'), false);
  assert.equal(names.has("Dev '+' menu shows Proposal approvals on the self-app (#646)"), false);
});

test('no check asserts how many ways to keep building there are', () => {
  // #2571 renamed it: the allowance the card appears for is weekly now.
  // CreditOptions.introFor spells the count from the list it was handed, so
  // the number moves with the deployment's own gating (four here, five where
  // the external agent flows are available, fewer with no CLI). Freezing
  // "Four" into a check made a correct card read as a regression the first
  // time a route was added; only the sentence's stable half may be asserted.
  //
  // #3976: the check that read it was on a classic session's out-of-credits
  // card (/dev/sessions/990402). Classic sessions are read-only now and take
  // no turn to be refused, so it was retired with the chat; the rule stands
  // for any check that reads the sentence again.
  for (const entry of dapp.tests) {
    if (!/ways to keep building/.test(entry.expectText || '')) continue;
    assert.doesNotMatch(entry.expectText, /^(?:No|One|Two|Three|Four|Five|Six|Seven|Eight|Nine)\b/, entry.name);
  }
  assert.ok(!dapp.tests.some((entry) => /\/dev\/sessions\/990402/.test(entry.path)));
});
