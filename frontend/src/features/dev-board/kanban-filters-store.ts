/**
 * The All items list's search and Yours state, as a view model.
 */
import { createStore } from '../../lib/plain-store.js';

export interface KanbanFiltersState {
  /** False until a publish lands. */
  mounted: boolean;
  q: string;
  /** Bumped when the search box is emptied from outside; the field's key. */
  seq: number;
  /** The Yours toggle, or null when signed out. */
  quick?: { yours: boolean } | null;
  /** Whether Yours is on, read by the list to narrow its rows. */
  yours?: boolean;
}

export const EMPTY_KANBAN_FILTERS: KanbanFiltersState = {
  mounted: false,
  q: '',
  seq: 0,
  quick: null,
  yours: false,
};

export const kanbanFiltersStore = createStore<KanbanFiltersState>(EMPTY_KANBAN_FILTERS);
