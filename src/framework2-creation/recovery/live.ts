/** A table's rows, kept up to date. `query` narrows them, as in list(). */
export function useLiveRows<N extends TableName>(name: N, query: Query<N> = {}) {
  const asked = JSON.stringify([name, query]);
  const [state, setState] = useState<{
    asked: string;
    rows: Row<N>[];
    error: Error | null;
    loading: boolean;
    retry: () => void;
  } | null>(null);

  useEffect(() => {
    const [name, query] = JSON.parse(asked) as [N, Query<N>];
    let stop: (() => void) | undefined;
    function subscribe() {
      const previous = stop;
      // Replace the listener before stopping the old one. The bridge shares
      // one stream and ignores late reads belonging to a stopped listener.
      stop = table(name).live(
        query,
        (rows) => setState({ asked, rows, error: null, loading: false, retry }),
        (error) => setState({ asked, rows: [], error, loading: false, retry }),
      );
      previous?.();
    }
    function retry() {
      if (!stop) return;
      setState(null);
      subscribe();
    }
    subscribe();
    return () => {
      stop?.();
      stop = undefined;
    };
  }, [asked]);

  return state?.asked === asked
    ? state
    : { rows: [] as Row<N>[], error: null, loading: true, retry: () => {} };
}
