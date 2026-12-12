// One bundle for tests/side-panel-native-thread.test.js: the column's
// controller, its store and the native thread's rules share one module
// instance, as they do in the shell (see ./side-panel-api.ts for why).
export {
  take,
  open,
  close,
  back,
  drop,
  isOpen,
  openInWorkshop,
  embeddedApi,
  _resetForTests,
} from '../../frontend/src/features/side-panel/controller';
export { sidePanelStore, sidePanelRefs, INITIAL } from '../../frontend/src/features/side-panel/store.js';
export * as native from '../../frontend/src/features/side-panel/native-thread';
