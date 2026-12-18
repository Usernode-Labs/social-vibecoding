import { useEffect, useState } from 'react';
import type { Homeroom, HomeroomEvents, Row, TableName, Usernode } from './tables.gen';

// Homeroom generates tables.gen.d.ts from dapp.json: each table's row and
// input, and what window.homeroom and window.usernode give the page.
export type { HomeroomError, Input, Me, Query, Row, Theme } from './tables.gen';

declare global {
  interface Window {
    homeroom: Homeroom;
    usernode: Usernode;
  }
  interface WindowEventMap extends HomeroomEvents {}
}

export function table<N extends TableName>(name: N) {
  return window.homeroom.table(name);
}

export function useLiveRows<N extends TableName>(name: N) {
  const [state, setState] = useState<{
    name: N;
    rows: Row<N>[];
    error: Error | null;
    loading: boolean;
  }>({ name, rows: [], error: null, loading: true });
  useEffect(() => {
    return table(name).live(
      {},
      (rows) => setState({ name, rows, error: null, loading: false }),
      (error) => setState({ name, rows: [], error, loading: false }),
    );
  }, [name]);
  return state.name === name ? state : { rows: [], error: null, loading: true };
}
