/**
 * "Make your avatar" (#7525): the step where a person draws their own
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
 * The picture, large, at the top, then Shuffle under it, then a segmented
 * Shapes | Face choice, then that mode's choices: colour swatches as round
 * buttons, and word choices as chips. Each choice group is a radio group
 * (`Tabs kind="radio"`), so a screen reader hears "Hair, radio group, Curly,
 * 3 of 6" and the arrow keys walk it. The drawing is ./avatar-builder.ts,
 * which says why it looks like Homeroom's generated pictures.
 */

import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { DialogCard } from '@/components/ui/dialog';
import { ArrowPathIcon, SpinnerArcIcon } from '@/components/ui/icons';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useMessages } from '../../lib/i18n/react';
import { useSheet } from '../../lib/sheet';
import {
  AVATAR_PALETTE,
  AVATAR_VIEWBOX,
  EYES,
  HAIR_COLOURS,
  HAIR_STYLES,
  MODES,
  MOUTHS,
  SKIN_TONES,
  avatarShapes,
  patternSeeds,
  reactAttrs,
  shuffleDesign,
  type AvatarDesign,
  type FaceDesign,
  type ShapesDesign,
} from './avatar-builder';

/** The no-kit presentation. Constant: `platform-modal-adopted` lands here. */
const ROOT_CLASS = 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60';

/** A choice group's small label, over its options. */
const LABEL_CLASS = 'block mb-2 text-xs font-medium text-zinc-500 dark:text-zinc-400';

/** A round colour swatch; the ring marks the chosen one. */
const SWATCH_CLASS = 'h-8 w-8 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 '
  + 'dark:focus-visible:ring-offset-zinc-900';
const SWATCH_ON = 'ring-2 ring-zinc-900 ring-offset-2 dark:ring-zinc-100 dark:ring-offset-zinc-900';

/** A pattern's small picture, the same ring when chosen. */
const PATTERN_CLASS = 'h-11 w-11 rounded-full overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 '
  + 'dark:focus-visible:ring-offset-zinc-900';

/** A chip that is not chosen. The kit's chip is white, which a white card swallows. */
const CHIP_OFF = 'bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700';

/** The picture as SVG elements: the same shapes the saved PNG is drawn from. */
export function AvatarPicture({ design, size, label }: {
  design: AvatarDesign;
  size: number;
  /** Its name for a screen reader; none when it is decoration. */
  label?: string;
}): ReactNode {
  return (
    <svg
      viewBox={`0 0 ${AVATAR_VIEWBOX} ${AVATAR_VIEWBOX}`}
      width={size}
      height={size}
      className="block rounded-full"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
    >
      {avatarShapes(design).map(({ el, attrs }, i) => {
        const Shape = el;
        return <Shape key={i} {...reactAttrs(attrs)} />;
      })}
    </svg>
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

/** One labelled group of word choices, drawn as chips. */
function Words<T extends string>({ id, label, options, names, value, onChange }: {
  id: string;
  label: string;
  options: readonly T[];
  names: Record<T, string>;
  value: T;
  onChange: (next: T) => void;
}): ReactNode {
  return (
    <div className="mt-4">
      <span id={`${id}-label`} className={LABEL_CLASS}>{label}</span>
      <Tabs kind="radio" look="chip" values={options} value={value} onValueChange={(next) => onChange(next as T)}>
        <TabsList id={id} aria-labelledby={`${id}-label`} className="flex flex-wrap gap-2">
          {options.map((option) => (
            <TabsTrigger key={option} value={option} inactiveClassName={CHIP_OFF}>
              {names[option]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
    </div>
  );
}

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
  const [patterns, setPatterns] = useState<number[]>(() => {
    // The chosen pattern is always one of those offered.
    const offered = patternSeeds(seed);
    return offered.includes(initial.shapes.pattern) ? offered : [initial.shapes.pattern, ...offered.slice(1)];
  });
  const [shuffles, setShuffles] = useState(0);
  const [busy, setBusy] = useState(false);

  const { rootRef, panelRef: cardRef } = useSheet({
    kind: 'modal',
    hugDesignWidth: true,
    onClose: onCancel,
  });

  const setShapes = (patch: Partial<ShapesDesign>) => setDesign((d) => ({ ...d, shapes: { ...d.shapes, ...patch } }));
  const setFace = (patch: Partial<FaceDesign>) => setDesign((d) => ({ ...d, face: { ...d.face, ...patch } }));

  const shuffle = () => {
    const n = shuffles + 1;
    setShuffles(n);
    const next = shuffleDesign(design, seed + n * 7919);
    if (next.mode === 'shapes') {
      const offered = patternSeeds(seed + n * 104729);
      offered[0] = next.shapes.pattern;
      setPatterns(offered);
    }
    setDesign(next);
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
  const colourNames = [
    t('profile:avatar.colour.teal'), t('profile:avatar.colour.indigo'), t('profile:avatar.colour.terracotta'),
    t('profile:avatar.colour.plum'), t('profile:avatar.colour.ochre'), t('profile:avatar.colour.slate'),
    t('profile:avatar.colour.moss'), t('profile:avatar.colour.rose'), t('profile:avatar.colour.cyan'),
    t('profile:avatar.colour.amber'), t('profile:avatar.colour.violet'), t('profile:avatar.colour.brown'),
  ];
  const hairColourNames = [
    t('profile:avatar.hairColour.black'), t('profile:avatar.hairColour.brown'), t('profile:avatar.hairColour.auburn'),
    t('profile:avatar.hairColour.blond'), t('profile:avatar.hairColour.grey'), t('profile:avatar.hairColour.blue'),
    t('profile:avatar.hairColour.pink'), t('profile:avatar.hairColour.green'),
  ];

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

        <Tabs kind="tabs" look="segment" size="md" fill values={MODES} value={design.mode} onValueChange={(next) => setDesign((d) => ({ ...d, mode: next === 'face' ? 'face' : 'shapes' }))}>
          <TabsList className="mt-4" aria-label={t('profile:avatar.modes')}>
            <TabsTrigger value="shapes" data-avatar-mode="shapes">{t('profile:avatar.mode.shapes')}</TabsTrigger>
            <TabsTrigger value="face" data-avatar-mode="face">{t('profile:avatar.mode.face')}</TabsTrigger>
          </TabsList>
        </Tabs>

        {design.mode === 'shapes' ? (
          <div id="profile-avatar-shapes">
            <div className="mt-4">
              <span id="profile-avatar-pattern-label" className={LABEL_CLASS}>{t('profile:avatar.pattern')}</span>
              <Tabs kind="radio" values={patterns.map(String)} value={String(design.shapes.pattern)} onValueChange={(next) => setShapes({ pattern: Number(next) })}>
                <TabsList id="profile-avatar-pattern" aria-labelledby="profile-avatar-pattern-label" className="flex flex-wrap gap-2.5">
                  {patterns.map((pattern, i) => (
                    <TabsTrigger
                      key={pattern}
                      value={String(pattern)}
                      aria-label={t('profile:avatar.patternN', { number: i + 1 })}
                      className={PATTERN_CLASS}
                      activeClassName={SWATCH_ON}
                    >
                      <AvatarPicture design={{ ...design, shapes: { ...design.shapes, pattern } }} size={44} />
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
            <Swatches
              id="profile-avatar-colour"
              label={t('profile:avatar.background')}
              fills={AVATAR_PALETTE.map((c) => c.bg)}
              names={colourNames}
              value={design.shapes.colour}
              onChange={(colour) => setShapes({ colour })}
            />
            <Swatches
              id="profile-avatar-mark"
              label={t('profile:avatar.mark')}
              fills={AVATAR_PALETTE.map((c) => c.bg)}
              names={colourNames}
              value={design.shapes.mark}
              onChange={(mark) => setShapes({ mark })}
            />
          </div>
        ) : (
          <div id="profile-avatar-face">
            <Swatches
              id="profile-avatar-skin"
              label={t('profile:avatar.skin')}
              fills={SKIN_TONES.map((s) => s.fill)}
              names={SKIN_TONES.map((_, i) => t('profile:avatar.skinN', { number: i + 1 }))}
              value={design.face.skin}
              onChange={(skin) => setFace({ skin })}
            />
            <Words
              id="profile-avatar-hair"
              label={t('profile:avatar.hair')}
              options={HAIR_STYLES}
              names={{
                short: t('profile:avatar.hair.short'),
                long: t('profile:avatar.hair.long'),
                curly: t('profile:avatar.hair.curly'),
                bun: t('profile:avatar.hair.bun'),
                buzz: t('profile:avatar.hair.buzz'),
                none: t('profile:avatar.hair.none'),
              }}
              value={design.face.hair}
              onChange={(hair) => setFace({ hair })}
            />
            <Swatches
              id="profile-avatar-hair-colour"
              label={t('profile:avatar.hairColour')}
              fills={HAIR_COLOURS.map((h) => h.fill)}
              names={hairColourNames}
              value={design.face.hairColour}
              onChange={(hairColour) => setFace({ hairColour })}
            />
            <Words
              id="profile-avatar-eyes"
              label={t('profile:avatar.eyes')}
              options={EYES}
              names={{
                dots: t('profile:avatar.eyes.dots'),
                happy: t('profile:avatar.eyes.happy'),
                sleepy: t('profile:avatar.eyes.sleepy'),
                glasses: t('profile:avatar.eyes.glasses'),
              }}
              value={design.face.eyes}
              onChange={(eyes) => setFace({ eyes })}
            />
            <Words
              id="profile-avatar-mouth"
              label={t('profile:avatar.mouth')}
              options={MOUTHS}
              names={{
                smile: t('profile:avatar.mouth.smile'),
                grin: t('profile:avatar.mouth.grin'),
                calm: t('profile:avatar.mouth.calm'),
              }}
              value={design.face.mouth}
              onChange={(mouth) => setFace({ mouth })}
            />
            <Swatches
              id="profile-avatar-face-colour"
              label={t('profile:avatar.background')}
              fills={AVATAR_PALETTE.map((c) => c.bg)}
              names={colourNames}
              value={design.face.colour}
              onChange={(colour) => setFace({ colour })}
            />
          </div>
        )}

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
