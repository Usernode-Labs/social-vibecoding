/**
 * The avatar a person makes for themselves (#7525): which portrait, on which
 * ground, and how it becomes the PNG that Save uploads. Pure: no DOM until
 * `avatarPng`, the one function that needs a canvas.
 *
 * ── Homeroom's own people ─────────────────────────────────────────────
 *
 * The pictures are the brand's illustrated portraits: flat colour, a dark
 * inked outline, head and shoulders, the same hand as the people on the
 * website and on Home's "people built here" row. There are seventy of them,
 * cut out of the sheets the product owner supplied (10 Dec 2026), so each
 * one can sit on any of the brand's grounds. A person picks one and a ground;
 * nothing is drawn or generated here. `public/brand/avatars/README.md` says
 * how the files were made.
 *
 * Each portrait ships twice: `pNN-128.webp` for the grid, so opening the
 * picker costs one small image per face, and `pNN.webp` at 512 px, which is
 * fetched only for the portrait on show and is what the PNG is drawn from.
 *
 * The picture Save uploads is that portrait over a square of the ground,
 * 512 px (`Profile.AVATAR_MAX_PX`): a square, like an uploaded photo, so
 * every place that rounds a profile picture rounds this one the same way.
 */

/** How many portraits there are: `p01` to `p70`. */
export const PORTRAIT_COUNT = 70;

/** The grounds a portrait can stand on: the brand's own, from the sheets. */
export const BACKGROUNDS = Object.freeze([
  { id: 'blue', fill: '#2b80df' },
  { id: 'yellow', fill: '#e8b33c' },
  { id: 'green', fill: '#7ba97b' },
  { id: 'cream', fill: '#f9f5ea' },
  { id: 'terracotta', fill: '#cb5e41' },
] as const);

export type BackgroundId = typeof BACKGROUNDS[number]['id'];

export interface AvatarDesign {
  /** 1 to PORTRAIT_COUNT. */
  portrait: number;
  background: BackgroundId;
}

/** Where a portrait's file is served: the grid's small one, or the full one. */
export function portraitSrc(portrait: number, size: 'thumb' | 'full'): string {
  const n = String(portrait).padStart(2, '0');
  return `/brand/avatars/p${n}${size === 'thumb' ? '-128' : ''}.webp`;
}

/** A ground's colour; an unknown id falls back to the first. */
export function backgroundFill(id: BackgroundId): string {
  return (BACKGROUNDS.find((b) => b.id === id) || BACKGROUNDS[0]).fill;
}

/** A small, stable number from text, so a username always opens on the same portrait. */
export function seedOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** The design a seed opens on. */
export function designFromSeed(seed: number): AvatarDesign {
  const s = seed >>> 0;
  return {
    portrait: (s % PORTRAIT_COUNT) + 1,
    background: BACKGROUNDS[Math.floor(s / PORTRAIT_COUNT) % BACKGROUNDS.length].id,
  };
}

/** Shuffle: another portrait on another ground, never the same pair again. */
export function shuffleDesign(design: AvatarDesign, seed: number): AvatarDesign {
  const next = designFromSeed(seed);
  if (next.portrait === design.portrait) next.portrait = (next.portrait % PORTRAIT_COUNT) + 1;
  if (next.background === design.background) {
    const at = BACKGROUNDS.findIndex((b) => b.id === design.background);
    next.background = BACKGROUNDS[(at + 1) % BACKGROUNDS.length].id;
  }
  return next;
}

/** A design read back from anywhere is checked before it is used. */
export function isDesign(value: unknown): value is AvatarDesign {
  if (!value || typeof value !== 'object') return false;
  const { portrait, background } = value as Record<string, unknown>;
  return Number.isInteger(portrait) && (portrait as number) >= 1 && (portrait as number) <= PORTRAIT_COUNT
    && BACKGROUNDS.some((b) => b.id === background);
}

/** The picture Save uploads: the portrait over a square of its ground. */
export async function avatarPng(design: AvatarDesign, size = 512): Promise<Blob> {
  const img = new Image();
  img.decoding = 'async';
  img.src = portraitSrc(design.portrait, 'full');
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no canvas');
  ctx.fillStyle = backgroundFill(design.background);
  ctx.fillRect(0, 0, size, size);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, size, size);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no picture'))), 'image/png');
  });
}
