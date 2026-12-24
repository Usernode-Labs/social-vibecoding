/**
 * POST /api/apps/:slug/template-pr {enabled}: whether a project offers
 * itself as a template is a line of its dapp.json (`template.enabled`), so
 * turning it on or off is a proposal, as whether a version gets its
 * original's updates is (../versions/upstream.ts proposeFollow, whose reply
 * this one shares). A 409 `already_open` names the one already up, which is
 * as good. Resolves the proposal's address, or null when the reply names
 * none. Throws the server's own sentence, or `fallback`, when it refuses.
 */

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function proposeTemplate(slug: string, enabled: boolean, fallback: string): Promise<string | null> {
  return propose(slug, { enabled }, fallback);
}

/**
 * The same route with {suggests}: which other templates it goes well with
 * (dapp.json `suggests`, docs/plans/community-apps.md), the whole list at
 * once.
 */
export function proposeSuggests(slug: string, suggests: Array<{ slug: string; why: string | null }>, fallback: string): Promise<string | null> {
  return propose(slug, { suggests }, fallback);
}

async function propose(slug: string, body: unknown, fallback: string): Promise<string | null> {
  const res = await fetch(`/api/apps/${encodeURIComponent(slug)}/template-pr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !(res.status === 409 && data && (data.code === 'already_open' || data.href || data.open))) {
    throw new Error((data && data.error) || fallback);
  }
  return text(data && (data.href || (data.open && data.open.href))) || null;
}

/** An app's record says it is a template: its `template` is the block, not null. */
export function offersAsTemplate(app: { template?: unknown } | null | undefined): boolean {
  const block = app && app.template;
  return !!block && typeof block === 'object' && !Array.isArray(block);
}
