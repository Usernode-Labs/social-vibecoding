/**
 * "Create an avatar": the step between pressing Edit profile's new row and
 * staging a drawn profile picture (request #7525).
 *
 * The request asked for an avatar creator with hair, face and colour
 * selectors; the person who asked for it chose that it should open "on its
 * own full screen". So it is a step of its own over the editor, exactly like
 * "Position your photo" (./avatar-crop-dialog.tsx): another kit modal stacked
 * on the editor, which goes `inert` while it is up, with the same three ways
 * out meaning Cancel (the kit's backdrop and Escape, and Back).
 *
 * Nothing here reaches the server. Each choice changes the drawn face at once;
 * Use avatar hands the chosen style up, the editor rasterises it
 * (./avatar-builder.ts `avatarPng`) and stages the PNG the way a cut photo is
 * staged, so the existing Save uploads it through POST /api/me/avatar. The
 * style itself is remembered only so this step can reopen on it later.
 */

import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Chip } from '@/components/ui/chip';
import { DialogCard } from '@/components/ui/dialog';
import { SpinnerArcIcon } from '@/components/ui/icons';
import { useMessages } from '../../lib/i18n/react';
import { useSheet } from '../../lib/sheet';
import {
  AVATAR_PARTS,
  BACKGROUND_FILLS,
  DEFAULT_STYLE,
  avatarSvg,
  normaliseStyle,
  type AvatarPart,
  type AvatarStyle,
} from './avatar-builder';

/** The no-kit presentation: a dim over the page with the card centred on it. */
const ROOT_CLASS = 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60';

/** One part's name, as the catalog spells it. Literals, so the inventory sees them. */
const PART_LABEL: Readonly<Record<AvatarPart, string>> = Object.freeze({
  hair: 'profile:avatar.hair',
  hairColour: 'profile:avatar.hairColour',
  skin: 'profile:avatar.skin',
  eyes: 'profile:avatar.eyes',
  mouth: 'profile:avatar.mouth',
  background: 'profile:avatar.background',
});

/** Each option's name id. */
const OPTION_LABEL: Readonly<Record<AvatarPart, Readonly<Record<string, string>>>> = Object.freeze({
  hair: {
    short: 'profile:avatar.hair.short',
    long: 'profile:avatar.hair.long',
    curly: 'profile:avatar.hair.curly',
    bun: 'profile:avatar.hair.bun',
    buzz: 'profile:avatar.hair.buzz',
    none: 'profile:avatar.hair.none',
  },
  hairColour: {
    black: 'profile:avatar.hairColour.black',
    brown: 'profile:avatar.hairColour.brown',
    auburn: 'profile:avatar.hairColour.auburn',
    blonde: 'profile:avatar.hairColour.blonde',
    grey: 'profile:avatar.hairColour.grey',
    blue: 'profile:avatar.hairColour.blue',
    pink: 'profile:avatar.hairColour.pink',
    green: 'profile:avatar.hairColour.green',
  },
  skin: {
    tone1: 'profile:avatar.skin.tone1',
    tone2: 'profile:avatar.skin.tone2',
    tone3: 'profile:avatar.skin.tone3',
    tone4: 'profile:avatar.skin.tone4',
    tone5: 'profile:avatar.skin.tone5',
    tone6: 'profile:avatar.skin.tone6',
  },
  eyes: {
    round: 'profile:avatar.eyes.round',
    happy: 'profile:avatar.eyes.happy',
    sleepy: 'profile:avatar.eyes.sleepy',
    glasses: 'profile:avatar.eyes.glasses',
  },
  mouth: {
    smile: 'profile:avatar.mouth.smile',
    grin: 'profile:avatar.mouth.grin',
    calm: 'profile:avatar.mouth.calm',
  },
  background: {
    teal: 'profile:avatar.background.teal',
    indigo: 'profile:avatar.background.indigo',
    terracotta: 'profile:avatar.background.terracotta',
    plum: 'profile:avatar.background.plum',
    ochre: 'profile:avatar.background.ochre',
    slate: 'profile:avatar.background.slate',
    moss: 'profile:avatar.background.moss',
    rose: 'profile:avatar.background.rose',
  },
});

const SKIN_FILLS: Readonly<Record<string, string>> = Object.freeze({
  tone1: '#f6d7c3',
  tone2: '#eebf9c',
  tone3: '#d9a27e',
  tone4: '#b87a52',
  tone5: '#8d5636',
  tone6: '#5c3521',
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

/** Which parts are colours, and where their swatch's fill comes from. */
const SWATCH_FILLS: Partial<Record<AvatarPart, Readonly<Record<string, string>>>> = Object.freeze({
  hairColour: HAIR_FILLS,
  skin: SKIN_FILLS,
  background: BACKGROUND_FILLS,
});

/** A data URL of the drawn face, for the preview's <img>. Fixed markup, no input. */
function previewSrc(style: AvatarStyle): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(avatarSvg(style, 192))}`;
}

const GROUP_LABEL_CLASS = 'mt-3 mb-1.5 text-xs text-zinc-600 dark:text-zinc-400';

export function AvatarCreatorDialog({ initial, onUse, onCancel }: {
  initial?: unknown;
  /** Stage the face as a PNG. Resolves once the editor has it (or has said why not). */
  onUse: (style: AvatarStyle) => Promise<void>;
  onCancel: () => void;
}): ReactNode {
  const t = useMessages('profile');
  const [style, setStyle] = useState<AvatarStyle>(() => normaliseStyle(initial ?? DEFAULT_STYLE));
  const [busy, setBusy] = useState(false);

  // Presented the way the editor and the photo step under it are (lib/sheet.ts).
  // The backdrop, Escape and Back are all Cancel; focus opens on the card's
  // heading's own step, the first part.
  const { rootRef, panelRef } = useSheet({ kind: 'modal', onClose: onCancel });

  const choose = (part: AvatarPart, value: string) => {
    setStyle((current) => ({ ...current, [part]: value }));
  };

  const use = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onUse(style);
    } finally {
      setBusy(false);
    }
  };

  return (
    // `role="dialog"` on the ROOT: it is the dialog only in the no-kit
    // fallback; adopted, the root is `display: none` and the kit's shell is.
    <div
      id="profile-avatar-creator"
      ref={rootRef}
      className={ROOT_CLASS}
      role="dialog"
      aria-modal="true"
      aria-labelledby="profile-avatar-creator-title"
    >
      <DialogCard id="profile-avatar-creator-card" ref={panelRef}>
        <h2 id="profile-avatar-creator-title" className="text-lg font-bold">{t('profile:avatar.title')}</h2>
        <p id="profile-avatar-creator-help" className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          {t('profile:avatar.help')}
        </p>

        <div className="mt-4 flex justify-center">
          <img
            id="profile-avatar-creator-preview"
            src={previewSrc(style)}
            alt={t('profile:avatar.preview')}
            width={96}
            height={96}
            className="h-24 w-24 rounded-full"
          />
        </div>

        {AVATAR_PARTS.map(({ part, options }) => {
          const swatches = SWATCH_FILLS[part];
          return (
            <div key={part} id={`profile-avatar-${part}`}>
              <div className={GROUP_LABEL_CLASS}>{t(PART_LABEL[part])}</div>
              {/* A phone's card is ~310px inside its padding: eight 44px
                  swatches cannot sit on one row, so they take two even rows
                  of four there and one wrapped row from 640px (#7525 review). */}
              <div className={swatches ? 'grid grid-cols-4 gap-2 sm:flex sm:flex-wrap' : 'flex flex-wrap gap-2'}>
                {options.map((option) => {
                  const pressed = style[part] === option;
                  const label = t(OPTION_LABEL[part][option]);
                  if (swatches) {
                    return (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={pressed}
                        aria-label={label}
                        title={label}
                        disabled={busy}
                        className="inline-flex h-11 w-11 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900"
                        onClick={() => choose(part, option)}
                      >
                        <span
                          aria-hidden="true"
                          className={pressed
                            ? 'block h-7 w-7 rounded-full ring-2 ring-zinc-900 ring-offset-2 ring-offset-white dark:ring-zinc-100 dark:ring-offset-zinc-900'
                            : 'block h-7 w-7 rounded-full'}
                          style={{ backgroundColor: swatches[option] }}
                        />
                      </button>
                    );
                  }
                  return (
                    <Chip
                      key={option}
                      size="bar"
                      /* Drawn 36px, as the shell's chips are; the empty
                         pseudo-element gives it the 44px finger target the
                         phone review asks for without changing the pill. */
                      className="relative after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']"
                      selected={pressed}
                      disabled={busy}
                      onClick={() => choose(part, option)}
                    >
                      {label}
                    </Chip>
                  );
                })}
              </div>
            </div>
          );
        })}

        <div className="mt-5 flex gap-3">
          <Button
            type="button"
            id="profile-avatar-cancel"
            layout="flex"
            variant="neutral"
            ink="neutral"
            className="min-h-[44px]"
            onClick={() => onCancel()}
          >
            {t('profile:avatar.cancel')}
          </Button>
          <Button
            type="button"
            id="profile-avatar-use"
            layout="flex"
            disabledStyle="dim60"
            className="min-h-[44px]"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => { void use(); }}
          >
            {busy ? <SpinnerArcIcon className="inline-block h-4 w-4 me-2 -mt-0.5 align-middle animate-spin" aria-hidden="true" /> : null}
            {busy ? t('profile:avatar.preparing') : t('profile:avatar.use')}
          </Button>
        </div>
      </DialogCard>
    </div>
  );
}
