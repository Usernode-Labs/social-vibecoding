export function useLiveRows<N extends TableName>(name: N) {
  const [state, setState] = useState<{
    name: N;
    rows: Row<N>[];
    error: Error | null;
    loading: boolean;
    retry: () => void;
  } | null>(null);

  useEffect(() => {
    let stop: (() => void) | undefined;
    function subscribe() {
      const previous = stop;
      // Replace the listener before stopping the old one. The bridge shares
      // one stream and ignores late reads belonging to a stopped listener.
      stop = table(name).live(
        {},
        (rows) => setState({ name, rows, error: null, loading: false, retry }),
        (error) => setState({ name, rows: [], error, loading: false, retry }),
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
  }, [name]);

  return state?.name === name
    ? state
    : { rows: [] as Row<N>[], error: null, loading: true, retry: () => {} };
}
