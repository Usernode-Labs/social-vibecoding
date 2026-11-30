/**
 * WHICH OF THE WORKSHOP LIST'S CARDS ARE OPEN (30 Nov 2026,
 * ./board-list.tsx). Each section of the list (Needs you, Waiting on
 * someone, In progress, Done) rests as a card with one number and opens
 * into its rows. Needs you starts open, because its rows are the actions;
 * the others start shut. What the viewer opens and shuts is theirs and kept
 * in this browser, as the view is (./prefs.ts), each card on its own.
 *
 * `?cards=progress,done` in the address opens those cards (and only those)
 * for one visit, as `?board=list` names the view: a declared check, which
 * runs with nothing stored, can ask for a card's rows. Never written back.
 * A door may open one too (`openCard`): the hub's "All in Workshop" opens
 * Done.
 *
 * Nothing is read in the first render: the cards start as DEFAULT_OPEN and
 * `useOpenCards` reads what is stored after it mounts.
 */

import { useEffect, useSyncExternalStore } from 'react';

export type CardKey = 'needs' | 'others' | 'progress' | 'done';

export const CARD_KEYS: readonly CardKey[] = ['needs', 'others', 'progress', 'done'];

export type OpenCards = Readonly<Record<CardKey, boolean>>;

export const DEFAULT_OPEN: OpenCards = { needs: true, others: false, progress: false, done: false };

const KEY = 'devBoardCardsOpen';

let open: OpenCards = DEFAULT_OPEN;
let loaded = false;
/** Opened by a door before the list had read what is stored: applied over it. */
let asked: Partial<Record<CardKey, boolean>> = {};
const listeners = new Set<() => void>();

const isKey = (key: unknown): key is CardKey => typeof key === 'string' && (CARD_KEYS as readonly string[]).includes(key);

/** Pure: what was stored, read as the cards' state; anything unreadable is the default. */
export function storedOpen(raw: string | null): OpenCards {
  if (!raw) return DEFAULT_OPEN;
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw); } catch { return DEFAULT_OPEN; }
  if (!parsed || typeof parsed !== 'object') return DEFAULT_OPEN;
  const out = { ...DEFAULT_OPEN };
  for (const key of CARD_KEYS) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** Pure: the cards an address opens (`?cards=progress,done`), or null when it names none. */
export function cardsAsked(search: string | null | undefined): OpenCards | null {
  let named: string | null = null;
  try { named = new URLSearchParams(String(search || '')).get('cards'); } catch { named = null; }
  if (named == null) return null;
  const keys = named.split(',').map((part) => part.trim()).filter(isKey);
  return { needs: keys.includes('needs'), others: keys.includes('others'), progress: keys.includes('progress'), done: keys.includes('done') };
}

function load(): void {
  if (loaded || typeof window === 'undefined') return;
  loaded = true;
  let raw: string | null = null;
  try { raw = window.localStorage.getItem(KEY); } catch { raw = null; }
  open = { ...(cardsAsked(window.location.search) || storedOpen(raw)), ...asked };
  asked = {};
  listeners.forEach((fn) => fn());
}

/** Open or shut one card, and keep it so. */
export function setCardOpen(key: CardKey, value: boolean): void {
  load();
  open = { ...open, [key]: value };
  try { window.localStorage.setItem(KEY, JSON.stringify(open)); } catch { /* a private window keeps it for this visit only */ }
  listeners.forEach((fn) => fn());
}

/** A door's ask: the card is open when the list is next drawn (the hub's "All in Workshop" opens Done). */
export function openCard(key: CardKey): void {
  if (!isKey(key)) return;
  if (!loaded) { asked = { ...asked, [key]: true }; return; }
  setCardOpen(key, true);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The cards' state: the defaults in the first render, the viewer's once mounted. */
export function useOpenCards(): OpenCards {
  const value = useSyncExternalStore(subscribe, () => open, () => DEFAULT_OPEN);
  useEffect(() => { load(); }, []);
  return value;
}

/** For a test: forget what was read. */
export function resetOpenCardsForTest(): void {
  open = DEFAULT_OPEN;
  loaded = false;
  asked = {};
}
