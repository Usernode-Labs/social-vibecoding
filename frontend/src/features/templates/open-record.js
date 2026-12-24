/**
 * Whether the app that is open offers itself as a template, as its own
 * record said (`GET /api/apps/:slug`: `template`, the app's block or null).
 *
 * public/js/app-view.js open() hands the record over when it lands
 * (./mount.ts noteOpenRecord), and the "Use as template" bar reads it
 * (./app-frame-bar.tsx). The bar needs one more fact, whether the viewer is
 * a member, and that is a read of its own; this is what keeps every other
 * app from paying for it, and keeps an app the server never described (a
 * `?shot=` state) from asking about a project that is not there.
 *
 * React-free, as the store it is built on (../../lib/plain-store.js).
 */

import { createStore } from '../../lib/plain-store.js';

/** `slug`: the open template's, or '' while the open app is not one. */
export const openTemplateStore = createStore({ slug: '' });

/** Is this a template's block, rather than null, `true` or a list? */
export function isTemplateBlock(block) {
  return !!block && typeof block === 'object' && !Array.isArray(block);
}

/** The record of the app now open, or null when it has none. */
export function noteOpenRecord(record) {
  const offered = !!record && typeof record.slug === 'string' && isTemplateBlock(record.template);
  openTemplateStore.set({ slug: offered ? record.slug : '' });
}
