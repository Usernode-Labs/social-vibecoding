/**
 * #7838: the small drawn previews beside each planning suggestion in the
 * optional Create plan step. Each kind is one simple drawing on a 44-unit
 * board, in the app's violet palette (currentColor on a violet-50 tile) so
 * it follows light and dark and loads nothing from elsewhere.
 *
 * These are pictures, not glyphs: the shell's 24-grid icon set
 * (@/components/ui/icons.tsx) has nothing that stands in for a map, a list,
 * photos or a game. They live in ONE svg element below, chosen by kind,
 * with every path in the table above it (tests/shell-icon-set.test.js pins
 * that). An unknown kind falls back to `spark`.
 */

import type { ReactNode } from 'react';

export const PREVIEW_KINDS = Object.freeze([
  'map', 'list', 'photos', 'chart', 'calendar', 'chat', 'people', 'person',
  'game', 'palette', 'phone', 'star', 'search', 'spark',
] as const);
export type PreviewKind = (typeof PREVIEW_KINDS)[number];

/** Every path outline the set draws, in one place. */
const PATHS = {
  pin: 'M22 10c-4.4 0-8 3.6-8 8 0 5.5 8 13 8 13s8-7.5 8-13c0-4.4-3.6-8-8-8z',
  photoHills: 'M11 29l6-7 5 5 5-7 6 9',
  bubble: 'M10 13h24a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H21l-7 6v-6h-4a3 3 0 0 1-3-3V16a3 3 0 0 1 3-3z',
  star: 'M22 9l3.9 9.1 9.8.9-7.4 6.6 2.2 9.6L22 30.1l-8.5 5.1 2.2-9.6L8.3 19l9.8-.9z',
  spark: 'M22 8l2.6 9.4L34 20l-9.4 2.6L22 32l-2.6-9.4L10 20l9.4-2.6z',
  game: 'M12 14h20a5 5 0 0 1 5 5v6a5 5 0 0 1-5 5H12a5 5 0 0 1-5-5v-6a5 5 0 0 1 5-5z',
  phone: 'M16 8h12a3 3 0 0 1 3 3v22a3 3 0 0 1-3 3H16a3 3 0 0 1-3-3V11a3 3 0 0 1 3-3z',
  search: 'M19 11a8 8 0 1 0 0 16 8 8 0 0 0 0-16z',
  searchHandle: 'M25 25l8 8',
} as const;

const BOLD = 'currentColor';
const SOFT = 'currentColor';

function drawing(kind: PreviewKind): ReactNode {
  switch (kind) {
    case 'map':
      return (
        <>
          <path d={PATHS.pin} fill={BOLD} />
          <rect x="10" y="31" width="24" height="3" rx="1.5" fill={SOFT} fillOpacity="0.35" />
        </>
      );
    case 'list':
      return (
        <>
          <rect x="11" y="12" width="22" height="4" rx="2" fill={BOLD} />
          <rect x="11" y="20" width="22" height="4" rx="2" fill={SOFT} fillOpacity="0.45" />
          <rect x="11" y="28" width="15" height="4" rx="2" fill={SOFT} fillOpacity="0.45" />
        </>
      );
    case 'photos':
      return (
        <>
          <rect x="9" y="11" width="26" height="22" rx="3" fill="none" stroke={BOLD} strokeWidth="2.5" />
          <circle cx="17" cy="18" r="2.5" fill={SOFT} />
          <path d={PATHS.photoHills} fill="none" stroke={SOFT} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case 'chart':
      return (
        <>
          <rect x="11" y="22" width="5" height="12" rx="1.5" fill={SOFT} fillOpacity="0.5" />
          <rect x="19.5" y="14" width="5" height="20" rx="1.5" fill={BOLD} />
          <rect x="28" y="25" width="5" height="9" rx="1.5" fill={SOFT} fillOpacity="0.5" />
        </>
      );
    case 'calendar':
      return (
        <>
          <rect x="10" y="12" width="24" height="22" rx="3" fill="none" stroke={BOLD} strokeWidth="2.5" />
          <rect x="10" y="17" width="24" height="3" fill={SOFT} fillOpacity="0.45" />
          <circle cx="17" cy="26" r="2" fill={BOLD} />
          <circle cx="25" cy="26" r="2" fill={SOFT} fillOpacity="0.5" />
        </>
      );
    case 'chat':
      return (
        <>
          <path d={PATHS.bubble} fill="none" stroke={BOLD} strokeWidth="2.5" strokeLinejoin="round" />
          <circle cx="17" cy="22" r="1.8" fill={SOFT} />
          <circle cx="23" cy="22" r="1.8" fill={SOFT} />
          <circle cx="29" cy="22" r="1.8" fill={SOFT} />
        </>
      );
    case 'people':
      return (
        <>
          <circle cx="16" cy="18" r="4.5" fill={BOLD} />
          <circle cx="28" cy="18" r="4.5" fill={SOFT} fillOpacity="0.5" />
          <rect x="9" y="25" width="26" height="9" rx="4.5" fill={BOLD} />
        </>
      );
    case 'person':
      return (
        <>
          <circle cx="22" cy="17" r="5.5" fill={BOLD} />
          <rect x="13" y="25" width="18" height="9" rx="4.5" fill={SOFT} fillOpacity="0.5" />
        </>
      );
    case 'game':
      return (
        <>
          <rect x="10" y="16" width="9" height="9" rx="2" fill={BOLD} />
          <rect x="25" y="16" width="9" height="9" rx="2" fill={SOFT} fillOpacity="0.45" />
          <circle cx="25.5" cy="27.5" r="2.2" fill={BOLD} />
          <circle cx="20.5" cy="27.5" r="2.2" fill={SOFT} fillOpacity="0.45" />
        </>
      );
    case 'palette':
      return (
        <>
          <circle cx="16" cy="18" r="5" fill={BOLD} fillOpacity="0.85" />
          <circle cx="28" cy="17" r="5" fill={BOLD} fillOpacity="0.5" />
          <circle cx="22" cy="28" r="5" fill={BOLD} fillOpacity="0.3" />
        </>
      );
    case 'phone':
      return (
        <>
          <path d={PATHS.phone} fill="none" stroke={BOLD} strokeWidth="2.5" />
          <rect x="17" y="14" width="10" height="14" rx="1.5" fill={SOFT} fillOpacity="0.35" />
        </>
      );
    case 'star':
      return <path d={PATHS.star} fill={BOLD} />;
    case 'search':
      return (
        <>
          <path d={PATHS.search} fill="none" stroke={BOLD} strokeWidth="2.75" />
          <path d={PATHS.searchHandle} fill="none" stroke={BOLD} strokeWidth="2.75" strokeLinecap="round" />
        </>
      );
    case 'spark':
    default:
      return (
        <>
          <path d={PATHS.spark} fill={BOLD} />
          <circle cx="33" cy="12" r="2" fill={SOFT} fillOpacity="0.5" />
        </>
      );
  }
}

export function previewKindOf(kind: string | null | undefined): PreviewKind {
  return typeof kind === 'string' && (PREVIEW_KINDS as readonly string[]).includes(kind)
    ? (kind as PreviewKind)
    : 'spark';
}

export function PlanPreview({ kind }: { kind: string | null | undefined }) {
  return (
    <svg
      viewBox="0 0 44 44"
      width={44}
      height={44}
      aria-hidden="true"
      focusable="false"
      className="h-11 w-11 shrink-0 rounded-xl bg-violet-50 text-violet-700 dark:bg-violet-950 dark:text-violet-300"
    >
      {drawing(previewKindOf(kind))}
    </svg>
  );
}
