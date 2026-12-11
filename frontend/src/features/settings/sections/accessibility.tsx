/**
 * Settings → Accessibility: text size and high contrast (#3969), reduce
 * motion and the easier-to-read font (#6510), and whether project cards
 * play their animated previews.
 *
 * A page of one part, right after Appearance in Preferences, so the two
 * reading controls are visible without opening Appearance first. It follows
 * ./theme.tsx in every particular that matters there:
 *
 *  - The persistence lives in the inline `window.Display` block at the top
 *    of frontend/src/head.html — head-blocking, so the stored size and the
 *    contrast attribute land on <html> before first paint. This component
 *    reads and writes through that global and owns nothing but the
 *    highlight.
 *  - It is the second STATEFUL pane (with Theme): nothing in ../settings.js
 *    binds inside it, the segments' onClick and the switch's onChange are
 *    React's, and the active state is derived from storage, which is only
 *    readable on the client.
 *  - The initial render carries no selection: `size` starts null and the
 *    switch starts off, which is exactly the markup the prerender ships.
 *    Reading storage during render would mismatch the prerendered document.
 *  - Text size is a slider of nine stops, 100% to 200% (#6510), a native
 *    range input in the accent, as the photo crop's zoom is. No new colours.
 *  - The page opens on a Preview (#6510): a sample row drawn with the
 *    shell's own row and tag, so the attributes the head module writes on
 *    <html> restyle it with everything else. It sets nothing.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { SectionHeading } from '@/components/ui/field';
import { GroupedList, ListRow } from '@/components/ui/grouped-list';
import { StateTag } from '@/components/ui/state-tag';
import { Switch } from '@/components/ui/switch';

import { onPreviewsPref, previewsOn, setPreviewsOn } from '../../../lib/card-previews';
import { useMessages } from '../../../lib/i18n/react';
import { useIsomorphicLayoutEffect, useWindowEvent } from '../../../lib/legacy-dom';
import { onReducedMotionChange, reducedMotion } from '../../../lib/reduced-motion';

// The slider's nine stops, smallest first, and what each stores: Normal
// removes the key; the others store their name. `large` and `larger` are the
// two presets of #3969 and `xlarge` and `xxlarge` the first slider's, so a
// size picked before still applies. The four past them go on to twice the
// normal size, which WCAG 1.4.4 asks text to reach.
const TEXT_SIZES = [
  'normal', 'large', 'larger', 'xlarge', 'xxlarge',
  'x162', 'x175', 'x187', 'x200',
] as const;
type TextSize = (typeof TEXT_SIZES)[number];

// What each stop makes the root font, as app.css sets it; shown rounded.
const SIZE_PERCENT: Record<TextSize, number> = {
  normal: 100,
  large: 112.5,
  larger: 125,
  xlarge: 137.5,
  xxlarge: 150,
  x162: 162.5,
  x175: 175,
  x187: 187.5,
  x200: 200,
};

/**
 * The text size slider (#6510): nine stops from 100% to 200%, in place of
 * the Normal / Large / Larger segments. A native range input, so the arrow
 * keys, Home and End move it, and a screen reader hears its name and the
 * size as a percentage (`aria-valuetext`).
 *
 * The size is applied when the browser's own `change` fires: on release for
 * a drag, and on every key press. React's onChange is the `input` event,
 * which fires all through a drag; it only moves the figure beside the
 * slider. Applying mid-drag would resize the page under the pointer, the
 * slider with it.
 *
 * Three things re-read the size, like the theme's: a pick, Display.onChange
 * (another tab, the storage event), and every entry into this section
 * (`usernode:settings-section`).
 */
function TextSizeControl() {
  const t = useMessages('settings');
  const [size, setSize] = useState<TextSize | null>(null);
  // Where the thumb is while it is being dragged; null once applied.
  const [dragAt, setDragAt] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const sync = useCallback(() => {
    const current = window.Display?.getTextSize?.();
    setSize(
      TEXT_SIZES.includes(current as TextSize) ? (current as TextSize) : null,
    );
  }, []);

  useIsomorphicLayoutEffect(() => {
    sync();
    window.Display?.onChange?.(sync);
  }, [sync]);

  useWindowEvent('usernode:settings-section', sync);

  useEffect(() => {
    const el = input.current;
    if (!el) return undefined;
    const apply = () => {
      const next = TEXT_SIZES[Number(el.value)] ?? 'normal';
      window.Display?.setTextSize?.(next);
      setDragAt(null);
      sync();
    };
    el.addEventListener('change', apply);
    return () => el.removeEventListener('change', apply);
  }, [sync]);

  const at = dragAt ?? Math.max(0, TEXT_SIZES.indexOf(size ?? 'normal'));
  const percent = Math.round(SIZE_PERCENT[TEXT_SIZES[at]]);
  const value = t('settings:accessibility.textSize.percent', { percent });

  // `ui-card ui-pad` (looks v2): one padded card under a look, nothing in
  // the standard one. The row wraps and the slider keeps 10rem (or the whole
  // line, when the pane is narrower than that): at the largest sizes the pane
  // is narrow and the letters wide, and the slider had no width left.
  return (
    <div id="settings-text-size-track" className="ui-card ui-pad flex flex-wrap items-center gap-3">
      <span aria-hidden="true" className="shrink-0 text-xs font-semibold text-zinc-500 dark:text-zinc-400">
        {t('settings:accessibility.textSize.sample')}
      </span>
      <input
        ref={input}
        type="range"
        min={0}
        max={TEXT_SIZES.length - 1}
        step={1}
        value={at}
        data-text-size-slider=""
        aria-label={t('settings:accessibility.textSize.controlName')}
        aria-valuetext={value}
        className="flex-1 min-w-[min(100%,10rem)] h-11 accent-violet-600"
        onChange={(e) => setDragAt(Number(e.currentTarget.value))}
      />
      <span aria-hidden="true" className="shrink-0 text-xl font-semibold text-zinc-500 dark:text-zinc-400">
        {t('settings:accessibility.textSize.sample')}
      </span>
      <span
        aria-hidden="true"
        data-text-size-value=""
        className="shrink-0 w-12 text-end text-sm tabular-nums text-zinc-800 dark:text-zinc-200"
      >
        {value}
      </span>
    </div>
  );
}

/**
 * The Preview (#6510): one sample row, the shell's own `ListRow` with a
 * `StateTag` under way, so the choices below show on something before you
 * leave the page. It draws with no setting of its own: the text size, the
 * contrast and the motion attributes on <html> restyle it as they restyle
 * the rest of Homeroom, and the tag's turning mark is the one reduce motion
 * already stills. The sample is for the eye only (aria-hidden, nothing to
 * press); the line under it says in words what it shows, for everyone.
 *
 * The first render has no line, as the prerender ships it; the settings are
 * read in an effect and re-read on Display.onChange, on every entry into
 * this section, and when the device's own reduce motion changes.
 */
type PreviewState = { percent: number; contrast: boolean; still: boolean; easyFont: boolean };

function PreviewCard() {
  const t = useMessages('settings');
  const [state, setState] = useState<PreviewState | null>(null);

  const sync = useCallback(() => {
    const size = window.Display?.getTextSize?.();
    setState({
      percent: Math.round(SIZE_PERCENT[TEXT_SIZES.includes(size as TextSize) ? (size as TextSize) : 'normal']),
      contrast: !!window.Display?.getContrast?.(),
      still: reducedMotion(),
      easyFont: !!window.Display?.getReadingFont?.(),
    });
  }, []);

  useIsomorphicLayoutEffect(() => {
    sync();
    window.Display?.onChange?.(sync);
    return onReducedMotionChange(sync);
  }, [sync]);

  useWindowEvent('usernode:settings-section', sync);

  return (
    <div id="settings-accessibility-preview" className="mb-6 pb-6 border-b border-zinc-200 dark:border-zinc-800">
      <SectionHeading title={t('settings:accessibility.preview.title')}>
        {t('settings:accessibility.preview.intro')}
      </SectionHeading>
      <GroupedList className="mx-0" aria-hidden="true">
        <ListRow
          chevron={false}
          inset="none"
          title={t('settings:accessibility.preview.sampleTitle')}
          subtitle={t('settings:accessibility.preview.sampleText')}
          trailing={<StateTag state="working">{t('settings:accessibility.preview.sampleTag')}</StateTag>}
        />
      </GroupedList>
      <p
        id="settings-accessibility-preview-summary"
        aria-live="polite"
        className="text-xs text-zinc-500 dark:text-zinc-500 mt-3 leading-relaxed"
      >
        {state
          ? [
              t('settings:accessibility.preview.summary.size', { percent: state.percent }),
              t(state.contrast
                ? 'settings:accessibility.preview.summary.contrastOn'
                : 'settings:accessibility.preview.summary.contrastOff'),
              t(state.still
                ? 'settings:accessibility.preview.summary.motionReduced'
                : 'settings:accessibility.preview.summary.motionPlays'),
              // Said only when it is on: off is how Homeroom always looked.
              state.easyFont ? t('settings:accessibility.preview.summary.fontEasy') : '',
            ].filter(Boolean).join(' ')
          : null}
      </p>
    </div>
  );
}

/**
 * The High contrast switch — the same switch-with-explanation row as
 * "Keep sidebar open in apps", minus the desktop-only class: contrast
 * matters at every width. It does not follow the device's own
 * "increase contrast" setting; it is off until turned on.
 */
function HighContrastRow() {
  const t = useMessages('settings');
  const [on, setOn] = useState(false);

  const sync = useCallback(() => setOn(!!window.Display?.getContrast?.()), []);

  useIsomorphicLayoutEffect(() => {
    sync();
    window.Display?.onChange?.(sync);
  }, [sync]);

  useWindowEvent('usernode:settings-section', sync);

  return (
    <div className="mt-6 pt-6 border-t border-zinc-200 dark:border-zinc-800">
      {/* A neutral wrapper (looks v2): one card's switch row under a look. */}
      <div className="ui-card ui-swrow">
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <Switch
          id="settings-high-contrast"
          aria-describedby="settings-high-contrast-note"
          checked={on}
          onChange={(e) => {
            const next = e.currentTarget.checked;
            window.Display?.setContrast?.(next);
            setOn(next);
          }}
        />
        <span className="text-sm text-zinc-800 dark:text-zinc-200">
          {t('settings:accessibility.contrast.label')}
        </span>
      </label>
      {/* Read with the switch (#6510). */}
      <p id="settings-high-contrast-note" className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed">
        {t('settings:accessibility.contrast.description')}
      </p>
      </div>
    </div>
  );
}

/**
 * Reduce motion (#6510): the same switch row as High contrast, through the
 * same head module. On, it writes data-motion="reduce" on <html>, which every
 * reduced-motion rule in app.css and native.css has a twin for, Tailwind's
 * motion-reduce:/motion-safe: variants read (scripts/build-tailwind.js), and
 * ../../../lib/reduced-motion.ts answers for script. Off is not "allow": the
 * device's own prefers-reduced-motion still applies, which the description
 * says.
 */
function ReduceMotionRow() {
  const t = useMessages('settings');
  const [on, setOn] = useState(false);

  const sync = useCallback(() => setOn(!!window.Display?.getMotion?.()), []);

  useIsomorphicLayoutEffect(() => {
    sync();
    window.Display?.onChange?.(sync);
  }, [sync]);

  useWindowEvent('usernode:settings-section', sync);

  return (
    <div className="mt-6 pt-6 border-t border-zinc-200 dark:border-zinc-800">
      {/* The same neutral wrapper as High contrast (looks v2): one card's switch row under a look. */}
      <div className="ui-card ui-swrow">
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <Switch
          id="settings-reduce-motion"
          aria-describedby="settings-reduce-motion-note"
          checked={on}
          onChange={(e) => {
            const next = e.currentTarget.checked;
            window.Display?.setMotion?.(next);
            setOn(next);
          }}
        />
        <span className="text-sm text-zinc-800 dark:text-zinc-200">
          {t('settings:accessibility.motion.label')}
        </span>
      </label>
      {/* Read with the switch (#6510). */}
      <p id="settings-reduce-motion-note" className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed">
        {t('settings:accessibility.motion.description')}
      </p>
      </div>
    </div>
  );
}

/**
 * Easier-to-read font (#6510): the same switch row, through the same head
 * module. On, it writes data-reading-font="easy" on <html>, and one block of
 * app.css ("THE EASIER-TO-READ FONT") draws the shell's words in Atkinson
 * Hyperlegible Next (public/fonts/atkinson-hyperlegible-next/, fetched only
 * then) with a little more room between letters and words. Kept on this
 * device, as text size is.
 */
function ReadingFontRow() {
  const t = useMessages('settings');
  const [on, setOn] = useState(false);

  const sync = useCallback(() => setOn(!!window.Display?.getReadingFont?.()), []);

  useIsomorphicLayoutEffect(() => {
    sync();
    window.Display?.onChange?.(sync);
  }, [sync]);

  useWindowEvent('usernode:settings-section', sync);

  return (
    <div className="mt-6 pt-6 border-t border-zinc-200 dark:border-zinc-800">
      {/* The same neutral wrapper as High contrast (looks v2): one card's switch row under a look. */}
      <div className="ui-card ui-swrow">
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <Switch
          id="settings-reading-font"
          aria-describedby="settings-reading-font-note"
          checked={on}
          onChange={(e) => {
            const next = e.currentTarget.checked;
            window.Display?.setReadingFont?.(next);
            setOn(next);
          }}
        />
        <span className="text-sm text-zinc-800 dark:text-zinc-200">
          {t('settings:accessibility.readingFont.label')}
        </span>
      </label>
      <p id="settings-reading-font-note" className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed">
        {t('settings:accessibility.readingFont.description')}
      </p>
      </div>
    </div>
  );
}

/**
 * "Play previews": a project card's short, silent loop plays when you point
 * at the card (../../../lib/card-previews.ts). On by default, kept on this
 * device, and
 * never playing anyway under reduced motion or Data Saver. Like the switch
 * above it, the first render is off and storage is read in an effect, so the
 * prerendered markup matches.
 */
function CardPreviewsRow() {
  const t = useMessages('settings');
  const [on, setOn] = useState(false);

  const sync = useCallback(() => setOn(previewsOn()), []);

  useIsomorphicLayoutEffect(() => {
    sync();
    return onPreviewsPref(sync);
  }, [sync]);

  useWindowEvent('usernode:settings-section', sync);

  return (
    <div className="mt-6 pt-6 border-t border-zinc-200 dark:border-zinc-800">
      {/* The same neutral wrapper as High contrast (looks v2): one card's switch row under a look. */}
      <div className="ui-card ui-swrow">
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <Switch
          id="settings-card-previews"
          aria-describedby="settings-card-previews-note"
          checked={on}
          onChange={(e) => {
            const next = e.currentTarget.checked;
            setPreviewsOn(next);
            setOn(next);
          }}
        />
        <span className="text-sm text-zinc-800 dark:text-zinc-200">
          {t('settings:accessibility.previews.label')}
        </span>
      </label>
      {/* Read with the switch (#6510). */}
      <p id="settings-card-previews-note" className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed">
        {t('settings:accessibility.previews.description')}
      </p>
      </div>
    </div>
  );
}

export function AccessibilitySection() {
  const t = useMessages('settings');
  return (
    <div data-settings-section="accessibility" className="hidden">
      <div id="settings-accessibility-section">
        <PreviewCard />
        <SectionHeading title={t('settings:accessibility.textSize.title')}>
          {t('settings:accessibility.textSize.intro')}
        </SectionHeading>
        <div className="max-w-sm">
          <TextSizeControl />
        </div>
        <HighContrastRow />
        <ReadingFontRow />
        <ReduceMotionRow />
        <CardPreviewsRow />
      </div>
    </div>
  );
}
