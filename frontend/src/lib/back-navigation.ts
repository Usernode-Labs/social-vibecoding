/**
 * In-page back controls: step back through history when this document owns
 * the destination entry below, otherwise replace the current entry with the
 * destination and route it so a cold deep link cannot bounce between the two.
 */

function absoluteUrl(url: string, base?: string): URL | null {
  try {
    const w = typeof window !== 'undefined' ? window : null;
    const origin = (w && w.location && w.location.origin) || (typeof location !== 'undefined' ? location.origin : '');
    const at = base || (w && w.location && w.location.href) || (typeof location !== 'undefined' ? location.href : '');
    if (!at) return null;
    const u = new URL(String(url || ''), at);
    return origin && u.origin !== origin ? null : u;
  } catch {
    return null;
  }
}

function sameDocumentUrl(a: string, b: string): boolean {
  const ua = absoluteUrl(a);
  const ub = absoluteUrl(b);
  if (!ua || !ub) return false;
  return ua.origin === ub.origin && ua.pathname === ub.pathname
    && ua.search === ub.search && ua.hash === ub.hash;
}

export function ownsEntryBelow(target: string): boolean {
  const win = typeof window !== 'undefined' ? (window as any) : null;
  if (!win) return false;
  if (win.App && typeof win.App._ownsEntryBelow === 'function') {
    try { return !!win.App._ownsEntryBelow(target); } catch { /* fall through */ }
  }
  const want = absoluteUrl(target);
  if (!want) return false;
  const nav = win.navigation;
  if (nav && typeof nav.entries === 'function' && nav.currentEntry) {
    try {
      const entries = nav.entries();
      const at = nav.currentEntry.index;
      if (typeof at === 'number' && at > 0) {
        const prev = entries[at - 1];
        if (prev && prev.sameDocument !== false && prev.url
            && sameDocumentUrl(prev.url, want.href)) return true;
      }
      return false;
    } catch { /* fall through */ }
  }
  try {
    const st = win.history && win.history.state;
    if (st && typeof st === 'object' && typeof st.__unFrom === 'string'
        && sameDocumentUrl(st.__unFrom, want.href)) return true;
  } catch { /* fall through */ }
  return false;
}

export function goBackTo(target: string, options?: { after?: () => void }): 'back' | 'replace' {
  const win = typeof window !== 'undefined' ? (window as any) : null;
  if (!win) return 'replace';
  const app = win.App;
  if (app && typeof app.backToAddress === 'function') {
    try { return app.backToAddress(target, options) as 'back' | 'replace'; } catch { /* fall through */ }
  }
  if (ownsEntryBelow(target)) {
    try { win.history.back(); return 'back'; } catch { /* fall through */ }
  }
  let replaced = false;
  try {
    if (win.history && typeof win.history.replaceState === 'function') {
      win.history.replaceState(null, '', target);
      replaced = true;
    }
  } catch { /* fall through */ }
  if (!replaced) {
    try {
      const hashAt = String(target || '').indexOf('#');
      if (hashAt !== -1 && win.location) win.location.hash = String(target).slice(hashAt);
    } catch { /* nothing left to write */ }
  }
  if (options && typeof options.after === 'function') {
    options.after();
  } else if (app && typeof app._routeFromHash === 'function') {
    try { app._routeFromHash(); } catch { /* non-fatal */ }
  }
  return 'replace';
}
