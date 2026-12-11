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
    <main>
      <Link to="/">Back to project</Link>
      <h1>Shared entries</h1>
      <form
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
        <label htmlFor="entry">Entry</label>
        <input id="entry" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="un-pressable" disabled={saving || !text.trim()}>
          Add entry
        </button>
      </form>
      {failed && <p role="alert">Couldn’t add this entry. Try again.</p>}
      {error && <p role="alert">Couldn’t load entries.</p>}
      {loading && <p role="status">Loading entries…</p>}
      <ul className="un-group">
        {rows.map((row) => (
          <li className="un-group-row" key={row.id}>
            {row.text}
          </li>
        ))}
      </ul>
    </main>
  );
}
