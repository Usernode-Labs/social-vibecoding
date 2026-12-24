/**
 * "USE AS TEMPLATE": the one thing every such button does.
 *
 * A template's page (../guest/guest-project.tsx: the banner's main button)
 * and the bar under a template while it is open (./template-ui.tsx
 * TemplateUseBar: signed out in ../auth/landing.tsx, signed in in
 * ./app-frame-bar.tsx) all end here, so they cannot come to do different
 * things.
 *
 *   SIGNED IN   `App.showCreateModal({ template: { slug, name } })`: the make
 *               screen (../first-session/make.tsx), opened on this template.
 *               It reads what the demo said was picked (./picks.js).
 *   SIGNED OUT  the template is remembered in this tab (sessionStorage, as
 *               the story's own hand-off to the make screen is:
 *               `usernode:first-session:make`), and the caller's sign-in
 *               sheet opens. Once the shell is signed in:
 *                 - an account with nothing else to answer first is taken to
 *                   that same make screen from here (resumeTemplateUse, on
 *                   `sv:authed`);
 *                 - a NEW account is owed "What do you want to make?" first
 *                   (../auth/communities-first-run.js). That screen is the
 *                   make screen, so it is the one to take the template
 *                   (takeTemplateUse) and open on it; this module leaves the
 *                   note for it and opens nothing over it.
 *
 * The note is for one use and goes stale: a template remembered half an
 * hour ago is not opened on a later sign-in to something else.
 */

/** A template to start from: the original's slug and its name as shown. */
export interface TemplateRef {
  slug: string;
  name: string;
}

/** sessionStorage: the template a signed-out visitor asked to use, until the make screen takes it. */
export const TEMPLATE_USE_KEY = 'usernode:template-use';
/** How long the note is good for. */
export const TEMPLATE_USE_FOR_MS = 30 * 60 * 1000;

type LegacyUser = { hasPlatformAccess?: boolean; needsCommunitiesChoice?: boolean } | null | undefined;
type LegacyWindow = {
  App?: { user?: LegacyUser; showCreateModal?: (opts?: unknown) => boolean };
};

const legacy = (): LegacyWindow => (typeof window === 'undefined' ? {} : (window as unknown as LegacyWindow));

function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function refOf(app: { slug?: unknown; name?: unknown } | null | undefined): TemplateRef | null {
  const slug = app && typeof app.slug === 'string' ? app.slug.trim() : '';
  if (!slug || slug.length > 120) return null;
  const name = app && typeof app.name === 'string' ? app.name.trim().slice(0, 120) : '';
  return { slug, name: name || slug };
}

/** Note the template a visitor asked to use, for the make screen after they sign in. */
export function rememberTemplateUse(app: { slug: string; name?: string | null }, storage: Storage | null = tabStorage(), now: number = Date.now()): boolean {
  const ref = refOf(app);
  if (!ref || !storage) return false;
  try {
    storage.setItem(TEMPLATE_USE_KEY, JSON.stringify({ slug: ref.slug, name: ref.name, at: now }));
    return true;
  } catch {
    return false;
  }
}

/** The template noted, if it is still fresh; the note is left where it is. */
export function peekTemplateUse(storage: Storage | null = tabStorage(), now: number = Date.now()): TemplateRef | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(TEMPLATE_USE_KEY);
    if (!raw) return null;
    const note = JSON.parse(raw) as { slug?: unknown; name?: unknown; at?: unknown } | null;
    const at = Number(note && note.at);
    if (!Number.isFinite(at) || now - at > TEMPLATE_USE_FOR_MS || now < at - 60_000) {
      storage.removeItem(TEMPLATE_USE_KEY);
      return null;
    }
    return refOf(note);
  } catch {
    return null;
  }
}

/** The template noted, taken: whoever opens the make screen on it calls this, once. */
export function takeTemplateUse(storage: Storage | null = tabStorage(), now: number = Date.now()): TemplateRef | null {
  const ref = peekTemplateUse(storage, now);
  try { storage?.removeItem(TEMPLATE_USE_KEY); } catch { /* read once anyway */ }
  return ref;
}

/** Somebody is signed in here and may make a project (an account still waiting may not). */
export function canMakeHere(host: LegacyWindow = legacy()): boolean {
  const user = host.App?.user;
  return !!user && user.hasPlatformAccess !== false;
}

/** Open the make screen on a template. False when it did not open (another first-run screen holds the view). */
export function openTemplateMake(app: { slug: string; name?: string | null }, host: LegacyWindow = legacy()): boolean {
  const ref = refOf(app);
  if (!ref) return false;
  return !!host.App?.showCreateModal?.({ template: { slug: ref.slug, name: ref.name } });
}

/**
 * Use as template. Signed in, the make screen opens on it. Signed out, it is
 * noted for after the sign-in and `askSignIn` opens the caller's sheet.
 * Answers which happened.
 */
export function startFromTemplate(
  app: { slug: string; name?: string | null },
  askSignIn?: () => void,
  host: LegacyWindow = legacy(),
): 'make' | 'sign-in' | 'none' {
  if (!refOf(app)) return 'none';
  if (canMakeHere(host)) {
    openTemplateMake(app, host);
    return 'make';
  }
  rememberTemplateUse(app);
  askSignIn?.();
  return 'sign-in';
}

/**
 * The shell has just signed somebody in (`sv:authed`): if they asked to use
 * a template on the way, take them to its make screen. Not for a new
 * account, which is asked "What do you want to make?" first: that screen
 * takes the note itself (the header). True when the screen was opened here.
 */
export function resumeTemplateUse(host: LegacyWindow = legacy(), storage: Storage | null = tabStorage()): boolean {
  if (!canMakeHere(host)) return false;
  if (host.App?.user?.needsCommunitiesChoice === true) return false;
  const ref = peekTemplateUse(storage);
  if (!ref) return false;
  if (!openTemplateMake(ref, host)) return false;
  try { storage?.removeItem(TEMPLATE_USE_KEY); } catch { /* opened once anyway */ }
  return true;
}
