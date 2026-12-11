// The bands a person can put at the head of their profile (#7367). A fixed
// set of Homeroom's own, drawn in CSS (app.css, the editorial block's
// --ed-band-* tokens): no upload, so nothing to store, moderate or resize.
// The first is the default, the sky every profile had before; it is stored
// as NULL, so a profile nobody touched reads as the sky.
//
// frontend/src/features/profile/banners.ts holds the same list for the
// picker; tests/profile-banner.test.js keeps the two equal.
'use strict';

const PROFILE_BANNERS = Object.freeze(['sky', 'dawn', 'meadow', 'sun', 'sea', 'spring']);
const DEFAULT_PROFILE_BANNER = PROFILE_BANNERS[0];

/** A stored value as the key the client draws: one of the set, never else. */
function bannerKey(value) {
  return PROFILE_BANNERS.includes(value) ? value : DEFAULT_PROFILE_BANNER;
}

/**
 * A value from a request body. `{ column }` is what to store (NULL for the
 * default, or for clearing the choice); `{ error: true }` is anything that
 * is not one of the set.
 */
function parseBanner(raw) {
  if (raw === null || raw === '' || raw === DEFAULT_PROFILE_BANNER) return { column: null };
  if (typeof raw === 'string' && PROFILE_BANNERS.includes(raw)) return { column: raw };
  return { error: true };
}

module.exports = { PROFILE_BANNERS, DEFAULT_PROFILE_BANNER, bannerKey, parseBanner };
