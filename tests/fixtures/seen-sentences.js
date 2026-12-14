'use strict';

// Pairs of stored "seen" lines and whether each is one sentence its author
// cut in two (src/services/diagram.js and frontend/src/lib/diagram/types.ts
// `seenBody`). Both rules are run over this one table, so they cannot drift.

const CONTINUES = [
  [['A community cookbook with an AI cook for your time,', 'intended effort and ingredients.'], true, 'the first ends with a comma'],
  [['A community cookbook with an AI cook for your time', 'intended effort and ingredients.'], true, 'a small letter finishes the sentence'],
  [['Plans a meal –', 'for your time.'], true, 'the first ends with a dash'],
  [['Your edit and a newer one changed the same text.', 'Homeroom left your change as it was.'], false, 'two sentences'],
  [['#22 ERROR: exit code: 1', 'Retry later'], false, 'a status and its detail'],
  [['3 tests failing', 'last run 2 minutes ago'], false, 'a small-letter detail with no stop of its own'],
  [['Waiting for checks:', 'about two minutes.'], false, 'a detail after a colon'],
  [['Saved.', 'then closed.'], false, 'the first already ends its sentence'],
];
module.exports = { CONTINUES };
