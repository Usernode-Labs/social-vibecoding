/**
 * ONE bundle exporting the Dev card components AND the stores they read.
 *
 * `loadTsx` bundles each entry point separately, so a test that loaded
 * `workshop/workshop.tsx` and `card/cards-store.ts` as two entries would get two
 * copies of the module graph and therefore two distinct store instances —
 * publishing into one and rendering the other. Re-exporting both from a
 * single entry is what keeps them the same objects. Same reason
 * ./group-chat-transcript-api.ts exists.
 */

export { ActionButton, DevCard, StatusPill, Badge, Preview, CardIcon, fmtCountdown, voteFillWidths, BADGE_MAX } from '../../frontend/src/features/dev-board/card/dev-card';
export { SessionCheckResults, SessionChecks } from '../../frontend/src/features/dev-board/modals/session-checks';
export { FooterView } from '../../frontend/src/features/dev-board/card/footer';
export { DevWorkshop, orderThemesStable, startHereBotReference } from '../../frontend/src/features/dev-board/workshop/workshop';
export { publishWorkshopGroup } from '../../frontend/src/features/dev-board/workshop/group-mode-store';
// 30 Nov 2026: the Workshop opens as the list; a static render of All items'
// old address (`?ws=all`) asks for the board, as the address does.
export { setPrefsForTest, resetPrefsForTest } from '../../frontend/src/features/dev-board/list/prefs';
export { DevKanban, StageStrip } from '../../frontend/src/features/dev-board/card/dev-kanban';
// #2573: the Workshop's start-here banner gates its button on the SAME store
// field the Improve panel gates its own "New change" row on, so a test that
// wants the read-only viewer has to reach the instance the rendered tree
// reads — which is this bundle's, not a second copy of the module.
export { improveStore } from '../../frontend/src/features/improve/improve-store.js';
// 15 Oct 2026: the hub's closed cards, read by the start-here banner's ✕
// (../../frontend/src/features/dev-board/workshop/hub-dismissed.ts): the
// same instance the rendered tree reads.
export { hubDismissedStore } from '../../frontend/src/features/dev-board/workshop/hub-dismissed';
export { TopicHead, TopicBodySections, NoteBoxView, ChecksVerdictView, ProposalBody, DetailsBody } from '../../frontend/src/features/dev-board/topic/topic-head';
export { topicHeadStore } from '../../frontend/src/features/dev-board/topic/topic-store';
export { ListRowView } from '../../frontend/src/features/dev-board/card/list-rows';
export {
  devWorkshopStore,
  devKanbanStore,
  cardNowStore,
  aiEnabledStore,
  voteSavedStore,
  publishVoteSaved,
} from '../../frontend/src/features/dev-board/card/cards-store';
// The pure saved-vote helpers, so a suite can call them beside the rendered
// store-driven card (a saved yes settles the face and the approvals count).
export { pillWithSavedVote, savedSideFor, votedSide } from '../../frontend/src/features/dev-board/card/model';
