/**
 * Which pane All items draws: the list only. The category pane and the board
 * by stage have been removed; stale stored or linked values resolve to the
 * single stage mode.
 */

import { useSyncExternalStore } from 'react';

export const WORKSHOP_GROUP_STORE_KEY = '__usernodeWorkshopGroup';

export const WORKSHOP_GROUPS = ['stage'] as const;

export type WorkshopGroup = (typeof WORKSHOP_GROUPS)[number];

export const DEFAULT_WORKSHOP_GROUP: WorkshopGroup = 'stage';

export function isWorkshopGroup(value: unknown): value is WorkshopGroup {
  return value === 'stage';
}

export function migrateWorkshopGroup(_value: unknown): WorkshopGroup | null {
  return 'stage';
}

export interface WorkshopGroupStore {
  mode: WorkshopGroup;
  listeners: Set<() => void>;
}

type StoreHost = typeof globalThis & {
  [WORKSHOP_GROUP_STORE_KEY]?: WorkshopGroupStore;
};

export function getWorkshopGroupStore(): WorkshopGroupStore {
  const host = globalThis as StoreHost;
  let store = host[WORKSHOP_GROUP_STORE_KEY];
  if (!store) {
    store = { mode: DEFAULT_WORKSHOP_GROUP, listeners: new Set() };
    host[WORKSHOP_GROUP_STORE_KEY] = store;
  }
  return store;
}

export function publishWorkshopGroup(_mode: string): void {
  const store = getWorkshopGroupStore();
  if (store.mode === DEFAULT_WORKSHOP_GROUP) return;
  store.mode = DEFAULT_WORKSHOP_GROUP;
  for (const listener of [...store.listeners]) {
    try {
      listener();
    } catch (err) {
      console.error('[dev-board] workshop-group listener failed', err);
    }
  }
}

function subscribe(onChange: () => void): () => void {
  const store = getWorkshopGroupStore();
  store.listeners.add(onChange);
  return () => {
    store.listeners.delete(onChange);
  };
}

function getSnapshot(): WorkshopGroup {
  return getWorkshopGroupStore().mode;
}

export function useWorkshopGroup(): WorkshopGroup {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
