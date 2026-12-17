/**
 * The three writes a project's settings make straight to its app: a new
 * name (a proposal, applied once voted in), whether other people may make
 * their own version of it, and deleting it. The hub's Settings
 * (../dev-board/workshop/hub-settings.tsx) calls them; each throws with the
 * server's own words when it said any, so the caller says one sentence.
 */

async function send(path: string, method: string, body: unknown, fallback: string): Promise<Record<string, unknown>> {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.error === 'string' && data.error ? data.error : fallback);
  return data;
}

const at = (slug: string) => `/api/apps/${encodeURIComponent(slug)}`;

/** Propose a new name. Answers the vote's thread, when the server named it. */
export async function proposeAppName(slug: string, name: string, fallback: string): Promise<number | null> {
  const data = await send(`${at(slug)}/rename`, 'POST', { newName: name }, fallback);
  return typeof data.sessionId === 'number' ? data.sessionId : null;
}

/** #7801: let other people make their own version, or stop letting them. Answers the stored value. */
export async function setAppCopying(slug: string, allowed: boolean, fallback: string): Promise<boolean> {
  const data = await send(`${at(slug)}/copying`, 'POST', { allowed }, fallback);
  return !!data.copying_allowed;
}

/** #2161: delete the app. The server checks the typed name, and asks for the acknowledgement on a shared one. */
export async function deleteApp(slug: string, typedName: string, acknowledgeShared: boolean, fallback: string): Promise<void> {
  await send(at(slug), 'DELETE', { confirm_name: typedName, acknowledge_shared: acknowledgeShared }, fallback);
}
