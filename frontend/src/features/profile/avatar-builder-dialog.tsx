/**
 * "Make your avatar" (#7525): the step where a person picks their own
 * profile picture, opened from Edit profile's Photo group.
 *
 * It is the same kind of step as "Position your photo"
 * (./avatar-crop-dialog.tsx), and presented the same way: rendered as the
 * last child of `#profile-edit-root`, its card lifted into a kit modal over
 * the editor by the Sheet (lib/sheet.ts), the editor `inert` underneath, and
 * the backdrop, Escape and Back each meaning Cancel. Read that file's header
 * for why each of those holds; nothing here changes them.
 *
 * Its one job is to make a picture, and its one primary action is Use
 * avatar, which stages the picture exactly as Use photo stages a photo.
 * Nothing is uploaded until the editor's own Save.
 *
 * ── What is on it ─────────────────────────────────────────────────────
 *
 * The picture, large, at the top, then Shuffle under it, then the ground's
 * colour swatches, then every portrait in a scrolling grid. Both choice
 * groups are radio groups (`Tabs kind="radio"`), so a screen reader hears
 * "Portrait, radio group, Portrait 12, 12 of 70" and the arrow keys walk it.
 * The portraits are Homeroom's own illustrated people; ./avatar-builder.ts
 * says where they come from and how the PNG is made.
 */

import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { DialogCard } from '@/components/ui/dialog';
import { ArrowPathIcon, SpinnerArcIcon } from '@/components/ui/icons';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useMessages } from '../../lib/i18n/react';
import { useSheet } from '../../lib/sheet';
import {
  BACKGROUNDS,
  PORTRAIT_COUNT,
  backgroundFill,
  portraitSrc,
  shuffleDesign,
  type AvatarDesign,
  type BackgroundId,
} from './avatar-builder';

/** The no-kit presentation. Constant: `platform-modal-adopted` lands here. */
const ROOT_CLASS = 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60';

/** A choice group's small label, over its options. */
const LABEL_CLASS = 'block mb-2 text-xs font-medium text-zinc-500 dark:text-zinc-400';

/** A round colour swatch, with a hairline so cream shows on a white card; the ring marks the chosen one. */
const SWATCH_CLASS = 'h-8 w-8 rounded-full shadow-[inset_0_0_0_1px_rgba(0,0,0,0.12)] outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 '
  + 'dark:focus-visible:ring-offset-zinc-900';
const SWATCH_ON = 'ring-2 ring-zinc-900 ring-offset-2 dark:ring-zinc-100 dark:ring-offset-zinc-900';

/** A portrait in the grid, the same ring when chosen. */
const PORTRAIT_CLASS = 'h-12 w-12 rounded-full overflow-hidden bg-zinc-100 dark:bg-zinc-800 outline-none '
  + 'focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900';

/** The chosen portrait on its ground. */
export function AvatarPicture({ design, size, label }: {
  design: AvatarDesign;
  size: number;
  /** Its name for a screen reader; none when it is decoration. */
  label?: string;
}): ReactNode {
  return (
    <div
      className="overflow-hidden rounded-full"
      style={{ width: size, height: size, backgroundColor: backgroundFill(design.background) }}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
    >
      <img src={portraitSrc(design.portrait, 'full')} alt="" width={size} height={size} decoding="async" className="block h-full w-full" />
    </div>
  );
}

/** One labelled group of colour swatches. */
function Swatches({ id, label, fills, names, value, onChange }: {
  id: string;
  label: string;
  fills: readonly string[];
  names: readonly string[];
  value: number;
  onChange: (index: number) => void;
}): ReactNode {
  const values = fills.map((_, i) => String(i));
  return (
    <div className="mt-4">
      <span id={`${id}-label`} className={LABEL_CLASS}>{label}</span>
      <Tabs kind="radio" values={values} value={String(value)} onValueChange={(next) => onChange(Number(next))}>
        <TabsList id={id} aria-labelledby={`${id}-label`} className="flex flex-wrap gap-2.5">
          {fills.map((fill, i) => (
            <TabsTrigger
              key={fill}
              value={String(i)}
              aria-label={names[i]}
              className={SWATCH_CLASS}
              activeClassName={SWATCH_ON}
              style={{ backgroundColor: fill }}
            />
          ))}
        </TabsList>
      </Tabs>
    </div>
  );
}

/** Every portrait number, 1 to PORTRAIT_COUNT, as the radio group's values. */
const PORTRAITS = Array.from({ length: PORTRAIT_COUNT }, (_, i) => String(i + 1));

export function AvatarBuilderDialog({ initial, seed, onUse, onCancel }: {
  /** The design it opens on: the last one made, else the person's own. */
  initial: AvatarDesign;
  /** Where Shuffle starts counting from, so each open shuffles differently. */
  seed: number;
  /** Stage the picture. Resolves once the editor has it (or has said why not). */
  onUse: (design: AvatarDesign) => Promise<void>;
  onCancel: () => void;
}): ReactNode {
  const t = useMessages('profile');
  const [design, setDesign] = useState<AvatarDesign>(initial);
  const [shuffles, setShuffles] = useState(0);
  const [busy, setBusy] = useState(false);

  const { rootRef, panelRef: cardRef } = useSheet({
    kind: 'modal',
    hugDesignWidth: true,
    onClose: onCancel,
  });

  const shuffle = () => {
    const n = shuffles + 1;
    setShuffles(n);
    setDesign((d) => shuffleDesign(d, seed + n * 7919));
  };

  const use = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onUse(design);
    } finally {
      setBusy(false);
    }
  };

  // Whole literal ids, so the catalog check can see each one is asked for.
  const groundNames: Record<BackgroundId, string> = {
    blue: t('profile:avatar.ground.blue'),
    yellow: t('profile:avatar.ground.yellow'),
    green: t('profile:avatar.ground.green'),
    cream: t('profile:avatar.ground.cream'),
    terracotta: t('profile:avatar.ground.terracotta'),
  };
  const groundAt = Math.max(0, BACKGROUNDS.findIndex((b) => b.id === design.background));

  return (
    <div
      id="profile-avatar-builder"
      ref={rootRef}
      className={ROOT_CLASS}
      role="dialog"
      aria-modal="true"
      aria-labelledby="profile-avatar-builder-title"
      aria-describedby="profile-avatar-builder-help"
    >
      <DialogCard id="profile-avatar-builder-card" ref={cardRef}>
        <h2 id="profile-avatar-builder-title" className="text-lg font-bold">{t('profile:avatar.title')}</h2>
        <p id="profile-avatar-builder-help" className="mt-1 mb-4 text-sm text-zinc-600 dark:text-zinc-400">
          {t('profile:avatar.help')}
        </p>

        <div id="profile-avatar-preview" className="flex flex-col items-center gap-3">
          <AvatarPicture design={design} size={144} label={t('profile:avatar.preview')} />
          <Button
            type="button"
            id="profile-avatar-shuffle"
            variant="neutral"
            ink="neutral"
            className="min-h-[44px] px-4 gap-2"
            onClick={shuffle}
          >
            <ArrowPathIcon aria-hidden="true" className="w-4 h-4" />
            {t('profile:avatar.shuffle')}
          </Button>
        </div>

        <Swatches
          id="profile-avatar-colour"
          label={t('profile:avatar.background')}
          fills={BACKGROUNDS.map((b) => b.fill)}
          names={BACKGROUNDS.map((b) => groundNames[b.id])}
          value={groundAt}
          onChange={(i) => setDesign((d) => ({ ...d, background: BACKGROUNDS[i].id }))}
        />

        <div className="mt-4">
          <span id="profile-avatar-portrait-label" className={LABEL_CLASS}>{t('profile:avatar.portrait')}</span>
          <Tabs kind="radio" values={PORTRAITS} value={String(design.portrait)} onValueChange={(next) => setDesign((d) => ({ ...d, portrait: Number(next) }))}>
            <TabsList
              id="profile-avatar-portrait"
              aria-labelledby="profile-avatar-portrait-label"
              className="grid max-h-56 grid-cols-[repeat(auto-fill,minmax(3rem,1fr))] justify-items-center gap-2 overflow-y-auto p-1"
            >
              {PORTRAITS.map((value) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  aria-label={t('profile:avatar.portraitN', { number: Number(value) })}
                  className={PORTRAIT_CLASS}
                  activeClassName={SWATCH_ON}
                  style={{ backgroundColor: backgroundFill(design.background) }}
                >
                  <img src={portraitSrc(Number(value), 'thumb')} alt="" width={48} height={48} loading="lazy" decoding="async" className="block h-full w-full" />
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        <div className="mt-6 flex gap-3">
          <Button
            type="button"
            id="profile-avatar-cancel"
            layout="flex"
            variant="neutral"
            ink="neutral"
            className="min-h-[44px]"
            onClick={() => onCancel()}
          >
            {t('core:common.cancel')}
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
