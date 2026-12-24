/**
 * A community's apps in its Settings (../dev-board/workshop/hub-settings.tsx).
 *
 *   AppsRows          "Add an app" while there is one; from the second, every
 *                     app with who can open it, each opening its own page,
 *                     where its own name, rule and settings are.
 *   CommunityNameRow  what the community is called, from its second app: its
 *                     own name, put to a vote, or none, for its first app's.
 *   ConnectionRows    what one app reads from another, where one has said it
 *                     wants to: on, being voted on, or off with "Ask".
 *   SuggestsRows      on a template: the other templates it goes well with,
 *                     up to four. A change is a change to its dapp.json, so
 *                     it goes to a vote.
 */

import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ListRow } from '@/components/ui/grouped-list';
import { IconTile } from '@/components/ui/icon-tile';
import { LinkIcon, PencilSquareIcon, PlusIcon, XIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';

import { plainErrorText } from '../../lib/error-text';
import { RichMessage, useMessages } from '../../lib/i18n/react';
import { InlineError } from '../apps/load-error';
import { proposeSuggests } from '../templates/propose';
import { openAddApp } from './open';
import { AppTile } from './hub-shelf';
import {
  askForName, hasShelf, NAME_MAX, NAME_MIN, opensLine, readConnections, setConnection, type Connection, type Shelf, type SuggestedApp,
} from './model';
import { useTemplates } from './templates';

const WRAP = 'whitespace-normal';
const NOTE_LINK = 'font-semibold text-[color:var(--accent)] no-underline hover:underline';

export function AppsRows({ slug, shelf }: { slug: string; shelf: Shelf }): ReactNode {
  const t = useMessages('shelf');
  const many = hasShelf(shelf);
  return (
    <>
      {many ? shelf.apps.map((app) => (
        <ListRow
          key={app.slug}
          as={app.home ? 'div' : 'a'}
          href={app.home ? undefined : `#app/${encodeURIComponent(app.slug)}/workshop`}
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting={`app:${app.slug}`}
          leading={<AppTile app={app} className="h-8 w-8" />}
          title={app.name}
          subtitle={app.home ? t('shelf:settings.home', { opens: opensLine(app.opens) }) : opensLine(app.opens)}
          subtitleClassName={WRAP}
          chevron={!app.home}
        />
      )) : null}
      {shelf.canAdd ? (
        <ListRow
          as="button"
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting="add-app"
          onClick={() => openAddApp(slug)}
          leading={<IconTile size="xs"><PlusIcon aria-hidden="true" /></IconTile>}
          title={t('shelf:add.title')}
          subtitle={t('shelf:settings.addSub')}
          subtitleClassName={WRAP}
        />
      ) : null}
    </>
  );
}

export function CommunityNameRow({ slug, shelf, alone, onNamed }: {
  slug: string;
  shelf: Shelf;
  /** Somebody alone in it: the name changes at once. */
  alone: boolean;
  /** The name changed at once. */
  onNamed: () => void;
}): ReactNode {
  const t = useMessages('shelf');
  const tDialogs = useMessages('dialogs');
  const tCore = useMessages('core');
  const fieldId = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
  const own = shelf.ownName || '';
  const first = shelf.apps.find((app) => app.home)?.name || shelf.name;
  const icon = <IconTile size="xs"><PencilSquareIcon aria-hidden="true" /></IconTile>;
  if (shelf.naming) {
    return (
      <ListRow
        as="a"
        href={shelf.naming.href}
        inset="none"
        className="dev-ws-foryou-row"
        data-ws-setting="community-name"
        leading={icon}
        title={t('shelf:name.title')}
        subtitle={t('shelf:name.voting', { name: shelf.naming.name || first })}
        subtitleClassName={WRAP}
      />
    );
  }
  if (!shelf.canName) return null;

  const close = () => {
    setEditing(false);
    setError('');
    queueMicrotask(() => opener.current?.focus({ preventScroll: true }));
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const next = (input.current?.value || '').replace(/\s+/g, ' ').trim();
    if (next === own) { setError(t(own ? 'shelf:name.same' : 'shelf:name.empty')); return; }
    if (next && next.length < NAME_MIN) { setError(tDialogs('dialogs:rename.error.tooShort')); return; }
    setBusy(true);
    setError('');
    try {
      const asked = await askForName(slug, next);
      if (!asked.decided) { window.location.hash = asked.href; return; }
      onNamed();
      close();
    } catch (err) {
      setError(plainErrorText(err, t('shelf:add.failed')));
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <form className="dev-ws-settings-form" onSubmit={submit} data-ws-setting="community-name">
        <label htmlFor={fieldId} className="dev-ws-settings-label">{t('shelf:name.title')}</label>
        <Input
          id={fieldId}
          ref={input}
          type="text"
          defaultValue={own}
          placeholder={first}
          maxLength={NAME_MAX}
          autoComplete="off"
          onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}
        />
        <p className="dev-ws-settings-note">
          {[own ? t('shelf:name.noteOwn', { app: first }) : t('shelf:name.note'), alone ? '' : t('shelf:name.vote')].join(' ').trim()}
        </p>
        {error ? <InlineError message={error} /> : null}
        <div className="dev-ws-settings-acts">
          <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy} onClick={close}>{tCore('core:common.cancel')}</Button>
          <Button type="submit" variant="neutral" ink="neutral" size="sm" disabled={busy} data-shelf-name-ask="">
            {alone ? t('shelf:name.now') : t('shelf:add.ask')}
          </Button>
        </div>
      </form>
    );
  }
  return (
    <ListRow
      ref={opener as never}
      as="button"
      inset="none"
      className="dev-ws-foryou-row"
      data-ws-setting="community-name"
      onClick={() => setEditing(true)}
      leading={icon}
      title={t('shelf:name.title')}
      subtitle={own || t('shelf:name.afterFirst', { app: first })}
      subtitleClassName={WRAP}
    />
  );
}

export function ConnectionRows({ slug, shelf }: { slug: string; shelf: Shelf }): ReactNode {
  const t = useMessages('shelf');
  const [state, setState] = useState<{ canAsk: boolean; connections: Connection[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const wanted = shelf.apps.length > 1;
  const load = useCallback(async () => { setState(await readConnections(slug)); }, [slug]);
  useEffect(() => { if (wanted) void load(); }, [wanted, load]);
  if (!wanted || !state?.connections.length) return null;
  const keyOf = (c: Connection) => `${c.provider.slug}/${c.offer}/${c.reader.slug}`;

  async function set(c: Connection, on: boolean) {
    if (busy) return;
    setBusy(keyOf(c));
    setError('');
    try {
      const asked = await setConnection(slug, c, on) as { decided?: boolean; href?: string };
      if (on && asked.decided === false && asked.href) { window.location.hash = asked.href; return; }
      await load();
    } catch (err) {
      setError(plainErrorText(err, t('shelf:connections.failed')));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div data-shelf-connections="">
      {state.connections.map((c) => (
        <ListRow
          key={keyOf(c)}
          inset="none"
          className="dev-ws-foryou-row"
          data-shelf-connection={keyOf(c)}
          leading={<IconTile size="xs"><LinkIcon aria-hidden="true" /></IconTile>}
          title={t('shelf:connections.reads', { reader: c.reader.name, offer: c.name, provider: c.provider.name })}
          titleClassName={WRAP}
          subtitle={c.why || c.description || undefined}
          subtitleClassName={WRAP}
          chevron={false}
          trailing={c.status === 'asked' && c.href ? (
            <a href={c.href} className="text-sm font-semibold text-[color:var(--accent)]">{t('shelf:connections.voting')}</a>
          ) : !state.canAsk ? (
            <span className="text-sm text-zinc-500 dark:text-zinc-400">{t(c.status === 'on' ? 'shelf:connections.on' : 'shelf:connections.off')}</span>
          ) : (
            <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy !== null} onClick={() => { void set(c, c.status === 'off'); }}>
              {t(c.status === 'on' ? 'shelf:connections.turnOff' : 'shelf:connections.ask')}
            </Button>
          )}
        />
      ))}
      {error ? <InlineError className="pb-3" message={error} /> : null}
    </div>
  );
}

export const SUGGESTS_MAX = 4;

export function SuggestsRows({ slug, suggested }: {
  slug: string;
  /** What it suggests today (GET /api/apps/:slug `goes_well_with`). */
  suggested: SuggestedApp[];
}): ReactNode {
  const t = useMessages('shelf');
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [proposed, setProposed] = useState<string | null>(null);
  const templates = useTemplates(picking);
  const offered = (templates || []).filter((a) => a.slug !== slug && !suggested.some((s) => s.slug === a.slug));

  async function propose(next: SuggestedApp[]) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      setProposed((await proposeSuggests(slug, next.map(({ slug: s, why }) => ({ slug: s, why })), t('shelf:suggests.failed'))) || '');
      setPicking(false);
    } catch (err) {
      setError(plainErrorText(err, t('shelf:suggests.failed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-shelf-suggests="">
      <p className="dev-ws-settings-note pt-3">{t('shelf:suggests.explain')}</p>
      {suggested.map((app) => (
        <ListRow
          key={app.slug}
          inset="none"
          className="dev-ws-foryou-row"
          data-shelf-suggests-app={app.slug}
          leading={<AppTile app={app} className="h-8 w-8" />}
          title={app.name}
          subtitle={app.why || undefined}
          subtitleClassName={WRAP}
          chevron={false}
          trailing={(
            <Button
              variant="unstyled"
              size="none"
              ink="none"
              type="button"
              className="un-touch-target flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 dark:text-zinc-400"
              aria-label={t('shelf:suggests.remove', { app: app.name })}
              disabled={busy || proposed !== null}
              onClick={() => { void propose(suggested.filter((s) => s.slug !== app.slug)); }}
            >
              <XIcon className="h-4 w-4" aria-hidden="true" />
            </Button>
          )}
        />
      ))}
      {suggested.length < SUGGESTS_MAX && proposed === null ? (
        <ListRow
          as="button"
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting="suggest-app"
          aria-expanded={picking}
          onClick={() => setPicking(!picking)}
          leading={<IconTile size="xs"><PlusIcon aria-hidden="true" /></IconTile>}
          title={t('shelf:suggests.add')}
          subtitle={t('shelf:suggests.addSub', { count: SUGGESTS_MAX })}
          subtitleClassName={WRAP}
        />
      ) : null}
      {picking ? (
        <div data-shelf-suggests-pick="">
          {templates && !offered.length ? <p className="dev-ws-settings-note pb-3">{t('shelf:suggests.none')}</p> : null}
          {offered.slice(0, 20).map((app) => (
            <ListRow
              key={app.slug}
              as="button"
              inset="none"
              className="dev-ws-foryou-row"
              data-shelf-suggests-pick-app={app.slug}
              disabled={busy}
              onClick={() => { void propose([...suggested, app]); }}
              leading={<AppTile app={app} className="h-8 w-8" />}
              title={app.name}
              subtitle={app.why || undefined}
              chevron={false}
            />
          ))}
        </div>
      ) : null}
      {proposed !== null ? (
        <p className="pb-3 text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400" data-shelf-suggests-proposed="">
          <RichMessage id="project:settings.template.proposed" components={[proposed ? <a href={proposed} className={NOTE_LINK} /> : <span />]} />
        </p>
      ) : null}
      {error ? <InlineError className="pb-3" message={error} /> : null}
    </div>
  );
}
