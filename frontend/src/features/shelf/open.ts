/** Opening the add sheet (./add-app.tsx) from wherever "Add an app" stands. */

import type { SuggestedApp } from './model';

export interface AddAppOpen {
  /** Any app of the community: the ask lands on its first one. */
  slug: string;
  /** Straight to one template's own step. */
  template?: Pick<SuggestedApp, 'slug' | 'name' | 'why' | 'icon_url' | 'icon_emoji'> | null;
}

export function openAddApp(slug: string, template: AddAppOpen['template'] = null): void {
  const dialogs = (window as unknown as { UsernodeReact?: { dialogs?: Record<string, { open: (p?: unknown) => void } | undefined> } })
    .UsernodeReact?.dialogs;
  dialogs?.addApp?.open({ slug, template } satisfies AddAppOpen);
}
