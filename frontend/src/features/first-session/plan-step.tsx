import { useEffect, useState } from 'react';

import { SparklesIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';

/**
 * #7838: Create plan's two steps on "What do you want to make?".
 *
 * PlanPicks draws the suggestion groups made for the idea (or the fixed
 * translated list when AI is unavailable) as selectable options, each with a
 * small example preview beside its text, plus one box for the maker's own
 * words. Anything left untapped is skipped.
 *
 * PlanReview draws the five-part roadmap as editable fields; the maker reads
 * it through, changes any part, and only confirming it reveals Make it.
 */

export type PlanGroupKey = 'purpose' | 'audience' | 'features' | 'look' | 'ideas';
export type PlanOptions = Record<PlanGroupKey, string[]>;
export type PlanRoadmap = { scope: string; features: string[]; look: string; steps: string[]; result: string };

export const PLAN_GROUPS: { key: PlanGroupKey; label: string }[] = [
  { key: 'purpose', label: 'onboarding:firstSession.plan.group.purpose' },
  { key: 'audience', label: 'onboarding:firstSession.plan.group.audience' },
  { key: 'features', label: 'onboarding:firstSession.plan.group.features' },
  { key: 'look', label: 'onboarding:firstSession.plan.group.look' },
  { key: 'ideas', label: 'onboarding:firstSession.plan.group.ideas' },
];

/** The same groups, exported as the spec's helper name. */
export const planGroups = PLAN_GROUPS;

/** Message ids for the fixed popular options, drawn when the bot cannot suggest. */
export const FALLBACK_OPTIONS: Record<PlanGroupKey, string[]> = {
  purpose: [
    'onboarding:firstSession.plan.fallback.purpose.1',
    'onboarding:firstSession.plan.fallback.purpose.2',
    'onboarding:firstSession.plan.fallback.purpose.3',
    'onboarding:firstSession.plan.fallback.purpose.4',
  ],
  audience: [
    'onboarding:firstSession.plan.fallback.audience.1',
    'onboarding:firstSession.plan.fallback.audience.2',
    'onboarding:firstSession.plan.fallback.audience.3',
    'onboarding:firstSession.plan.fallback.audience.4',
  ],
  features: [
    'onboarding:firstSession.plan.fallback.features.1',
    'onboarding:firstSession.plan.fallback.features.2',
    'onboarding:firstSession.plan.fallback.features.3',
    'onboarding:firstSession.plan.fallback.features.4',
    'onboarding:firstSession.plan.fallback.features.5',
  ],
  look: [
    'onboarding:firstSession.plan.fallback.look.1',
    'onboarding:firstSession.plan.fallback.look.2',
    'onboarding:firstSession.plan.fallback.look.3',
    'onboarding:firstSession.plan.fallback.look.4',
  ],
  ideas: [
    'onboarding:firstSession.plan.fallback.ideas.1',
    'onboarding:firstSession.plan.fallback.ideas.2',
    'onboarding:firstSession.plan.fallback.ideas.3',
    'onboarding:firstSession.plan.fallback.ideas.4',
  ],
};

type PreviewKind =
  | 'list' | 'map' | 'calendar' | 'comments' | 'search' | 'photo'
  | 'share' | 'person' | 'people' | 'chart' | 'clean' | 'playful'
  | 'phone' | 'calm' | 'sparkle' | 'board';

// Illustration rules: a keyword in the option's own words picks the closest
// preview; options in another language or without a keyword fall back to the
// group's own small rotation, so every suggested option still has one.
const PREVIEW_RULES: [RegExp, PreviewKind][] = [
  [/\b(photo|photos|image|images|picture|pictures|gallery|camera)\b/i, 'photo'],
  [/\b(share|sharing|link|links|invite|send)\b/i, 'share'],
  [/\b(summary|report|chart|charts|stats|statistics|weekly|progress|insight|insights|dashboard)\b/i, 'chart'],
  [/\b(calendar|event|events|schedule|scheduling|time|date|dates|reminder|reminders)\b/i, 'calendar'],
  [/\b(map|maps|location|locations|place|places|spot|spots|nearby|route|directions)\b/i, 'map'],
  [/\b(comment|comments|reaction|reactions|chat|message|messages|reply|replies|discussion)\b/i, 'comments'],
  [/\b(favorite|favorites|list|lists|track|tracker|collect|collection|checklist|todo|task|tasks|entry|entries|pin|pins|bookmark|bookmarks)\b/i, 'list'],
  [/\b(search|filter|filters|browse|sort)\b/i, 'search'],
  [/\b(just you|yourself|solo|personal|myself)\b/i, 'person'],
  [/\b(friend|friends|family|team|teams|club|clubs|group|groups|people|community|communities|member|members|audience|users|everyone)\b/i, 'people'],
  [/\b(clean|simple|minimal)\b/i, 'clean'],
  [/\b(bright|playful|fun|colorful)\b/i, 'playful'],
  [/\b(button|buttons|phone|phones|mobile|big|touch|accessible)\b/i, 'phone'],
  [/\b(calm|easy|quiet|soft|readable)\b/i, 'calm'],
  [/\b(board|kanban|grid)\b/i, 'board'],
  [/\b(idea|ideas|sparkle|suggest|surprise)\b/i, 'sparkle'],
];

const GROUP_PREVIEWS: Record<PlanGroupKey, PreviewKind[]> = {
  purpose: ['list', 'calendar', 'board', 'map'],
  audience: ['people', 'person', 'people', 'people'],
  features: ['list', 'comments', 'search', 'map', 'calendar', 'photo'],
  look: ['clean', 'playful', 'phone', 'calm'],
  ideas: ['photo', 'share', 'chart', 'sparkle'],
};

/** Which small example preview an option shows. Pure. */
export function previewKind(group: PlanGroupKey, value: string, index = 0): PreviewKind {
  for (const [rule, kind] of PREVIEW_RULES) {
    if (rule.test(value)) return kind;
  }
  const list = GROUP_PREVIEWS[group];
  return list[index % list.length];
}

const CELL = 'h-1.5 w-1.5 rounded-sm';

/** Small drawn previews of what each kind of option can look like. Pure HTML, no images. */
function PreviewArt({ kind }: { kind: PreviewKind }) {
  let art;
  switch (kind) {
    case 'map':
      art = (
        <span className="relative flex h-7 w-9 items-center justify-center overflow-hidden rounded-md bg-white dark:bg-zinc-900">
          <span className="absolute inset-x-1 top-3 h-px rotate-6 bg-zinc-300 dark:bg-zinc-600" />
          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-violet-200 dark:bg-violet-900">
            <span className="h-1.5 w-1.5 rounded-full bg-violet-500 dark:bg-violet-400" />
          </span>
        </span>
      );
      break;
    case 'calendar':
      art = (
        <span className="flex h-7 w-9 flex-col overflow-hidden rounded-md bg-white dark:bg-zinc-900">
          <span className="h-2 shrink-0 bg-violet-200 dark:bg-violet-900" />
          <span className="grid flex-1 grid-cols-3 content-center gap-0.5 p-1">
            <span className={`${CELL} bg-violet-500 dark:bg-violet-400`} />
            <span className={`${CELL} bg-zinc-200 dark:bg-zinc-700`} />
            <span className={`${CELL} bg-zinc-200 dark:bg-zinc-700`} />
            <span className={`${CELL} bg-zinc-200 dark:bg-zinc-700`} />
            <span className={`${CELL} bg-zinc-200 dark:bg-zinc-700`} />
            <span className={`${CELL} bg-zinc-200 dark:bg-zinc-700`} />
          </span>
        </span>
      );
      break;
    case 'comments':
      art = (
        <span className="flex h-7 w-9 flex-col justify-center gap-0.5 rounded-md bg-white p-1 dark:bg-zinc-900">
          <span className="flex w-5 items-center gap-0.5 self-start rounded-md bg-violet-200 px-1 py-1 dark:bg-violet-900">
            <span className="h-1 w-1 rounded-full bg-violet-500 dark:bg-violet-400" />
            <span className="h-1 w-1 rounded-full bg-violet-500 dark:bg-violet-400" />
            <span className="h-1 w-1 rounded-full bg-violet-500 dark:bg-violet-400" />
          </span>
          <span className="h-1 w-4 self-end rounded-full bg-zinc-200 dark:bg-zinc-700" />
        </span>
      );
      break;
    case 'search':
      art = (
        <span className="flex h-7 w-9 items-center justify-center rounded-md bg-white dark:bg-zinc-900">
          <span className="relative h-5 w-5">
            <span className="absolute left-0.5 top-0.5 h-3 w-3 rounded-full border-2 border-violet-500 dark:border-violet-400" />
            <span className="absolute bottom-0.5 right-0.5 h-0.5 w-2 -rotate-45 rounded-full bg-violet-500 dark:bg-violet-400" />
          </span>
        </span>
      );
      break;
    case 'photo':
      art = (
        <span className="flex h-7 w-9 items-center justify-center rounded-md bg-white dark:bg-zinc-900">
          <span className="relative h-5 w-7 overflow-hidden rounded bg-violet-200 dark:bg-violet-900">
            <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-violet-500 dark:bg-violet-400" />
            <span className="absolute -bottom-1 left-1 h-3 w-3 rotate-45 rounded-sm bg-violet-500 dark:bg-violet-400" />
            <span className="absolute -bottom-1 left-4 h-3 w-3 rotate-45 rounded-sm bg-violet-500 dark:bg-violet-400" />
          </span>
        </span>
      );
      break;
    case 'share':
      art = (
        <span className="flex h-7 w-9 items-center justify-center rounded-md bg-white dark:bg-zinc-900">
          <span className="relative h-5 w-7">
            <span className="absolute left-2 top-2 h-px w-3 bg-zinc-300 dark:bg-zinc-600" />
            <span className="absolute left-0.5 top-1.5 h-2 w-2 rounded-full bg-violet-500 dark:bg-violet-400" />
            <span className="absolute right-0.5 top-0 h-1.5 w-1.5 rounded-full bg-violet-200 dark:bg-violet-900" />
            <span className="absolute bottom-0 right-0.5 h-1.5 w-1.5 rounded-full bg-violet-200 dark:bg-violet-900" />
          </span>
        </span>
      );
      break;
    case 'person':
      art = (
        <span className="flex h-7 w-9 flex-col items-center justify-center rounded-md bg-white dark:bg-zinc-900">
          <span className="h-2.5 w-2.5 rounded-full bg-violet-200 dark:bg-violet-900" />
          <span className="mt-0.5 h-2 w-5 rounded-t-full bg-violet-500 dark:bg-violet-400" />
        </span>
      );
      break;
    case 'people':
      art = (
        <span className="flex h-7 w-9 items-end justify-center gap-0.5 rounded-md bg-white p-1 dark:bg-zinc-900">
          <span className="flex flex-col items-center">
            <span className="h-1.5 w-1.5 rounded-full bg-zinc-200 dark:bg-zinc-700" />
            <span className="h-1.5 w-2 rounded-t-full bg-zinc-200 dark:bg-zinc-700" />
          </span>
          <span className="flex flex-col items-center">
            <span className="h-2 w-2 rounded-full bg-violet-500 dark:bg-violet-400" />
            <span className="h-2 w-2.5 rounded-t-full bg-violet-500 dark:bg-violet-400" />
          </span>
          <span className="flex flex-col items-center">
            <span className="h-1.5 w-1.5 rounded-full bg-zinc-200 dark:bg-zinc-700" />
            <span className="h-1.5 w-2 rounded-t-full bg-zinc-200 dark:bg-zinc-700" />
          </span>
        </span>
      );
      break;
    case 'chart':
      art = (
        <span className="flex h-7 w-9 items-end justify-center gap-0.5 rounded-md bg-white p-1.5 dark:bg-zinc-900">
          <span className="h-2 w-1 rounded-sm bg-zinc-200 dark:bg-zinc-700" />
          <span className="h-4 w-1 rounded-sm bg-violet-500 dark:bg-violet-400" />
          <span className="h-3 w-1 rounded-sm bg-violet-200 dark:bg-violet-900" />
          <span className="h-1.5 w-1 rounded-sm bg-zinc-200 dark:bg-zinc-700" />
        </span>
      );
      break;
    case 'clean':
      art = (
        <span className="flex h-7 w-9 flex-col justify-center gap-1 rounded-md bg-white px-1.5 dark:bg-zinc-900">
          <span className="h-1 w-4 rounded-full bg-zinc-400 dark:bg-zinc-500" />
          <span className="h-0.5 w-6 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          <span className="h-0.5 w-5 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          <span className="h-1 w-2.5 rounded-full bg-violet-500 dark:bg-violet-400" />
        </span>
      );
      break;
    case 'playful':
      art = (
        <span className="flex h-7 w-9 items-center justify-center gap-0.5 rounded-md bg-white dark:bg-zinc-900">
          <span className="h-2.5 w-2.5 rounded-full bg-violet-500 dark:bg-violet-400" />
          <span className="h-3.5 w-3.5 rounded-full bg-violet-200 dark:bg-violet-900" />
          <span className="h-2 w-2 rounded-full bg-zinc-200 dark:bg-zinc-700" />
        </span>
      );
      break;
    case 'phone':
      art = (
        <span className="flex h-7 w-9 items-center justify-center">
          <span className="flex h-7 w-4 flex-col items-center justify-center gap-0.5 rounded-md bg-white dark:bg-zinc-900">
            <span className="h-0.5 w-2 rounded-full bg-zinc-300 dark:bg-zinc-600" />
            <span className="h-2 w-2.5 rounded-sm bg-violet-200 dark:bg-violet-900" />
            <span className="h-1 w-2.5 rounded-full bg-violet-500 dark:bg-violet-400" />
          </span>
        </span>
      );
      break;
    case 'calm':
      art = (
        <span className="flex h-7 w-9 flex-col justify-center gap-1 rounded-md bg-white px-1.5 dark:bg-zinc-900">
          <span className="h-1.5 w-6 rounded-sm bg-zinc-200 dark:bg-zinc-700" />
          <span className="h-0.5 w-6 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          <span className="h-0.5 w-4 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          <span className="h-1 w-3 rounded-full bg-violet-200 dark:bg-violet-900" />
        </span>
      );
      break;
    case 'sparkle':
      art = (
        <span className="flex h-7 w-9 items-center justify-center rounded-md bg-white dark:bg-zinc-900">
          <SparklesIcon className="h-4 w-4 text-violet-500 dark:text-violet-400" />
        </span>
      );
      break;
    case 'board':
      art = (
        <span className="grid h-7 w-9 grid-cols-2 grid-rows-2 gap-0.5 rounded-md bg-white p-1 dark:bg-zinc-900">
          <span className="rounded-sm bg-violet-200 dark:bg-violet-900" />
          <span className="row-span-2 rounded-sm bg-zinc-200 dark:bg-zinc-700" />
          <span className="rounded-sm bg-zinc-200 dark:bg-zinc-700" />
        </span>
      );
      break;
    default:
      art = (
        <span className="flex h-7 w-9 flex-col justify-center gap-1 rounded-md bg-white px-1.5 dark:bg-zinc-900">
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-sm bg-violet-200 dark:bg-violet-900" />
            <span className="h-1 flex-1 rounded-full bg-zinc-400 dark:bg-zinc-500" />
          </span>
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-sm bg-zinc-200 dark:bg-zinc-700" />
            <span className="h-1 flex-1 rounded-full bg-zinc-300 dark:bg-zinc-600" />
          </span>
        </span>
      );
  }
  return (
    <span
      data-plan-preview={kind}
      aria-hidden="true"
      className="flex h-10 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-zinc-100 dark:bg-zinc-800"
    >
      {art}
    </span>
  );
}

export function emptyPicks(): PlanOptions {
  return { purpose: [], audience: [], features: [], look: [], ideas: [] };
}

export function emptyRoadmap(): PlanRoadmap {
  return { scope: '', features: [], look: '', steps: [], result: '' };
}

/** Lines of text to a list of strings: trimmed, blanks dropped. Pure. */
export function roadmapFromText(text: string): string[] {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** A list of strings to lines of text. Pure. */
export function roadmapToText(lines: string[]): string {
  return (Array.isArray(lines) ? lines : []).join('\n');
}

/** Whether every part of a roadmap is blank. Pure. */
export function planIsEmpty(roadmap: PlanRoadmap | null | undefined): boolean {
  if (!roadmap) return true;
  return !roadmap.scope.trim()
    && !roadmap.features.some((line) => line.trim())
    && !roadmap.look.trim()
    && !roadmap.steps.some((line) => line.trim())
    && !roadmap.result.trim();
}

const OWN_BOX = 'mt-4 block w-full resize-none rounded-xl border-0 bg-white px-3 py-2.5 text-[17px] leading-[22px] text-zinc-900 placeholder-zinc-500 shadow-[inset_0_0_0_1px_var(--app-sheet-line)] focus:shadow-[inset_0_0_0_2px_var(--accent),0_0_0_4px_rgba(10,110,224,0.15)] focus:outline-none dark:bg-zinc-900 dark:text-zinc-100';
const FIELD = 'px-4 pt-3 pb-2 [&:not(:last-child)]:border-b [&:not(:last-child)]:border-zinc-200 dark:[&:not(:last-child)]:border-zinc-800';
const LABEL = 'block text-[13px] text-zinc-500 dark:text-zinc-400';
const AREA = 'block w-full resize-none border-0 bg-transparent px-0 pb-1 pt-2 text-[17px] leading-[22px] text-zinc-900 focus:outline-none dark:text-zinc-100';

export function PlanPicks({
  options, picks, onToggle, own, onOwn, busy = false,
}: {
  /** null draws the fixed translated list; an object (possibly all empty arrays) draws the bot's suggestions. */
  options: PlanOptions | null;
  picks: PlanOptions;
  onToggle: (group: PlanGroupKey, value: string) => void;
  own: string;
  onOwn: (next: string) => void;
  busy?: boolean;
}) {
  const t = useMessages('onboarding');
  const groups = PLAN_GROUPS
    .map((group) => ({
      ...group,
      values: options ? options[group.key] : FALLBACK_OPTIONS[group.key].map((id) => t(id)),
    }))
    .filter((group) => group.values.length > 0);
  return (
    <div data-make-plan-picks="">
      {groups.map((group) => (
        <div key={group.key}>
          <p className={group.key === 'ideas'
            ? 'mt-4 flex items-center gap-1.5 pb-2 text-[13px] font-semibold text-violet-700 dark:text-violet-400'
            : 'mt-4 pb-2 text-[13px] text-zinc-500 dark:text-zinc-400'}>
            {group.key === 'ideas' ? <SparklesIcon className="h-3.5 w-3.5" aria-hidden="true" /> : null}
            {t(group.label)}
          </p>
          <div className="grid gap-1.5 sm:grid-cols-2" role="group" aria-label={t(group.label)}>
            {group.values.map((value, index) => {
              const on = picks[group.key].includes(value);
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={on}
                  disabled={busy}
                  data-plan-option={`${group.key}:${value}`}
                  onClick={() => onToggle(group.key, value)}
                  className={`flex min-h-12 items-center gap-2.5 rounded-2xl bg-white p-1.5 pe-3 text-start text-[14px] font-medium leading-[1.25] text-zinc-900 transition-colors hover:bg-zinc-50 disabled:opacity-60 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800 ${on ? 'shadow-[inset_0_0_0_2px_var(--accent)]' : 'shadow-[inset_0_0_0_1px_var(--app-sheet-line)]'}`}
                >
                  <PreviewArt kind={previewKind(group.key, value, index)} />
                  <span className="min-w-0 flex-1">{value}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <label htmlFor="make-plan-own" className="block">
        <span className="sr-only">{t('onboarding:firstSession.plan.addOwnLabel')}</span>
        <textarea
          id="make-plan-own"
          rows={2}
          maxLength={1000}
          value={own}
          disabled={busy}
          onChange={(e) => onOwn(e.target.value)}
          placeholder={t('onboarding:firstSession.plan.addOwn')}
          className={OWN_BOX}
        />
      </label>
    </div>
  );
}

export function PlanReview({
  roadmap, onChange, readOnly = false,
}: {
  roadmap: PlanRoadmap;
  onChange: (next: PlanRoadmap) => void;
  readOnly?: boolean;
}) {
  const t = useMessages('onboarding');
  const [featureText, setFeatureText] = useState(() => roadmapToText(roadmap.features));
  const [stepText, setStepText] = useState(() => roadmapToText(roadmap.steps));
  // A new roadmap from the picks (the component remounts on the way back,
  // but guard against a replaced prop all the same).
  useEffect(() => {
    if (roadmapFromText(featureText).join('\n') !== roadmap.features.join('\n')) {
      setFeatureText(roadmapToText(roadmap.features));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roadmap.features]);
  useEffect(() => {
    if (roadmapFromText(stepText).join('\n') !== roadmap.steps.join('\n')) {
      setStepText(roadmapToText(roadmap.steps));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roadmap.steps]);
  return (
    <div data-make-plan-review="" className="mt-4 overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
      <div className={FIELD}>
        <label htmlFor="make-plan-scope" className={LABEL}>{t('onboarding:firstSession.plan.roadmap.scope')}</label>
        <textarea
          id="make-plan-scope"
          rows={3}
          maxLength={600}
          readOnly={readOnly}
          value={roadmap.scope}
          onChange={(e) => onChange({ ...roadmap, scope: e.target.value })}
          className={AREA}
        />
      </div>
      <div className={FIELD}>
        <label htmlFor="make-plan-features" className={LABEL}>
          {t('onboarding:firstSession.plan.roadmap.features')} · {t('onboarding:firstSession.plan.roadmap.perLine')}
        </label>
        <textarea
          id="make-plan-features"
          rows={4}
          maxLength={1800}
          readOnly={readOnly}
          value={featureText}
          onChange={(e) => {
            setFeatureText(e.target.value);
            onChange({ ...roadmap, features: roadmapFromText(e.target.value).slice(0, 10) });
          }}
          className={AREA}
        />
      </div>
      <div className={FIELD}>
        <label htmlFor="make-plan-look" className={LABEL}>{t('onboarding:firstSession.plan.roadmap.look')}</label>
        <textarea
          id="make-plan-look"
          rows={2}
          maxLength={400}
          readOnly={readOnly}
          value={roadmap.look}
          onChange={(e) => onChange({ ...roadmap, look: e.target.value })}
          className={AREA}
        />
      </div>
      <div className={FIELD}>
        <label htmlFor="make-plan-steps" className={LABEL}>
          {t('onboarding:firstSession.plan.roadmap.steps')} · {t('onboarding:firstSession.plan.roadmap.perLine')}
        </label>
        <textarea
          id="make-plan-steps"
          rows={3}
          maxLength={1300}
          readOnly={readOnly}
          value={stepText}
          onChange={(e) => {
            setStepText(e.target.value);
            onChange({ ...roadmap, steps: roadmapFromText(e.target.value).slice(0, 8) });
          }}
          className={AREA}
        />
      </div>
      <div className={FIELD}>
        <label htmlFor="make-plan-result" className={LABEL}>{t('onboarding:firstSession.plan.roadmap.result')}</label>
        <textarea
          id="make-plan-result"
          rows={3}
          maxLength={400}
          readOnly={readOnly}
          value={roadmap.result}
          onChange={(e) => onChange({ ...roadmap, result: e.target.value })}
          className={AREA}
        />
      </div>
    </div>
  );
}
