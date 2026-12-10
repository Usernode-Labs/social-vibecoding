// Bundle the face module with every holder that subscribes to it, for the
// reason ./parked-strip-api.ts gives: tests/lib/render-tsx.js bundles each
// entry on its own, so a store imported separately is a SECOND copy, and a
// face applied to one changes nothing the other holds. The bridges
// (window.UsernodeReact.nav, .appFace) are installed only where a `window`
// exists at load time.
import '../../frontend/src/features/nav/mount';
import '../../frontend/src/features/improve/improve-controller.js';

export {
  applyAppRecord, applyAppUpdate, faceChanged, faceFromAppUpdate, faceFromRecord, onAppFace, patchFace, patchRow,
} from '../../frontend/src/lib/app-face';
export { parkedStore, runningAppStore, PARKED_KEY } from '../../frontend/src/features/nav/parked-store.js';
export { recentAppsStore, RECENT_APPS_KEY } from '../../frontend/src/features/nav/recent-apps-store.js';
export { pinnedAppsStore, PINNED_APPS_KEY } from '../../frontend/src/features/nav/pinned-apps-store.js';
export { communityScopeStore } from '../../frontend/src/features/workshop/community-scope';
export { improveStore } from '../../frontend/src/features/improve/improve-store.js';
export { homePinsStore } from '../../frontend/src/features/home/home-pins-store';
export { barColorSource } from '../../frontend/src/features/header/community-tint';
export { communityColorNow } from '../../frontend/src/lib/community-color';
export { ParkedStrip } from '../../frontend/src/features/nav/parked-strip';
