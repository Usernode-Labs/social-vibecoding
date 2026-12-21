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
    <main className="page-column flex flex-col gap-4 px-4 py-6">
      <Link className="btn-secondary self-start" to="/">
        Back to project
      </Link>
      <h1 className="text-title">Shared entries</h1>
      <form
        className="flex flex-col gap-2"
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
        <label className="text-small font-medium" htmlFor="entry">
          Entry
        </label>
        <input
          className="field"
          id="entry"
          ref={input}
          value={text}
          readOnly={saving}
          onChange={(event) => setText(event.target.value)}
        />
        <button className="btn-primary self-start" disabled={saving || denied || !text.trim()}>
          Add entry
        </button>
      </form>
      {failed && (
        <p className="text-body text-danger" role="alert">
          Save unconfirmed. Check the list before adding again.
        </p>
      )}
      {loading ? (
        <div role="status" aria-label="Loading entries">
          <ul className="list" aria-hidden="true">
            {['w-1/2', 'w-2/3', 'w-1/3'].map((width) => (
              <li className="list-row" key={width}>
                <span className={`skeleton h-4 ${width}`} />
              </li>
            ))}
          </ul>
        </div>
      ) : denied ? (
        <p className="state-error text-body" role="alert">
          You don’t have access to these entries.
        </p>
      ) : error ? (
        <div className="state-error" role="alert">
          <p className="text-body">Couldn’t load entries.</p>
          <button
            className="btn-secondary"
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
        <p className="state-empty text-body text-muted" role="status">
          No entries yet. Add the first one above.
        </p>
      ) : (
        <ul className="list" aria-label="Entries">
          {rows.map((row) => (
            <li className="list-row" key={row.id}>
              <span className="min-w-0 break-words">{row.text}</span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
