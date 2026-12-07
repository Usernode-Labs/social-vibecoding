'use strict';

import { useEffect, useRef, useState } from 'react';

import { AdminUI } from './admin-console.js';
import { fetchJson } from './topochain/api.ts';
import { Input } from './topochain/ui.tsx';

// A field that adds a project to an admin list, with its Add button: it
// suggests projects as you type any part of a name or slug, each shown by
// its name and its slug, a beat behind (a late answer to an older query never
// replaces a newer one). The account field's keyboard (admin-user-field.tsx):
// arrows move, Enter picks, Escape closes; ArrowDown opens it again. An
// option is taken on mousedown, before the field's blur can close the list.
//
// Picking a suggestion adds that project. Enter with nothing to pick, or
// Add, adds what was typed: a project's exact slug or its id, looked up as
// before, so a typed slug still works without waiting for the list. Only
// what matches the text in the field now is offered, the project it names
// exactly first: while a newer answer is on its way, the last one shows only
// the projects that still match, so a slug pasted and entered at once is
// never taken for something an older query found. A project already on the
// list is never offered, and when the typed slug or id names one, nothing
// is: Enter then adds what was typed, which changes nothing, rather than
// another project the list happened to show.
//
// Admin › Wasm runtime's two Add fields use it (admin-wasm.tsx). The
// suggestions come from GET /api/admin/project-search
// (services/project-search.js), which answers { projects: [{ id, slug, name }] }.

export interface ProjectSuggestion { id: number; slug: string; name: string }
export interface ListedProject { id: number; slug: string }

export const PROJECT_SEARCH_PATH = '/api/admin/project-search';
const SUGGEST_DELAY_MS = 150;

// Whether what was typed is this project's exact slug or id.
export function namesProject(typed: string, project: ListedProject): boolean {
  const value = typed.trim().toLowerCase();
  return value !== '' && (value === project.slug.toLowerCase() || value === String(project.id));
}

// Whether the search would find this project for what was typed: its id
// whole, or any part of its slug or name (services/project-search.js).
export function matchesProject(typed: string, project: ProjectSuggestion): boolean {
  const value = typed.trim().toLowerCase();
  return value !== '' && (value === String(project.id)
    || project.slug.toLowerCase().includes(value) || project.name.toLowerCase().includes(value));
}

// What the field offers: the search's answer, less what is already listed
// and what no longer matches the text, the project it names exactly first;
// nothing at all when the typed slug or id names a listed project.
export function offeredProjects(typed: string, found: ProjectSuggestion[], listed: ListedProject[]): ProjectSuggestion[] {
  if (listed.some((p) => namesProject(typed, p))) return [];
  const on = new Set(listed.map((p) => p.id));
  const fit = found.filter((p) => !on.has(p.id) && matchesProject(typed, p));
  return [...fit.filter((p) => namesProject(typed, p)), ...fit.filter((p) => !namesProject(typed, p))];
}

// A project's id from what an admin typed: an id as it is, a slug through
// the app's own read. null when no project is called that.
async function projectId(typed: string): Promise<number | null> {
  const value = typed.trim().toLowerCase();
  if (/^\d+$/.test(value)) return Number(value);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) return null;
  const { ok, data } = await fetchJson(`/api/apps/${encodeURIComponent(value)}`);
  const id = Number(data?.app?.id);
  return ok && Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function ProjectAddField({ id, placeholder, disabled, listed, onAdd }: {
  /** The field's id; its suggestion list is `${id}-suggestions`. */
  id: string;
  placeholder: string;
  disabled: boolean;
  /** The projects already on the list, never offered again. */
  listed: ListedProject[];
  onAdd: (projectId: number) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<ProjectSuggestion[]>([]);
  const [active, setActive] = useState(0);
  const seq = useRef(0);
  const q = value.trim();

  useEffect(() => {
    if (!open || !q) { seq.current += 1; setFound([]); return undefined; }
    const mine = ++seq.current;
    const timer = setTimeout(async () => {
      const { data } = await fetchJson(`${PROJECT_SEARCH_PATH}?q=${encodeURIComponent(q)}`);
      if (mine !== seq.current) return;
      setFound(Array.isArray(data?.projects) ? data.projects : []);
      setActive(0);
    }, SUGGEST_DELAY_MS);
    return () => clearTimeout(timer);
  }, [open, q]);

  const suggestions = offeredProjects(q, found, listed);
  const shown = open && !disabled && suggestions.length > 0;
  const at = Math.min(active, suggestions.length - 1);
  const listId = `${id}-suggestions`;
  const optionId = (i: number) => `${listId}-${i}`;

  const done = () => { setValue(''); setFound([]); setOpen(false); };
  const pick = async (project: ProjectSuggestion) => {
    setError(null);
    done();
    await onAdd(project.id);
  };
  const add = async () => {
    setError(null);
    setOpen(false);
    const resolved = await projectId(value);
    if (resolved == null) { setError(`No project called ${value.trim() || 'that'}.`); return; }
    await onAdd(resolved);
    done();
  };

  return (
    <>
      <div className="relative min-w-[14rem] flex-1">
        <Input
          id={id}
          type="text" autoComplete="off" spellCheck={false}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          role="combobox" aria-autocomplete="list" aria-expanded={shown} aria-controls={listId}
          aria-activedescendant={shown ? optionId(at) : undefined}
          onChange={(e) => { setValue(e.currentTarget.value); setError(null); setActive(0); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (shown && e.key === 'ArrowDown') { e.preventDefault(); setActive((at + 1) % suggestions.length); }
            else if (shown && e.key === 'ArrowUp') { e.preventDefault(); setActive((at - 1 + suggestions.length) % suggestions.length); }
            else if (shown && e.key === 'Enter') { e.preventDefault(); pick(suggestions[at]); }
            else if (shown && e.key === 'Escape') { e.preventDefault(); setOpen(false); }
            else if (!shown && e.key === 'ArrowDown' && q) { e.preventDefault(); setOpen(true); }
            else if (!shown && e.key === 'Enter' && q) { e.preventDefault(); add(); }
          }}
        />
        {shown ? (
          <ul id={listId} role="listbox" aria-label={`Projects matching ${q}`} className={AdminUI.suggestList}>
            {suggestions.map((p, i) => (
              <li key={p.id} id={optionId(i)} role="option" aria-selected={i === at}
                data-admin-project={p.id} className={AdminUI.suggestOption}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => { e.preventDefault(); pick(p); }}>
                <span className="font-medium">{p.name}</span> <span className="text-zinc-500 dark:text-zinc-400">{p.slug}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <button type="button" className={AdminUI.btn.primarySm} disabled={disabled || !q} onClick={add}>Add</button>
      {error ? <p className="w-full text-xs text-red-700 dark:text-red-400" role="alert">{error}</p> : null}
    </>
  );
}
