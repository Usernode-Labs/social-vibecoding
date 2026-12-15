import { useEffect, useState } from 'react';

import { Chip } from '@/components/ui/chip';
import { SparklesIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';

/**
 * #7838: Create plan's two steps on "What do you want to make?".
 *
 * PlanPicks draws the suggestion groups made for the idea (or the fixed
 * translated list when AI is unavailable) as selectable chips, plus one box
 * for the maker's own words. Anything left untapped is skipped.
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
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t(group.label)}>
            {group.values.map((value) => {
              const on = picks[group.key].includes(value);
              return (
                <Chip
                  key={value}
                  size="bar"
                  selected={on}
                  disabled={busy}
                  data-plan-option={`${group.key}:${value}`}
                  onClick={() => onToggle(group.key, value)}
                  className={on ? 'px-3' : 'px-3 shadow-[inset_0_0_0_1px_var(--app-sheet-line)]'}
                >
                  {value}
                </Chip>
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
