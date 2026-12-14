/**
 * The one diagram renderer (#4490), shared with #4098's explanations: a
 * Needs-you card, a change's page and an explanation all draw a diagram
 * record (./types.ts) through this component.
 *
 * Four fixed kinds drawn with the shell's own tokens (app.css
 * `.dev-ws-diagram*`): the card's type scale, small caps for the one label,
 * and the one accent, where the new word or new step is in the accent blue
 * and the old one muted and struck through. Nothing is filled green or red.
 * The Mermaid kind is drawn by the vendored library on demand (./mermaid.ts);
 * until it is drawn the space stays empty, and when it cannot be drawn
 * `onFail` is called so the caller can fall back ("What it touches" on a
 * card, a muted line and the source on a page).
 *
 * Every word here is text React escapes. The only markup inserted as HTML is
 * Mermaid's SVG after DOMPurify has cleaned it.
 */

import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useMessages } from '../i18n/react';
import { t as translate } from '../i18n/runtime';
import { DIAGRAM_LABELS, diagramText, figure, seenBody, type DiagramRecord, type DiagramSource, type SeenSide } from './types';
import { renderMermaid } from './mermaid';
import { Scene } from './scene';

export { readDiagram, DIAGRAM_LABELS, diagramText } from './types';
export type { DiagramRecord, DiagramSource } from './types';
export { decisionDiagram, type DecisionFacts } from './decision';

/** The foot under a picture: where it came from. */
export function sourceWords(source: DiagramSource, mermaid = false): string {
  if (source === 'decision') return translate('project:diagram.source.decision');
  if (source === 'files') return translate('project:diagram.source.files');
  return mermaid ? translate('project:diagram.source.authorMermaid') : translate('project:diagram.source.author');
}

function Arrow(): ReactNode {
  return <span className="dev-ws-diagram-arrow" aria-hidden="true">→</span>;
}

function Rename({ d }: { d: Extract<DiagramRecord, { kind: 'rename' }> }): ReactNode {
  return (
    <>
      <div className="dev-ws-diagram-rename">
        <span className="dev-ws-diagram-word dev-ws-diagram-old">{d.from}</span>
        <Arrow />
        <span className="dev-ws-diagram-word dev-ws-diagram-new">{d.to}</span>
      </div>
      {d.places && d.places.length ? (
        <div className="dev-ws-diagram-places">
          {d.places.map((p, i) => <span key={`${i}-${p}`} className="dev-ws-diagram-place">{p}</span>)}
        </div>
      ) : null}
      {d.note ? <p className="dev-ws-diagram-note">{d.note}</p> : null}
    </>
  );
}

function FlowRow({ label, steps, other, side }: { label: string; steps: string[]; other: string[]; side: 'before' | 'after' }): ReactNode {
  const others = new Set(other.map((s) => s.toLowerCase()));
  return (
    <div className="dev-ws-diagram-flow-row" data-flow-side={side}>
      <span className="dev-ws-diagram-flow-label">{label}</span>
      <span className="dev-ws-diagram-flow-steps">
        {steps.map((s, i) => {
          const differs = !others.has(s.toLowerCase());
          const cls = differs ? (side === 'after' ? 'dev-ws-diagram-step dev-ws-diagram-new' : 'dev-ws-diagram-step dev-ws-diagram-old') : 'dev-ws-diagram-step';
          return (
            <span key={`${i}-${s}`} className="dev-ws-diagram-flow-item">
              {i > 0 ? <Arrow /> : null}
              <span className={cls} data-differs={differs ? '' : undefined}>{s}</span>
            </span>
          );
        })}
      </span>
    </div>
  );
}

function Flow({ d }: { d: Extract<DiagramRecord, { kind: 'flow' }> }): ReactNode {
  const t = useMessages('project');
  return (
    <>
      <div className="dev-ws-diagram-flow">
        <FlowRow label={t('project:diagram.flow.before')} steps={d.before} other={d.after} side="before" />
        <FlowRow label={t('project:diagram.flow.after')} steps={d.after} other={d.before} side="after" />
      </div>
      {d.note ? <p className="dev-ws-diagram-note">{d.note}</p> : null}
    </>
  );
}

/** Each kind of change's word, as a message id read when it is drawn. */
const OP_WORDS = {
  added: 'project:diagram.changes.added',
  changed: 'project:diagram.changes.changed',
  removed: 'project:diagram.changes.removed',
} as const;

function Changes({ d }: { d: Extract<DiagramRecord, { kind: 'changes' }> }): ReactNode {
  const t = useMessages('project');
  return (
    <ul className="dev-ws-diagram-rows">
      {d.rows.map((r, i) => (
        <li key={`${i}-${r.what}`} className="dev-ws-diagram-change" data-op={r.op}>
          <span className="dev-ws-diagram-op">{t(OP_WORDS[r.op])}</span>
          <span className="dev-ws-diagram-what">
            <span className={r.op === 'removed' ? 'dev-ws-diagram-old' : r.op === 'added' ? 'dev-ws-diagram-new' : undefined}>{r.what}</span>
            {r.detail ? <span className="dev-ws-diagram-detail">{r.detail}</span> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Numbers({ d }: { d: Extract<DiagramRecord, { kind: 'numbers' }> }): ReactNode {
  const max = Math.max(...d.rows.flatMap((r) => [Math.abs(r.before), Math.abs(r.after)]), 0) || 1;
  const pct = (n: number) => `${Math.max(2, Math.round((Math.abs(n) / max) * 100))}%`;
  return (
    <ul className="dev-ws-diagram-rows">
      {d.rows.map((r, i) => (
        <li key={`${i}-${r.label}`} className="dev-ws-diagram-number">
          <span className="dev-ws-diagram-number-head">
            <span className="dev-ws-diagram-what">{r.label}</span>
            <span className="dev-ws-diagram-figures">
              <span className="dev-ws-diagram-old-figure">{figure(r.before, d.unit)}</span>
              <Arrow />
              <span className="dev-ws-diagram-new-figure">{figure(r.after, d.unit)}</span>
            </span>
          </span>
          <span className="dev-ws-diagram-bars" aria-hidden="true">
            <span className="dev-ws-diagram-bar dev-ws-diagram-bar-before"><i style={{ width: pct(r.before) }} /></span>
            <span className="dev-ws-diagram-bar dev-ws-diagram-bar-after"><i style={{ width: pct(r.after) }} /></span>
          </span>
        </li>
      ))}
    </ul>
  );
}

// ── #6832: the three pictures for a change nobody sees ──────────────────

/**
 * One side of a "seen" picture, drawn the way its `look` says. A paragraph
 * (its `text`, or two lines that are one sentence) is one block that wraps in
 * the box; separate lines are a row each.
 */
function SeenSideBox({ side, look, after }: { side: SeenSide; look: string; after: boolean }): ReactNode {
  const body = seenBody(side);
  return (
    <div className="dev-ws-diagram-seen-side" data-seen-look={look} data-side={after ? 'after' : 'before'}>
      <div className="dev-ws-diagram-seen-title">{side.title}</div>
      {body.text
        ? <div className="dev-ws-diagram-seen-line dev-ws-diagram-seen-text">{body.text}</div>
        : body.lines.map((l, i) => <div key={`${i}-${l}`} className="dev-ws-diagram-seen-line">{l}</div>)}
    </div>
  );
}

function Seen({ d }: { d: Extract<DiagramRecord, { kind: 'seen' }> }): ReactNode {
  const t = useMessages('project');
  return (
    <div className="dev-ws-diagram-seen">
      <div className="dev-ws-diagram-seen-where">{d.where}</div>
      <div className="dev-ws-diagram-seen-sides">
        <div className="dev-ws-diagram-seen-col">
          <div className="dev-ws-diagram-seen-label">{t('project:diagram.seen.before')}</div>
          <SeenSideBox side={d.before} look={d.look} after={false} />
        </div>
        <div className="dev-ws-diagram-seen-col">
          <div className="dev-ws-diagram-seen-label">{t('project:diagram.seen.after')}</div>
          <SeenSideBox side={d.after} look={d.look} after />
        </div>
      </div>
    </div>
  );
}

/** "18 Nov 2026" from an ISO date, in the reader's own locale. */
function dayWords(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d));
  try {
    return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(at);
  } catch {
    return iso;
  }
}

function Moment({ d }: { d: Extract<DiagramRecord, { kind: 'moment' }> }): ReactNode {
  const t = useMessages('project');
  return (
    <div className="dev-ws-diagram-moment">
      <div className="dev-ws-diagram-moment-when">
        {t(d.before.lasted ? 'project:diagram.moment.head' : 'project:diagram.moment.headNoLasted', {
          date: dayWords(d.before.date), ref: d.before.ref, lasted: d.before.lasted || '',
        })}
      </div>
      <ol className="dev-ws-diagram-moment-events">
        {d.before.events.map((e, i) => <li key={`${i}-${e}`}>{e}</li>)}
      </ol>
      <div className="dev-ws-diagram-moment-now">{t('project:diagram.moment.now')}</div>
      <ol className="dev-ws-diagram-moment-events dev-ws-diagram-moment-after">
        {d.after.events.map((e, i) => <li key={`${i}-${e}`}>{e}</li>)}
      </ol>
    </div>
  );
}

function StepRow({ label, steps, after }: { label: string; steps: { pic: string; caption: string; note?: string; retry?: boolean }[]; after: boolean }): ReactNode {
  const t = useMessages('project');
  return (
    <div className="dev-ws-diagram-steps-row" data-steps-side={after ? 'after' : 'before'}>
      <div className="dev-ws-diagram-steps-label">{label}</div>
      <div className="dev-ws-diagram-steps">
        {steps.map((s, i) => (
          <div key={`${i}-${s.pic}-${s.caption}`} className="dev-ws-diagram-step-pic" data-pic={s.pic}>
            <Scene pic={s.pic} />
            <div className="dev-ws-diagram-step-caption">
              {s.caption}
              {s.retry ? <span className="dev-ws-diagram-step-retry" title={t('project:diagram.steps.retry')}>↻<span className="sr-only">{t('project:diagram.steps.retry')}</span></span> : null}
            </div>
            {s.note ? <div className="dev-ws-diagram-step-note">{s.note}</div> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function Steps({ d }: { d: Extract<DiagramRecord, { kind: 'steps' }> }): ReactNode {
  const t = useMessages('project');
  return (
    <div className="dev-ws-diagram-steps-two">
      <StepRow label={t('project:diagram.seen.before')} steps={d.before} after={false} />
      <StepRow label={t('project:diagram.seen.after')} steps={d.after} after />
    </div>
  );
}

function isDark(): boolean {  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
}

/** The Mermaid kind: nothing until it is drawn, `onFail` if it cannot be. */
function Mermaid({ source, dark = false, onFail, onDrawn }: { source: string; dark?: boolean; onFail?: () => void; onDrawn?: () => void }): ReactNode {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSvg(null);
    renderMermaid(source, dark || isDark()).then(
      (out) => { if (live) { setSvg(out); onDrawn?.(); } },
      () => { if (live) onFail?.(); },
    );
    return () => { live = false; };
  }, [source, dark]);
  if (!svg) return <span className="dev-ws-diagram-wait" aria-hidden="true" />;
  // DOMPurify-cleaned SVG from the vendored library (./mermaid.ts).
  return <div className="dev-ws-diagram-svg" dangerouslySetInnerHTML={{ __html: svg }} />;
}

/**
 * One diagram, with its label over it and its source under it. `onOpen`
 * makes the picture a door (a Needs-you card opens its caption from it);
 * `onFail` is the Mermaid kind's way out.
 */
export function Diagram({ d, source, onOpen, onFail, className, defer = false, dark = false }: {
  d: DiagramRecord;
  source: DiagramSource;
  onOpen?: () => void;
  onFail?: () => void;
  className?: string;
  /**
   * Drawn on a dark ground whatever the page's theme (a Needs-you card): a
   * Mermaid diagram takes its dark theme there too.
   */
  dark?: boolean;
  /**
   * Hold a Mermaid diagram back (an empty space) until the caller is near
   * it, so a feed of many cards loads the library only for the one in view.
   */
  defer?: boolean;
}): ReactNode {
  const t = useMessages('project');
  const mermaid = d.kind === 'mermaid';
  const body = d.kind === 'rename' ? <Rename d={d} />
    : d.kind === 'flow' ? <Flow d={d} />
      : d.kind === 'changes' ? <Changes d={d} />
        : d.kind === 'numbers' ? <Numbers d={d} />
          : d.kind === 'seen' ? <Seen d={d} />
            : d.kind === 'moment' ? <Moment d={d} />
              : d.kind === 'steps' ? <Steps d={d} />
                : defer ? <span className="dev-ws-diagram-wait" aria-hidden="true" /> : <Mermaid source={d.source} dark={dark} onFail={onFail} />;
  const door = onOpen ? {
    role: 'button' as const,
    tabIndex: 0,
    onClick: onOpen,
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); }
    },
  } : {};
  return (
    <div
      className={className ? `dev-ws-diagram ${className}` : 'dev-ws-diagram'}
      data-ws-diagram={d.kind}
      data-diagram-source={source}
      aria-label={t('project:diagram.label', { kind: t(DIAGRAM_LABELS[d.kind]), text: diagramText(d) })}
      {...door}
    >
      <span className="dev-ws-diagram-kicker" aria-hidden="true">{t(DIAGRAM_LABELS[d.kind])}</span>
      <div className="dev-ws-diagram-body" aria-hidden={mermaid ? undefined : 'true'}>{body}</div>
      <p className="dev-ws-diagram-src">{sourceWords(source, mermaid)}</p>
    </div>
  );
}
