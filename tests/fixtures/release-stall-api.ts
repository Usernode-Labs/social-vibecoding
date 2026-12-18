/**
 * The Dev board frame plus the merged-but-not-released store, from one entry
 * — see ./dev-card-api.ts for why loading them separately would give the test
 * a different store object from the component's.
 */

export { DevFrame as DevBoardFrame } from '../../frontend/src/features/dev-board/dev-frame';
export { releaseStallStore, releaseStallText, releaseStallView } from '../../frontend/src/features/dev-board/release-stall-store';
