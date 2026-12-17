/**
 * The Dev screen's view-mode seam between public/js/app-view.js and the React
 * frame. There is one mode now: the Workshop. Old board modes resolve to it
 * through AppView.RETIRED_VIEW_MODES, and old board addresses open the All
 * items list.
 */

import { useSyncExternalStore } from 'react';

export const DEV_VIEW_MODE_STORE_KEY = '__usernodeDevViewMode';

export const DEV_VIEW_MODES = ['workshop'] as const;

export type DevViewMode = (typeof DEV_VIEW_MODES)[number];

export const DEFAULT_DEV_VIEW_MODE: DevViewMode = 'workshop';

export function isDevViewMode(value: unknown): value is DevViewMode {
  return typeof value === 'string' && (DEV_VIEW_MODES as readonly string[]).includes(value);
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

export function publishViewMode(mode: string): void {
  const next = isDevViewMode(mode) ? mode : DEFAULT_DEV_VIEW_MODE;
  const store = getViewModeStore();
  if (store.mode === next) return;
  store.mode = next;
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
