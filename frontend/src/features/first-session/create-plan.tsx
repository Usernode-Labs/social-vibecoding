/**
 * The optional "Create plan" step on the make screen (#7838, ./make.tsx).
 *
 * Opened from the quiet "Create plan (advanced)" link under Make it, in the
 * Create flow only and only when Homeroom bot will build the project. It
 * asks POST /api/apps/plan for suggestions in five groups, lets the maker
 * pick any number of them, add their own words or press Skip, then writes a
 * five-part roadmap they can edit and confirm. Only after Confirm plan is
 * Make it shown, and pressing it sends the confirmed plan with the create
 * request.
 *
 * Every failure falls back to the fixed translated list (./plan-fallback.ts)
 * so the step never dead-ends on a model outage. A request sequence ref drops
 * late replies after leaving or changing the idea.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

import { useMessages } from '../../lib/i18n/react';
import {
  PLAN_GROUP_LABELS,
  PLAN_GROUP_ORDER,
  PLAN_OPTION_MAX,
  PLAN_OPTION_MIN,
  PLAN_OWN_MAX,
  PLAN_PICKS_MAX,
  PLAN_PREVIEW_KINDS,
  PLAN_SECTION_KEYS,
  PLAN_SECTION_LABELS,
  PLAN_SECTION_MAX,
  PLAN_LABEL_MAX,
  composeFallbackRoadmap,
  composePlanText,
  planFallbackGroups,
  type PlanGroup,
  type PlanOption,
  type PlanPreviewKind,
  type PlanSections,
  type PlanState,
} from './plan-fallback';

const TILE = 'relative flex items-center gap-2.5 rounded-2xl bg-white px-3 py-2.5 text-start dark:bg-zinc-900';
const TILE_ON = 'shadow-[inset_0_0_0_2px_var(--accent)]';
const TILE_OFF = 'shadow-[inset_0_0_0_1px_var(--app-sheet-line)]';
const FIELD = 'px-4 pt-3 pb-2 [&:not(:last-child)]:border-b [&:not(:last-child)]:border-zinc-200 dark:[&:not(:last-child)]:border-zinc-800';
const LABEL = 'block text-[13px] text-zinc-500 dark:text-zinc-400';
const INPUT = 'mt-2 w-full resize-none border-0 bg-transparent px-0 pb-1 pt-0 text-[17px] leading-[22px] text-zinc-900 placeholder-zinc-500 focus:outline-none dark:text-zinc-100';
const QUIET = 'text-[13px] font-medium text-violet-700 hover:underline disabled:opacity-50 dark:text-violet-400';

const VIOLET_BG = '#eef2ff';
const VIOLET_DARK = '#7c3aed';
const VIOLET_MID = '#a78bfa';
const VIOLET_LIGHT = '#c4b5fd';
const BLUE_BG = '#e6f0fd';
const BLUE_DARK = '#1f5fbf';
const BLUE_MID = '#7db8e4';
const BLUE_LIGHT = '#b4dff8';

function PreviewShapes({ kind }: { kind: PlanPreviewKind }) {
  if (kind === 'map') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={VIOLET_BG} />
        <path d="M8 30c8-6 16 6 24 0s16 6 24 0" fill="none" stroke={VIOLET_DARK} strokeWidth="3" strokeLinecap="round" />
        <circle cx="48" cy="13" r="5" fill={VIOLET_MID} />
      </g>
    );
  }
  if (kind === 'notes') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={BLUE_BG} />
        <rect x="10" y="10" width="16" height="24" rx="3" fill={BLUE_MID} />
        <rect x="32" y="10" width="16" height="24" rx="3" fill={BLUE_LIGHT} />
        <path d="M14 20h8M36 20h8" stroke={BLUE_DARK} strokeWidth="2" strokeLinecap="round" />
      </g>
    );
  }
  if (kind === 'people') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={VIOLET_BG} />
        <circle cx="22" cy="17" r="6" fill={VIOLET_MID} />
        <circle cx="42" cy="17" r="6" fill={VIOLET_LIGHT} />
        <path d="M10 35c2-7 8-10 12-10s10 3 12 10M30 35c2-7 8-10 12-10s10 3 12 10" fill="none" stroke={VIOLET_DARK} strokeWidth="3" strokeLinecap="round" />
      </g>
    );
  }
  if (kind === 'person') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={BLUE_BG} />
        <circle cx="32" cy="18" r="8" fill={BLUE_MID} />
        <path d="M16 36c4-8 10-11 16-11s12 3 16 11" fill="none" stroke={BLUE_DARK} strokeWidth="3" strokeLinecap="round" />
      </g>
    );
  }
  if (kind === 'pin') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={VIOLET_BG} />
        <circle cx="16" cy="22" r="4" fill={VIOLET_DARK} />
        <circle cx="48" cy="22" r="4" fill={VIOLET_DARK} />
        <path d="M16 22h32M26 12v20M38 12v20" stroke={VIOLET_MID} strokeWidth="2" />
      </g>
    );
  }
  if (kind === 'list') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={BLUE_BG} />
        <path d="M12 13h40M12 22h30M12 31h36" stroke={BLUE_DARK} strokeWidth="3" strokeLinecap="round" />
      </g>
    );
  }
  if (kind === 'dots') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={VIOLET_BG} />
        <circle cx="18" cy="22" r="7" fill={VIOLET_DARK} />
        <circle cx="34" cy="16" r="6" fill={VIOLET_MID} />
        <circle cx="46" cy="28" r="6" fill={VIOLET_LIGHT} />
      </g>
    );
  }
  if (kind === 'lines') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={BLUE_BG} />
        <rect x="10" y="10" width="44" height="6" rx="3" fill={BLUE_LIGHT} />
        <rect x="10" y="20" width="30" height="6" rx="3" fill={BLUE_MID} />
        <rect x="10" y="30" width="38" height="6" rx="3" fill={BLUE_LIGHT} />
      </g>
    );
  }
  if (kind === 'star') {
    return (
      <g>
        <rect width="64" height="44" rx="8" fill={VIOLET_BG} />
        <path d="M32 9l4 10 11 1-8 7 2 11-9-6-9 6 2-11-8-7 11-1z" fill={VIOLET_DARK} />
      </g>
    );
  }
  return (
    <g>
      <rect width="64" height="44" rx="8" fill={BLUE_BG} />
      <rect x="12" y="12" width="16" height="20" rx="3" fill={BLUE_MID} />
      <path d="M38 16h14M38 24h14M38 32h10" stroke={BLUE_DARK} strokeWidth="3" strokeLinecap="round" />
    </g>
  );
}

/** A small drawn preview beside each suggested option, in the app's palette. */
export function PlanPreview({ kind }: { kind: PlanPreviewKind }) {
  return (
    <span className="app-icon-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-xl" aria-hidden="true">
      <svg viewBox="0 0 64 44" width="44" height="30" aria-hidden="true">
        <PreviewShapes kind={kind} />
      </svg>
    </span>
  );
}

/** The server's suggestions, accepted only when all five groups are sound; else null. Pure. */
export function normalizeClientGroups(raw: unknown): PlanGroup[] | null {
  if (!Array.isArray(raw)) return null;
  const byKey = new Map<string, unknown>();
  for (const item of raw) {
    if (item && typeof item === 'object' && typeof (item as { key?: unknown }).key === 'string') {
      byKey.set((item as { key: string }).key, item);
    }
  }
  const out: PlanGroup[] = [];
  for (const key of PLAN_GROUP_ORDER) {
    const rawGroup = byKey.get(key) as { options?: unknown } | undefined;
    if (!rawGroup || !Array.isArray(rawGroup.options)) return null;
    if (rawGroup.options.length < PLAN_OPTION_MIN || rawGroup.options.length > PLAN_OPTION_MAX) return null;
    const options: PlanOption[] = [];
    for (let i = 0; i < rawGroup.options.length; i++) {
      const item = rawGroup.options[i] as { label?: unknown; preview?: unknown } | null;
      if (!item || typeof item.label !== 'string' || !item.label.trim()) return null;
      const preview = typeof item.preview === 'string' && (PLAN_PREVIEW_KINDS as readonly string[]).includes(item.preview)
        ? item.preview as PlanPreviewKind : null;
      if (!preview) return null;
      const label = item.label.replace(/\s+/g, ' ').trim().slice(0, PLAN_LABEL_MAX).trim();
      options.push({ key: `${key}:${i}`, label, preview });
    }
    out.push({ key, labelId: PLAN_GROUP_LABELS[key], options });
  }
  return out;
}

/** The server's roadmap, accepted only when all five sections are present; else null. Pure. */
export function normalizeClientSections(raw: unknown): PlanSections | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out = {} as PlanSections;
  for (const key of PLAN_SECTION_KEYS) {
    if (typeof obj[key] !== 'string') return null;
    const value = obj[key].trim().slice(0, PLAN_SECTION_MAX).trim();
    if (!value) return null;
    out[key] = value;
  }
  return out;
}

export function CreatePlan({
  className, brief, plan, onPlanChange, onBack, onMake, busy, error, blocked, allowance,
}: {
  className: string;
  brief: string;
  plan: PlanState;
  onPlanChange: (next: PlanState) => void;
  onBack: () => void;
  onMake: (planText: string) => void | Promise<void>;
  busy: boolean;
  error: string | null;
  blocked: boolean;
  allowance?: ReactNode;
}) {
  const t = useMessages('onboarding');
  const [groups, setGroups] = useState<PlanGroup[] | null>(null);
  const [loadingGroups, setLoadingGroups] = useState(true);
  const [writingPlan, setWritingPlan] = useState(false);
  const [stage, setStage] = useState<'pick' | 'review'>(plan.sections ? 'review' : 'pick');
  const groupSeq = useRef(0);
  const writeSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      groupSeq.current++;
      writeSeq.current++;
    };
  }, []);

  // Suggestions for this idea: one request per brief. A late reply after the
  // idea changed or the step closed is dropped, and any failure falls back to
  // the fixed translated groups.
  useEffect(() => {
    const seq = ++groupSeq.current;
    // A roadmap reply for the previous idea is no longer wanted either.
    writeSeq.current++;
    let cancelled = false;
    setLoadingGroups(true);
    void (async () => {
      let next: PlanGroup[] | null = null;
      try {
        const res = await fetch('/api/apps/plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ stage: 'suggestions', brief }),
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as { suggestions?: unknown };
          next = normalizeClientGroups(data.suggestions);
        }
      } catch {
        next = null;
      }
      if (cancelled || !mounted.current || seq !== groupSeq.current) return;
      setGroups(next || planFallbackGroups());
      setLoadingGroups(false);
    })();
    return () => {
      cancelled = true;
      groupSeq.current++;
    };
  }, [brief]);

  // Changing the idea starts over at the suggestions step.
  useEffect(() => { setStage('pick'); }, [brief]);

  const togglePick = (label: string) => {
    const selected = plan.picks.includes(label);
    if (!selected && plan.picks.length >= PLAN_PICKS_MAX) return;
    onPlanChange({
      ...plan,
      picks: selected ? plan.picks.filter((item) => item !== label) : [...plan.picks, label],
      confirmed: false,
    });
  };

  const writePlan = useCallback(async (skip: boolean) => {
    if (writingPlan) return;
    const seq = ++writeSeq.current;
    setWritingPlan(true);
    const picks = skip ? [] : plan.picks.slice(0, PLAN_PICKS_MAX);
    const own = skip ? '' : plan.own.trim().slice(0, PLAN_OWN_MAX);
    let sections: PlanSections | null = null;
    try {
      const res = await fetch('/api/apps/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ stage: 'roadmap', brief, picks, own }),
      });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { sections?: unknown };
        sections = normalizeClientSections(data.sections);
      }
    } catch {
      sections = null;
    }
    if (!mounted.current || seq !== writeSeq.current) return;
    const nextSections = sections || composeFallbackRoadmap({ brief, picks, own });
    onPlanChange({
      ...plan,
      picks: skip ? [] : plan.picks,
      own: skip ? '' : plan.own,
      sections: nextSections,
      confirmed: false,
    });
    setStage('review');
    setWritingPlan(false);
  }, [writingPlan, plan, brief, onPlanChange]);

  const sections = plan.sections;
  const view: 'pick' | 'review' | 'confirmed' = sections && stage === 'review'
    ? (plan.confirmed ? 'confirmed' : 'review')
    : 'pick';

  if (view === 'pick') {
    return (
      <div className={className}>
        <div className="text-center">
          <h1 id="first-session-make-title" className="mt-2.5 text-balance text-[30px] font-extrabold leading-[34px]">{t('onboarding:firstSession.plan.title')}</h1>
          <p className="mt-2.5 text-pretty text-[16px] leading-[22px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.intro')}</p>
        </div>
        {loadingGroups ? (
          <p data-plan-loading="" className="mt-6 text-center text-[15px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.loadingSuggestions')}</p>
        ) : (
          <div data-plan-groups="">
            {(groups || []).map((group) => (
              <div key={group.key}>
                <p className="mt-4 pb-2 text-[13px] text-zinc-500 dark:text-zinc-400">{t(group.labelId)}</p>
                <div className="grid grid-cols-1 gap-2 md:grid-cols-2" role="group" aria-label={t(group.labelId)}>
                  {group.options.map((option) => {
                    const on = plan.picks.includes(option.label);
                    return (
                      <Button
                        key={option.key}
                        type="button"
                        variant="unstyled"
                        size="none"
                        ink="none"
                        aria-pressed={on}
                        data-plan-option={`${group.key}:${option.label}`}
                        onClick={() => togglePick(option.label)}
                        className={`${TILE} ${on ? TILE_ON : TILE_OFF}`}
                      >
                        <PlanPreview kind={option.preview} />
                        <span className="text-[15px] font-[650] leading-tight">{option.label}</span>
                      </Button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="mt-4 overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
          <div className="px-4 pt-3 pb-2">
            <label htmlFor="first-session-plan-own" className={LABEL}>{t('onboarding:firstSession.plan.ownLabel')}</label>
            <textarea
              id="first-session-plan-own"
              rows={2}
              maxLength={PLAN_OWN_MAX}
              value={plan.own}
              onChange={(e) => onPlanChange({ ...plan, own: e.target.value.slice(0, PLAN_OWN_MAX), confirmed: false })}
              placeholder={t('onboarding:firstSession.plan.ownPlaceholder')}
              className={INPUT}
            />
          </div>
        </div>
        <Button
          type="button"
          data-plan-write=""
          disabled={writingPlan}
          onClick={() => { void writePlan(false); }}
          layout="full"
          variant="pillAccent"
          size="pillLg"
          ink="solidLate"
          className="mt-6 flex items-center justify-center disabled:opacity-50"
        >
          {writingPlan ? t('onboarding:firstSession.plan.writing') : t('onboarding:firstSession.plan.write')}
        </Button>
        <p className="mt-3 text-center">
          <Button type="button" variant="unstyled" size="none" ink="none" data-plan-skip="" disabled={writingPlan} onClick={() => { void writePlan(true); }} className={QUIET}>
            {t('onboarding:firstSession.plan.skip')}
          </Button>
        </p>
        <p className="mt-3 text-center">
          <Button type="button" variant="unstyled" size="none" ink="none" data-plan-back="" onClick={onBack} className={QUIET}>
            {t('onboarding:firstSession.plan.back')}
          </Button>
        </p>
      </div>
    );
  }

  if (view === 'review' && sections) {
    return (
      <div className={className}>
        <div className="text-center">
          <h1 id="first-session-make-title" className="mt-2.5 text-balance text-[30px] font-extrabold leading-[34px]">{t('onboarding:firstSession.plan.review.title')}</h1>
          <p className="mt-2.5 text-pretty text-[16px] leading-[22px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.review.intro')}</p>
        </div>
        <div data-plan-sections="" className="mt-4 overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
          {PLAN_SECTION_KEYS.map((key) => (
            <div key={key} className={FIELD}>
              <label htmlFor={`first-session-plan-${key}`} className={LABEL}>{t(PLAN_SECTION_LABELS[key])}</label>
              <textarea
                id={`first-session-plan-${key}`}
                rows={2}
                maxLength={PLAN_SECTION_MAX}
                value={sections[key]}
                onChange={(e) => onPlanChange({
                  ...plan,
                  sections: { ...sections, [key]: e.target.value.slice(0, PLAN_SECTION_MAX) },
                  confirmed: false,
                })}
                className={INPUT}
              />
            </div>
          ))}
        </div>
        <Button
          type="button"
          data-plan-confirm=""
          onClick={() => onPlanChange({ ...plan, confirmed: true })}
          layout="full"
          variant="pillAccent"
          size="pillLg"
          ink="solidLate"
          className="mt-6 flex items-center justify-center"
        >
          {t('onboarding:firstSession.plan.confirm')}
        </Button>
        <p className="mt-3 text-center">
          <Button type="button" variant="unstyled" size="none" ink="none" data-plan-back="" onClick={() => setStage('pick')} className={QUIET}>
            {t('onboarding:firstSession.plan.back')}
          </Button>
        </p>
      </div>
    );
  }

  if (!sections) return null;
  const labels: Record<keyof PlanSections, string> = {
    scope: t(PLAN_SECTION_LABELS.scope),
    features: t(PLAN_SECTION_LABELS.features),
    look: t(PLAN_SECTION_LABELS.look),
    order: t(PLAN_SECTION_LABELS.order),
    outcome: t(PLAN_SECTION_LABELS.outcome),
  };
  return (
    <div className={className}>
      <div className="text-center">
        <h1 id="first-session-make-title" className="mt-2.5 text-balance text-[30px] font-extrabold leading-[34px]">{t('onboarding:firstSession.plan.review.title')}</h1>
        <p className="mt-2.5 text-pretty text-[16px] leading-[22px] text-zinc-500 dark:text-zinc-400">{t('onboarding:firstSession.plan.confirmed.intro')}</p>
      </div>
      <div data-plan-confirmed="" className="mt-4 overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
        {PLAN_SECTION_KEYS.map((key) => (
          <div key={key} className={FIELD}>
            <p className={LABEL}>{t(PLAN_SECTION_LABELS[key])}</p>
            <p data-plan-section={key} className="pt-1 text-[17px] leading-7 text-zinc-900 dark:text-zinc-100">{sections[key]}</p>
          </div>
        ))}
      </div>
      <p className="mt-3 text-center">
        <Button type="button" variant="unstyled" size="none" ink="none" data-plan-edit="" onClick={() => onPlanChange({ ...plan, confirmed: false })} className={QUIET}>
          {t('onboarding:firstSession.plan.edit')}
        </Button>
      </p>
      {allowance}
      {error ? <p role="alert" className="mt-3 text-[14px] text-red-700 dark:text-red-400">{error}</p> : null}
      <Button
        type="button"
        data-plan-make=""
        data-make-submit=""
        disabled={busy || blocked}
        onClick={() => { void onMake(composePlanText(sections, labels)); }}
        layout="full"
        variant="pillAccent"
        size="pillLg"
        ink="solidLate"
        className="mt-6 flex items-center justify-center disabled:opacity-50"
      >
        {busy ? t('onboarding:firstSession.make.making') : t('onboarding:firstSession.make.submit')}
      </Button>
      {busy ? <div aria-hidden="true" data-make-hold="" className="h-[60vh] shrink-0" /> : null}
    </div>
  );
}
