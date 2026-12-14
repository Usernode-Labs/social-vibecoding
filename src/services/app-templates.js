'use strict';

// The app templates a new project can start from (issue #3521).
//
// `empty` is the default and the starter app every project got before
// templates existed. The four ready-made starts live in
// src/templates/starters/ and only change the starter's example screen, its
// example routes and its example table; every shared scaffold file stays the
// same. This module is the single server-side list of valid ids so the route
// validation, the generator and the create dialog cannot drift apart.
const TEMPLATE_IDS = [
  'empty',
  'social-productivity',
  'multimedia-social',
  'game-2d',
  'game-3d',
];

const DEFAULT_TEMPLATE = 'empty';

function isTemplateId(value) {
  return typeof value === 'string' && TEMPLATE_IDS.includes(value);
}

/**
 * The 400 message for an invalid `template` value, or null when it is fine.
 * Absent/null is handled by the caller: absent means the default.
 */
function templateError(value) {
  if (value == null) return null;
  if (!isTemplateId(value)) return `template must be one of ${TEMPLATE_IDS.join(', ')}`;
  return null;
}

module.exports = {
  TEMPLATE_IDS,
  DEFAULT_TEMPLATE,
  isTemplateId,
  templateError,
};
