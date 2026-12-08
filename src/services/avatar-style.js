'use strict';

// The parts a made avatar is built from (#7525).
//
// "Create an avatar" in Edit profile draws a face from six choices and
// uploads the drawn PNG through the existing POST /api/me/avatar, so the
// picture reaches every surface the way a photo does. These ids are stored
// only so the step can open on the face a person made last; the drawing
// itself lives in the client (frontend/src/features/profile/avatar-builder.ts),
// and a test holds the two lists equal.
//
// The ids are stable: a stored style is read back by a later version of the
// client, so an id is never renamed or reordered, only added to.

const PARTS = Object.freeze({
  hair: Object.freeze(['short', 'long', 'curly', 'bun', 'buzz', 'none']),
  hairColour: Object.freeze(['black', 'brown', 'auburn', 'blonde', 'grey', 'blue', 'pink', 'green']),
  skin: Object.freeze(['tone1', 'tone2', 'tone3', 'tone4', 'tone5', 'tone6']),
  eyes: Object.freeze(['round', 'happy', 'sleepy', 'glasses']),
  mouth: Object.freeze(['smile', 'grin', 'calm']),
  background: Object.freeze(['teal', 'indigo', 'terracotta', 'plum', 'ochre', 'slate', 'moss', 'rose']),
});

const KEYS = Object.freeze(Object.keys(PARTS));

// Pure (exported for tests): a stored style, or a sentence saying why not.
// Exactly the six parts, each one of its own ids — nothing else is stored, and
// nothing a client sends reaches the column unread.
function validateAvatarStyle(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Avatar style must be an object' };
  }
  const keys = Object.keys(body);
  const extra = keys.find((key) => !KEYS.includes(key));
  if (extra) return { ok: false, error: `Unknown avatar part: ${extra}` };
  for (const part of KEYS) {
    if (!(part in body)) return { ok: false, error: `Missing avatar part: ${part}` };
    const value = body[part];
    if (typeof value !== 'string' || !PARTS[part].includes(value)) {
      return { ok: false, error: `Unknown choice for ${part}` };
    }
  }
  const style = {};
  for (const part of KEYS) style[part] = body[part];
  return { ok: true, style };
}

module.exports = { PARTS, validateAvatarStyle };
