// One bundle for tests/thread-header-pill.test.js: the pill's discs and the
// thread host's actions share one module instance, as they do in the shell.
export { act } from '../../frontend/src/features/dev-board/topic/thread-exits';
export { claimThreadHost, threadHostActions } from '../../frontend/src/features/thread-host/host-actions';
