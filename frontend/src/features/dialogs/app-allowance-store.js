import { t } from '../../lib/i18n/runtime';
import { createStore } from '../../lib/plain-store.js';

export const appAllowanceStore = createStore({ canCreateTablesProjects: false, quota: null, server: null, requestedAt: null, loading: false, error: '' });
let pending = null;
let revision = 0;

function normalizeQuota(raw) {
  if (!raw) return null;
  const validCount = (value) => value === null || (Number.isInteger(value) && value >= 0);
  if (!validCount(raw.used) || !validCount(raw.limit) || !validCount(raw.remaining)) return null;
  return { used: raw.used, limit: raw.limit, remaining: raw.remaining };
}

/**
 * The server-wide MAX_APPS cap as the viewer meets it (QA 2026-09-24 Q33b),
 * or null when it does not apply or the payload is malformed: an unreadable
 * cap is shown as no cap, never as a full server.
 */
export function normalizeServer(raw) {
  if (!raw) return null;
  const count = (value) => Number.isInteger(value) && value >= 0;
  if (!count(raw.used) || !count(raw.limit) || raw.limit === 0 || !count(raw.remaining)) return null;
  return { used: raw.used, limit: raw.limit, remaining: raw.remaining, full: raw.used >= raw.limit };
}

export function seedAppAllowance(user) {
  revision++;
  pending = null;
  appAllowanceStore.set({
    canCreateTablesProjects: user?.canCreateTablesProjects === true,
    quota: normalizeQuota(user?.appCreationQuota),
    server: normalizeServer(user?.appServerCapacity),
    requestedAt: user?.appQuotaRequestedAt || null,
    loading: false,
    error: '',
  });
}

function publish(data) {
  const quota = normalizeQuota(data?.quota);
  if (!quota) throw new Error(t('dialogs:allowance.error.load'));
  appAllowanceStore.set({ canCreateTablesProjects: data?.canCreateTablesProjects === true, quota, server: normalizeServer(data?.server), requestedAt: data.requestedAt || null, error: '' });
  if (typeof window !== 'undefined' && window.App?.user) {
    Object.assign(window.App.user, {
      appCreationQuota: quota,
      appQuotaRequestedAt: data.requestedAt || null,
      canCreateApps: data.canCreateApps,
    });
    window.HomePanels?.render?.();
  }
  return data;
}

export function refreshAppAllowance(fetcher = (url, init) => fetch(url, init)) {
  if (pending) return pending;
  const current = revision;
  appAllowanceStore.set({ loading: true });
  pending = (async () => {
    try {
      const res = await fetcher('/api/me/app-allowance', { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('dialogs:allowance.error.load'));
      if (current === revision) publish(data);
    } catch (err) {
      if (current === revision) appAllowanceStore.set({ error: err.message || t('dialogs:allowance.error.load') });
    } finally {
      if (current === revision) {
        pending = null;
        appAllowanceStore.set({ loading: false });
      }
    }
  })();
  return pending;
}

export function invalidateAppAllowance() {
  revision++;
  pending = null;
  return refreshAppAllowance();
}

export async function requestMoreApps(fetcher = (url, init) => fetch(url, init)) {
  // Discard a GET started before the mutation, which could otherwise replace
  // the successful pending state with its earlier "no request" snapshot.
  const current = ++revision;
  pending = null;
  appAllowanceStore.set({ loading: false });
  const res = await fetcher('/api/me/app-allowance/request', { method: 'POST', credentials: 'same-origin' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || t('dialogs:allowance.error.request'));
  if (current === revision) {
    revision++;
    pending = null;
    appAllowanceStore.set({ loading: false });
    publish(data);
  }
}

export async function cancelAppAllowanceRequest(fetcher = (url, init) => fetch(url, init)) {
  // As in requestMoreApps: a GET started before the undo must not bring the
  // pending state back once the server has cleared it.
  const current = ++revision;
  pending = null;
  appAllowanceStore.set({ loading: false });
  const res = await fetcher('/api/me/app-allowance/request', { method: 'DELETE', credentials: 'same-origin' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || t('dialogs:allowance.error.undo'));
  if (current === revision) {
    revision++;
    pending = null;
    appAllowanceStore.set({ loading: false });
    publish(data);
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined'
    && typeof document.addEventListener === 'function' && typeof window.addEventListener === 'function') {
  window.UsernodeReact = window.UsernodeReact || {};
  window.UsernodeReact.appAllowance = { refresh: refreshAppAllowance, invalidate: invalidateAppAllowance };
  document.addEventListener('sv:session', (event) => seedAppAllowance(event.detail?.user));
  const refreshIfSignedIn = () => {
    if (window.App?.user && !window.App?._sessionFromSnapshot) void refreshAppAllowance();
  };
  window.addEventListener('focus', refreshIfSignedIn);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshIfSignedIn();
  });
}
