import { useEffect, useRef } from 'react';
import { sharesUsageAnalytics } from '../../lib/usage-analytics';

type Link = { sessionId: number; observationSha?: string; hubRelease?: number };
type Visit = { sessionId: number; sha: string; release: number; visit: string; surface?: string };

function send(sessionId: number, kind: string, sha: string, visit?: Partial<Visit>, proof?: string, time = Date.now()) {
  if (!sharesUsageAnalytics() || navigator.webdriver) return;
  void fetch(`/api/sessions/${sessionId}/preview-moment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, sha, at: new Date(time).toISOString(), release: visit?.release, visit: visit?.visit, surface: visit?.surface, proof }),
    keepalive: true,
  }).catch(() => {});
}

// A mounted action may be in a hidden panel, below the fold or in a
// background tab. Count it only when both the tab and button are visible.
export function useWorkshopPreview(link?: Link | null, firstLook = false) {
  const ref = useRef<HTMLButtonElement>(null);
  const sha = link?.observationSha;
  const id = link?.sessionId;
  const release = link?.hubRelease;
  useEffect(() => {
    const button = ref.current;
    if (!id || !sha || !button || !sharesUsageAnalytics() || typeof IntersectionObserver === 'undefined') return;
    let visible = false;
    let sent = false;
    const check = () => {
      if (!sent && visible && document.visibilityState === 'visible' && button.isConnected
          && getComputedStyle(button).visibility === 'visible') {
        sent = true;
        observer.disconnect();
        if (release) send(id, 'hub_visible', sha, { release });
        else send(id, 'workshop_visible', sha);
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio > 0;
      check();
    });
    observer.observe(button);
    document.addEventListener('visibilitychange', check);
    return () => {
      sent = true;
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
  }, [id, sha, release, firstLook]);
  return ref;
}

// Only the current frame receives the private reply port. A load by itself
// proves neither paint nor a successful table operation.
export function observePreview(frame: HTMLIFrameElement, url: string, visit: Visit, current: () => boolean,
  report?: (kind: string, proof?: string) => void) {
  if (!sharesUsageAnalytics() || navigator.webdriver) return;
  const seen = new Set<string>();
  const origin = new URL(url).origin;
  const opened = Date.now();
  let port: MessagePort | undefined;
  const stop = () => {
    port?.close();
    clearTimeout(timer);
    window.removeEventListener('message', connect);
    frame.removeEventListener('error', failed);
  };
  const failed = () => {
    if (current()) {
      if (report) report('preview_failed');
      else send(visit.sessionId, 'preview_failed', visit.sha, visit);
    }
    stop();
  };
  const receive = ({ data }: MessageEvent) => {
    if (!current() || !sharesUsageAnalytics()) return stop();
    const kind = data?.kind;
    if (!['preview_painted', 'table_write_ok', 'table_write_failed'].includes(kind) || seen.has(kind)) return;
    if (kind === 'preview_painted') {
      if (document.visibilityState !== 'visible' || !frame.getClientRects().length
          || !Number.isFinite(data.at) || data.at < opened || data.at > Date.now() + 100) return;
      if (report) report(kind);
      else send(visit.sessionId, kind, visit.sha, visit, undefined, data.at);
    } else {
      if (typeof data.proof !== 'string' || !/^[\w-]{43}$/.test(data.proof)) return;
      if (report) report(kind, data.proof);
      else send(visit.sessionId, kind, visit.sha, visit, data.proof);
    }
    seen.add(kind);
  };
  // The SDK is installed before React starts. Do not wait for a slow
  // subresource to finish loading. Reconnect after an in-frame navigation.
  const connect = (event: MessageEvent) => {
    if (!current() || !sharesUsageAnalytics()) return stop();
    if (event.source !== frame.contentWindow || event.origin !== origin || event.data?.__homeroomVisitReady !== true) return;
    port?.close();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = receive;
    frame.contentWindow?.postMessage({ __homeroomVisit: visit.visit, release: visit.release }, origin, [channel.port2]);
  };
  const timer = setTimeout(stop, 30 * 60 * 1000);
  window.addEventListener('message', connect);
  frame.addEventListener('error', failed, { once: true });
  if (report) report('preview_opened');
  else send(visit.sessionId, 'preview_opened', visit.sha, visit, undefined, opened);
  return stop;
}
