/**
 * The bands a person can put at the head of their profile (#7367): a fixed
 * set of Homeroom's own, drawn in CSS from the editorial block's
 * `--ed-band-*` tokens (app.css, "A PROFILE'S BANNER"). No upload. The first
 * is the default, the sky every profile had before.
 *
 * src/services/profile-banners.js holds the same list and is what a save is
 * checked against; tests/profile-banner.test.js keeps the two equal.
 */
export const PROFILE_BANNERS = ['sky', 'dawn', 'meadow', 'sun', 'sea', 'spring'] as const;
export type ProfileBanner = (typeof PROFILE_BANNERS)[number];
export const DEFAULT_PROFILE_BANNER: ProfileBanner = PROFILE_BANNERS[0];

/** What a profile carries, as a key that can be drawn: one of the set. */
export function bannerKey(value: unknown): ProfileBanner {
  return (PROFILE_BANNERS as readonly unknown[]).includes(value) ? (value as ProfileBanner) : DEFAULT_PROFILE_BANNER;
}
