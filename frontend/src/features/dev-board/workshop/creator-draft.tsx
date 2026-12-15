import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useMessages } from '../../../lib/i18n/react';
import { sharesUsageAnalytics } from '../../../lib/usage-analytics';
import { observePreview } from '../../staging/preview-observation';
import { useTourRunning } from '../../first-session/tour-running';
import { reloadCommunity, type CommunityPayload } from './community-card';

export type DraftRef = { sessionId: number; sha: string; release: number };
type Launch = { url: string; grant: string; visit: string | null };

function request(ref: DraftRef, details: Record<string, unknown>) {
  return fetch(`/api/sessions/${ref.sessionId}/creator-draft`, {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...ref, ...details }),
  });
}

function note(ref: DraftRef, event: string, visit?: string, proof?: string) {
  if (!sharesUsageAnalytics() || navigator.webdriver) return;
  void request(ref, { kind: 'observe', event, visit, proof }).catch(() => {});
}

export function CreatorDraftCard({ slug, data }: { slug: string; data: CommunityPayload }) {
  const touring = useTourRunning();
  const draft = data.creator_draft;
  if (touring || !data.is_creator || !data.is_member || data.slug !== slug || !draft) return null;
  // FirstVersionCard already refreshes the Hub during a build. Keep discovery
  // alive independently during the short grace period after that card leaves.
  return <CreatorDraft key={slug + ':' + draft.sessionId + ':' + draft.release} slug={slug}
    draft={draft} poll={!data.first_version || data.first_version.line === 'live'} />;
}

function CreatorDraft({ slug, draft, poll }: { slug: string; draft: DraftRef; poll: boolean }) {
  const t = useMessages('project');
  const button = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<'closed' | 'opening' | 'open' | 'failed'>('closed');
  const active = status === 'opening' || status === 'open';
  const { sessionId, sha, release } = draft;
  useEffect(() => {
    if (!poll) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reloadCommunity(slug);
    }, 15000);
    const check = () => { if (document.visibilityState === 'visible') void reloadCommunity(slug); };
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, [slug, poll]);

  useEffect(() => {
    const el = button.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    let visible = false;
    const check = () => {
      if (visible && document.visibilityState === 'visible' && getComputedStyle(el).visibility === 'visible') {
        observer.disconnect();
        document.removeEventListener('visibilitychange', check);
        note({ sessionId, sha, release }, 'visible');
      }
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; check(); });
    observer.observe(el);
    document.addEventListener('visibilitychange', check);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', check); };
  }, [sessionId, sha, release]);

  useEffect(() => {
    const el = frame.current;
    if (!active || !el) return;
    const ref = { sessionId, sha, release };
    let disposed = false;
    let launch: Launch | undefined;
    let stop: (() => void) | undefined;
    let sent = false;
    function failed() {
      if (disposed) return;
      if (launch?.visit) note(ref, 'failed', launch.visit);
      setStatus('failed');
      void reloadCommunity(slug);
    }
    const timeout = setTimeout(failed, 20000);
    function receive(e: MessageEvent) {
      if (disposed || !launch || e.source !== el?.contentWindow || e.origin !== new URL(launch.url).origin) return;
      if (e.data?.draftFailed) return failed();
      if (e.data?.draftStart && e.ports[0] && !sent) {
        sent = true;
        const visit = launch.visit;
        if (visit && el) {
          stop = observePreview(el, launch.url, { ...ref, visit }, () => !disposed,
            (kind, proof) => note(ref, kind.replace(/^(preview_|table_)/, ''), visit, proof));
        }
        e.ports[0].postMessage({ grant: launch.grant, observe: !!stop });
        e.ports[0].close();
        launch.grant = '';
      }
      if (sent && e.data?.draftAccepted) {
        clearTimeout(timeout);
        setStatus('open');
        window.removeEventListener('message', receive);
      }
    }
    window.addEventListener('message', receive);
    void request(ref, { kind: 'open' }).then(async response => {
      if (!response.ok) return failed();
      const result: Launch = await response.json();
      if (disposed) return;
      launch = result;
      el.src = result.url;
    }).catch(failed);
    return () => {
      disposed = true;
      clearTimeout(timeout);
      window.removeEventListener('message', receive);
      stop?.();
    };
  }, [sessionId, sha, release, active, slug]);

  return (
    <section className="dev-ws-strip dev-ws-hub-first" data-creator-draft="">
      <p className="dev-ws-strip-text">{t('project:hub.draft.notice')}</p>
      {status === 'failed' && <p role="status">{t('project:hub.draft.failed')}</p>}
      <Button type="button" layout="full" variant="pillAccent" size="pill" ink="solid" ref={button}
        onClick={() => setStatus(active ? 'closed' : 'opening')}>
        {active ? t('project:hub.draft.close') : t('project:hub.draft.try')}
      </Button>
      {active && <iframe ref={frame} className="w-full rounded-xl border-0" style={{ height: '65dvh' }}
        sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer"
        title={t('project:hub.draft.title')} />}
    </section>
  );
}
