/**
 * THE HEAD'S COG (1 Dec 2026, a pencil then). A round cog on the first line
 * of the Homeroom bot tab's head card (../ai/lists.tsx), while exactly one
 * project is picked in its project picker: it opens that project's settings.
 *
 * 16 Dec 2026: the settings are a place on the project's hub now
 * (./workshop/hub-settings.tsx), so this is a door to them and nothing else.
 * It drew the ⋯'s settings panel over this page until then, and opened the
 * project's hub itself for half the rows.
 *
 * WHO SEES IT: whoever the ⋯ offers Settings to, which is anyone signed in
 * who is not read-only on the project (`can_collaborate` is not false;
 * `AppView.readOnly`'s rule). Signed out, or until the project's record has
 * been read, it is not drawn.
 */

import { useEffect, useState, type ReactNode } from 'react';

import { CogIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';

type Win = Window & {
  App?: { user?: unknown };
  AppView?: any;
};

const win = (): Win | null => (typeof window === 'undefined' ? null : (window as unknown as Win));

/** The project's record: the open app's when it is this one, else read once. */
function useAppRecord(slug: string): any {
  const open = win()?.AppView?.appData;
  const [read, setRead] = useState<{ slug: string; app: any } | null>(null);
  const own = open && open.slug === slug ? open : null;
  useEffect(() => {
    if (!slug || own || !win()?.App?.user) return undefined;
    let live = true;
    fetch(`/api/apps/${encodeURIComponent(slug)}`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => { if (live && body?.app) setRead({ slug, app: body.app }); })
      .catch(() => { /* no record, no cog */ });
    return () => { live = false; };
  }, [slug, !!own]);
  return own || (read && read.slug === slug ? read.app : null);
}

/** The project's settings, on its hub: AppView is told first, and the address opens the page. */
export function openProjectSettings(slug: string): void {
  try { win()?.AppView?._landOnTab?.(slug, 'settings'); } catch { /* the page opens on its hub */ }
  window.location.hash = `#app/${encodeURIComponent(slug)}/workshop`;
}

export function SettingsPencil({ slug, name }: { slug: string; name: string }): ReactNode {
  const t = useMessages('project');
  const app = useAppRecord(slug);
  if (!slug || !win()?.App?.user || !app || app.can_collaborate === false) return null;
  const label = t('project:menu.settings.pencil', { project: name || app.name || slug });
  return (
    <button
      type="button"
      className="dev-ws-pencil un-touch-target"
      data-ws-pencil=""
      aria-label={label}
      title={label}
      onClick={() => openProjectSettings(slug)}
    >
      <CogIcon className="dev-ws-pencil-glyph" aria-hidden="true" data-ws-pencil-cog="" />
    </button>
  );
}
