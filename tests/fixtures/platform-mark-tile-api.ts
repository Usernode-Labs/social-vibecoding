// Bundle the two project tiles and the stores they read together, so a render
// test drives the same store instances the real components subscribe to
// (#7645: the platform's own mark).
export { HeaderTitle } from '../../frontend/src/features/header/header-title';
export { WorkshopHeadHero } from '../../frontend/src/features/dev-board/workshop/workshop-head';
export { improveStore } from '../../frontend/src/features/improve/improve-store.js';
export { navStore } from '../../frontend/src/features/nav/nav-store.js';
