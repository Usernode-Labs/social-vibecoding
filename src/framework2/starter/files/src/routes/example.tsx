import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { table, useLiveRows } from '../tables';

export const Route = createFileRoute('/example')({ component: SharedEntries });

function SharedEntries() {
  const { rows, error, loading } = useLiveRows('entries');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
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
          if (saving || !text.trim()) return;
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
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button className="btn-primary self-start" disabled={saving || !text.trim()}>
          Add entry
        </button>
      </form>
      {failed && (
        <p className="text-body text-danger" role="alert">
          Couldn’t add this entry. Try again.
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
      ) : error ? (
        <p className="state-error text-body" role="alert">
          Couldn’t load entries.
        </p>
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
