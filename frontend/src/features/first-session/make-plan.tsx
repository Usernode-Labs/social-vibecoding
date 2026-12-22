/**
 * #7838: the optional Create plan step under Make it, opened only from
 * Create for a project Homeroom bot builds.
 *
 * Two views in one place, inside the make screen's form:
 *   - options: suggestions made for the idea in five groups (purpose,
 *     audience, features, look, ideas), each a selectable card with a drawn
 *     preview, a box for the maker's own wishes, Write my plan and Skip the
 *     plan. With no model (staging, or any failure) the same groups show a
 *     fixed translated list of popular options.
 *   - plan: the five-part roadmap (Scope, Core features, Look and feel,
 *     Build order, Expected outcome) in an editable box. Confirm plan shows
 *     Plan confirmed with Edit, and Make it appears; editing clears the
 *     confirmation again. Skip the plan closes the step with nothing sent.
 *
 * The plan lives only on the screen until Make it sends it with the brief:
 * no database change, and closing or skipping drops it.
 */

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

import { useMessages } from '../../lib/i18n/react';
import { getLanguage, t as translate } from '../../lib/i18n/runtime';
import { PlanPreview, previewKindOf, type PreviewKind } from './plan-previews';

export type PlanGroup = 'purpose' | 'audience' | 'features' | 'look' | 'ideas';
export type PlanOption = { label: string; preview: PreviewKind };
export type PlanPicks = Record<PlanGroup, string[]>;

export const PLAN_GROUPS: readonly PlanGroup[] = ['purpose', 'audience', 'features', 'look', 'ideas'];

/** The heading of each group, as whole message ids. */
export const GROUP_TITLE = {
  purpose: 'onboarding:firstSession.plan.group.purpose',
  audience: 'onboarding:firstSession.plan.group.audience',
  features: 'onboarding:firstSession.plan.group.features',
  look: 'onboarding:firstSession.plan.group.look',
  ideas: 'onboarding:firstSession.plan.group.ideas',
} as const;

/** The heading of each part of the plan, as whole message ids. */
const PLAN_HEADING = {
  scope: 'onboarding:firstSession.plan.heading.scope',
  features: 'onboarding:firstSession.plan.heading.features',
  look: 'onboarding:firstSession.plan.heading.look',
  order: 'onboarding:firstSession.plan.heading.order',
  outcome: 'onboarding:firstSession.plan.heading.outcome',
} as const;

/**
 * The fixed list of popular options, in the maker's language, shown when
 * suggestions cannot be made (no model, or any failure). Labels are message
 * ids, written whole so the language inventory can check they exist.
 */
export const FALLBACK_OPTIONS: Record<PlanGroup, readonly { label: string; preview: PreviewKind }[]> = {
  purpose: [
    { label: 'onboarding:firstSession.plan.fallback.purpose.track', preview: 'list' },
    { label: 'onboarding:firstSession.plan.fallback.purpose.share', preview: 'people' },
    { label: 'onboarding:firstSession.plan.fallback.purpose.plan', preview: 'calendar' },
    { label: 'onboarding:firstSession.plan.fallback.purpose.play', preview: 'game' },
  ],
  audience: [
    { label: 'onboarding:firstSession.plan.fallback.audience.justMe', preview: 'person' },
    { label: 'onboarding:firstSession.plan.fallback.audience.friends', preview: 'people' },
    { label: 'onboarding:firstSession.plan.fallback.audience.team', preview: 'chat' },
    { label: 'onboarding:firstSession.plan.fallback.audience.anyone', preview: 'star' },
  ],
  features: [
    { label: 'onboarding:firstSession.plan.fallback.features.lists', preview: 'list' },
    { label: 'onboarding:firstSession.plan.fallback.features.calendar', preview: 'calendar' },
    { label: 'onboarding:firstSession.plan.fallback.features.map', preview: 'map' },
    { label: 'onboarding:firstSession.plan.fallback.features.photos', preview: 'photos' },
  ],
  look: [
    { label: 'onboarding:firstSession.plan.fallback.look.clean', preview: 'palette' },
    { label: 'onboarding:firstSession.plan.fallback.look.bold', preview: 'palette' },
    { label: 'onboarding:firstSession.plan.fallback.look.playful', preview: 'spark' },
    { label: 'onboarding:firstSession.plan.fallback.look.dark', preview: 'phone' },
  ],
  ideas: [
    { label: 'onboarding:firstSession.plan.fallback.ideas.phones', preview: 'phone' },
    { label: 'onboarding:firstSession.plan.fallback.ideas.share', preview: 'chat' },
    { label: 'onboarding:firstSession.plan.fallback.ideas.leaderboard', preview: 'chart' },
    { label: 'onboarding:firstSession.plan.fallback.ideas.aiHelper', preview: 'spark' },
  ],
};

/** The empty five-group picks record. */
function emptyPicks(): Record<PlanGroup, Set<string>> {
  return { purpose: new Set(), audience: new Set(), features: new Set(), look: new Set(), ideas: new Set() };
}

/** The first sentence of the idea, for the fallback plan's Scope line. Pure. */
export function firstSentenceOf(text: string): string {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const match = flat.match(/^.+?[.!?](?=\s|$)/);
  return (match ? match[0] : flat).trim();
}

export type RoadmapPicks = Partial<Record<PlanGroup, readonly string[]>>;

/**
 * A plan built from the maker's picks and words when the model cannot write
 * one: the same five translated headings, in order. Scope gets the idea's
 * first sentence plus the purpose and audience picks; Core features gets the
 * features and extra ideas; Look and feel the look picks; Build order lists
 * the features in pick order; Expected outcome is a fixed translated line.
 * Pure given the runtime's English.
 */
export function fallbackRoadmap(picks: RoadmapPicks, own: string, brief: string): string {
  const list = (group: PlanGroup) => (Array.isArray(picks?.[group]) ? picks[group].filter((s) => typeof s === 'string' && s.trim()) : []);
  const purpose = list('purpose');
  const audience = list('audience');
  const features = list('features');
  const look = list('look');
  const ideas = list('ideas');
  const scopeParts = [firstSentenceOf(brief), ...purpose, ...audience];
  if (own.trim()) scopeParts.push(own.trim());
  const sections: [string, string[]][] = [
    [PLAN_HEADING.scope, scopeParts.filter(Boolean)],
    [PLAN_HEADING.features, [...features, ...ideas]],
    [PLAN_HEADING.look, look],
    [PLAN_HEADING.order, [...features, ...ideas]],
    [PLAN_HEADING.outcome, [translate('onboarding:firstSession.plan.outcomeFallback')]],
  ];
  return sections
    .map(([heading, lines]) => [translate(heading), ...lines].join('\n'))
    .join('\n\n');
}

/** The options a reply's group can hold, or null when the reply has none. */
function readGroups(raw: unknown): Record<PlanGroup, PlanOption[]> | null {
  if (!raw || typeof raw !== 'object') return null;
  const groups = raw as Record<string, unknown>;
  const out = {} as Record<PlanGroup, PlanOption[]>;
  for (const group of PLAN_GROUPS) {
    const list = groups[group];
    if (!Array.isArray(list)) continue;
    const options: PlanOption[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const value = item as { label?: unknown; preview?: unknown };
      if (typeof value.label !== 'string' || !value.label.trim()) continue;
      options.push({ label: value.label.trim().slice(0, 80), preview: previewKindOf(typeof value.preview === 'string' ? value.preview : null) });
    }
    if (options.length >= 2) out[group] = options.slice(0, 5);
  }
  return PLAN_GROUPS.every((group) => (out[group]?.length ?? 0) >= 2) ? out : null;
}

const CARD = 'flex min-h-11 items-center gap-2.5 rounded-2xl bg-white px-2.5 py-2 text-start text-[14px] font-semibold leading-tight text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100';
const CARD_ON = 'bg-violet-50 shadow-[inset_0_0_0_2px_var(--accent)] dark:bg-violet-950';
const CARD_OFF = 'shadow-[inset_0_0_0_1px_var(--app-sheet-line)]';
const GROUP_HEADING = 'mt-4 pb-1.5 text-[13px] text-zinc-500 dark:text-zinc-400';
const FIELD_BOX = 'mt-4 overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900';
const LABEL = 'block text-[13px] text-zinc-500 dark:text-zinc-400';
const PILL = 'mt-6 flex w-full items-center justify-center rounded-full bg-violet-600 px-5 py-3 text-[17px] font-semibold text-white';
const LINK = 'inline-flex min-h-11 min-w-11 items-center justify-center px-2 text-[13px] font-medium text-violet-700 hover:underline dark:text-violet-400';
const TEXT_AREA = 'mt-2 w-full resize-none border-0 bg-transparent px-0 pb-1 pt-0 text-[17px] text-zinc-900 placeholder-zinc-500 focus:outline-none dark:text-zinc-100';
const PLAN_AREA = 'mt-2 w-full resize-y border-0 bg-transparent px-0 pb-1 pt-0 text-[15px] leading-[21px] text-zinc-900 focus:outline-none dark:text-zinc-100';

export function MakePlan({
  brief, name, busy, step, onStep, plan, setPlan, confirmed, setConfirmed, onSkip, maxPlanChars = 3600, children,
}: {
  brief: string;
  name: string;
  busy: boolean;
  step: 'options' | 'plan';
  onStep: (step: 'options' | 'plan') => void;
  plan: string;
  setPlan: (next: string) => void;
  confirmed: boolean;
  setConfirmed: (next: boolean) => void;
  onSkip: () => void;
  maxPlanChars?: number;
  /** The Make it button, shown once the plan is confirmed (in the make screen). */
  children?: ReactNode;
}) {
  const t = useMessages('onboarding');
  const [loading, setLoading] = useState(true);
  const [groups, setGroups] = useState<Record<PlanGroup, PlanOption[]> | null>(null);
  const [picks, setPicks] = useState<Record<PlanGroup, Set<string>>>(emptyPicks);
  const [own, setOwn] = useState('');
  const [writing, setWriting] = useState(false);
  const seq = useRef(0);
  const mounted = useRef(true);

  const fallbackGroups = useCallback((): Record<PlanGroup, PlanOption[]> => {
    const out = {} as Record<PlanGroup, PlanOption[]>;
    for (const group of PLAN_GROUPS) {
      out[group] = FALLBACK_OPTIONS[group].map((option) => ({ label: t(option.label), preview: option.preview }));
    }
    return out;
  }, [t]);

  useEffect(() => {
    const mine = ++seq.current;
    let alive = true;
    setLoading(true);
    (async () => {
      try {
        const res = await fetch('/api/apps/plan-options', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ brief: brief.slice(0, 4000), name: name.slice(0, 60), language: getLanguage() }),
        });
        const data = (res.ok ? await res.json() : {}) as { groups?: unknown };
        if (!alive || mine !== seq.current) return;
        const read = readGroups(data.groups);
        setGroups(read ?? fallbackGroups());
      } catch {
        if (!alive || mine !== seq.current) return;
        setGroups(fallbackGroups());
      } finally {
        if (alive && mine === seq.current) setLoading(false);
      }
    })();
    return () => { alive = false; seq.current++; };
    // Only once, for the idea the screen opened the step with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; seq.current++; };
  }, []);

  const toggle = (group: PlanGroup, label: string) => {
    if (busy) return;
    setPicks((prev) => {
      const next = { ...prev, [group]: new Set(prev[group]) };
      if (next[group].has(label)) next[group].delete(label);
      else next[group].add(label);
      return next;
    });
  };

  const writePlan = useCallback(async () => {
    if (writing || busy) return;
    const picked: PlanPicks = {
      purpose: [...picks.purpose],
      audience: [...picks.audience],
      features: [...picks.features],
      look: [...picks.look],
      ideas: [...picks.ideas],
    };
    const mine = ++seq.current;
    setWriting(true);
    try {
      const res = await fetch('/api/apps/plan-roadmap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          brief: brief.slice(0, 4000),
          name: name.slice(0, 60),
          language: getLanguage(),
          picks: picked,
          own: own.slice(0, 600),
        }),
      });
      const data = (res.ok ? await res.json() : {}) as { plan?: unknown };
      if (!mounted.current || mine !== seq.current) return;
      const written = typeof data.plan === 'string' && data.plan.trim() ? data.plan.trim() : null;
      setPlan(written ?? fallbackRoadmap(picked, own, brief));
      setConfirmed(false);
      onStep('plan');
    } catch {
      if (!mounted.current || mine !== seq.current) return;
      setPlan(fallbackRoadmap(picked, own, brief));
      setConfirmed(false);
      onStep('plan');
    } finally {
      if (mounted.current) setWriting(false);
    }
  }, [writing, busy, picks, brief, name, own, setPlan, setConfirmed, onStep]);

  if (step === 'plan') {
    return (
      <div data-make-plan="plan" className="mt-6">
        <div className="text-center">
          <h2 className="text-[22px] font-extrabold leading-tight">{t('onboarding:firstSession.plan.planTitle')}</h2>
          <p className="mt-1 text-[15px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.planIntro')}</p>
        </div>
        <div className={FIELD_BOX}>
          <div className="px-4 pb-3 pt-3">
            <label htmlFor="make-plan-text" className={LABEL}>{t('onboarding:firstSession.plan.planLabel')}</label>
            <textarea
              id="make-plan-text"
              data-plan-text=""
              rows={12}
              maxLength={Math.max(500, maxPlanChars)}
              value={plan}
              disabled={busy}
              onChange={(e) => {
                setPlan(e.target.value);
                setConfirmed(false);
              }}
              className={PLAN_AREA}
            />
          </div>
        </div>
        {confirmed ? (
          <p className="mt-3 flex items-center gap-2 px-1 text-[14px] text-zinc-600 dark:text-zinc-300">
            <b className="font-semibold text-zinc-900 dark:text-zinc-100">{t('onboarding:firstSession.plan.confirmed')}</b>
            <span aria-hidden="true">·</span>
            <Button
              type="button"
              variant="unstyled"
              size="none"
              ink="none"
              data-plan-edit=""
              disabled={busy}
              onClick={() => setConfirmed(false)}
              className={LINK}
            >
              {t('onboarding:firstSession.plan.edit')}
            </Button>
          </p>
        ) : (
          <Button
            type="button"
            data-plan-confirm=""
            disabled={busy || !plan.trim()}
            layout="full"
            variant="pillAccent"
            size="pillLg"
            ink="solidLate"
            className={PILL}
            onClick={() => setConfirmed(true)}
          >
            {t('onboarding:firstSession.plan.confirm')}
          </Button>
        )}
        {confirmed ? children : null}
        <p className="mt-3 text-center">
          <Button type="button" variant="unstyled" size="none" ink="none" data-plan-skip="" disabled={busy} onClick={onSkip} className={LINK}>
            {t('onboarding:firstSession.plan.skip')}
          </Button>
        </p>
      </div>
    );
  }

  const shown = loading && !groups ? null : (groups ?? fallbackGroups());
  return (
    <div data-make-plan="options" className="mt-6">
      <div className="text-center">
        <h2 className="text-[22px] font-extrabold leading-tight">{t('onboarding:firstSession.plan.title')}</h2>
        <p className="mt-1 text-[15px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.intro')}</p>
      </div>
      {loading ? (
        <p data-plan-loading="" className="mt-4 text-[14px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.loading')}</p>
      ) : null}
      {PLAN_GROUPS.map((group) => (
        <section key={group} data-plan-group={group}>
          <p className={GROUP_HEADING}>{t(GROUP_TITLE[group])}</p>
          <div className="grid grid-cols-2 gap-2">
            {(shown ? shown[group] : []).map((option) => {
              const on = picks[group].has(option.label);
              return (
                <Button
                  key={option.label}
                  type="button"
                  variant="unstyled"
                  size="none"
                  ink="none"
                  aria-pressed={on}
                  data-plan-option={group}
                  disabled={busy}
                  onClick={() => toggle(group, option.label)}
                  className={`${CARD} ${on ? CARD_ON : CARD_OFF}`}
                >
                  <PlanPreview kind={option.preview} />
                  <span className="min-w-0 flex-1">{option.label}</span>
                </Button>
              );
            })}
          </div>
        </section>
      ))}
      <div className={FIELD_BOX}>
        <div className="px-4 pb-2 pt-3">
          <label htmlFor="make-plan-own" className={LABEL}>{t('onboarding:firstSession.plan.ownLabel')}</label>
          <textarea
            id="make-plan-own"
            data-plan-own=""
            rows={2}
            maxLength={600}
            value={own}
            disabled={busy}
            onChange={(e) => setOwn(e.target.value)}
            placeholder={t('onboarding:firstSession.plan.ownPlaceholder')}
            className={TEXT_AREA}
          />
        </div>
      </div>
      <Button
        type="button"
        data-plan-write=""
        disabled={busy || writing}
        layout="full"
        variant="pillAccent"
        size="pillLg"
        ink="solidLate"
        className={PILL}
        onClick={() => void writePlan()}
      >
        {writing ? t('onboarding:firstSession.plan.writing') : t('onboarding:firstSession.plan.write')}
      </Button>
      <p className="mt-3 text-center">
        <Button type="button" variant="unstyled" size="none" ink="none" data-plan-skip="" disabled={busy} onClick={onSkip} className={LINK}>
          {t('onboarding:firstSession.plan.skip')}
        </Button>
      </p>
    </div>
  );
}
