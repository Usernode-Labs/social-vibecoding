/**
 * The Dev screen's view mode: the Workshop only. The Board by stage has been
 * removed, so every project route resolves to the workshop list.
 */

import { useSyncExternalStore } from 'react';

export const DEV_VIEW_MODE_STORE_KEY = '__usernodeDevViewMode';

export const DEV_VIEW_MODES = ['workshop'] as const;

export type DevViewMode = (typeof DEV_VIEW_MODES)[number];

export const DEFAULT_DEV_VIEW_MODE: DevViewMode = 'workshop';

export function isDevViewMode(value: unknown): value is DevViewMode {
  return value === 'workshop';
}

export interface DevViewModeStore {
  mode: DevViewMode;
  listeners: Set<() => void>;
}

type StoreHost = typeof globalThis & {
  [DEV_VIEW_MODE_STORE_KEY]?: DevViewModeStore;
};

export function getViewModeStore(): DevViewModeStore {
  const host = globalThis as StoreHost;
  let store = host[DEV_VIEW_MODE_STORE_KEY];
  if (!store) {
    store = { mode: DEFAULT_DEV_VIEW_MODE, listeners: new Set() };
    host[DEV_VIEW_MODE_STORE_KEY] = store;
  }
  return store;
}

export function publishViewMode(_mode: string): void {
  const store = getViewModeStore();
  if (store.mode === DEFAULT_DEV_VIEW_MODE) return;
  store.mode = DEFAULT_DEV_VIEW_MODE;
  for (const listener of [...store.listeners]) {
    try {
      listener();
    } catch (err) {
      console.error('[dev-board] view-mode listener failed', err);
    }
  }
}

function subscribe(onChange: () => void): () => void {
  const store = getViewModeStore();
  store.listeners.add(onChange);
  return () => {
    store.listeners.delete(onChange);
  };
}

function getSnapshot(): DevViewMode {
  return getViewModeStore().mode;
}

export function useDevViewMode(): DevViewMode {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_DEV_VIEW_MODE);
}
