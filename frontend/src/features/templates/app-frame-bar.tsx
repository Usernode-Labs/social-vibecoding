/**
 * The "Use as template" bar under a template while it runs in the App tab,
 * for somebody signed in who is not one of its members.
 *
 * It is `#app-view`'s last child (../app-frame/app-view-island.tsx), after
 * the frame's host: the host is the column's flexible child, so the frame
 * ends above the bar and none of the app's own bottom controls is covered
 * (./template-ui.tsx TemplateUseBar says the same of the signed-out viewer).
 *
 * WHO SEES IT. The open app's own record says whether it is a template
 * (./open-record.js), and nothing is asked about an app that is not one.
 * For one that is, the project's record says both things the bar turns on
 * (`GET /api/apps/:slug/community`: `template`, the app's template block or
 * null, and `is_member`), so it is read through the page's own cache
 * (../dev-board/workshop/community-card.tsx useCachedCommunity): asked for
 * only when nothing is there or on its way. Until it answers there is no
 * bar, and a record that does not say `template` is not a template. A
 * member has their own version to open or the original to help build, so
 * the bar is not theirs; an account still waiting to be let in cannot make
 * a project, so it is not theirs either.
 *
 * Nothing is drawn before the frame is on screen (`active`), which is also
 * what the prerender draws: nothing. The frame's island is not re-keyed or
 * re-parented by this sibling coming and going after it.
 */

import { type ReactNode } from 'react';

import { useStoreState } from '../../lib/use-store-state';
import { appFrameStore } from '../app-frame/app-frame-store.js';
import { useCachedCommunity } from '../dev-board/workshop/community-card';
import { isTemplateBlock, openTemplateStore } from './open-record.js';
import { canMakeHere, startFromTemplate } from './start';
import { TemplateUseBar } from './template-ui';

/** The record says this app is a template, and the viewer is not a member of it. */
export function offersTemplateBar(
  record: { template?: unknown; is_member?: unknown } | null | undefined,
): boolean {
  if (!record || record.is_member !== false) return false;
  return isTemplateBlock(record.template);
}

function FrameBar({ slug }: { slug: string }): ReactNode {
  const record = useCachedCommunity(slug);
  if (!offersTemplateBar(record) || !canMakeHere()) return null;
  const name = (record && record.name) || slug;
  return <TemplateUseBar slug={slug} onUse={() => { startFromTemplate({ slug, name }); }} />;
}

export function TemplateFrameBar(): ReactNode {
  const frame = useStoreState(appFrameStore);
  const open = useStoreState(openTemplateStore);
  // A launch that failed draws its own card over the frame; nothing to like yet.
  if (!frame.active || !frame.slug || frame.cover?.failed) return null;
  if (open.slug !== frame.slug) return null;
  return <FrameBar key={frame.slug} slug={frame.slug} />;
}
