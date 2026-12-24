/**
 * The legacy → React seam for the Improve feature.
 *
 * Same shape as ../work-drawer/mount.ts: the controller already imports its
 * store directly, so all this file does is install the flush and publish the
 * controller on the bridge.
 *
 * `setFlush(flushSync)` was load-bearing for a presentation this controller
 * no longer owns: `Improve.open()` published `open: true` and then handed
 * `#improve-panel` to the kit, which measures the content's height ONCE at
 * present time to seed the sheet's slide-up spring — batched, that
 * measurement read the previous frame and the sheet sprang to the wrong
 * height. The panel retired (#2718 review) and ../app-context/ makes that
 * measurement now. It stays because the rule is not about presentation: a
 * store this shell's classic scripts write has to flush synchronously, or a
 * publish and the DOM it implies land in different frames.
 */

import { flushSync } from 'react-dom';

import { onAppFace, patchFace } from '../../lib/app-face';
import { Improve } from './improve-controller.js';
import { improveStore } from './improve-store.js';

improveStore.setFlush(flushSync);

/**
 * THE OPEN PROJECT'S FACE CHANGED (../../lib/app-face.ts, 10 Dec 2026): the
 * header's tile, the hub's hero tile and the project's colour (the bar, the
 * hero's tint: ../header/community-tint.ts reads it off this record) all draw
 * from this store, so one write repaints them in place, with no reload and no
 * navigation. Before, a project's new icon showed only after leaving its page
 * and coming back. Only the target the store is about takes it. Subscribed
 * here rather than in ./improve-controller.js, which the suites run with its
 * imports stubbed.
 */
onAppFace((patch) => {
  const cur = improveStore.get() as { slug: string | null; name: string; communityName: string | null; iconUrl: string | null; iconEmoji: string | null; iconColor: string | null };
  if (!cur.slug || cur.slug !== patch.slug) return;
  const next = patchFace(cur, patch);
  const communityName = patch.communityName === undefined ? cur.communityName : patch.communityName;
  if (next === cur && communityName === cur.communityName) return;
  improveStore.set({ name: next.name, communityName, iconUrl: next.iconUrl, iconEmoji: next.iconEmoji, iconColor: next.iconColor });
});

export { improveStore, Improve };

if (typeof window !== 'undefined') {
  const host = window as unknown as { UsernodeReact?: Record<string, unknown> };
  const bridge = (host.UsernodeReact ||= {});
  bridge.improve = Improve;
}
