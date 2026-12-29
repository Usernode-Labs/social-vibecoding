/**
 * Share dialog (#share-modal).
 *
 * The app's public URL, a copy button, and an "Open in new tab" link.
 *
 * Markup extracted verbatim from Shell.tsx by #1078 chunk A; #1078 chunk I
 * moved the behaviour in and made it stateful. The render output is still
 * byte-identical to what the shell shipped — same ids, same class strings,
 * same `hidden` semantics, same data-* attributes — and
 * tests/baselines/shell-markup.json plus the prerendered public/index.html in
 * this commit are the proof.
 *
 * ── What moved, and from where ────────────────────────────────────────
 *
 * `AppView.openShareModal` / `.closeShareModal` / `.copyShareUrl` were
 * public/js/app-view.js:13170-13218; the close-button and backdrop listeners
 * (including the `modalDismissGuarded` ghost-click check, which lives in
 * `useDialog` now) were public/js/app.js's `bindEvents`.
 * `AppView.openShareModal()` survives as a one-line forward — the drawer's
 * Share row and the app-view header both call it by name.
 *
 * `resolveDevHost` is reached as a global for the same reason every other
 * legacy name here is: public/js/dev-host.js is a classic script that
 * publishes `window.resolveDevHost`, and a bundle module cannot import it.
 * It rewrites `http://localhost:<port>` URLs to whatever hostname the browser
 * is actually on, so a phone on the LAN gets a link that resolves.
 *
 * The URL field stays UNCONTROLLED (a ref, not `value`): a controlled input
 * renders a `value` attribute in the prerender pass and this document is
 * compared against the hand-written shell attribute for attribute.
 *
 * ── Who can open the link (#3657) ─────────────────────────────────────
 *
 * The link is the app's own address for every audience, and the line under
 * the title says who it opens for, read off the running app's record:
 * `view_visibility` (or, where only that is to hand, the derived `audience`,
 * whose 'open' is exactly view-public). A private community or a Just you
 * project opens for its members only, so the dialog says so and offers the
 * way to add people: "Invite people" hands over to the Homeroom menu's
 * invite pane (the same door the project hub's Invite uses). A public one
 * opens for anyone with an account. `shareAudience` is pure and unit-tested.
 *
 * ── A public link (docs/plans/community-apps.md) ──────────────────────
 *
 * A private app may have a link anybody can look through with no account.
 * Its part is ../shelf/public-link.tsx: a row that says whether it is on, and
 * a second screen that asks the community for one. While one is on it is the
 * link the field offers, and the line under the title says so.
 */

import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { DialogCard, DialogRoot } from '@/components/ui/dialog';
import { ArrowRightIcon, ChevronLeftIcon, UserGroupIcon, XIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';

import { useMessages } from '../../lib/i18n/react';
import { useDialog } from './use-dialog';
import { legacyCopy } from '../message-actions/clipboard';
import { MakeLink, PublicLinkRows, usePublicLinks } from '../shelf/public-link';

export type ShareAudience = 'members' | 'public';

/**
 * Who the shared link opens for. Anything that is not positively view-public
 * reads as members-only: saying "only members" about an app that is in fact
 * public costs a little reach, while saying "anyone" about a private one is
 * a promise the link will not keep.
 */

/**
 * A public project's page on Homeroom, `/app/<slug>`, the address Share
 * copies for it; null for any other project, which shares its app's own.
 */
export function publicPageUrl(data: unknown): string | null {
  const d = data as { slug?: unknown; view_visibility?: unknown; self_hosted?: unknown } | null | undefined;
  if (!d || d.view_visibility !== 'public' || d.self_hosted || typeof d.slug !== 'string' || !d.slug) return null;
  if (typeof location === 'undefined') return null;
  return `${location.origin}/app/${encodeURIComponent(d.slug)}`;
}

export function shareAudience(app: { view_visibility?: unknown; audience?: unknown } | null | undefined): ShareAudience {
  if (!app) return 'members';
  if (app.view_visibility === 'public') return 'public';
  if (app.view_visibility == null && app.audience === 'open') return 'public';
  return 'members';
}

export const SHARE_COPY: Readonly<Record<ShareAudience, string>> = Object.freeze({
  members: 'dialogs:share.audience.members',
  public: 'dialogs:share.audience.public',
});

/**
 * The Homeroom menu's invite pane for the app in context (the project hub's
 * Invite does the same). Reached as a global, like the hub reaches it, and
 * opened straight onto the pane, once (AppContext.openInvite).
 */
function openInvitePane(): void {
  const ctx = (window as unknown as {
    AppContext?: { openInvite?: () => Promise<void> };
  }).AppContext;
  if (!ctx) return;
  void ctx.openInvite?.();
}

export function ShareDialog() {
  const t = useMessages('dialogs');
  const inputRef = useRef<HTMLInputElement>(null);
  const [href, setHref] = useState('');
  // #4405: the project's Homeroom address, shown under the field when the
  // link offered is the project's own custom domain.
  const [alsoAt, setAlsoAt] = useState('');
  const [copyLabel, setCopyLabel] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [audience, setAudience] = useState<ShareAudience>('members');
  const flashRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set by "Invite people" and read once the dialog's exit has landed: the
  // kit cannot present the menu's sheet while it is still taking this
  // dialog down, so the hand-off waits for onClose (which rides the exit).
  const inviteNext = useRef(false);
  // The private app whose public link this dialog also shows.
  const [linkApp, setLinkApp] = useState<{ slug: string; name: string } | null>(null);
  const [making, setMaking] = useState(false);

  const dialog = useDialog('share', {
    onOpen: () => {
      inviteNext.current = false;
      setMaking(false);
      const data = window.AppView?.appData as { slug?: unknown; name?: unknown; self_hosted?: unknown; view_visibility?: unknown; audience?: unknown } | undefined;
      const opensFor = shareAudience(data);
      setAudience(opensFor);
      setLinkApp(opensFor === 'members' && data && !data.self_hosted && typeof data.slug === 'string'
        ? { slug: data.slug, name: String(data.name || data.slug) } : null);
      const raw = (window.AppView?.appData?.url as string) || '';
      // A public project's link is its page on Homeroom (21 Oct 2026): a
      // stranger lands on the project's page, where Try it is one tap, and
      // the link unfurls with its name, what it is and its cover
      // (routes/project-preview.js); a member who opens it gets the app.
      // The app's own address is named under the field.
      const page = publicPageUrl(window.AppView?.appData);
      // #4405: otherwise, once a custom domain is live the server offers it
      // as the share address (share_url); the Homeroom address keeps working
      // and is named under the field.
      const share = page || (window.AppView?.appData?.share_url as string) || raw;
      const url = share && !page && window.resolveDevHost ? window.resolveDevHost(share) : share;
      if (inputRef.current) inputRef.current.value = url;
      setHref(url);
      setAlsoAt(share && raw && share !== raw ? raw.replace(/^https?:\/\//, '') : '');
      setCopyLabel('idle');
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
    },
    onClose: () => {
      if (flashRef.current) clearTimeout(flashRef.current);
      flashRef.current = null;
      setCopyLabel('idle');
      if (inviteNext.current) {
        inviteNext.current = false;
        openInvitePane();
      }
    },
  });

  const { links, reload } = usePublicLinks(linkApp?.slug || '', dialog.isOpen && !!linkApp);
  // A public link that is on is the one worth sending: it opens for the
  // members too, as themselves.
  const publicUrl = links?.links[0]?.url || '';
  useEffect(() => {
    if (!publicUrl) return;
    if (inputRef.current) inputRef.current.value = publicUrl;
    setHref(publicUrl);
    setAlsoAt('');
  }, [publicUrl]);
  const leaveTo = (to: string) => {
    dialog.closeForNavigation();
    window.location.hash = to;
  };

  function invite() {
    inviteNext.current = true;
    dialog.close();
  }

  // Verbatim from AppView.copyShareUrl: try the async clipboard first, fall
  // back to a hidden field + execCommand (legacyCopy) for browsers/contexts where
  // navigator.clipboard isn't available (e.g. http: localhost in some
  // browsers), then flash the outcome on the button for 1.5s.
  async function copy() {
    const input = inputRef.current;
    const url = input?.value || '';
    if (!url) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        ok = true;
      }
    } catch {
      /* falls through to the execCommand path below */
    }
    // The fallback copies the link itself, never the page's selection: a
    // press can leave the button's own words selected (#7324).
    if (!ok) ok = legacyCopy(url);
    setCopyLabel(ok ? 'copied' : 'failed');
    if (flashRef.current) clearTimeout(flashRef.current);
    flashRef.current = setTimeout(() => setCopyLabel('idle'), 1500);
  }

  return (
    <DialogRoot
      id="share-modal"
      ref={dialog.rootRef}
      {...dialog.backdropProps}
    >
      <DialogCard size="md" relative>
        <button
          id="share-close"
          className="absolute top-4 end-4 text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors"
          aria-label={t('dialogs:share.close')}
          onClick={() => dialog.close()}
        >
          <XIcon className="w-5 h-5" />
        </button>
        {making && links && linkApp ? (
          <>
            <Button
              type="button"
              variant="unstyled"
              size="none"
              ink="none"
              className="-ms-1 mb-1 inline-flex items-center gap-1 text-sm text-violet-700 dark:text-violet-400"
              data-share-back=""
              onClick={() => setMaking(false)}
            >
              <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
              {t('dialogs:share.title')}
            </Button>
            <h2 className="mb-1 pe-8 text-lg font-bold text-zinc-900 dark:text-zinc-100">
              {t('dialogs:share.publicLink.title', { app: linkApp.name })}
            </h2>
            <p className="mb-4 text-xs text-zinc-500 dark:text-zinc-400">{t('dialogs:share.publicLink.sub', { app: linkApp.name })}</p>
            <MakeLink
              slug={linkApp.slug}
              name={linkApp.name}
              address={links.address}
              lists={links.lists}
              onAsked={(asked) => {
                if (!asked.decided) { leaveTo(asked.href); return; }
                setMaking(false);
                void reload();
              }}
            />
          </>
        ) : null}
        <h2 className={making ? 'hidden' : 'text-lg font-bold mb-1 text-zinc-900 dark:text-zinc-100'}>
          {t('dialogs:share.title')}
        </h2>
        <p className={making ? 'hidden' : 'text-xs text-zinc-500 dark:text-zinc-400 mb-4'}>
          {publicUrl ? t('dialogs:share.audience.publicLink') : t(SHARE_COPY[audience])}
        </p>
        <div className={making ? 'hidden' : 'flex gap-2'}>
          <Input
            id="share-url-input"
            ref={inputRef}
            type="text"
            readOnly={true}
            width="flex1"
            mono
            aria-label={t('dialogs:share.urlLabel')}
          />
          <Button id="share-copy-btn" className="whitespace-nowrap" onClick={copy}>
            {copyLabel === 'copied' ? t('dialogs:share.copied') : copyLabel === 'failed' ? t('dialogs:share.copyFailed') : t('core:common.copy')}
          </Button>
        </div>
        <p
          id="share-homeroom-address"
          className={alsoAt && !making ? 'mt-2 text-xs text-zinc-500 dark:text-zinc-400' : 'hidden'}
        >
          {alsoAt ? t('dialogs:share.alsoAt', { address: alsoAt }) : ''}
        </p>
        <div className={making ? 'hidden' : audience === 'members' ? 'mt-4 flex items-center justify-between gap-3' : 'mt-4 flex justify-end'}>
          {audience === 'members' ? (
            <Button
              type="button"
              layout="iconRow"
              variant="neutral"
              size="narrow"
              ink="neutral"
              onClick={invite}
            >
              <UserGroupIcon className="w-4 h-4" aria-hidden="true" />
              {t('dialogs:share.invite')}
            </Button>
          ) : null}
          <a
            id="share-open-link"
            href={href || '#'}
            target="_blank"
            rel="noopener"
            className="text-sm text-violet-700 hover:text-violet-400 transition-colors inline-flex items-center gap-1 dark:text-violet-400"
          >
            {t('dialogs:share.openInNewTab')}
            <ArrowRightIcon className="w-4 h-4" />
          </a>
        </div>
        {links && links.needed && linkApp && !making ? (
          <PublicLinkRows
            slug={linkApp.slug}
            name={linkApp.name}
            links={links}
            reload={reload}
            onMake={() => setMaking(true)}
            onLeave={leaveTo}
          />
        ) : null}
      </DialogCard>
    </DialogRoot>
  );
}
