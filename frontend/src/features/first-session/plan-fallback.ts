/**
 * The fixed fallback for the optional Create plan step (./create-plan.tsx,
 * #7838): the five groups of popular suggestions shown when the model is off,
 * declines or cannot answer, and the simple five-part roadmap composed from
 * the idea and picks when no model wrote one.
 *
 * Every word comes from the onboarding catalog. The constants here are shared
 * with the tests and mirror services/create-plan.js's validation bounds.
 */
import { t as translate } from '../../lib/i18n/runtime';

export type PlanGroupKey = 'purpose' | 'audience' | 'features' | 'look' | 'ideas';
export type PlanPreviewKind =
  | 'map' | 'notes' | 'people' | 'person' | 'pin'
  | 'list' | 'dots' | 'lines' | 'star' | 'guide';
export type PlanSections = {
  scope: string;
  features: string;
  look: string;
  order: string;
  outcome: string;
};
export type PlanOption = { key: string; label: string; preview: PlanPreviewKind };
export type PlanGroup = { key: PlanGroupKey; labelId: string; options: PlanOption[] };
export type PlanState = {
  picks: string[];
  own: string;
  sections: PlanSections | null;
  confirmed: boolean;
};

export const EMPTY_PLAN_STATE: PlanState = { picks: [], own: '', sections: null, confirmed: false };

export const PLAN_GROUP_ORDER: readonly PlanGroupKey[] = ['purpose', 'audience', 'features', 'look', 'ideas'];
export const PLAN_PREVIEW_KINDS: readonly PlanPreviewKind[] = [
  'map', 'notes', 'people', 'person', 'pin', 'list', 'dots', 'lines', 'star', 'guide',
];
export const PLAN_OPTION_MIN = 3;
export const PLAN_OPTION_MAX = 5;
export const PLAN_LABEL_MAX = 80;
export const PLAN_PICKS_MAX = 20;
export const PLAN_OWN_MAX = 500;
export const PLAN_SECTION_MAX = 320;
export const PLAN_MAX = 2000;
export const PLAN_SECTION_KEYS: readonly (keyof PlanSections)[] = ['scope', 'features', 'look', 'order', 'outcome'];

export const PLAN_GROUP_LABELS: Record<PlanGroupKey, string> = {
  purpose: 'onboarding:firstSession.plan.group.purpose',
  audience: 'onboarding:firstSession.plan.group.audience',
  features: 'onboarding:firstSession.plan.group.features',
  look: 'onboarding:firstSession.plan.group.look',
  ideas: 'onboarding:firstSession.plan.group.ideas',
};

export const PLAN_SECTION_LABELS: Record<keyof PlanSections, string> = {
  scope: 'onboarding:firstSession.plan.section.scope',
  features: 'onboarding:firstSession.plan.section.features',
  look: 'onboarding:firstSession.plan.section.look',
  order: 'onboarding:firstSession.plan.section.order',
  outcome: 'onboarding:firstSession.plan.section.outcome',
};

type FallbackOption = { id: string; labelId: string; preview: PlanPreviewKind };

export const PLAN_FALLBACK_GROUPS: readonly { key: PlanGroupKey; options: readonly FallbackOption[] }[] = [
  {
    key: 'purpose',
    options: [
      { id: 'map', labelId: 'onboarding:firstSession.plan.option.purposeMap', preview: 'map' },
      { id: 'track', labelId: 'onboarding:firstSession.plan.option.purposeTrack', preview: 'notes' },
      { id: 'play', labelId: 'onboarding:firstSession.plan.option.purposePlay', preview: 'star' },
      { id: 'plan', labelId: 'onboarding:firstSession.plan.option.purposePlan', preview: 'list' },
    ],
  },
  {
    key: 'audience',
    options: [
      { id: 'friends', labelId: 'onboarding:firstSession.plan.option.audienceFriends', preview: 'people' },
      { id: 'anyone', labelId: 'onboarding:firstSession.plan.option.audienceAnyone', preview: 'person' },
      { id: 'team', labelId: 'onboarding:firstSession.plan.option.audienceTeam', preview: 'people' },
      { id: 'solo', labelId: 'onboarding:firstSession.plan.option.audienceSolo', preview: 'person' },
    ],
  },
  {
    key: 'features',
    options: [
      { id: 'shared', labelId: 'onboarding:firstSession.plan.option.featureShared', preview: 'pin' },
      { id: 'search', labelId: 'onboarding:firstSession.plan.option.featureSearch', preview: 'list' },
      { id: 'profile', labelId: 'onboarding:firstSession.plan.option.featureProfile', preview: 'notes' },
      { id: 'reminders', labelId: 'onboarding:firstSession.plan.option.featureReminders', preview: 'dots' },
    ],
  },
  {
    key: 'look',
    options: [
      { id: 'bright', labelId: 'onboarding:firstSession.plan.option.lookBright', preview: 'dots' },
      { id: 'calm', labelId: 'onboarding:firstSession.plan.option.lookCalm', preview: 'lines' },
      { id: 'bold', labelId: 'onboarding:firstSession.plan.option.lookBold', preview: 'star' },
      { id: 'focused', labelId: 'onboarding:firstSession.plan.option.lookFocused', preview: 'guide' },
    ],
  },
  {
    key: 'ideas',
    options: [
      { id: 'guide', labelId: 'onboarding:firstSession.plan.option.ideaGuide', preview: 'guide' },
      { id: 'streaks', labelId: 'onboarding:firstSession.plan.option.ideaStreaks', preview: 'star' },
      { id: 'share', labelId: 'onboarding:firstSession.plan.option.ideaShare', preview: 'pin' },
      { id: 'digest', labelId: 'onboarding:firstSession.plan.option.ideaDigest', preview: 'list' },
    ],
  },
];

/** The fixed groups, with their labels in the language on screen. */
export function planFallbackGroups(): PlanGroup[] {
  return PLAN_FALLBACK_GROUPS.map((group) => ({
    key: group.key,
    labelId: PLAN_GROUP_LABELS[group.key],
    options: group.options.map((option) => ({
      key: `${group.key}:${option.id}`,
      label: translate(option.labelId),
      preview: option.preview,
    })),
  }));
}

function clipSection(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= PLAN_SECTION_MAX ? text : text.slice(0, PLAN_SECTION_MAX).trim();
}

/**
 * The simple five-part roadmap used when the model cannot write one. Pure
 * words from the catalog, with the idea, chosen labels and own words filled
 * in through named parameters.
 */
export function composeFallbackRoadmap({ brief, picks, own }: { brief: string; picks: string[]; own: string }): PlanSections {
  const idea = String(brief || '').trim();
  const chosen = (Array.isArray(picks) ? picks : [])
    .map((pick) => String(pick || '').trim())
    .filter(Boolean)
    .slice(0, PLAN_PICKS_MAX);
  const ownWords = String(own || '').trim().slice(0, PLAN_OWN_MAX);
  const featureParts = [
    chosen.length
      ? translate('onboarding:firstSession.plan.fallback.features', { picks: chosen.join(', ') })
      : translate('onboarding:firstSession.plan.fallback.featuresNone'),
  ];
  if (ownWords) featureParts.push(translate('onboarding:firstSession.plan.fallback.featuresOwn', { own: ownWords }));
  return {
    scope: clipSection(translate('onboarding:firstSession.plan.fallback.scope', { brief: idea })),
    features: clipSection(featureParts.join(' ')),
    look: clipSection(translate('onboarding:firstSession.plan.fallback.look')),
    order: clipSection(translate('onboarding:firstSession.plan.fallback.order')),
    outcome: clipSection(translate('onboarding:firstSession.plan.fallback.outcome')),
  };
}

/** The confirmed plan as the text POST /api/apps sends. */
export function composePlanText(sections: PlanSections, labels: Record<keyof PlanSections, string>): string {
  return PLAN_SECTION_KEYS
    .map((key) => `${labels[key]}: ${sections[key]}`)
    .join('\n')
    .slice(0, PLAN_MAX);
}
