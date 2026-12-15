import { createFileRoute, Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { table, useLiveRows } from '../tables';

export const Route = createFileRoute('/example')({ component: SharedEntries });

function SharedEntries() {
  const { rows, error, loading, retry } = useLiveRows('entries');
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const status = (error as { status?: number } | null)?.status;
  const denied = status === 401 || status === 403;

  return (
    <main>
      <Link to="/">Back to project</Link>
      <h1>Shared entries</h1>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (saving || denied || !text.trim()) return;
          setSaving(true);
          setFailed(false);
          try {
            await table('entries').create({ text: text.trim() });
            setText('');
          } catch {
            setFailed(true);
          } finally {
            setSaving(false);
          }
        }}
      >
        <label htmlFor="entry">Entry</label>
        <input
          id="entry"
          ref={input}
          value={text}
          readOnly={saving}
          onChange={(event) => setText(event.target.value)}
        />
        <button className="un-pressable" disabled={saving || denied || !text.trim()}>
          Add entry
        </button>
      </form>
      {failed && <p role="alert">Save unconfirmed. Check the list before adding again.</p>}
      {loading ? (
        <p role="status">Loading entries…</p>
      ) : denied ? (
        <p role="alert">You don’t have access to these entries.</p>
      ) : error ? (
        <div role="alert">
          <p>Couldn’t load entries.</p>
          <button
            type="button"
            onClick={() => {
              retry();
              input.current?.focus();
            }}
          >
            Retry
          </button>
        </div>
      ) : rows.length === 0 ? (
        <p role="status">No entries yet. Add the first one above.</p>
      ) : (
        <ul className="un-group" aria-label="Entries">
          {rows.map((row) => (
            <li className="un-group-row" key={row.id}>
              {row.text}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
