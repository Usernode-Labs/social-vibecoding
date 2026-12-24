/**
 * WHAT WAS PICKED IN A TEMPLATE'S DEMO, kept on the device.
 *
 * A template is an app that presents itself as something to start from. Its
 * original runs as a demo: a visitor picks what it should have (its tools,
 * its look) and tries it with example data. The demo tells Homeroom what was
 * picked, through the bridge:
 *
 *   usernode.template.setPicks({ tools: ['polls', 'people'], look: 'porch' })
 *
 * which posts `{ __usernode_template: true, type: 'picks', picks }` to the
 * shell (public/usernode-bridge/v1/bridge.js). The shell hears it from the
 * frame it owns (public/js/app-view.js handleTemplateBridgeMessage: the
 * signed-in App tab's frame and the signed-out viewer's alike), checks its
 * shape here and keeps it in localStorage under `hr:template-picks:<slug>`.
 * The make screen reads that key when somebody presses "Use as template",
 * checks it against the template's own options, and starts from it: "Your
 * picks come with you".
 *
 * The shape, and nothing about what the ids mean: a plain object of at most
 * four groups; a group's value is one choice id (a string of at most 32
 * characters) or a list of at most twelve of them. Anything else is not
 * kept at all. Which groups and choices exist is the make screen's check,
 * against the template block it has in hand.
 *
 * Import-free and React-free on purpose: tests evaluate it on its own, and
 * ./mount.ts publishes it for the classic script that hears the message.
 */

/** The localStorage key's prefix; the app's slug follows it. */
export const PICKS_PREFIX = 'hr:template-picks:';

/** The most option groups a template has. */
export const MAX_GROUPS = 4;
/** The most choices one group has. */
export const MAX_CHOICES = 12;
/** The longest a group's or a choice's id is. */
export const MAX_ID = 32;

/** Where an app's picks are kept. */
export function picksKey(slug) {
  return `${PICKS_PREFIX}${slug}`;
}

function isId(value) {
  return typeof value === 'string' && value.length <= MAX_ID;
}

/**
 * The picks a message carried, as a fresh plain object, or null when they
 * are not the shape above. Never throws: what an app posts is not trusted.
 */
export function cleanPicks(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return null;
  const keys = Object.keys(value);
  if (keys.length > MAX_GROUPS) return null;
  const out = {};
  for (const key of keys) {
    if (!key || key.length > MAX_ID) return null;
    const picked = value[key];
    if (isId(picked)) {
      out[key] = picked;
    } else if (Array.isArray(picked) && picked.length <= MAX_CHOICES && picked.every(isId)) {
      out[key] = picked.slice();
    } else {
      return null;
    }
  }
  return out;
}

function deviceStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Keep what an app's demo said was picked. False, and nothing written, for
 * picks of the wrong shape, an app with no slug, or a browser that keeps
 * nothing (private mode, storage full).
 */
export function savePicks(slug, picks, storage = deviceStorage()) {
  if (typeof slug !== 'string' || !slug || !storage) return false;
  const clean = cleanPicks(picks);
  if (!clean) return false;
  try {
    storage.setItem(picksKey(slug), JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

/** The picks kept for an app, shape-checked again on the way out, or null. */
export function readPicks(slug, storage = deviceStorage()) {
  if (typeof slug !== 'string' || !slug || !storage) return null;
  try {
    const raw = storage.getItem(picksKey(slug));
    return raw ? cleanPicks(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/**
 * The shell's half of the bridge message: `data` is what a frame posted and
 * `slug` the app the shell knows is in that frame. True when it was the
 * template message and its picks were kept.
 */
export function keepPicksMessage(data, slug, storage = deviceStorage()) {
  if (!data || typeof data !== 'object') return false;
  if (data.__usernode_template !== true || data.type !== 'picks') return false;
  return savePicks(slug, data.picks, storage);
}
