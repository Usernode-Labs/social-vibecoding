import { useEffect, useState } from 'react';
import type { Tables } from './tables.gen';

type TableName = keyof Tables;
type Input<N extends TableName> = Tables[N]['input'];
type Row<N extends TableName> = Tables[N]['row'];
type Query<N extends TableName> = {
  where?: Partial<Row<N>>;
  limit?: number;
  cursor?: string;
  mine?: boolean;
};

interface Table<N extends TableName> {
  get(id: number): Promise<Row<N> | null>;
  count(query?: Query<N>): Promise<{ count: number; more: boolean }>;
  list(query?: Query<N>): Promise<{ rows: Row<N>[]; next: string | null }>;
  create(values: Input<N>): Promise<Row<N>>;
  update(id: number, values: Partial<Input<N>>): Promise<Row<N>>;
  remove(id: number): Promise<unknown>;
  live(
    query: Query<N>,
    receive: (rows: Row<N>[]) => void,
    fail: (error: Error) => void,
  ): () => void;
}

declare global {
  interface Window {
    homeroom: { table<N extends TableName>(name: N): Table<N> };
  }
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
