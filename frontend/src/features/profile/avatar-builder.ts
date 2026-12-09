/**
 * The avatar a person makes for themselves (#7525): what it is made of and
 * how it is drawn. Pure: no DOM until `avatarPng`, the one function that
 * needs a canvas.
 *
 * ── Drawn the way Homeroom already draws people ───────────────────────
 *
 * A person with no photo already has a picture (#7135,
 * src/services/generated-avatar.js): a mid-tone background from one twelve-
 * colour palette, a light disc bleeding out of a corner, a darker rounded
 * block from another, and a small half-disc in a neighbouring hue. This
 * builder makes pictures in that same language, so a made avatar sits
 * beside a generated one as one family rather than as clip art.
 *
 *   * **Shapes** is the generated picture, chosen instead of hashed: the
 *     background colour, the mark's colour, and a pattern (where the disc,
 *     the block and the mark sit). A pattern is a seed, drawn by the same
 *     recipe the server's hash feeds, so every pattern is one the server
 *     could have drawn.
 *   * **Face** is a person drawn from those shapes: the palette background
 *     with its light disc, shoulders as the darker rounded block, a round
 *     head, flat hair, and the half-disc as a badge on the shoulder. Skin,
 *     hair, hair colour, eyes, mouth and background are each a short fixed
 *     list.
 *
 * ── One drawing, two outputs ──────────────────────────────────────────
 *
 * `avatarShapes` returns the picture as a list of plain shapes. The dialog
 * renders that list as React SVG elements (no markup string reaches the
 * DOM), and `avatarSvg` serialises the same list for the canvas that makes
 * the PNG Save uploads. So the preview and the saved picture cannot drift.
 * Every value comes from the fixed tables below or from integer arithmetic
 * on a seed: no text, and nothing the person typed, is ever in it.
 */

/** The generated pictures' palette, in the server's order (#7135). */
export const AVATAR_PALETTE = Object.freeze([
  { id: 'teal', bg: '#3f7d6e', tint: '#8fd1b9', shade: '#1f4a40' },
  { id: 'indigo', bg: '#5b5fc7', tint: '#b9bdf5', shade: '#3a3d8a' },
  { id: 'terracotta', bg: '#b4573f', tint: '#f2c9a0', shade: '#6b2a1c' },
  { id: 'plum', bg: '#7b4a8f', tint: '#d9b8e8', shade: '#4a2a58' },
  { id: 'ochre', bg: '#a8792a', tint: '#e8c46a', shade: '#5d4316' },
  { id: 'slate', bg: '#3f6b8f', tint: '#a9cbe3', shade: '#243f55' },
  { id: 'moss', bg: '#5b7a3a', tint: '#bcd68f', shade: '#33461f' },
  { id: 'rose', bg: '#a8465f', tint: '#f0b8c4', shade: '#632636' },
  { id: 'cyan', bg: '#2b7f8c', tint: '#9fd9e0', shade: '#184c55' },
  { id: 'amber', bg: '#b06a24', tint: '#f0c48a', shade: '#663c12' },
  { id: 'violet', bg: '#6a5aa8', tint: '#c7bdf0', shade: '#413570' },
  { id: 'brown', bg: '#8a5a3a', tint: '#e0b89a', shade: '#4f3120' },
] as const);

export const SKIN_TONES = Object.freeze([
  { id: 'tone1', fill: '#f6d7c3' },
  { id: 'tone2', fill: '#eebf9c' },
  { id: 'tone3', fill: '#d9a27e' },
  { id: 'tone4', fill: '#b87a52' },
  { id: 'tone5', fill: '#8d5636' },
  { id: 'tone6', fill: '#5c3521' },
] as const);

export const HAIR_COLOURS = Object.freeze([
  { id: 'black', fill: '#1f1b18' },
  { id: 'brown', fill: '#4a2a18' },
  { id: 'auburn', fill: '#8a3b1e' },
  { id: 'blond', fill: '#d9b061' },
  { id: 'grey', fill: '#a3a3a3' },
  { id: 'blue', fill: '#3f6bd8' },
  { id: 'pink', fill: '#e07aa8' },
  { id: 'green', fill: '#3f9a5a' },
] as const);

export const HAIR_STYLES = Object.freeze(['short', 'long', 'curly', 'bun', 'buzz', 'none'] as const);
export const EYES = Object.freeze(['dots', 'happy', 'sleepy', 'glasses'] as const);
export const MOUTHS = Object.freeze(['smile', 'grin', 'calm'] as const);
export const MODES = Object.freeze(['shapes', 'face'] as const);

/** How many patterns the Shapes tab offers at once. */
export const PATTERN_COUNT = 6;

export type AvatarMode = typeof MODES[number];
export type HairStyle = typeof HAIR_STYLES[number];
export type Eyes = typeof EYES[number];
export type Mouth = typeof MOUTHS[number];

export interface ShapesDesign {
  /** Index into AVATAR_PALETTE: the background, its disc and its block. */
  colour: number;
  /** Index into AVATAR_PALETTE: the half-disc's colour. */
  mark: number;
  /** Where the disc, the block and the mark sit. */
  pattern: number;
}

export interface FaceDesign {
  /** Index into AVATAR_PALETTE: the background, its disc and the shoulders. */
  colour: number;
  skin: number;
  hair: HairStyle;
  hairColour: number;
  eyes: Eyes;
  mouth: Mouth;
}

export interface AvatarDesign {
  mode: AvatarMode;
  shapes: ShapesDesign;
  face: FaceDesign;
}

/** One shape of the picture: an SVG element name and its attributes. */
export interface AvatarShape {
  el: 'rect' | 'circle' | 'path';
  attrs: Record<string, string | number>;
}

export const AVATAR_VIEWBOX = 64;
const SIZE = AVATAR_VIEWBOX;
const INK = '#1f1b18';

// ── seeds ───────────────────────────────────────────────────────────────

/** A small, well-mixed 32-bit generator (mulberry32). Same seed, same run. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** A whole number from 0 to 2^31 − 1 for a string: the starting seed for a person. */
export function seedOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) & 0x7fffffff;
}

/** `count` fresh pattern seeds from `seed`. */
export function patternSeeds(seed: number, count = PATTERN_COUNT): number[] {
  const next = generator(seed);
  return Array.from({ length: count }, () => next() & 0x7fffffff);
}

function pick<T>(list: readonly T[], n: number): T {
  return list[n % list.length];
}

/**
 * A whole design from a seed: what the builder opens on for a person (their
 * username's seed), and what Shuffle makes. The mark's colour is a
 * neighbouring hue, as the generated pictures choose it.
 */
export function designFromSeed(seed: number): AvatarDesign {
  const next = generator(seed);
  const colour = next() % AVATAR_PALETTE.length;
  const faceColour = next() % AVATAR_PALETTE.length;
  return {
    mode: 'shapes',
    shapes: {
      colour,
      mark: (colour + 1 + (next() % 5)) % AVATAR_PALETTE.length,
      pattern: next() & 0x7fffffff,
    },
    face: {
      colour: faceColour,
      skin: next() % SKIN_TONES.length,
      hair: pick(HAIR_STYLES, next()),
      hairColour: next() % HAIR_COLOURS.length,
      eyes: pick(EYES, next()),
      mouth: pick(MOUTHS, next()),
    },
  };
}

/** Shuffle the one mode on screen and keep the other as it was. */
export function shuffleDesign(design: AvatarDesign, seed: number): AvatarDesign {
  const fresh = designFromSeed(seed);
  return design.mode === 'face'
    ? { ...design, face: fresh.face }
    : { ...design, shapes: fresh.shapes };
}

// ── drawing ─────────────────────────────────────────────────────────────

const CORNERS = [[0, 0], [1, 0], [0, 1], [1, 1]] as const;

/** The generated picture's recipe, fed by a pattern seed instead of a hash. */
function shapesPicture(design: ShapesDesign): AvatarShape[] {
  const bg = pick(AVATAR_PALETTE, design.colour);
  const mark = pick(AVATAR_PALETTE, design.mark);
  const next = generator(design.pattern);
  const at = () => next() & 0xff;

  const circleCorner = CORNERS[at() % 4];
  const cx = (circleCorner[0] ? SIZE - 10 : 10) + (at() % 9) - 4;
  const cy = (circleCorner[1] ? SIZE - 10 : 10) + (at() % 9) - 4;
  const cr = 18 + (at() % 15);

  // The block comes out of a different corner from the disc.
  const squareCorner = CORNERS[(CORNERS.indexOf(circleCorner) + 1 + (at() % 3)) % 4];
  const sw = 24 + (at() % 13);
  const sh = 20 + (at() % 13);
  const sx = squareCorner[0] ? SIZE - 10 - (at() % 8) : -10 + (at() % 8);
  const sy = squareCorner[1] ? SIZE - 10 - (at() % 8) : -10 + (at() % 8);
  const srx = 5 + (at() % 6);
  const sr = (at() % 51) - 25;

  const hx = 18 + (at() % 28);
  const hy = 18 + (at() % 28);
  const hr = 9 + (at() % 7);
  const hrot = (at() * 360 / 256) | 0;

  return [
    { el: 'rect', attrs: { width: SIZE, height: SIZE, fill: bg.bg } },
    { el: 'circle', attrs: { cx, cy, r: cr, fill: bg.tint } },
    {
      el: 'rect',
      attrs: {
        x: sx, y: sy, width: sw, height: sh, rx: srx, fill: bg.shade,
        transform: `rotate(${sr} ${sx + sw / 2} ${sy + sh / 2})`,
      },
    },
    {
      el: 'path',
      attrs: {
        d: `M${-hr} 0 A ${hr} ${hr} 0 0 1 ${hr} 0 Z`, fill: mark.bg,
        transform: `translate(${hx} ${hy}) rotate(${hrot})`,
      },
    },
  ];
}

/** The head's centre and radius; everything on the face is placed from them. */
const HEAD = { cx: 32, cy: 29, r: 12 };

function hairBehind(style: HairStyle, fill: string): AvatarShape[] {
  if (style === 'long') {
    return [{ el: 'rect', attrs: { x: 18, y: 22, width: 28, height: 26, rx: 10, fill } }];
  }
  if (style === 'bun') {
    return [{ el: 'circle', attrs: { cx: 32, cy: 14, r: 6, fill } }];
  }
  if (style === 'curly') {
    return [
      [21, 25, 5], [24, 19, 5.5], [32, 16, 6], [40, 19, 5.5], [43, 25, 5],
    ].map(([cx, cy, r]) => ({ el: 'circle' as const, attrs: { cx, cy, r, fill } }));
  }
  return [];
}

function hairInFront(style: HairStyle, fill: string): AvatarShape[] {
  const { cx, cy, r } = HEAD;
  if (style === 'none') return [];
  if (style === 'buzz') {
    // A close cap: the top of the head, with a shallow hairline.
    return [{ el: 'path', attrs: { d: `M${cx - r} ${cy - 1} A ${r} ${r} 0 0 1 ${cx + r} ${cy - 1} Q ${cx} ${cy - 7} ${cx - r} ${cy - 1} Z`, fill } }];
  }
  // Short, long, curly and bun share a fuller cap with a side-swept fringe.
  return [{
    el: 'path',
    attrs: {
      d: `M${cx - r - 1} ${cy + 1} A ${r + 1} ${r + 1} 0 0 1 ${cx + r + 1} ${cy + 1} `
        + `Q ${cx + 6} ${cy - 8} ${cx - 3} ${cy - 5} Q ${cx - 8} ${cy - 3} ${cx - r - 1} ${cy + 1} Z`,
      fill,
    },
  }];
}

function eyes(kind: Eyes): AvatarShape[] {
  const y = HEAD.cy + 1;
  const left = HEAD.cx - 4.5;
  const right = HEAD.cx + 4.5;
  const line = { fill: 'none', stroke: INK, 'stroke-width': 1.6, 'stroke-linecap': 'round' };
  if (kind === 'happy') {
    return [left, right].map((x) => ({ el: 'path' as const, attrs: { d: `M${x - 2} ${y + 0.5} Q ${x} ${y - 2} ${x + 2} ${y + 0.5}`, ...line } }));
  }
  if (kind === 'sleepy') {
    return [left, right].map((x) => ({ el: 'path' as const, attrs: { d: `M${x - 2} ${y} Q ${x} ${y + 1.5} ${x + 2} ${y}`, ...line } }));
  }
  const dots: AvatarShape[] = [left, right].map((x) => ({ el: 'circle', attrs: { cx: x, cy: y, r: 1.6, fill: INK } }));
  if (kind !== 'glasses') return dots;
  return [
    ...dots,
    { el: 'circle', attrs: { cx: left, cy: y, r: 3.4, fill: 'none', stroke: INK, 'stroke-width': 1.2 } },
    { el: 'circle', attrs: { cx: right, cy: y, r: 3.4, fill: 'none', stroke: INK, 'stroke-width': 1.2 } },
    { el: 'path', attrs: { d: `M${left + 3.4} ${y} L ${right - 3.4} ${y}`, fill: 'none', stroke: INK, 'stroke-width': 1.2 } },
  ];
}

function mouth(kind: Mouth): AvatarShape {
  const y = HEAD.cy + 6;
  const { cx } = HEAD;
  if (kind === 'grin') {
    // The half-disc, the generated pictures' own mark.
    return { el: 'path', attrs: { d: `M${cx - 3.5} ${y - 0.5} A 3.5 3.5 0 0 0 ${cx + 3.5} ${y - 0.5} Z`, fill: INK } };
  }
  if (kind === 'calm') {
    return { el: 'path', attrs: { d: `M${cx - 2.5} ${y} L ${cx + 2.5} ${y}`, fill: 'none', stroke: INK, 'stroke-width': 1.6, 'stroke-linecap': 'round' } };
  }
  return { el: 'path', attrs: { d: `M${cx - 3.5} ${y - 1} Q ${cx} ${y + 2.5} ${cx + 3.5} ${y - 1}`, fill: 'none', stroke: INK, 'stroke-width': 1.6, 'stroke-linecap': 'round' } };
}

function facePicture(design: FaceDesign): AvatarShape[] {
  const bg = pick(AVATAR_PALETTE, design.colour);
  // The badge takes the next hue round the palette, as the generated mark does.
  const badge = pick(AVATAR_PALETTE, design.colour + 3);
  const skin = pick(SKIN_TONES, design.skin).fill;
  const hair = pick(HAIR_COLOURS, design.hairColour).fill;
  const style = HAIR_STYLES.includes(design.hair) ? design.hair : 'short';
  return [
    { el: 'rect', attrs: { width: SIZE, height: SIZE, fill: bg.bg } },
    // The light disc, out of the top corner, as on a generated picture.
    { el: 'circle', attrs: { cx: 54, cy: 10, r: 22, fill: bg.tint } },
    ...hairBehind(style, hair),
    // Shoulders: the darker rounded block.
    { el: 'rect', attrs: { x: 12, y: 45, width: 40, height: 30, rx: 12, fill: bg.shade } },
    { el: 'rect', attrs: { x: 28, y: 38, width: 8, height: 9, rx: 3, fill: skin } },
    { el: 'circle', attrs: { cx: HEAD.cx, cy: HEAD.cy, r: HEAD.r, fill: skin } },
    ...hairInFront(style, hair),
    ...eyes(EYES.includes(design.eyes) ? design.eyes : 'dots'),
    mouth(MOUTHS.includes(design.mouth) ? design.mouth : 'smile'),
    // The half-disc as a badge on the shoulder.
    { el: 'path', attrs: { d: 'M-4.5 0 A 4.5 4.5 0 0 1 4.5 0 Z', fill: badge.bg, transform: 'translate(42 55) rotate(200)' } },
  ];
}

/** The picture for a design, as plain shapes in drawing order. */
export function avatarShapes(design: AvatarDesign): AvatarShape[] {
  return design.mode === 'face' ? facePicture(design.face) : shapesPicture(design.shapes);
}

/** Attribute names as React spells them, for the dialog's preview. */
export function reactAttrs(attrs: AvatarShape['attrs']): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(attrs)) {
    out[key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return out;
}

/** The picture as an SVG document, `size` pixels square. */
export function avatarSvg(design: AvatarDesign, size = SIZE): string {
  const body = avatarShapes(design).map(({ el, attrs }) => {
    const list = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
    return `<${el} ${list}/>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}" width="${size}" height="${size}">${body}</svg>`;
}

/** The PNG Save uploads: the picture drawn on a `size`-pixel canvas. */
export async function avatarPng(design: AvatarDesign, size = 512): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([avatarSvg(design, size)], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.drawImage(image, 0, 0, size, size);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('no blob');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
