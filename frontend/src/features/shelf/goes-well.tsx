/**
 * WHAT GOES WELL WITH A TEMPLATE, before a community is made from it
 * (docs/plans/community-apps.md, "Suggested apps"):
 *
 *   GoesWellPick   on the template's page, for somebody who may make their
 *                  own (the member's hub and a visitor's page alike): a tick
 *                  for each other template it suggests.
 *   AlsoAdds       on the make form: "Also adds: Website", with Change. The
 *                  ticks open under the line.
 *
 * NOTHING IS TICKED FOR ANYBODY. What was ticked on the page is kept for the
 * tab (sessionStorage), so signing up or signing in on the way loses none of
 * it, and is dropped once a community was made.
 */

import { type ReactNode, useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import { PlusIcon } from '@/components/ui/icons';

import { RichMessage, useMessages } from '../../lib/i18n/react';
import { listText } from '../../lib/i18n/runtime';
import { createStore } from '../../lib/plain-store.js';
import { useStoreState } from '../../lib/use-store-state';
import { AppTile } from './hub-shelf';
import type { SuggestedApp } from './model';

const KEY = 'hr:template-also:';
const pickedStore = createStore<{ by: Record<string, string[]> }>({ by: {} });

function readPicked(template: string): string[] {
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY + template) || '[]');
    return Array.isArray(kept) ? kept.filter((s): s is string => typeof s === 'string').slice(0, 4) : [];
  } catch { return []; }
}

export function setPicked(template: string, slugs: string[]): void {
  pickedStore.set({ by: { ...pickedStore.get().by, [template]: slugs } });
  try {
    if (slugs.length) sessionStorage.setItem(KEY + template, JSON.stringify(slugs));
    else sessionStorage.removeItem(KEY + template);
  } catch { /* kept for this page only */ }
}

/** What is ticked beside a template, of what it suggests now. */
export function usePicked(template: string, suggested: readonly SuggestedApp[]): string[] {
  const { by } = useStoreState(pickedStore);
  const picked = by[template] ?? readPicked(template);
  return suggested.map((s) => s.slug).filter((s) => picked.includes(s));
}

function Ticks({ template, suggested }: { template: string; suggested: readonly SuggestedApp[] }): ReactNode {
  const picked = usePicked(template, suggested);
  return suggested.map((app) => (
    <label key={app.slug} className="shelf-suggest-row cursor-pointer" data-shelf-also={app.slug}>
      <AppTile app={app} className="h-11 w-11 text-xl" />
      <span className="min-w-0 flex-1">
        <span className="shelf-suggest-name">{app.name}</span>
        {app.why ? <span className="shelf-suggest-why">{app.why}</span> : null}
      </span>
      <input
        type="checkbox"
        className="h-5 w-5 shrink-0 cursor-pointer accent-zinc-900 dark:accent-zinc-100"
        checked={picked.includes(app.slug)}
        onChange={(e) => setPicked(template, e.target.checked ? [...picked, app.slug] : picked.filter((s) => s !== app.slug))}
      />
    </label>
  ));
}

export function GoesWellPick({ template, name, suggested, className }: {
  template: string;
  name: string;
  suggested: readonly SuggestedApp[];
  /** The card's own look, on the page it stands on. */
  className: string;
}): ReactNode {
  const t = useMessages('shelf');
  if (!suggested.length) return null;
  return (
    <div className={className} data-shelf-goes-well={template}>
      <h2 className="shelf-suggest-title">{t('shelf:goesWell.title', { app: name })}</h2>
      <p className="shelf-suggest-sub">{t('shelf:goesWell.pick')}</p>
      <Ticks template={template} suggested={suggested} />
    </div>
  );
}

export function AlsoAdds({ template, suggested }: { template: string; suggested: readonly SuggestedApp[] }): ReactNode {
  const t = useMessages('shelf');
  const [open, setOpen] = useState(false);
  const id = useId();
  const picked = usePicked(template, suggested);
  if (!suggested.length) return null;
  const names = suggested.filter((s) => picked.includes(s.slug)).map((s) => s.name);
  const bold = <b className="font-semibold text-zinc-900 dark:text-zinc-100" />;
  return (
    <div data-make-template-also="">
      {/* The make form's own line (../who-decides/template-lines.tsx LINE). */}
      <div className="mt-3 flex items-center gap-2 px-1 text-[13px] leading-[1.4] text-zinc-600 dark:text-zinc-300">
        <PlusIcon className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          {names.length
            ? <RichMessage id="shelf:goesWell.alsoAdds" values={{ apps: listText(names) }} components={[bold]} />
            : <RichMessage id="shelf:goesWell.alsoAddsNone" components={[bold]} />}
        </span>
        <Button
          variant="unstyled"
          size="none"
          ink="none"
          type="button"
          className="un-touch-target shrink-0 font-semibold text-violet-700 dark:text-violet-300"
          aria-label={t('shelf:goesWell.changeLabel')}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          {t('shelf:goesWell.change')}
        </Button>
      </div>
      <div id={id} hidden={!open} className="mt-2 rounded-2xl bg-white px-4 py-1 shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
        <Ticks template={template} suggested={suggested} />
      </div>
    </div>
  );
}
