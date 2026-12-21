import { useEffect, useState } from 'react';
import type { Homeroom, HomeroomEvents, Query, Row, TableName, Usernode } from './tables.gen';

// Homeroom generates tables.gen.d.ts from dapp.json: each table's row and
// input, and what window.homeroom and window.usernode give the page.
export type { HomeroomError, Input, Me, Person, Query, Row, Theme } from './tables.gen';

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

/** A table's rows, kept up to date. `query` narrows them, as in list(). */
export function useLiveRows<N extends TableName>(name: N, query: Query<N> = {}) {
  const asked = JSON.stringify([name, query]);
  const [state, setState] = useState<{
    asked: string;
    rows: Row<N>[];
    error: Error | null;
    loading: boolean;
  }>({ asked, rows: [], error: null, loading: true });
  useEffect(() => {
    const [name, query] = JSON.parse(asked) as [N, Query<N>];
    return table(name).live(
      query,
      (rows) => setState({ asked, rows, error: null, loading: false }),
      (error) => setState({ asked, rows: [], error, loading: false }),
    );
  }, [asked]);
  return state.asked === asked ? state : { rows: [], error: null, loading: true };
}
