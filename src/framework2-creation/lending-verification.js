'use strict';

// Local companion to an authorized run report. Never insert scripted facts
// into the creator's journey or infer a visit from a browser test.
const { randomUUID } = require('node:crypto');
const { SHA, UUID } = require('./journey');

function target(report, sessionId, revision) {
  const j = report?.journey;
  if (!UUID.test(j?.id) || j.truncated || !Array.isArray(j.events) || !Number.isSafeInteger(j.appId)
      || j.appId !== report.app?.id
      || report.firstVersion?.botBuilds !== true
      || !Number.isSafeInteger(j.issueNumber) || j.issueNumber !== report.firstVersion.issueNumber
      || !Number.isSafeInteger(sessionId) || sessionId <= 0 || typeof revision !== 'string' || !SHA.test(revision)) {
    throw new Error('Expected a measured React tables first version');
  }
  const events = j.events.filter(e => e.sessionId === sessionId && e.revision === revision
    && ['preview_ready', 'revision_pushed', 'checks_requested', 'checks_settled'].includes(e.kind));
  const runs = new Set(events.map(e => e.runId));
  const [runId] = runs;
  if (runs.size !== 1 || !Number.isSafeInteger(runId) || runId <= 0) {
    throw new Error('No unique first-version attempt for this revision');
  }
  const ready = events.find(e => e.kind === 'preview_ready');
  const releases = new Set(events.filter(e => e.kind === 'preview_ready').map(e => e.release));
  if (releases.size > 1) throw new Error('Ambiguous preview release');
  const observed = ready && Number.isSafeInteger(ready.release) && ready.release > 0
    && typeof ready.at === 'string' && Number.isFinite(Date.parse(ready.at));
  const elapsed = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  return {
    appId: j.appId, runId, sessionId, revision,
    release: observed ? ready.release : null,
    readyObservedAt: observed ? new Date(ready.at).toISOString() : null,
    requestToReadyMs: observed ? elapsed(ready.fromRequestMs) : null,
    confirmationToReadyMs: observed ? elapsed(ready.fromConfirmationMs) : null,
  };
}

// Keep selectors here so another generated layout can use a different
// adapter without changing the workflow or the evidence it produces.
function shelf(page, title) {
  const list = name => page.getByRole('region', { name }).or(page.getByRole('list', { name }));
  const outstanding = list(/^(outstanding( books)?|(books )?still out|on loan)$/i);
  const returned = list(/^returned( books)?$/i);
  const empty = page.getByText('Books you lend will show here.', { exact: true });
  const expand = page.getByRole('button', { name: /^show returned books/i });
  const book = region => region.getByText(title, { exact: true });
  return {
    async add() {
      await page.getByLabel(/book title|^title$/i).fill(title);
      await page.getByLabel(/borrower|lent to|who borrowed it/i).fill('Test Reader');
      await page.getByRole('button', { name: /^add (book|loan)$/i }).click();
    },
    async outstanding() {
      await book(outstanding).waitFor();
    },
    async returnBook() {
      await outstanding.getByRole('listitem').filter({ has: book(page) })
        .getByRole('button', { name: /^(mark (as )?returned|return( book)?)$/i }).click();
    },
    async returned() {
      await returned.or(expand).first().waitFor();
      if (await expand.isVisible()) await expand.click();
      await book(returned).waitFor();
    },
    async removed() {
      // The shelf replaces its last row with an empty-state message.
      // Require a positive list or empty state even if the last row vanished.
      await book(outstanding).waitFor({ state: 'detached' });
      await outstanding.or(empty).waitFor({ state: 'attached' });
    },
  };
}

async function verify(ref, open, adapter = shelf) {
  const title = 'Test book ' + randomUUID();
  let step = 'open';
  try {
    const page = await open();
    const app = adapter(page, title);
    step = 'add_loan';
    await app.add();
    step = 'outstanding';
    await app.outstanding();
    step = 'reload';
    await page.reload({ waitUntil: 'domcontentloaded' });
    step = 'persisted';
    await app.outstanding();
    // A fresh storage partition also rules out localStorage-only success.
    const fresh = adapter(await open(), title);
    await fresh.outstanding();
    step = 'return_loan';
    await fresh.returnBook();
    step = 'returned';
    await fresh.returned();
    step = 'removed_from_outstanding';
    await fresh.removed();
    step = 'return_persisted';
    const final = adapter(await open(), title);
    await final.returned();
    await final.removed();
    step = null;
  } catch {
    // Browser diagnostics may contain row contents, input and URLs.
  }
  const checkedAt = new Date().toISOString();
  return {
    ...ref, observer: 'scripted_member', workflow: 'lending_shelf',
    result: step ? 'failed' : 'passed', firstFailedStep: step, checkedAt,
    verifiedAt: step ? null : checkedAt,
    functionalReadyAt: step ? null : ref.readyObservedAt,
  };
}

module.exports = { target, verify };
