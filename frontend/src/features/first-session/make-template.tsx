/**
 * "Make your <template>": the make screen, opened from a template.
 *
 * An app that says it is a template (dapp.json `template`) has "Use as
 * template", which calls `App.showCreateModal({ template: { slug, name } })`.
 * The make screen (./make.tsx) then draws this form in place of its two
 * questions: there is nothing to describe, because the new project is a
 * version of the template, so it asks only what to call it and says the rest
 * in up to three lines, each with Change (../who-decides/template-lines.tsx):
 * what it starts with, who can get in, and who approves changes.
 *
 * The lines come from the template's own block, which ./make.tsx reads from
 * GET /api/apps/:slug once the screen is up (`loaded`; null until then, when
 * three quiet bars hold the lines' place so nothing under them jumps). The
 * picks start from what the template's demo reported while it was open, else
 * the block's defaults (./template-picks.ts `startingPicks`).
 *
 * Make it posts to the route "Make your own" has always used, POST
 * /api/apps/:slug/fork, with the three answers beside the name:
 *
 *   { name, follow: true, template: { picks, getIn, approval } }
 *
 * and says what the fork dialog says when it is refused (../dialogs/
 * fork-app.tsx): the server's own sentence when it sent one (a name already
 * taken, the allowance, a maker who has not allowed versions), and a plain
 * line for a request that never arrived. What it makes is set up and then
 * ready, with nothing for Homeroom bot to build, so the made screen
 * (./made.tsx) treats it as it treats a ready-made app, and says which
 * template it was made from (`madeFrom`).
 *
 * It starts as a private community with nobody invited and an empty
 * database, which the line under Make it says.
 */

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { BoltIcon } from '@/components/ui/icons';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';

import { RichMessage, useMessages } from '../../lib/i18n/react';
import { t as translate } from '../../lib/i18n/runtime';
import { mayFocusByCodeNow } from '../auth/sign-in-sheet';
import { invalidateAppAllowance } from '../dialogs/app-allowance-store.js';
import { AlsoAdds, setPicked, usePicked } from '../shelf/goes-well';
import type { SuggestedApp } from '../shelf/model';
import { TemplateLines } from '../who-decides/template-lines';
import type { Made } from './make';
import {
  DEFAULT_APPROVAL, DEFAULT_GET_IN, NAME_MAX, NAME_MIN, readStoredPicks, startingPicks, templateSetup,
  type Approval, type GetIn, type Picks, type TemplateFrom, type TemplateSource,
} from './template-picks';

// The make form's own field, word for word (./make.tsx FIELD, LABEL, INPUT,
// NEEDED): the name stands in the same card, at the same size.
const FIELD = 'px-4 pt-3 pb-2 [&:not(:last-child)]:border-b [&:not(:last-child)]:border-zinc-200 dark:[&:not(:last-child)]:border-zinc-800';
const LABEL = 'block text-[13px] text-zinc-500 dark:text-zinc-400';
const INPUT = 'w-full border-0 bg-transparent px-0 pb-1 pt-2 text-[17px] text-zinc-900 dark:text-zinc-100 placeholder-zinc-500 focus:outline-none';
const NEEDED = 'pb-1 text-xs text-red-700 dark:text-red-400';

const NONE: SuggestedApp[] = [];

/** The heading: "Make your Community Organizer", or without a name to say yet. */
export function templateTitle(name: string | null): string {
  return name
    ? translate('onboarding:firstSession.template.title', { name })
    : translate('onboarding:firstSession.template.titleUnnamed');
}

/** What the name still needs before Make it can send it, or null. Pure. */
export type NameGap = 'name' | 'short' | null;
export function nameGap(name: string): NameGap {
  const clean = name.trim();
  if (!clean) return 'name';
  return clean.length < NAME_MIN ? 'short' : null;
}

/** What the name field says for each. */
export function nameGapLine(gap: NameGap): string | null {
  if (gap === 'name') return translate('onboarding:firstSession.make.needed.name');
  if (gap === 'short') return translate('onboarding:firstSession.template.needed.nameShort');
  return null;
}

/**
 * POST /api/apps/:slug/fork with the template's answers. Three failures read
 * differently, as the fork dialog's do: a request that never arrived (a
 * network error), the server's own sentence, and anything else. Never throws.
 */
export async function postTemplateVersion(
  slug: string,
  body: { name: string; follow: true; template: { picks: Picks; getIn: GetIn; approval: Approval }; also?: string[] },
): Promise<{ ok: true; app: { slug: string; name: string | null } } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetch(`/api/apps/${encodeURIComponent(slug)}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: translate('onboarding:firstSession.template.error.network') };
  }
  const data = await res.json().catch(() => ({})) as { error?: unknown; app?: { slug?: unknown; name?: unknown } };
  if (!res.ok) {
    return { ok: false, error: typeof data.error === 'string' && data.error ? data.error : translate('onboarding:firstSession.make.error.notMade') };
  }
  const made = data.app && typeof data.app.slug === 'string' && data.app.slug ? data.app.slug : null;
  if (!made) return { ok: false, error: translate('onboarding:firstSession.make.error.notMade') };
  return { ok: true, app: { slug: made, name: typeof data.app?.name === 'string' && data.app.name ? data.app.name : null } };
}

/**
 * The form, inside the make screen's frame: its `className` is the make
 * form's own, so it stands and rises where that one does. `source` is what
 * "Use as template" handed in; `loaded` the template once the app is read.
 */
export function TemplateForm({ className, source, loaded, who, onMade, allowance, blocked = false }: {
  className: string;
  source: TemplateSource;
  loaded: TemplateFrom | null;
  who: string;
  onMade: (made: Made) => void;
  /** The make screen's allowance row, when it bears on Make it. */
  allowance: ReactNode;
  /** At the allowance's limit: Make it is pale (the make screen's rule). */
  blocked?: boolean;
}) {
  const t = useMessages('onboarding');
  const [name, setName] = useState('');
  const [gap, setGap] = useState<NameGap>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One request at a time: a second press can land before the button is
  // drawn busy, and Return in the name never goes through the button.
  const makingRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // The caret for a hardware keyboard; a touch screen gets none from code,
  // as on the ordinary make screen.
  useEffect(() => { if (mayFocusByCodeNow()) nameRef.current?.focus({ preventScroll: true }); }, []);
  // Where the picks start, read once the template is: the demo's, else the
  // block's defaults. Then they are this screen's to change.
  const start = useMemo(
    () => (loaded ? startingPicks(loaded.block, readStoredPicks(source.slug)) : null),
    [loaded, source.slug],
  );
  const [changed, setChanged] = useState<Picks | null>(null);
  const picks = changed ?? start?.picks ?? null;
  const [getIn, setGetIn] = useState<GetIn>(DEFAULT_GET_IN);
  const [approval, setApproval] = useState<Approval>(DEFAULT_APPROVAL);
  // The template's own name once it is read, else the one handed in.
  const templateName = loaded?.name || source.name || null;
  const also = usePicked(source.slug, loaded?.suggested || NONE);

  const make = useCallback(async () => {
    if (busy || makingRef.current || !loaded || !picks) return;
    const missing = nameGap(name);
    if (missing) {
      setGap(missing);
      nameRef.current?.focus({ preventScroll: true });
      return;
    }
    makingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const reply = await postTemplateVersion(source.slug, {
        name: name.trim(),
        follow: true,
        template: templateSetup(loaded.block, { picks, getIn, approval }),
        // Each is made in the new community at once; one that could not be is
        // offered again on its page (../shelf/hub-shelf.tsx GoesWellCard).
        ...(also.length ? { also } : {}),
      });
      // Made or refused, the allowance is read again (the fork dialog's rule).
      void invalidateAppAllowance();
      if (!reply.ok) {
        setError(reply.error);
        return;
      }
      setPicked(source.slug, []);
      onMade({
        slug: reply.app.slug,
        name: reply.app.name || name.trim(),
        emoji: loaded.iconEmoji,
        description: null,
        example: null,
        conversationId: null,
        madeFrom: { slug: source.slug, name: templateName || source.slug },
        ...(loaded.iconUrl ? { iconUrl: loaded.iconUrl } : {}),
      });
    } finally {
      makingRef.current = false;
      setBusy(false);
    }
  }, [busy, loaded, picks, also, name, source.slug, getIn, approval, templateName, onMade]);

  const needed = nameGapLine(gap);
  return (
    <form
      data-make-template={source.slug}
      className={className}
      onSubmit={(e) => { e.preventDefault(); void make(); }}
    >
      <div className="text-center">
        <h1 id="first-session-make-title" className="mt-2.5 text-balance text-[30px] font-extrabold leading-[34px]">{templateTitle(templateName)}</h1>
      </div>
      <div className="mt-6 overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
        <div className={FIELD}>
          <label htmlFor="first-session-name" className={LABEL}>{t('onboarding:firstSession.make.nameLabel')}</label>
          <input
            ref={nameRef}
            id="first-session-name"
            type="text"
            autoComplete="off"
            enterKeyHint="go"
            maxLength={NAME_MAX}
            value={name}
            aria-describedby={gap ? 'first-session-name-hint' : undefined}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
              setGap(null);
            }}
            placeholder={t('onboarding:firstSession.template.namePlaceholder')}
            className={INPUT}
          />
          {gap ? <p id="first-session-name-hint" role="alert" className={NEEDED}>{needed}</p> : null}
        </div>
      </div>
      {/* What Make it will do, drawn as the ordinary make screen's Instant
          line is: nothing is built, so it is ready in about a minute. */}
      <div data-make-speed-slot="" className="mt-3 grid">
        <p data-make-speed="instant" className="col-start-1 row-start-1 flex items-center gap-2 px-1 text-[14px] leading-[1.4] text-zinc-600 dark:text-zinc-300">
          <BoltIcon className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
          <span className="min-w-0 text-pretty">
            <RichMessage id="onboarding:firstSession.make.speed.instant" components={[<b className="font-semibold text-zinc-900 dark:text-zinc-100" />]} />
          </span>
        </p>
      </div>
      {loaded && picks ? (
        <TemplateLines
          block={loaded.block}
          name={templateName}
          who={who}
          picks={picks}
          fromDemo={!!start?.fromDemo}
          getIn={getIn}
          approval={approval}
          onPicks={setChanged}
          onGetIn={setGetIn}
          onApproval={setApproval}
        />
      ) : (
        // Three quiet bars where the three lines will be, each a line's
        // height, so Make it does not move when they arrive.
        <SkeletonGroup label={t('onboarding:firstSession.template.loading')} data-make-template-loading="">
          {[0, 1, 2].map((i) => (
            <div key={i} className="mt-3 flex items-center gap-2 px-1 text-[13px] leading-[1.4]">
              <Skeleton shape="block" className="h-4 w-4 rounded" />
              <Skeleton shape="muted" className={i === 0 ? 'w-40' : i === 1 ? 'w-48' : 'w-44'} />
              <span>{'\u00a0'}</span>
            </div>
          ))}
        </SkeletonGroup>
      )}
      {loaded?.suggested ? <AlsoAdds template={source.slug} suggested={loaded.suggested} /> : null}
      {allowance}
      {error ? <p role="alert" className="mt-3 text-[14px] text-red-700 dark:text-red-400">{error}</p> : null}
      <Button
        type="submit"
        data-make-submit=""
        disabled={busy || blocked || !loaded}
        layout="full"
        variant="pillAccent"
        size="pillLg"
        ink="solidLate"
        className="mt-6 flex items-center justify-center disabled:opacity-50"
      >
        {busy ? t('onboarding:firstSession.make.making') : t('onboarding:firstSession.make.submit')}
      </Button>
      <p data-make-template-empty="" className="mt-3 text-center text-[13px] text-zinc-500 dark:text-zinc-400">
        {t('onboarding:firstSession.template.startsEmpty')}
      </p>
      {/* HELD WHILE IT MAKES, as the ordinary make form is (./make.tsx). */}
      {busy ? <div aria-hidden="true" data-make-hold="" className="h-[60vh] shrink-0" /> : null}
    </form>
  );
}
