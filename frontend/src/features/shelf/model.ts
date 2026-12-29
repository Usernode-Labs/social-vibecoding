/**
 * A COMMUNITY'S APPS, as the screens read them (docs/plans/community-apps.md).
 *
 * The community page's payload carries the shelf (`shelf`, GET
 * /api/apps/:slug/community); the add sheet reads GET /api/apps/:slug/apps,
 * which is the same with what the community's template suggests. The first app
 * is the community's face: its page is the community's page.
 *
 * Everything here is pure but for the four calls at the end.
 */

import { t as translate } from '../../lib/i18n/runtime';

export type Opens = 'anyone' | 'link' | 'members';
export type LinkKind = 'code' | 'address';

export interface ShelfApp {
  slug: string;
  name: string;
  status: string;
  /** The first app, whose page is the community's. */
  home: boolean;
  description: string | null;
  icon_url: string | null;
  icon_emoji: string | null;
  icon_color?: string | null;
  cover?: { illustration_url: string | null; illustration_dark_url: string | null } | null;
  opens: Opens;
  added_by?: string | null;
}

/** A template offered beside others: what it is, and why it goes with them. */
export interface SuggestedApp {
  slug: string;
  name: string;
  why: string | null;
  icon_url: string | null;
  icon_emoji: string | null;
  icon_color?: string | null;
}

/** `goes_well_with` as a template's payloads carry it, held to what a screen draws. */
export function readSuggested(raw: unknown): SuggestedApp[] {
  return (Array.isArray(raw) ? raw : []).filter((s) => s && typeof s.slug === 'string' && typeof s.name === 'string').slice(0, 4);
}

export interface Shelf {
  /** The first app's slug. */
  home: string;
  /** What the community is called: the name it set for itself, else its first app's. */
  name: string;
  /** The name it set for itself, or null. */
  ownName?: string | null;
  /** Another name being voted on; `name` null for its first app's again. */
  naming?: { issueId: number; name: string | null; href: string; askedBy: string | null } | null;
  /** Whether this person may ask for another name: from the second app, or once it has its own. */
  canName?: boolean;
  apps: ShelfApp[];
  slots: { used: number; max: number };
  /** Apps being voted on. */
  asked: Array<{ issueId: number; name: string; icon: string | null; href: string; askedBy: string | null }>;
  canAdd: boolean;
  full: boolean;
  suggested?: SuggestedApp[];
  /** Whether this Homeroom sends email for apps yet. */
  email?: boolean;
}

/** Whether the community's page draws its apps as a shelf: from its second app, or the first one asked for. */
export function hasShelf(shelf: Shelf | null | undefined): shelf is Shelf {
  return !!shelf && (shelf.apps.length > 1 || shelf.asked.length > 0);
}

/** The community an added app belongs to, for its own page; null on a first app's. */
export function homeOfAdded(shelf: Shelf | null | undefined, slug: string): { slug: string; name: string } | null {
  return shelf && shelf.home && shelf.home !== slug ? { slug: shelf.home, name: shelf.name } : null;
}

/** "Members", "Members, and a public link", "Anyone": who can open an app. */
export function opensLine(opens: Opens): string {
  if (opens === 'anyone') return translate('shelf:opens.anyone');
  return translate(opens === 'link' ? 'shelf:opens.link' : 'shelf:opens.members');
}

/** Past this many apps the shelf draws icons in place of pictures. */
export const PICTURES_UP_TO = 3;

export interface AddBody {
  name: string;
  purpose?: string;
  icon?: string | null;
  starter?: 'website' | 'newsletter' | null;
  template?: { slug: string } | null;
  link?: LinkKind | null;
}

export type Asked = { href: string; decided: boolean };

/** One call to the shelf's routes. Throws the server's own sentence, or `fallback`. */
async function call<T>(path: string, method: string, body: unknown, fallback: string): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => null) as (T & { ok?: boolean; error?: string }) | null;
  if (!res.ok || !data || data.ok === false) throw new Error((data && data.error) || fallback);
  return data;
}

const at = (slug: string, rest: string) => `/api/apps/${encodeURIComponent(slug)}${rest}`;

/** Ask for another app: a vote, or at once for somebody alone in the community. */
export function askForApp(slug: string, body: AddBody): Promise<Asked> {
  return call(at(slug, '/apps'), 'POST', body, translate('shelf:add.failed'));
}

/** As an app's name (src/services/app-manifest.js). */
export const NAME_MIN = 3;
export const NAME_MAX = 64;

/** Ask for the community to be called `name`, or by its first app's name again (blank). */
export function askForName(slug: string, name: string): Promise<Asked> {
  return call(at(slug, '/community-name'), 'POST', { name }, translate('shelf:add.failed'));
}

export interface PublicLinks {
  /** False for a public app: anybody can open it already. */
  needed: boolean;
  canAsk: boolean;
  address: string;
  /** What a visitor gets of an app on the new framework, by its lists' names; null for any other app. */
  lists: { open: string[]; closed: string[] } | null;
  links: Array<{ kind: LinkKind; url: string; since: string; askedBy: string | null; yes: number }>;
  asked: Array<{ kind: LinkKind; issueId: number; href: string; askedBy: string | null }>;
}

export async function readPublicLinks(slug: string): Promise<PublicLinks | null> {
  try {
    const res = await fetch(at(slug, '/public-links'), { credentials: 'same-origin' });
    return res.ok ? await res.json() as PublicLinks : null;
  } catch {
    return null;
  }
}

export function askForLink(slug: string, kind: LinkKind): Promise<Asked> {
  return call(at(slug, '/public-links'), 'POST', { kind }, translate('shelf:link.failed'));
}

export function turnLinkOff(slug: string, kind: LinkKind): Promise<unknown> {
  return call(at(slug, `/public-links/${kind}`), 'DELETE', {}, translate('shelf:link.failed'));
}

export function replaceLink(slug: string): Promise<unknown> {
  return call(at(slug, '/public-links/replace'), 'POST', {}, translate('shelf:link.failed'));
}

export function lookAsVisitor(slug: string): Promise<{ url: string }> {
  return call(at(slug, '/public-links/look'), 'POST', {}, translate('shelf:link.lookFailed'));
}

export interface Connection {
  provider: { slug: string; name: string };
  reader: { slug: string; name: string };
  offer: string;
  name: string;
  description: string | null;
  why: string | null;
  status: 'on' | 'asked' | 'off';
  since?: string | null;
  href?: string | null;
}

export async function readConnections(slug: string): Promise<{ canAsk: boolean; connections: Connection[] } | null> {
  try {
    const res = await fetch(at(slug, '/connections'), { credentials: 'same-origin' });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export function setConnection(slug: string, c: Connection, on: boolean): Promise<Asked | unknown> {
  return call(at(slug, '/connections'), on ? 'POST' : 'DELETE',
    { provider: c.provider.slug, reader: c.reader.slug, offer: c.offer }, translate('shelf:connections.failed'));
}
