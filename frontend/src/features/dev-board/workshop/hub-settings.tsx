/**
 * A PROJECT'S SETTINGS, ON ITS HUB (16 Dec 2026). The ⋯'s "Settings" row
 * opens them in the hub's own two columns: the banner stays as it is, with
 * its picture, its Open button and its ⋯, and only the cards under it
 * change, under one "Settings" heading whose ✕ brings the hub back.
 *
 * Until then a setting was behind two menus and a dialog: the ⋯, its
 * "Settings & rules" list, then "Project settings". Every row of that list
 * is here, in the hub's thin column what people look at and change now and
 * then (General, People, Activity) and in the wide one what decides who may
 * do what (Access and approvals, Technical, Danger zone).
 *
 * WHAT IS CHANGED IN PLACE: the name, who can see the project and how its
 * changes are approved, whether other people may make their own version,
 * whether it is offered as a template (a proposal: TemplateCard), and
 * deleting it. What has an editor of its own keeps it, one press away:
 * the picture, the members, the topics, rules of the project's own, the web
 * address and its DNS records, the secrets, the usage figures.
 *
 * WHEN IT TAKES EFFECT is said on each card: a change that is a proposal
 * "Goes to a vote", one that is not "Applies now".
 *
 * WHO SEES WHAT is what the old list decided, gate for gate. Anybody who may
 * take part opens it; somebody who may not change who can see the project
 * reads how it stands instead of finding nothing.
 *
 * `#dc-secrets-state` is AppView.refreshDevChatSecretsState()'s leaf, as it
 * was in the ⋯: it is rendered empty and React never writes into it.
 */

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PersonAvatar } from '@/components/ui/feed';
import { ListRow, SectionHeader } from '@/components/ui/grouped-list';
import { IconTile } from '@/components/ui/icon-tile';
import {
  AdjustmentsIcon, ArrowPathIcon, ArrowUpTrayIcon, ChartBarIcon, GlobeIcon, HashIcon, KeyIcon, LinkIcon, LockIcon,
  PencilSparklesIcon, PencilSquareIcon, ShieldCheckIcon, DraftTrashIcon, UserGroupIcon, UserPlusIcon, XIcon,
} from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';

import { changeHref } from '../../../lib/change-href';
import { plainErrorText } from '../../../lib/error-text';
import { RichMessage, useMessages } from '../../../lib/i18n/react';
import { radioGroupKeys } from '../../../lib/radio-group';
import { reducedMotion } from '../../../lib/reduced-motion';
import { deleteApp, proposeAppName, setAppCopying } from '../../apps/app-acts';
import { FeaturedIllustrationEditor } from '../../apps/featured-illustration-editor';
import { InlineError } from '../../apps/load-error';
import { UsageSheet } from '../../popularity/usage-sheet';
import { offersAsTemplate, proposeTemplate } from '../../templates/propose';
import { UpdatesSheet } from '../../versions/updates-sheet';
import { currentValue, presetName, presetOf, presetValue, type PresetKey } from '../../who-decides/model';
import { Picked, PresetTiles, type Viewer } from '../../who-decides/parts';
import { proposeWhoDecides } from '../../who-decides/propose';
import { homeOfAdded } from '../../shelf/model';
import { AppsRows, CommunityNameRow, ConnectionRows, SuggestsRows } from '../../shelf/settings-cards';
import { callAppView } from '../card/fold';
import { SuggestBackDialog, suggestBackTarget, versionOfApp } from '../suggest-back-dialog';
import { approvalLine, openInviteLinks, reloadCommunity, type CommunityPayload } from './community-card';
import { hubAlone } from './hub-cards';

const HEAD = 'px-1 pb-0 pt-2';
const WRAP = 'whitespace-normal';

/** When a card's changes take effect, beside its heading. */
type When = 'vote' | 'now';

function Card({ name, title, when, children }: {
  /** The card's `data-ws-settings-card`, for the styles and the checks. */
  name: string;
  title: string;
  when?: When;
  children: ReactNode;
}): ReactNode {
  const t = useMessages('project');
  const id = useId();
  return (
    <section className="dev-ws-hub-section" data-ws-settings-card={name} aria-labelledby={id}>
      <div className="dev-ws-hub-sechead">
        <SectionHeader id={id} className={HEAD}>{title}</SectionHeader>
        {when ? (
          <span className="dev-ws-settings-when" data-ws-settings-when={when}>
            {when === 'vote' ? t('project:settings.when.vote') : t('project:settings.when.now')}
          </span>
        ) : null}
      </div>
      <div className="dev-ws-strip dev-ws-foryou">{children}</div>
    </section>
  );
}

/** A row that opens an editor of its own. */
function DoorRow({ row, icon, title, sub, onClick }: {
  row: string;
  icon: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  onClick: () => void;
}): ReactNode {
  return (
    <ListRow
      as="button"
      inset="none"
      className="dev-ws-foryou-row"
      data-ws-setting={row}
      onClick={onClick}
      leading={<IconTile size="xs">{icon}</IconTile>}
      title={title}
      subtitle={sub}
      subtitleClassName={WRAP}
    />
  );
}

// ── General ──────────────────────────────────────────────────────────────

/** The project's name, changed in place: a proposal, applied once voted in. */
function NameRow({ slug, name }: { slug: string; name: string }): ReactNode {
  const t = useMessages('project');
  const tDialogs = useMessages('dialogs');
  const tCore = useMessages('core');
  const fieldId = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [proposed, setProposed] = useState<{ name: string; sessionId: number | null } | null>(null);

  useEffect(() => {
    if (editing) { input.current?.focus(); input.current?.select(); }
  }, [editing]);
  const close = () => {
    setEditing(false);
    setError('');
    queueMicrotask(() => opener.current?.focus({ preventScroll: true }));
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const next = (input.current?.value || '').trim();
    if (next.length < 3) { setError(tDialogs('dialogs:rename.error.tooShort')); return; }
    if (next.length > 64) { setError(tDialogs('dialogs:rename.error.tooLong')); return; }
    if (next === name) { setError(tDialogs('dialogs:rename.error.same')); return; }
    setBusy(true);
    setError('');
    try {
      const sessionId = await proposeAppName(slug, next, tDialogs('dialogs:rename.error.failed'));
      setProposed({ name: next, sessionId });
      close();
      callAppView('refreshDevData', 'vote');
    } catch (err) {
      setError(plainErrorText(err, tDialogs('dialogs:rename.error.network')));
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <form className="dev-ws-settings-form" onSubmit={submit} data-ws-setting="rename">
        <label htmlFor={fieldId} className="dev-ws-settings-label">{tDialogs('dialogs:rename.newName')}</label>
        <Input
          id={fieldId}
          ref={input}
          type="text"
          defaultValue={name}
          minLength={3}
          maxLength={64}
          autoComplete="off"
          onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}
        />
        <p className="dev-ws-settings-note">{t('project:settings.name.note')}</p>
        {error ? <InlineError message={error} /> : null}
        <div className="dev-ws-settings-acts">
          <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy} onClick={close}>{tCore('core:common.cancel')}</Button>
          <Button type="submit" variant="neutral" ink="neutral" size="sm" disabled={busy} data-ws-settings-propose-name="">
            {busy ? tDialogs('dialogs:rename.submitting') : t('project:settings.name.propose')}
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
      data-ws-setting="rename"
      onClick={() => setEditing(true)}
      leading={<IconTile size="xs"><PencilSquareIcon aria-hidden="true" /></IconTile>}
      title={t('project:menu.rename.title')}
      subtitle={proposed
        ? <span role="status">{t('project:settings.name.waiting', { name: proposed.name })}</span>
        : name}
      subtitleClassName={WRAP}
    />
  );
}

// ── Access and approvals ─────────────────────────────────────────────────

type Visibility = 'private' | 'public';
const VISIBILITIES: readonly Visibility[] = ['private', 'public'];

/** Who can see it and how its changes are approved: one proposal for both. */
/** The app's public link (../../shelf/public-link.tsx), on a private project: its Share dialog has it. */
function PublicLinkRow(): ReactNode {
  const t = useMessages('project');
  return (
    <DoorRow row="public-link" icon={<LinkIcon aria-hidden="true" />}
      title={t('project:settings.publicLink.title')} sub={t('project:settings.publicLink.sub')}
      onClick={() => window.UsernodeReact?.dialogs?.share?.open()} />
  );
}

function AccessCard({ slug, data }: { slug: string; data: CommunityPayload }): ReactNode {
  const t = useMessages('project');
  const tDialogs = useMessages('dialogs');
  const seeId = useId();
  const ruleId = useId();
  const [vis, setVis] = useState<Visibility | null>(null);
  const [preset, setPreset] = useState<PresetKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState<{ sessionId: number | null } | null>(null);

  const current = currentValue(data.approval || null);
  const nowPreset = presetOf(current);
  const viewer: Viewer = { isCreator: !!data.is_creator, creator: data.approval?.creator?.username || null };
  const view: Visibility = data.visibility?.view === 'public' ? 'public' : 'private';
  // Public, but built by invitation: neither row is it until one is picked.
  const limited = data.visibility?.view === 'public' && data.visibility?.build === 'private';
  const shown: Visibility | null = vis || (limited ? null : view);
  const pick = (next: Visibility) => { setVis(next); setOpened(null); };
  const keys = radioGroupKeys(VISIBILITIES, shown, pick);
  const visChanged = !!vis && (vis !== view || limited);
  const ruleChanged = !!preset && preset !== nowPreset;
  const changed = visChanged || ruleChanged;
  const waiting = data.who_decides_change || null;
  const goingPublic = (vis || view) === 'public';
  const rulePicked = preset || nowPreset;

  async function propose() {
    if (busy || !changed) return;
    setBusy(true);
    setError('');
    try {
      const result = await proposeWhoDecides(slug, {
        visibility: visChanged ? vis : null,
        governance: ruleChanged && preset ? presetValue(preset) : null,
      });
      if (result.state === 'notVerified') { setError(tDialogs('dialogs:whoDecides.notVerified')); return; }
      setOpened({ sessionId: result.sessionId });
      setVis(null);
      setPreset(null);
      void reloadCommunity(slug);
    } catch (err) {
      setError(plainErrorText(err, tDialogs('dialogs:whoDecides.error')));
    } finally {
      setBusy(false);
    }
  }

  const voteId = opened?.sessionId || waiting?.session_id || null;
  // An app added to a community is seen by the community's people, so that
  // is the community's setting and only its own rule is here.
  const partOf = homeOfAdded(data.shelf, slug);
  return (
    <Card name="access" title={t('project:settings.access.title')} when="vote">
      {partOf ? (
        <p className="dev-ws-settings-note py-3" data-ws-setting="visibility-of-community">
          <RichMessage id="project:settings.access.ofCommunity" values={{ community: partOf.name }}
            components={[<a className="dev-ws-settings-link" href={`#app/${encodeURIComponent(partOf.slug)}/workshop`} />]} />
        </p>
      ) : (
      <div className="dev-ws-settings-block">
        <h3 id={seeId} className="dev-ws-settings-label">{tDialogs('dialogs:whoDecides.see.title')}</h3>
        <div role="radiogroup" aria-labelledby={seeId} data-ws-setting="visibility" onKeyDown={keys.onKeyDown}>
          {VISIBILITIES.map((v) => (
            <ListRow
              key={v}
              as="button"
              inset="none"
              className="dev-ws-foryou-row"
              role="radio"
              aria-checked={shown === v}
              tabIndex={keys.tabIndex(v)}
              data-ws-settings-see={v}
              onClick={() => pick(v)}
              leading={<IconTile size="xs">{v === 'private' ? <LockIcon aria-hidden="true" /> : <GlobeIcon aria-hidden="true" />}</IconTile>}
              title={tDialogs(v === 'public' ? 'dialogs:whoDecides.see.public' : 'dialogs:whoDecides.see.private')}
              subtitle={tDialogs(v === 'public' ? 'dialogs:whoDecides.see.publicSub' : 'dialogs:whoDecides.see.privateSub')}
              subtitleClassName={WRAP}
              chevron={false}
              trailing={<Picked on={shown === v} />}
            />
          ))}
        </div>
        {limited && !vis ? <p className="dev-ws-settings-note">{tDialogs('dialogs:whoDecides.see.limitedNote')}</p> : null}
        {visChanged && vis === 'public' && data.repo_visibility_follows_project
          ? <p className="dev-ws-settings-note">{tDialogs('dialogs:whoDecides.see.publicSource')}</p> : null}
      </div>
      )}
      {view === 'private' ? <PublicLinkRow /> : null}
      <div className="dev-ws-settings-block" data-ws-setting="who-decides">
        <h3 id={ruleId} className="dev-ws-settings-label">{tDialogs('dialogs:whoDecides.rule.title')}</h3>
        {goingPublic && (rulePicked === 'open_floor' || rulePicked === 'two_yeses') ? (
          <p className="dev-ws-settings-note">{tDialogs('dialogs:whoDecides.publicWarning')}</p>
        ) : null}
        <PresetTiles
          picked={rulePicked}
          now={nowPreset}
          viewer={viewer}
          labelId={ruleId}
          onPick={(key) => { setPreset(key); setOpened(null); }}
        />
        <ListRow
          as="button"
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting="own-rules"
          onClick={() => window.UsernodeReact?.dialogs?.whoDecides?.open({ slug, screen: 'own' })}
          leading={<IconTile size="xs"><AdjustmentsIcon aria-hidden="true" /></IconTile>}
          title={t('project:settings.access.own')}
          subtitle={current && !nowPreset
            ? tDialogs('dialogs:whoDecides.own.picked', { count: current.rules.length })
            : tDialogs('dialogs:whoDecides.own.sub')}
          subtitleClassName={WRAP}
        />
      </div>
      <div className="dev-ws-settings-foot">
        {error ? <InlineError message={error} /> : null}
        {waiting || opened ? (
          <p className="dev-ws-settings-note" role="status" data-ws-settings-waiting="">
            {`${changed ? tDialogs('dialogs:whoDecides.waitingSub') : t('project:settings.access.waiting')} `}
            {voteId ? <a className="dev-ws-settings-link" href={changeHref(slug, voteId)}>{tDialogs('dialogs:whoDecides.open')}</a> : null}
          </p>
        ) : null}
        <div className="dev-ws-settings-acts">
          {changed ? (
            <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy} onClick={() => { setVis(null); setPreset(null); setError(''); }}>
              {t('project:settings.access.undo')}
            </Button>
          ) : null}
          <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy || !changed} onClick={() => void propose()} data-ws-settings-propose="">
            {busy ? tDialogs('dialogs:whoDecides.proposing') : t('project:settings.access.propose')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** The same two facts, read only, for somebody who may not change them. */
function AccessFacts({ data }: { data: CommunityPayload }): ReactNode {
  const t = useMessages('project');
  const tDialogs = useMessages('dialogs');
  const open = data.visibility?.view === 'public';
  const preset = presetOf(currentValue(data.approval || null));
  const viewer: Viewer = { isCreator: !!data.is_creator, creator: data.approval?.creator?.username || null };
  const see = open && data.visibility?.build === 'private'
    ? 'dialogs:whoDecides.see.limitedName'
    : open ? 'dialogs:whoDecides.see.public' : 'dialogs:whoDecides.see.private';
  return (
    <Card name="access" title={t('project:settings.access.title')}>
      {data.visibility ? (
        <ListRow
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting="visibility"
          leading={<IconTile size="xs">{open ? <GlobeIcon aria-hidden="true" /> : <LockIcon aria-hidden="true" />}</IconTile>}
          title={tDialogs('dialogs:whoDecides.see.title')}
          subtitle={tDialogs(see)}
          subtitleClassName={WRAP}
          chevron={false}
        />
      ) : null}
      {data.approval ? (
        <ListRow
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting="who-decides"
          leading={<IconTile size="xs"><ShieldCheckIcon aria-hidden="true" /></IconTile>}
          title={preset ? presetName(preset, viewer) : tDialogs('dialogs:whoDecides.rule.title')}
          subtitle={approvalLine(data.approval, data)}
          subtitleClassName={WRAP}
          chevron={false}
        />
      ) : null}
      {data.visibility?.view === 'private' && data.is_member ? <PublicLinkRow /> : null}
    </Card>
  );
}

/** #7801: the maker's switch for whether other people may make their own version. */
function CopyingCard({ slug, app }: { slug: string; app: any }): ReactNode {
  const t = useMessages('project');
  const tDialogs = useMessages('dialogs');
  const [allowed, setAllowed] = useState(!!app.copying_allowed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function turn(next: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const stored = await setAppCopying(slug, next, tDialogs('dialogs:appSettings.copying.error'));
      setAllowed(stored);
      // The open project's own record, so the page reads the same next time.
      app.copying_allowed = stored;
    } catch (err) {
      setError(plainErrorText(err, tDialogs('dialogs:appSettings.copying.error')));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card name="copying" title={tDialogs('dialogs:appSettings.copying.heading')} when="now">
      <ListRow
        as="label"
        inset="none"
        className="dev-ws-foryou-row"
        data-ws-setting="copying"
        title={t('project:settings.copying.title')}
        subtitle={tDialogs('dialogs:appSettings.copying.sub')}
        titleClassName={WRAP}
        subtitleClassName={WRAP}
        chevron={false}
        trailing={<Switch checked={allowed} disabled={busy} onChange={(event) => { void turn(event.target.checked); }} />}
      />
      {error ? <InlineError className="pb-3" message={error} /> : null}
    </Card>
  );
}

/** The link a settings card's note opens: the proposal the press made. */
const NOTE_LINK = 'text-violet-700 underline dark:text-violet-400';

/**
 * Whether the project offers itself as a template: something other groups
 * try, then start their own from. It is a line of dapp.json
 * (`template.enabled`), so the switch shows how it is now and a press asks
 * for the vote (POST /api/apps/:slug/template-pr) rather than flipping it;
 * once asked, the switch rests and the note links to the proposal. A
 * version is never a template itself, so its settings have no such card.
 */
function TemplateCard({ slug, app }: { slug: string; app: any }): ReactNode {
  const t = useMessages('project');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // null: nothing asked yet. '' : asked, and the reply named no address.
  const [proposed, setProposed] = useState<string | null>(null);
  async function turn(next: boolean) {
    if (busy || proposed !== null) return;
    setBusy(true);
    setError('');
    try {
      setProposed((await proposeTemplate(slug, next, t('project:settings.template.failed'))) || '');
    } catch (err) {
      setError(plainErrorText(err, t('project:settings.template.failed')));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card name="template" title={t('project:settings.template.heading')} when="vote">
      <ListRow
        as="label"
        inset="none"
        className="dev-ws-foryou-row"
        data-ws-setting="template"
        title={t('project:settings.template.title')}
        subtitle={t('project:settings.template.sub')}
        titleClassName={WRAP}
        subtitleClassName={WRAP}
        chevron={false}
        trailing={(
          <Switch
            checked={offersAsTemplate(app)}
            disabled={busy || proposed !== null}
            onChange={(event) => { void turn(event.target.checked); }}
          />
        )}
      />
      {proposed !== null ? (
        <p className="pb-3 text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400" data-ws-template-proposed="">
          <RichMessage
            id="project:settings.template.proposed"
            components={[proposed ? <a href={proposed} className={NOTE_LINK} /> : <span />]}
          />
        </p>
      ) : null}
      {error ? <InlineError className="pb-3" message={error} /> : null}
      {/* What it goes well with: a template's alone. */}
      {offersAsTemplate(app) ? <SuggestsRows slug={slug} suggested={Array.isArray(app.goes_well_with) ? app.goes_well_with : []} /> : null}
    </Card>
  );
}

// ── Danger zone ──────────────────────────────────────────────────────────

/** #2161: delete the project, its name typed, and the other people in it acknowledged. */
function DangerCard({ slug, app }: { slug: string; app: any }): ReactNode {
  const t = useMessages('project');
  const tDialogs = useMessages('dialogs');
  const tCore = useMessages('core');
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const others = Math.max(0, (Number(app.contributor_count) || 0) - 1);
  const armed = typed === app.name && (!others || ack);

  async function remove(event: FormEvent) {
    event.preventDefault();
    if (busy || !armed) return;
    setBusy(true);
    setError('');
    try {
      await deleteApp(slug, typed, others > 0 && ack, tDialogs('dialogs:appSettings.danger.error'));
    } catch (err) {
      setError(plainErrorText(err, tDialogs('dialogs:appSettings.danger.error')));
      setBusy(false);
      return;
    }
    const w = window as any;
    w.App?.navigateHome?.();
    w.PlatformUI?.toast?.(tDialogs('dialogs:appSettings.danger.deleted'));
    // A failed refresh must not read as a failed deletion.
    Promise.resolve().then(() => w.Home?.load?.()).catch(() => {});
  }

  return (
    <Card name="danger" title={tDialogs('dialogs:appSettings.danger.heading')}>
      {!app.can_delete ? (
        <p className="dev-ws-settings-note py-3" role="status" data-ws-setting="delete-blocked">
          {tDialogs('dialogs:appSettings.delete.blocked.shared', { count: others })}
        </p>
      ) : !open ? (
        <ListRow
          as="button"
          inset="none"
          className="dev-ws-foryou-row"
          data-ws-setting="delete"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          leading={<IconTile size="xs"><DraftTrashIcon aria-hidden="true" /></IconTile>}
          title={t('project:settings.delete.title')}
          titleClassName="text-red-700 dark:text-red-400"
          subtitle={t('project:settings.delete.sub')}
          subtitleClassName={WRAP}
        />
      ) : (
        <form className="dev-ws-settings-form" onSubmit={remove} data-ws-setting="delete">
          <p className="dev-ws-settings-note">{tDialogs('dialogs:appSettings.danger.explanation.named', { app: app.name })}</p>
          <label htmlFor={fieldId} className="dev-ws-settings-label">
            <RichMessage id="dialogs:appSettings.danger.confirmLabel" values={{ app: app.name }} components={[<strong />]} />
          </label>
          <Input id={fieldId} autoFocus autoComplete="off" value={typed} disabled={busy} onChange={(event) => setTyped(event.target.value)} />
          {others ? (
            <label className="flex cursor-pointer select-none items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-red-600" checked={ack} disabled={busy} onChange={(event) => setAck(event.target.checked)} />
              <span>{tDialogs('dialogs:appSettings.danger.sharedAck', { count: others })}</span>
            </label>
          ) : null}
          {error ? <InlineError message={error} /> : null}
          <div className="dev-ws-settings-acts">
            <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy} onClick={() => { setOpen(false); setTyped(''); setAck(false); setError(''); }}>
              {tCore('core:common.cancel')}
            </Button>
            <Button type="submit" variant="destructive" ink="danger" size="sm" disabled={busy || !armed}>
              {busy ? tDialogs('dialogs:appSettings.danger.deleting') : tDialogs('dialogs:appSettings.danger.submit')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

// ── The page ─────────────────────────────────────────────────────────────

export function HubSettings({ slug, name, app, data, selfHosted, showsMembers, canManageIllustration, onClose }: {
  slug: string;
  name: string;
  /** The open project's record (AppView.appData), for the rows' gates. */
  app: any;
  data: CommunityPayload | null;
  /** Homeroom's own project: no app of its own, so no usage, address or deleting. */
  selfHosted: boolean;
  /** AppView._plusMenuShowsMembers(): who may open Members & approvals. */
  showsMembers: boolean;
  canManageIllustration: boolean;
  onClose: () => void;
}): ReactNode {
  const t = useMessages('project');
  const tDialogs = useMessages('dialogs');
  const headId = useId();
  const head = useRef<HTMLHeadingElement | null>(null);
  const [sheet, setSheet] = useState<null | 'picture' | 'usage' | 'updates' | 'suggest'>(null);
  const viewerId = (typeof window !== 'undefined' && (window as any).App?.user?.id) || null;
  const versionOf = app && !selfHosted ? versionOfApp(app) : null;
  const suggestTarget = app && !selfHosted ? suggestBackTarget(app, viewerId) : null;
  const canManage = !!app?.can_manage && !selfHosted;
  const shelf = data?.shelf || null;
  // An added app's own settings: its community's people and audience are not among them.
  const partOf = homeOfAdded(shelf, slug);

  // OPENED FROM THE ⋯, which is in the banner above: the heading takes the
  // focus the menu let go of, and comes into view where the banner fills the
  // window (a phone).
  useEffect(() => {
    const el = head.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (el.getBoundingClientRect().top > window.innerHeight * 0.6) {
      el.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }
  }, []);
  // "2 required missing" beside Project secrets, written into its own leaf.
  useEffect(() => { callAppView('refreshDevChatSecretsState'); }, [slug]);

  const close = () => setSheet(null);
  const overlay = !app || !sheet ? null
    : sheet === 'picture' ? <FeaturedIllustrationEditor key={slug} app={app} onClose={close} />
    : sheet === 'usage' ? <UsageSheet key={slug} slug={slug} name={name} onClose={close} />
    : sheet === 'updates' && versionOf ? <UpdatesSheet key={slug} slug={slug} original={versionOf} onClose={close} />
    : sheet === 'suggest' && suggestTarget ? <SuggestBackDialog key={slug} slug={slug} copyName={app.name || slug} original={suggestTarget} onClose={close} />
    : null;

  return (
    <section className="dev-ws-settings" data-ws-hub-settings="" aria-labelledby={headId}>
      {/* A sheet's card moves under <body>; portalled there so React's events stay above it. */}
      {overlay ? createPortal(overlay, document.body) : null}
      <div className="dev-ws-settings-head">
        <h2 id={headId} ref={head} tabIndex={-1} className="dev-ws-settings-title">{t('project:page.title.settings')}</h2>
        <button type="button" className="dev-ws-settings-close un-touch-target" aria-label={t('project:settings.close')} title={t('project:settings.close')} onClick={onClose} data-ws-settings-close="">
          <XIcon className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      {app?.demo_mode ? (
        <Alert role="status" variant="notice" density="compact" data-ws-settings-demo="">
          <RichMessage
            id={app.approvals_required != null
              ? (app.demo_partner ? 'dialogs:appSettings.demo.noticeApprovals' : 'dialogs:appSettings.demo.noticeUnnamedApprovals')
              : (app.demo_partner ? 'dialogs:appSettings.demo.notice' : 'dialogs:appSettings.demo.noticeUnnamed')}
            values={{ partner: app.demo_partner, count: app.approvals_required ?? undefined }}
            components={[<b />]}
          />
        </Alert>
      ) : null}
      <div className="dev-ws-hub-cols" data-ws-hub-cols="two">
        <div className="dev-ws-hub-side">
          <Card name="general" title={t('project:settings.general.title')}>
            {/* What the community is called, once it has a second app; then what its first one is. */}
            {shelf && !partOf ? (
              <CommunityNameRow slug={slug} shelf={shelf} alone={hubAlone(data)} onNamed={() => { void reloadCommunity(slug); }} />
            ) : null}
            <NameRow slug={slug} name={name} />
            {canManageIllustration ? (
              <DoorRow row="featured-illustration" icon={<PencilSparklesIcon aria-hidden="true" />}
                title={t('project:menu.illustration.title')} sub={t('project:menu.illustration.sub')} onClick={() => setSheet('picture')} />
            ) : null}
            {versionOf ? (
              <DoorRow row="updates" icon={<ArrowPathIcon aria-hidden="true" />}
                title={t('project:menu.updates.title', { project: versionOf.name })}
                sub={versionOf.following ? t('project:menu.updates.on') : t('project:menu.updates.off')} onClick={() => setSheet('updates')} />
            ) : null}
            {suggestTarget ? (
              <DoorRow row="suggest-back" icon={<ArrowUpTrayIcon aria-hidden="true" />}
                title={t('project:menu.suggestBack.title', { project: suggestTarget.name })}
                sub={t('project:menu.suggestBack.sub')} onClick={() => setSheet('suggest')} />
            ) : null}
          </Card>
          <Card name="people" title={t('project:settings.people.title')}>
            {showsMembers ? (
              <ListRow
                as="button"
                inset="none"
                className="dev-ws-foryou-row"
                data-ws-setting="members"
                onClick={() => callAppView('openMembersModal')}
                leading={data?.members?.length && !selfHosted ? (
                  <span className="flex -space-x-1.5 rtl:space-x-reverse">
                    {data.members.slice(0, 3).map((m) => <PersonAvatar key={m.username} name={m.username} src={m.avatarUrl || undefined} size={32} aria-hidden="true" />)}
                  </span>
                ) : <IconTile size="xs"><UserGroupIcon aria-hidden="true" /></IconTile>}
                title={selfHosted ? t('project:menu.approvals.title') : t('project:menu.members.title')}
                subtitle={selfHosted ? t('project:menu.approvals.sub')
                  : data ? tDialogs('dialogs:whoDecides.people.membersSub', { count: Number(data.member_count) || 0 })
                  : t('project:menu.members.sub')}
                subtitleClassName={WRAP}
              />
            ) : null}
            {data?.is_member ? (
              <DoorRow row="invite" icon={<UserPlusIcon aria-hidden="true" />}
                title={t('project:menu.invite.title')} sub={t('project:menu.invite.sub')} onClick={openInviteLinks} />
            ) : null}
            <DoorRow row="topics" icon={<HashIcon aria-hidden="true" />}
              title={t('project:menu.topics.title')} sub={t('project:settings.topics.sub')}
              onClick={() => window.UsernodeReact?.dialogs?.topics?.open({ slug })} />
          </Card>
          {/* THE COMMUNITY'S APPS (docs/plans/community-apps.md): on its first
              app's settings, which are the community's. */}
          {shelf && !partOf && (shelf.canAdd || shelf.apps.length > 1) ? (
            <Card
              name="apps"
              title={shelf.apps.length > 1 ? t('project:settings.apps.titleSlots', { used: shelf.slots.used, count: shelf.slots.max }) : t('project:settings.apps.title')}
              when="vote"
            >
              <AppsRows slug={slug} shelf={shelf} />
              <ConnectionRows slug={slug} shelf={shelf} />
            </Card>
          ) : null}
          {selfHosted ? null : (
            <Card name="activity" title={t('project:settings.activity.title')}>
              <DoorRow row="usage" icon={<ChartBarIcon aria-hidden="true" />}
                title={t('project:menu.usage.title')} sub={t('project:menu.usage.sub')} onClick={() => setSheet('usage')} />
            </Card>
          )}
        </div>
        <div className="dev-ws-settings-main">
          {data ? (data.can_manage ? <AccessCard slug={slug} data={data} /> : <AccessFacts data={data} />) : null}
          {app?.can_toggle_copy && !selfHosted ? <CopyingCard key={slug} slug={slug} app={app} /> : null}
          {/* Directly under the copying card. For the people the Updates row
              is for (anyone at these settings), on a project that is not
              itself a version: the press is a proposal, so the server's own
              gate says who may make it. */}
          {app && !selfHosted && !versionOf ? <TemplateCard key={`template:${slug}`} slug={slug} app={app} /> : null}
          <Card name="technical" title={t('project:settings.technical.title')}>
            {canManage ? (
              <DoorRow row="domain" icon={<GlobeIcon aria-hidden="true" />}
                title={t('project:settings.domain.title')} sub={t('project:menu.domain.sub')}
                onClick={() => window.UsernodeReact?.dialogs?.appDomain?.open({ slug })} />
            ) : null}
            <DoorRow
              row="secrets"
              icon={<KeyIcon aria-hidden="true" />}
              title={(
                <span className="flex flex-wrap items-center gap-x-2">
                  {selfHosted ? t('project:menu.secrets.platformTitle') : t('project:menu.secrets.appTitle')}
                  <span id="dc-secrets-state" className="text-xs font-normal text-zinc-500 dark:text-zinc-500"></span>
                </span>
              )}
              sub={selfHosted ? t('project:menu.secrets.platformSub') : t('project:menu.secrets.appSub')}
              onClick={() => (window as any).Secrets?.openForCurrentApp?.()}
            />
          </Card>
          {app && !selfHosted && (app.can_delete || app.delete_block === 'shared') ? <DangerCard key={slug} slug={slug} app={app} /> : null}
        </div>
      </div>
    </section>
  );
}
