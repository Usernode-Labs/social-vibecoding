/**
 * A PRIVATE APP'S PUBLIC LINK, in its Share dialog (../dialogs/share.tsx).
 *
 *   usePublicLinks   what is on and what is being voted on, read when the
 *                    dialog opens on a private app.
 *   PublicLinkRows   the dialog's part under the link: "Public link", off,
 *                    being voted on, or on since when and by whose yes, with
 *                    its switch. Turning one off is anybody's in the
 *                    community and happens at once; the row asks once first,
 *                    because the link people were sent stops working.
 *   MakeLink         the dialog's second screen: what a visitor can and
 *                    cannot do, a code or the app's own address, and "Ask the
 *                    community".
 *
 * A public app draws none of it: anybody can open it already.
 */

import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { GroupedList, ListRow } from '@/components/ui/grouped-list';
import { IconTile } from '@/components/ui/icon-tile';
import { ArrowPathIcon, ArrowRightIcon, EyeIcon, GlobeIcon, LinkIcon, LockIcon } from '@/components/ui/icons';
import { Switch } from '@/components/ui/switch';

import { plainErrorText } from '../../lib/error-text';
import { useMessages } from '../../lib/i18n/react';
import { listText } from '../../lib/i18n/runtime';
import { radioGroupKeys } from '../../lib/radio-group';
import { shortDate } from '../../lib/timestamp';
import { InlineError } from '../apps/load-error';
import { approvalLine, reloadCommunity, useCommunity } from '../dev-board/workshop/community-card';
import { hubAlone } from '../dev-board/workshop/hub-cards';
import { Picked } from '../who-decides/parts';
import {
  askForLink, lookAsVisitor, readPublicLinks, replaceLink, turnLinkOff,
  type LinkKind, type PublicLinks,
} from './model';

const WRAP = 'whitespace-normal';
const NOTE = 'text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400';
const LINK = 'inline-flex items-center gap-1 text-sm text-violet-700 transition-colors hover:text-violet-400 dark:text-violet-400';

export function usePublicLinks(slug: string, wanted: boolean): { links: PublicLinks | null; reload: () => Promise<void> } {
  const [state, setState] = useState<{ slug: string; links: PublicLinks | null }>({ slug: '', links: null });
  const reload = useCallback(async () => {
    const links = await readPublicLinks(slug);
    setState({ slug, links });
  }, [slug]);
  useEffect(() => {
    if (!wanted || !slug) { setState({ slug: '', links: null }); return; }
    void reload();
  }, [slug, wanted, reload]);
  return { links: state.slug === slug ? state.links : null, reload };
}

/**
 * See it as a visitor: the app in a new tab as somebody with the link gets
 * it, for ten minutes. The tab is opened by the press itself and sent on when
 * its address arrives, or a browser would stop it as a pop-up.
 */
function LookLink({ slug, onError }: { slug: string; onError: (words: string) => void }): ReactNode {
  const t = useMessages('shelf');
  const [busy, setBusy] = useState(false);
  async function look() {
    if (busy) return;
    setBusy(true);
    const tab = window.open('', '_blank');
    try {
      const { url } = await lookAsVisitor(slug);
      if (tab) tab.location.href = url;
      else window.location.href = url;
    } catch (err) {
      tab?.close();
      onError(plainErrorText(err, t('shelf:link.lookFailed')));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button variant="unstyled" size="none" ink="none" type="button" className={LINK} data-share-look="" disabled={busy} onClick={() => { void look(); }}>
      {t('shelf:link.look')}
      <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
    </Button>
  );
}

const KIND_ICON = { code: LinkIcon, address: GlobeIcon } as const;

export function PublicLinkRows({ slug, name, links, reload, onMake, onLeave }: {
  slug: string;
  name: string;
  links: PublicLinks;
  reload: () => Promise<void>;
  /** Open the second screen. */
  onMake: () => void;
  /** Go to the page it is voted on, closing the dialog. */
  onLeave: (href: string) => void;
}): ReactNode {
  const t = useMessages('shelf');
  const [closing, setClosing] = useState<LinkKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  async function act(work: () => Promise<unknown>, done = '') {
    if (busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      await work();
      setClosing(null);
      await reload();
      void reloadCommunity(slug);
      setNote(done);
    } catch (err) {
      setError(plainErrorText(err, t('shelf:link.failed')));
    } finally {
      setBusy(false);
    }
  }

  const code = links.links.find((l) => l.kind === 'code');
  return (
    <div className="mt-4" data-share-public="">
      <GroupedList className="mx-0">
        {links.links.map((l) => {
          const Glyph = KIND_ICON[l.kind];
          return (
            <ListRow
              key={l.kind}
              as="label"
              data-share-link={l.kind}
              leading={<IconTile size="xs"><Glyph aria-hidden="true" /></IconTile>}
              title={t(l.kind === 'code' ? 'shelf:link.title' : 'shelf:link.addressTitle')}
              subtitle={l.yes > 1 ? t('shelf:link.onSinceYes', { day: shortDate(l.since), count: l.yes })
                : t('shelf:link.onSince', { day: shortDate(l.since) })}
              titleClassName={WRAP}
              subtitleClassName={WRAP}
              chevron={false}
              trailing={links.canAsk ? <Switch checked={closing !== l.kind} disabled={busy} onChange={() => setClosing(closing === l.kind ? null : l.kind)} /> : null}
            />
          );
        })}
        {links.asked.map((a) => (
          <ListRow
            key={a.issueId}
            as="button"
            data-share-link-asked={a.kind}
            onClick={() => onLeave(a.href)}
            leading={<IconTile size="xs"><LinkIcon aria-hidden="true" /></IconTile>}
            title={t('shelf:link.title')}
            subtitle={t('shelf:link.asked')}
            titleClassName={WRAP}
            subtitleClassName={WRAP}
          />
        ))}
        {!links.links.length && !links.asked.length ? (
          <ListRow
            as={links.canAsk ? 'label' : 'div'}
            data-share-link="off"
            leading={<IconTile size="xs"><LinkIcon aria-hidden="true" /></IconTile>}
            title={t('shelf:link.title')}
            subtitle={links.canAsk ? t('shelf:link.off', { app: name }) : t('shelf:link.offForMembers')}
            titleClassName={WRAP}
            subtitleClassName={WRAP}
            chevron={false}
            trailing={links.canAsk ? <Switch checked={false} onChange={onMake} /> : null}
          />
        ) : null}
        {code && links.canAsk ? (
          <ListRow
            as="button"
            data-share-link-replace=""
            disabled={busy}
            onClick={() => { void act(() => replaceLink(slug), t('shelf:link.replaced')); }}
            leading={<IconTile size="xs"><ArrowPathIcon aria-hidden="true" /></IconTile>}
            title={t('shelf:link.replace')}
            subtitle={t('shelf:link.replaceSub')}
            titleClassName={WRAP}
            subtitleClassName={WRAP}
            chevron={false}
          />
        ) : null}
      </GroupedList>
      {closing ? (
        <div className="mt-3 rounded-2xl bg-zinc-100 p-3 dark:bg-zinc-800" role="alertdialog" aria-label={t('shelf:link.offAsk')} data-share-link-closing={closing}>
          <p className="text-sm font-semibold">{t('shelf:link.offAsk')}</p>
          <p className={`mt-0.5 ${NOTE}`}>{t(closing === 'code' ? 'shelf:link.offAskCode' : 'shelf:link.offAskAddress')}</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="destructive" ink="danger" size="sm" disabled={busy} onClick={() => { void act(() => turnLinkOff(slug, closing), t('shelf:link.turnedOff')); }}>
              {t('shelf:link.turnOff')}
            </Button>
            <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy} onClick={() => setClosing(null)}>{t('shelf:link.keep')}</Button>
          </div>
        </div>
      ) : null}
      {note ? <p role="status" className={`mt-2 ${NOTE}`}>{note}</p> : null}
      {error ? <InlineError className="mt-2" message={error} /> : null}
      {links.links.length && links.canAsk ? <div className="mt-3"><LookLink slug={slug} onError={setError} /></div> : null}
    </div>
  );
}

const KINDS: readonly LinkKind[] = ['code', 'address'];

export function MakeLink({ slug, name, address, lists, onAsked }: {
  slug: string;
  name: string;
  /** The app's own address, for the choice that opens it. */
  address: string;
  lists: PublicLinks['lists'];
  onAsked: (asked: { href: string; decided: boolean }) => void;
}): ReactNode {
  const t = useMessages('shelf');
  const community = useCommunity(slug);
  const alone = hubAlone(community);
  const [kind, setKind] = useState<LinkKind>('code');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const keys = radioGroupKeys(KINDS, kind, setKind);
  const see = !lists || (!lists.open.length && !lists.closed.length) ? t('shelf:link.look.sub')
    : lists.open.length ? t('shelf:link.look.lists', { lists: listText(lists.open) })
      : t('shelf:link.look.nothing');
  const shut = lists?.closed.length ? t('shelf:link.closed.lists', { lists: listText(lists.closed) }) : t('shelf:link.closed.sub');

  async function ask() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      onAsked(await askForLink(slug, kind));
    } catch (err) {
      setError(plainErrorText(err, t('shelf:link.failed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-share-make="">
      <GroupedList className="mx-0">
        <ListRow leading={<IconTile size="xs"><EyeIcon aria-hidden="true" /></IconTile>} title={t('shelf:link.look.title')} subtitle={<span data-share-see="">{see}</span>} titleClassName={WRAP} subtitleClassName={WRAP} chevron={false} />
        <ListRow leading={<IconTile size="xs"><LockIcon aria-hidden="true" /></IconTile>} title={t('shelf:link.closed.title')} subtitle={<span data-share-shut="">{shut}</span>} titleClassName={WRAP} subtitleClassName={WRAP} chevron={false} />
      </GroupedList>
      <GroupedList className="mx-0 mt-4" role="radiogroup" aria-label={t('shelf:link.which')} onKeyDown={keys.onKeyDown}>
        {KINDS.map((key) => {
          const Glyph = KIND_ICON[key];
          return (
            <ListRow
              key={key}
              as="button"
              role="radio"
              aria-checked={kind === key}
              tabIndex={keys.tabIndex(key)}
              data-share-kind={key}
              onClick={() => setKind(key)}
              leading={<IconTile size="xs"><Glyph aria-hidden="true" /></IconTile>}
              title={t(key === 'code' ? 'shelf:link.code.title' : 'shelf:link.address.title')}
              subtitle={key === 'code' ? t('shelf:link.code.sub') : t('shelf:link.address.sub', { address: address.replace(/^https?:\/\//, '') })}
              titleClassName={WRAP}
              subtitleClassName={WRAP}
              chevron={false}
              trailing={<Picked on={kind === key} />}
            />
          );
        })}
      </GroupedList>
      {error ? <InlineError className="mt-3" message={error} /> : null}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <Button type="button" data-share-ask="" disabled={busy} onClick={() => { void ask(); }}>
          {alone ? t('shelf:link.now') : t('shelf:link.ask')}
        </Button>
        <LookLink slug={slug} onError={setError} />
      </div>
      <p className={`mt-3 ${NOTE}`} data-share-rule="">
        {alone ? t('shelf:ask.alone') : t('shelf:ask.vote', { rule: approvalLine(community?.approval, community) })}
      </p>
      <p className={`mt-1 ${NOTE}`}>{t('shelf:link.anyoneTurnsOff', { app: name })}</p>
    </div>
  );
}
