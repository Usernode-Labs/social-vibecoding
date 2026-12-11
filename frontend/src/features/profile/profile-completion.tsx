/**
 * "Finish your profile" on the viewer's own profile (#7367): a ring that
 * says how much of the profile is filled in, the same in words, and a row
 * for each thing still missing. The view is shaped by ./profile-store.js
 * `completionView`; this file only draws it.
 *
 * Only the own profile draws it (./profile-view.tsx's last branch): a
 * visitor's page, ./public-profile-card.tsx, never does. When nothing is
 * left the view is null and no card is drawn: a finished profile is a
 * settled state, which gets no fill.
 *
 * It is drawn in two places and shown in one. On a phone it comes after
 * who you are and your figures; from lg the page is a grid whose first column's wrapper
 * steps aside (app.css, "PROFILE", `display: contents`), so there it heads
 * the Account column instead. Each place has its own id, and the other is
 * `display: none`, out of the grid and out of a screen reader's way.
 *
 * Each row is a door to where that thing is filled in. The picture, the name
 * and the bio are in the profile editor, so those rows are buttons that open
 * it; a verified account is linked in Settings, so that row is a link there.
 * The line beside the ring says the same in words, so the ring is hidden
 * from a screen reader. It is still moving whenever it is drawn, so its arc is `--lit-ink`,
 * never the green of a finished bar.
 */
import { type ReactNode } from 'react';

import { GroupedList, ListRow } from '@/components/ui/grouped-list';
import { ProgressRing } from '@/components/ui/progress-ring';
import { useMessages } from '../../lib/i18n/react';
import { Profile } from './profile.js';

interface CompletionItem {
  key: string;
  title: string;
  hint: string;
  href: string | null;
  edit: boolean;
}

export interface CompletionView {
  done: number;
  total: number;
  pct: number;
  fraction: string;
  progress: string;
  left: CompletionItem[];
}

/** The rows' two lines, as account-panel.tsx sets them. */
const TITLE = 'text-base font-semibold';
const SUBTITLE = 'text-[0.8125rem] whitespace-normal';

/** Where each copy is drawn, as complete literals for Tailwind's extractor. */
const PLACES = {
  phone: { id: 'profile-completion', titleId: 'profile-completion-title', className: 'mb-3 lg:hidden' },
  wide: { id: 'profile-completion-wide', titleId: 'profile-completion-wide-title', className: 'mb-3 hidden lg:block' },
} as const;

export function ProfileCompletion({ completion, place }: {
  completion: CompletionView | null;
  place: keyof typeof PLACES;
}): ReactNode {
  const t = useMessages('profile');
  if (!completion) return null;
  const at = PLACES[place];
  return (
    <section id={at.id} className={at.className} aria-labelledby={at.titleId}>
      <GroupedList className="mx-0" tone="plane">
        <div className="flex items-center gap-3 px-4 pt-4 pb-2">
          <ProgressRing
            pct={completion.pct}
            label={completion.fraction}
            title={completion.progress}
            arcClassName="stroke-[color:var(--lit-ink)]"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <h2 id={at.titleId} className="text-[0.9375rem] font-[650] text-zinc-900 dark:text-zinc-100">
              {t('profile:completion.title')}
            </h2>
            <p className="text-[0.8125rem] text-zinc-500 dark:text-zinc-400">
              {completion.progress}
            </p>
          </div>
        </div>
        {completion.left.map((item) => (item.href ? (
          <ListRow
            key={item.key}
            as="a"
            href={item.href}
            data-profile-completion={item.key}
            title={item.title}
            titleClassName={TITLE}
            subtitle={item.hint}
            subtitleClassName={SUBTITLE}
          />
        ) : (
          <ListRow
            key={item.key}
            as="button"
            data-profile-completion={item.key}
            title={item.title}
            titleClassName={TITLE}
            subtitle={item.hint}
            subtitleClassName={SUBTITLE}
            onClick={() => Profile.showEditSheet()}
          />
        )))}
      </GroupedList>
    </section>
  );
}
