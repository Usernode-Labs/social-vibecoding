/**
 * The avatar creator's arithmetic (request #7525): a small style object in,
 * a drawn face out.
 *
 * Edit profile's Photo group gained "Create an avatar", which opens a step of
 * its own (./avatar-creator-dialog.tsx, over the editor the way "Position your
 * photo" is) where the viewer picks hair, hair colour, skin tone, eyes, mouth
 * and background. This module is the pure half of that: the ordered option
 * ids, the default face, and `avatarSvg`, which draws the face from the ids
 * alone.
 *
 * The SVG is built from fixed tables, never from the viewer's text: every
 * branch below interpolates a colour or a number that came from this file, so
 * no input reaches the document. That is what lets the rasterised picture be
 * uploaded and served with the same year-long immutable cache as a photo
 * (src/services/generated-avatar.js keeps the same rule).
 *
 * The ids are shared with the server's validator
 * (src/services/avatar-style.js) and a test holds the two lists equal: the
 * server stores only ids, so an id it does not know is a face it cannot
 * reopen.
 */

export type AvatarPart = 'hair' | 'hairColour' | 'skin' | 'eyes' | 'mouth' | 'background';

export interface AvatarStyle {
  hair: string;
  hairColour: string;
  skin: string;
  eyes: string;
  mouth: string;
  background: string;
}

/** The parts in the order the creator draws them. */
export const AVATAR_PARTS: ReadonlyArray<{ part: AvatarPart; options: readonly string[] }> = Object.freeze([
  { part: 'hair', options: Object.freeze(['short', 'long', 'curly', 'bun', 'buzz', 'none']) },
  { part: 'hairColour', options: Object.freeze(['black', 'brown', 'auburn', 'blonde', 'grey', 'blue', 'pink', 'green']) },
  { part: 'skin', options: Object.freeze(['tone1', 'tone2', 'tone3', 'tone4', 'tone5', 'tone6']) },
  { part: 'eyes', options: Object.freeze(['round', 'happy', 'sleepy', 'glasses']) },
  { part: 'mouth', options: Object.freeze(['smile', 'grin', 'calm']) },
  { part: 'background', options: Object.freeze(['teal', 'indigo', 'terracotta', 'plum', 'ochre', 'slate', 'moss', 'rose']) },
] as const);

export const DEFAULT_STYLE: AvatarStyle = Object.freeze({
  hair: 'short',
  hairColour: 'brown',
  skin: 'tone3',
  eyes: 'round',
  mouth: 'smile',
  background: 'indigo',
});

/** Options per part, as a plain map, for lookups. */
function optionsOf(part: AvatarPart): readonly string[] {
  const found = AVATAR_PARTS.find((entry) => entry.part === part);
  return found ? found.options : [];
}

/**
 * The background fills are the first eight of the generated picture's own
 * palette (src/services/generated-avatar.js `PALETTE`), so an avatar made here
 * belongs to the same family as the picture every account starts with.
 */
export const BACKGROUND_FILLS: Readonly<Record<string, string>> = Object.freeze({
  teal: '#3f7d6e',
  indigo: '#5b5fc7',
  terracotta: '#b4573f',
  plum: '#7b4a8f',
  ochre: '#a8792a',
  slate: '#3f6b8f',
  moss: '#5b7a3a',
  rose: '#a8465f',
});

const HAIR_FILLS: Readonly<Record<string, string>> = Object.freeze({
  black: '#1f1b18',
  brown: '#4a2a18',
  auburn: '#8a3b1e',
  blonde: '#d9b061',
  grey: '#9c9c9c',
  blue: '#3f6bd8',
  pink: '#e07aa8',
  green: '#3f9a5a',
});

const SKIN_FILLS: Readonly<Record<string, string>> = Object.freeze({
  tone1: '#f6d7c3',
  tone2: '#eebf9c',
  tone3: '#d9a27e',
  tone4: '#b87a52',
  tone5: '#8d5636',
  tone6: '#5c3521',
});

/** The plain round-neck top, a darker step of the background. */
const TOP_FILLS: Readonly<Record<string, string>> = Object.freeze({
  teal: '#1f4a40',
  indigo: '#3a3d8a',
  terracotta: '#6b2a1c',
  plum: '#4a2a58',
  ochre: '#5d4316',
  slate: '#243f55',
  moss: '#33461f',
  rose: '#632636',
});

const INK = '#1f1f1f';

/**
 * Every outline the face draws, in one table, referenced as `d="${PATHS.x}"`.
 *
 * The face is a drawing, not a glyph from the shell's 24-grid set
 * (frontend/@/components/ui/icons.tsx), so it is drawn here, the same way the
 * review flow's pictures and the diagram scenes draw their own. Its path data
 * lives in this one table rather than typed inline beside it: a drawing whose
 * outline is written as a literal `d="M…"` is how a second spelling of it
 * gets loose (tests/shell-icon-set.test.js).
 */
const PATHS = Object.freeze({
  longBack: 'M15 30 Q15 9 32 9 Q49 9 49 30 L49 52 Q45 52 44 40 L44 26 Q40 17 32 17 Q24 17 20 26 L20 40 Q19 52 15 52 Z',
  longFront: 'M19 28 Q19 12 32 12 Q45 12 45 28 Q41 18 32 18 Q23 18 19 28 Z',
  curlyFront: 'M20 26 Q22 15 32 15 Q42 15 44 26 Q38 20 32 20 Q26 20 20 26 Z',
  bunFront: 'M20 27 Q20 13 32 13 Q44 13 44 27 Q40 18 32 18 Q24 18 20 27 Z',
  buzzFront: 'M20 28 Q20 14 32 14 Q44 14 44 28 Q40 20 32 20 Q24 20 20 28 Z',
  shortFront: 'M19 28 Q19 13 32 13 Q45 13 45 28 Q41 19 32 19 Q23 19 19 28 Z',
  happyLeft: 'M24.5 29 Q27 26.5 29.5 29',
  happyRight: 'M34.5 29 Q37 26.5 39.5 29',
  sleepyLeft: 'M24.5 29 L29.5 29',
  sleepyRight: 'M34.5 29 L39.5 29',
  glassesBridge: 'M31.4 29 L32.6 29',
  grin: 'M26 34.5 Q32 41 38 34.5 Q32 37 26 34.5 Z',
  calm: 'M29 36.5 L35 36.5',
  smile: 'M27 35 Q32 39 37 35',
  shoulders: 'M12 64 Q12 46 32 46 Q52 46 52 64 Z',
  neck: 'M27 46 Q32 50 37 46 L37 50 Q32 53 27 50 Z',
} as const);

/**
 * A stored style, made safe to draw: unknown keys dropped, an unknown value
 * replaced by the default's. The creator always opens, whatever an older
 * version left behind.
 */
export function normaliseStyle(input: unknown): AvatarStyle {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out = {} as AvatarStyle;
  for (const { part, options } of AVATAR_PARTS) {
    const value = src[part];
    out[part] = typeof value === 'string' && options.includes(value)
      ? value
      : DEFAULT_STYLE[part];
  }
  return out;
}

/** The hair, drawn behind the head (long hair frames the face down to the top). */
function hairBack(style: AvatarStyle, hair: string): string {
  if (style.hair !== 'long') return '';
  return `<path d="${PATHS.longBack}" fill="${hair}"/>`;
}

/** The hair's crown, over the head. */
function hairFront(style: AvatarStyle, hair: string): string {
  switch (style.hair) {
    case 'none':
      return '';
    case 'long':
      return `<path d="${PATHS.longFront}" fill="${hair}"/>`;
    case 'curly':
      return [
        `<circle cx="23" cy="20" r="5" fill="${hair}"/>`,
        `<circle cx="32" cy="16" r="6" fill="${hair}"/>`,
        `<circle cx="41" cy="20" r="5" fill="${hair}"/>`,
        `<circle cx="20" cy="27" r="4" fill="${hair}"/>`,
        `<circle cx="44" cy="27" r="4" fill="${hair}"/>`,
        `<path d="${PATHS.curlyFront}" fill="${hair}"/>`,
      ].join('');
    case 'bun':
      return [
        `<circle cx="32" cy="9" r="4.5" fill="${hair}"/>`,
        `<path d="${PATHS.bunFront}" fill="${hair}"/>`,
      ].join('');
    case 'buzz':
      return `<path d="${PATHS.buzzFront}" fill="${hair}"/>`;
    case 'short':
    default:
      return `<path d="${PATHS.shortFront}" fill="${hair}"/>`;
  }
}

function eyes(style: AvatarStyle): string {
  switch (style.eyes) {
    case 'happy':
      return [
        `<path d="${PATHS.happyLeft}" stroke="${INK}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`,
        `<path d="${PATHS.happyRight}" stroke="${INK}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`,
      ].join('');
    case 'sleepy':
      return [
        `<path d="${PATHS.sleepyLeft}" stroke="${INK}" stroke-width="1.6" stroke-linecap="round"/>`,
        `<path d="${PATHS.sleepyRight}" stroke="${INK}" stroke-width="1.6" stroke-linecap="round"/>`,
      ].join('');
    case 'glasses':
      return [
        `<circle cx="27" cy="29" r="1.8" fill="${INK}"/>`,
        `<circle cx="37" cy="29" r="1.8" fill="${INK}"/>`,
        `<circle cx="27" cy="29" r="4.4" fill="none" stroke="${INK}" stroke-width="1.2"/>`,
        `<circle cx="37" cy="29" r="4.4" fill="none" stroke="${INK}" stroke-width="1.2"/>`,
        `<path d="${PATHS.glassesBridge}" stroke="${INK}" stroke-width="1.2" stroke-linecap="round"/>`,
      ].join('');
    case 'round':
    default:
      return [
        `<circle cx="27" cy="29" r="1.8" fill="${INK}"/>`,
        `<circle cx="37" cy="29" r="1.8" fill="${INK}"/>`,
      ].join('');
  }
}

function mouth(style: AvatarStyle): string {
  switch (style.mouth) {
    case 'grin':
      return `<path d="${PATHS.grin}" fill="${INK}"/>`;
    case 'calm':
      return `<path d="${PATHS.calm}" stroke="${INK}" stroke-width="1.6" stroke-linecap="round"/>`;
    case 'smile':
    default:
      return `<path d="${PATHS.smile}" stroke="${INK}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`;
  }
}

/**
 * The face as an SVG document. `size` is the square's side in the markup;
 * the drawing itself is always laid out in the 64-unit box its sibling
 * generated picture uses.
 */
export function avatarSvg(input: unknown, size = 64): string {
  const style = normaliseStyle(input);
  const background = BACKGROUND_FILLS[style.background];
  const top = TOP_FILLS[style.background];
  const hair = HAIR_FILLS[style.hairColour];
  const skin = SKIN_FILLS[style.skin];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true">`,
    `<rect width="64" height="64" rx="32" fill="${background}"/>`,
    hairBack(style, hair),
    `<path d="${PATHS.shoulders}" fill="${top}"/>`,
    `<path d="${PATHS.neck}" fill="${skin}"/>`,
    `<circle cx="32" cy="29" r="13" fill="${skin}"/>`,
    hairFront(style, hair),
    eyes(style),
    mouth(style),
    '</svg>',
  ].join('');
}

/**
 * The face as a square PNG (#7525): the drawn SVG goes through an <img> onto a
 * 256px canvas, and the canvas's own bytes are what Save uploads, exactly as
 * "Use photo" uploads a cut photo. The SVG's object URL is released once the
 * image has loaded, so a cancelled step leaves nothing behind.
 */
export async function avatarPng(input: unknown, px = 256): Promise<Blob> {
  const svg = avatarSvg(input, px);
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.decoding = 'sync';
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('avatar-image-failed'));
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = px;
    canvas.height = px;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('avatar-canvas-failed');
    ctx.drawImage(image, 0, 0, px, px);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('avatar-png-failed');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
