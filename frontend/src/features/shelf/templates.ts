/**
 * The templates somebody may start an app from: the public directory's rows
 * that are templates (GET /api/public/apps, `template: true`), as Discover
 * reads them, the most used first. Read once per page load.
 */

import { useEffect, useState } from 'react';

import { sharedJson } from '../../lib/shared-read';
import type { SuggestedApp } from './model';

type Row = {
  slug?: string; name?: string; description?: string | null; template?: boolean;
  icon_url?: string | null; icon_emoji?: string | null; icon_color?: string | null; template_plays?: number;
};

let kept: SuggestedApp[] | null = null;

export function templatesOf(body: unknown): SuggestedApp[] {
  const rows = Array.isArray(body) ? body : ((body as { apps?: unknown[] } | null)?.apps || []);
  return (rows as Row[])
    .filter((r) => r && r.template === true && typeof r.slug === 'string' && typeof r.name === 'string')
    .sort((a, b) => (Number(b.template_plays) || 0) - (Number(a.template_plays) || 0))
    .map((r) => ({
      slug: r.slug as string, name: r.name as string, why: r.description || null,
      icon_url: r.icon_url || null, icon_emoji: r.icon_emoji || null, icon_color: r.icon_color || null,
    }));
}

/** Null while they are read; an empty list when there are none, or when they could not be read. */
export function useTemplates(wanted: boolean): SuggestedApp[] | null {
  const [list, setList] = useState<SuggestedApp[] | null>(kept);
  useEffect(() => {
    if (!wanted || kept) return undefined;
    let live = true;
    sharedJson<unknown>('/api/public/apps')
      .then((body) => { kept = templatesOf(body); }, () => { /* the sheet still offers your own idea */ })
      .then(() => { if (live) setList(kept || []); });
    return () => { live = false; };
  }, [wanted]);
  return kept || list;
}
