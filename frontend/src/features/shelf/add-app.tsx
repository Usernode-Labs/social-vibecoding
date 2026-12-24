/**
 * ADD AN APP (#add-app-modal): another app for a community
 * (docs/plans/community-apps.md). Two steps in one sheet:
 *
 *   PICK     your own idea, the two ready starts (a website, a newsletter),
 *            what the community's template suggests, then the templates.
 *   SET UP   its name, what it is for (a template already says), and who can
 *            open it: the community's members, or also anybody with a public
 *            link, which has a code or is the app's own address.
 *
 * What is pressed at the end is a question to the community (POST
 * /api/apps/:slug/apps), decided by its first app's rule, and the sheet ends
 * on the page it is voted on. Somebody alone in their community has nobody
 * to ask: their app is made at once, and their page shows it being built.
 *
 * Ships hidden and empty but for its heading, like the other dialogs, and its
 * fields are uncontrolled (tests/dialog-components.test.js).
 */

import { type FormEvent, type ReactNode, useRef, useState } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DialogCard, DialogRoot } from '@/components/ui/dialog';
import { GroupedList, ListRow, SectionHeader } from '@/components/ui/grouped-list';
import { IconTile } from '@/components/ui/icon-tile';
import { ChevronLeftIcon, GlobeIcon, LightBulbIcon, LinkIcon, NewspaperIcon, UserGroupIcon, XIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

import { plainErrorText } from '../../lib/error-text';
import { useMessages } from '../../lib/i18n/react';
import { radioGroupKeys } from '../../lib/radio-group';
import { InlineError } from '../apps/load-error';
import { approvalLine, reloadCommunity, useCommunity } from '../dev-board/workshop/community-card';
import { hubAlone } from '../dev-board/workshop/hub-cards';
import { useDialog } from '../dialogs/use-dialog';
import { Picked } from '../who-decides/parts';
import { AppTile } from './hub-shelf';
import { askForApp, type LinkKind, type Shelf, type SuggestedApp } from './model';
import type { AddAppOpen } from './open';
import { useTemplates } from './templates';

type Start =
  | { kind: 'idea' }
  | { kind: 'website' }
  | { kind: 'newsletter' }
  | { kind: 'template'; app: NonNullable<AddAppOpen['template']> };

type OpensFor = 'members' | LinkKind;
const OPENS_FOR: readonly OpensFor[] = ['members', 'code', 'address'];
const OPENS_ICON = { members: UserGroupIcon, code: LinkIcon, address: GlobeIcon } as const;
const OPENS_WORDS = {
  members: { title: 'shelf:opens.members', sub: 'shelf:add.opens.membersSub' },
  code: { title: 'shelf:add.opens.code', sub: 'shelf:add.opens.codeSub' },
  address: { title: 'shelf:add.opens.address', sub: 'shelf:add.opens.addressSub' },
} as const;

const WRAP = 'whitespace-normal';
const HEAD = 'px-1 pb-2 pt-5';
const NOTE = 'px-1 text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400';
const ROUND_BTN = 'flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300';
const NAME_MAX = 60;
const PURPOSE_MAX = 3000;

export function AddAppDialog(): ReactNode {
  const t = useMessages('shelf');
  const nameRef = useRef<HTMLInputElement>(null);
  const purposeRef = useRef<HTMLTextAreaElement>(null);
  const pending = useRef(false);
  const [slug, setSlug] = useState('');
  const [shelf, setShelf] = useState<Shelf | null>(null);
  const [failed, setFailed] = useState(false);
  const [start, setStart] = useState<Start | null>(null);
  // A template's own step was asked for, so there is no list to go back to.
  const [direct, setDirect] = useState(false);
  const [opens, setOpens] = useState<OpensFor>('members');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dialog = useDialog<AddAppOpen>('addApp', {
    phoneSheet: true,
    onOpen: (payload) => {
      const at = payload?.slug || '';
      setSlug(at);
      setShelf(null);
      setFailed(false);
      setStart(payload?.template ? { kind: 'template', app: payload.template } : null);
      setDirect(!!payload?.template);
      setOpens('members');
      setError('');
      if (!at) return;
      fetch(`/api/apps/${encodeURIComponent(at)}/apps`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error('refused'))))
        .then((body: Shelf) => setShelf(body))
        .catch(() => setFailed(true));
    },
    onClose: () => { setStart(null); setError(''); },
    canClose: () => !pending.current,
  });

  const home = shelf?.home || '';
  const community = useCommunity(dialog.isOpen ? home : '');
  const templates = useTemplates(dialog.isOpen && !start);
  const alone = hubAlone(community);
  const open = community?.audience === 'open';
  const suggested = shelf?.suggested || [];
  const more = (templates || []).filter((a) => a.slug !== home && !suggested.some((s) => s.slug === a.slug)).slice(0, 12);

  const pick = (next: Start) => { setStart(next); setOpens('members'); setError(''); };
  const keys = radioGroupKeys(OPENS_FOR, opens, setOpens);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !start) return;
    const name = nameRef.current?.value.trim() || '';
    const purpose = purposeRef.current?.value.trim() || '';
    if (!name) { setError(t('shelf:add.needName')); nameRef.current?.focus(); return; }
    if (start.kind !== 'template' && !purpose) { setError(t('shelf:add.needPurpose')); purposeRef.current?.focus(); return; }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const asked = await askForApp(slug, {
        name,
        purpose: start.kind === 'template' ? undefined : purpose,
        icon: start.kind === 'website' ? '🌐' : start.kind === 'newsletter' ? '📰' : null,
        starter: start.kind === 'website' || start.kind === 'newsletter' ? start.kind : null,
        template: start.kind === 'template' ? { slug: start.app.slug } : null,
        link: open || opens === 'members' ? null : opens,
      });
      pending.current = false;
      void reloadCommunity(home || slug);
      if (asked.decided) {
        dialog.close();
        const kit = (window as unknown as { PlatformUI?: { toast?: (words: string) => void } }).PlatformUI;
        kit?.toast?.(t('shelf:add.making', { app: name }));
      } else {
        dialog.closeForNavigation();
        window.location.hash = asked.href;
      }
    } catch (err) {
      setError(plainErrorText(err, t('shelf:add.failed')));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const row = (key: string, leading: ReactNode, title: string, sub: string | null, onClick: () => void) => (
    <ListRow
      key={key}
      as="button"
      data-add-app-pick={key}
      onClick={onClick}
      leading={leading}
      title={title}
      subtitle={sub || undefined}
      titleClassName={WRAP}
      subtitleClassName={WRAP}
    />
  );
  const appRow = (app: SuggestedApp) => row(app.slug, <AppTile app={app} className="h-11 w-11 text-xl" />, app.name, app.why,
    () => pick({ kind: 'template', app }));
  const heading = !start ? t('shelf:add.title')
    : start.kind === 'idea' ? t('shelf:add.idea.title')
      : t('shelf:add.setUp', { app: start.kind === 'template' ? start.app.name : t(start.kind === 'website' ? 'shelf:add.website.title' : 'shelf:add.newsletter.title') });

  return (
    <DialogRoot id="add-app-modal" ref={dialog.rootRef} {...dialog.backdropProps}>
      <DialogCard size="md" relative>
        <div className="mb-1 flex items-center gap-3">
          {start && !direct ? (
            <Button variant="unstyled" size="none" ink="none" type="button" className={ROUND_BTN} aria-label={t('shelf:add.back')} data-add-app-back="" onClick={() => { setStart(null); setError(''); }}>
              <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
            </Button>
          ) : null}
          <div className="min-w-0 flex-1">
            <h2 id="add-app-title" className="text-lg font-bold leading-tight">{heading}</h2>
            {shelf && !start ? <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('shelf:add.sub', { community: shelf.name })}</p> : null}
          </div>
          <Button variant="unstyled" size="none" ink="none" type="button" id="add-app-close" className={ROUND_BTN} aria-label={t('shelf:add.close')} onClick={() => dialog.close()}>
            <XIcon className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        {!dialog.isOpen ? null : failed ? (
          <InlineError className="mt-4" message={t('shelf:add.loadFailed')} />
        ) : !shelf ? (
          <SkeletonGroup label={t('shelf:add.loading')} className="mt-5 space-y-3">
            {[0, 1, 2].map((i) => <Skeleton key={i} shape="block" className="h-14 w-full rounded-2xl" />)}
          </SkeletonGroup>
        ) : shelf.full ? (
          <Alert role="status" variant="notice" className="mt-4" data-add-app-full="">
            {t('shelf:add.full', { count: shelf.slots.max })}
          </Alert>
        ) : !start ? (
          <div data-add-app-step="pick">
            <GroupedList className="mx-0 mt-4">
              {row('idea', <IconTile><LightBulbIcon aria-hidden="true" /></IconTile>, t('shelf:add.idea.title'), t('shelf:add.idea.sub'), () => pick({ kind: 'idea' }))}
              {row('website', <IconTile><GlobeIcon aria-hidden="true" /></IconTile>, t('shelf:add.website.title'), t('shelf:add.website.sub'), () => pick({ kind: 'website' }))}
              {row('newsletter', <IconTile><NewspaperIcon aria-hidden="true" /></IconTile>, t('shelf:add.newsletter.title'), t('shelf:add.newsletter.sub'), () => pick({ kind: 'newsletter' }))}
            </GroupedList>
            {suggested.length ? (
              <>
                <SectionHeader className={HEAD}>{t('shelf:goesWell.title', { app: shelf.name })}</SectionHeader>
                <GroupedList className="mx-0">{suggested.map(appRow)}</GroupedList>
              </>
            ) : null}
            {more.length ? (
              <>
                <SectionHeader className={HEAD}>{t('shelf:add.templates')}</SectionHeader>
                <GroupedList className="mx-0" data-add-app-templates="">{more.map(appRow)}</GroupedList>
              </>
            ) : null}
            <p className={`mt-4 ${NOTE}`} data-add-app-slots="">{t('shelf:add.slots', { used: shelf.slots.used, count: shelf.slots.max })}</p>
          </div>
        ) : (
          <form data-add-app-step="setup" onSubmit={(e) => { void submit(e); }}>
            <label htmlFor="add-app-name" className="mb-1 mt-4 block text-sm font-semibold">{t('shelf:add.name')}</label>
            <Input
              key={`name:${start.kind}`}
              id="add-app-name"
              ref={nameRef}
              type="text"
              autoComplete="off"
              maxLength={NAME_MAX}
              disabled={busy}
              defaultValue={start.kind === 'template' ? start.app.name
                : start.kind === 'website' ? t('shelf:add.website.title')
                  : start.kind === 'newsletter' ? t('shelf:add.newsletter.title') : ''}
            />
            {start.kind === 'template' ? (
              start.app.why ? <p className={`mt-2 ${NOTE}`}>{start.app.why}</p> : null
            ) : (
              <>
                <label htmlFor="add-app-purpose" className="mb-1 mt-4 block text-sm font-semibold">{t('shelf:add.purpose')}</label>
                <Textarea
                  key={`purpose:${start.kind}`}
                  id="add-app-purpose"
                  ref={purposeRef}
                  rows={4}
                  maxLength={PURPOSE_MAX}
                  disabled={busy}
                  placeholder={t('shelf:add.purposePlaceholder')}
                  defaultValue={start.kind === 'website' ? t('shelf:add.website.purpose')
                    : start.kind === 'newsletter' ? t('shelf:add.newsletter.purpose') : ''}
                />
              </>
            )}
            {start.kind === 'newsletter' && shelf.email === false ? (
              <p className={`mt-2 ${NOTE}`} data-add-app-email-off="">{t('shelf:add.newsletter.emailOff')}</p>
            ) : null}
            <SectionHeader className={HEAD} id="add-app-opens-label">{t('shelf:add.opens.title')}</SectionHeader>
            {open ? (
              <p className={NOTE} data-add-app-open="">{t('shelf:add.opens.anyone')}</p>
            ) : (
              <GroupedList className="mx-0" role="radiogroup" aria-labelledby="add-app-opens-label" onKeyDown={keys.onKeyDown}>
                {OPENS_FOR.map((key) => {
                  const Glyph = OPENS_ICON[key];
                  return (
                    <ListRow
                      key={key}
                      as="button"
                      role="radio"
                      aria-checked={opens === key}
                      tabIndex={keys.tabIndex(key)}
                      data-add-app-opens={key}
                      onClick={() => setOpens(key)}
                      leading={<IconTile size="xs"><Glyph aria-hidden="true" /></IconTile>}
                      title={t(OPENS_WORDS[key].title)}
                      subtitle={t(OPENS_WORDS[key].sub)}
                      titleClassName={WRAP}
                      subtitleClassName={WRAP}
                      chevron={false}
                      trailing={<Picked on={opens === key} />}
                    />
                  );
                })}
              </GroupedList>
            )}
            <p className={`mt-4 ${NOTE}`} data-add-app-slots="">{t('shelf:add.takesOne', { used: shelf.slots.used, count: shelf.slots.max })}</p>
            {error ? <InlineError className="mt-3" message={error} /> : null}
            <Button type="submit" layout="full" variant="pillAccent" size="pillLg" ink="solidLate" className="mt-4 flex items-center justify-center" disabled={busy} data-add-app-submit="">
              {alone ? t('shelf:add.now') : t('shelf:add.ask')}
            </Button>
            <p className={`mt-3 text-center ${NOTE}`} data-add-app-rule="">
              {alone ? t('shelf:ask.alone') : t('shelf:ask.vote', { rule: approvalLine(community?.approval, community) })}
            </p>
          </form>
        )}
      </DialogCard>
    </DialogRoot>
  );
}
