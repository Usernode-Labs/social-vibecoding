/**
 * THE SMALL PICTURES OF MADE-UP APPS on the page about private communities
 * (./guest-communities.tsx): one per kind of template (a list, a ledger, a
 * poll, a calendar, a map, …), drawn on its hero wheel and on its template
 * cards (the Version 2 design of 10 Dec 2026).
 *
 * A PICTURE, NOT AN APP: nothing in it can be pressed, it is hidden from
 * assistive tech (the card beside it carries the template's name and line),
 * and every word in it is a catalog entry of `guest.groups.pic.*` or the
 * template's own `title`. Drawn with boxes and CSS only: the shell draws no
 * vector picture of its own outside its glyph set (tests/shell-icon-set.test.js),
 * so a route on a map is a dashed border and a timer's ring a conic gradient.
 *
 * Every rule is app.css's "THE PAGE ABOUT PRIVATE COMMUNITIES, VERSION H"
 * (`.cp-*`; the board itself is `.cp-k-<kind>`, apart from its parts' names), on
 * a 280 × 170 board; the wheel draws it at 0.6.
 */

import type { CSSProperties } from 'react';

import { useMessages } from '../../lib/i18n/react';

export type PictureKind =
  | 'list' | 'ledger' | 'poll' | 'leaderboard' | 'calendar' | 'tier' | 'notes'
  | 'timer' | 'map' | 'garden' | 'collection' | 'shifts' | 'board' | 'trip';

/** The made-up people's faces (public/brand/groups/avatar-*.webp). */
export const FACES = ['f1', 'm3', 'f3', 'm4', 'f4', 'kai', 'zoe'] as const;
export type Face = (typeof FACES)[number];

export function Face({ who, className = '' }: { who: Face; className?: string }) {
  return <span className={`cp-face cp-face-${who} ${className}`.trim()} />;
}

/** A pastel shade of the picture's accent, for a ticked box or a bar. */
const accentStyle = (accent: string) => ({ '--cp-a': accent }) as CSSProperties;

export function TemplatePicture({ kind, title, accent }: { kind: PictureKind; title: string; accent: string }) {
  const t = useMessages('auth');
  const p = (key: string) => t(`auth:guest.groups.pic.${key}` as 'auth:guest.groups.pic.list.broth');
  return (
    <div className={`cp cp-k-${kind}`} style={accentStyle(accent)} aria-hidden="true" data-guest-groups-picture={kind}>
      {kind === 'list' || kind === 'ledger' ? (
        <>
          <span className="cp-head">{title}<em>{kind === 'list' ? p('list.left') : p('ledger.settled')}</em></span>
          {(kind === 'list'
            ? [['list.broth', true, 'f1', null], ['list.noodles', true, 'm3', null], ['list.dessert', false, null, 'list.claim'], ['list.drinks', false, null, 'list.claim']]
            : [['ledger.groceries', true, 'f3', '+$24'], ['ledger.deposit', true, 'f1', '−$60'], ['ledger.gas', false, 'm4', '+$18'], ['ledger.snacks', false, 'm3', '−$9']]
          ).map(([key, done, face, value]) => (
            <span key={key as string} className="cp-row">
              <i className={done ? 'cp-box on' : 'cp-box'} />
              <span className="cp-grow">{p(key as string)}</span>
              {face ? <Face who={face as Face} className="sm" /> : null}
              {value ? (
                <b className={String(value).startsWith('+') ? 'cp-up' : String(value).startsWith('−') ? 'cp-down' : 'cp-claim'}>
                  {kind === 'list' ? p(value as string) : value as string}
                </b>
              ) : null}
            </span>
          ))}
        </>
      ) : null}

      {kind === 'poll' || kind === 'leaderboard' ? (
        <>
          <span className="cp-head">{title}</span>
          {(kind === 'poll'
            ? [[p('poll.saturday'), 62, '62%', null], [p('poll.sunday'), 28, '28%', null], [p('poll.either'), 10, '10%', null]]
            : [['Maya', 92, '42 mi', 'f1'], ['Jon', 74, '34 mi', 'm3'], ['Ari', 58, '27 mi', 'f3'], ['Yoku', 40, '19 mi', 'm4']]
          ).map(([name, width, value, face]) => (
            <span key={name as string} className="cp-bar">
              {face ? <Face who={face as Face} className="sm" /> : null}
              <span className="cp-bar-name">{name as string}</span>
              <span className="cp-bar-track"><i style={{ width: `${width}%` }} /></span>
              <b>{value as string}</b>
            </span>
          ))}
        </>
      ) : null}

      {kind === 'calendar' ? (
        <>
          <span className="cp-head">{title}<em className="cp-blue">{p('calendar.free')}</em></span>
          <span className="cp-heat">
            {Array.from({ length: 20 }, (_, i) => {
              const v = [0.15, 0.5, 0.3, 0.9, 0.2][i % 5] * (1 - Math.floor(i / 5) * 0.15);
              return <i key={i} className={i === 13 ? 'on' : undefined} style={{ opacity: Math.max(0.12, v) }} />;
            })}
          </span>
          <span className="cp-days">
            <span>{p('calendar.mon')}</span><span>{p('calendar.tue')}</span><span>{p('calendar.wed')}</span>
            <b className="cp-blue">{p('calendar.thu')}</b><span>{p('calendar.fri')}</span>
          </span>
        </>
      ) : null}

      {kind === 'tier' ? (
        [['S', ['tier.tacos', 'tier.pho']], ['A', ['tier.ramen', 'tier.dosa', 'tier.pizza']], ['B', ['tier.sushi']], ['C', ['tier.salad']]].map(([letter, items]) => (
          <span key={letter as string} className="cp-tier">
            <b className={`cp-tier-${(letter as string).toLowerCase()}`}>{letter as string}</b>
            {(items as string[]).map((item) => <span key={item}>{p(item)}</span>)}
          </span>
        ))
      ) : null}

      {kind === 'notes' ? (
        <span className="cp-sheet">
          <span className="cp-head cp-serif">{title}<em className="cp-sun">{p('notes.edition')}</em></span>
          <i className="cp-line w92" /><i className="cp-line w80" />
          <span className="cp-added">{p('notes.added')}</span>
          <i className="cp-line w86" /><i className="cp-line w60" />
          <span className="cp-foot"><span className="cp-faces"><Face who="f1" className="xs" /><Face who="m3" className="xs" /><Face who="f4" className="xs" /></span>{p('notes.who')}</span>
        </span>
      ) : null}

      {kind === 'timer' ? (
        <>
          <span className="cp-ring"><b>{p('timer.time')}</b></span>
          <span className="cp-timer-words">
            <b>{title}</b>
            <span>{p('timer.round')}</span>
            <span className="cp-faces"><Face who="f1" className="sm" /><Face who="m4" className="sm" /><Face who="f3" className="sm" /></span>
            <span>{p('timer.now')}</span>
          </span>
        </>
      ) : null}

      {kind === 'map' ? (
        <>
          <i className="cp-river" />
          <i className="cp-route" />
          <i className="cp-pin" />
          <span className="cp-chip">{title}</span>
          <span className="cp-chip cp-chip-end">{p('map.loop')}</span>
        </>
      ) : null}

      {kind === 'garden' ? (
        <>
          <span className="cp-garden-title cp-serif">{title}</span>
          <span className="cp-beds">
            {Array.from({ length: 16 }, (_, i) => <i key={i} className={`cp-plant p${(i * 7 + (i >> 2)) % 5}`} />)}
          </span>
          <span className="cp-garden-foot">
            <span className="cp-tile"><b className="cp-serif">{p('garden.zone')}</b><span>{p('garden.frost')}</span></span>
            <span className="cp-tile cp-tile-line"><b>{p('garden.bed')}</b><span>{p('garden.gardeners')}</span></span>
          </span>
        </>
      ) : null}

      {kind === 'collection' ? (
        <>
          <span className="cp-head">{title}<em className="cp-quiet">{p('collection.count')}</em></span>
          <span className="cp-coll">
            {Array.from({ length: 12 }, (_, i) => (i % 5 === 4 ? <i key={i} className="cp-coll-missing">?</i> : <i key={i} className={`cp-plant p${i % 5}`} />))}
          </span>
        </>
      ) : null}

      {kind === 'shifts' ? (
        <>
          <span className="cp-head">{title}<em className="cp-green">{p('shifts.open')}</em></span>
          <span className="cp-week">
            {[['Mon', 'Ana', 'Kai'], ['Tue', 'Ben', 'Zoe'], ['Wed', null, 'Ana'], ['Thu', 'Cleo', 'Ben'], ['Fri', 'Dev', null]].map(([day, morning, evening], i) => (
              <span key={day as string} className="cp-day">
                <b>{p(['calendar.mon', 'calendar.tue', 'calendar.wed', 'calendar.thuShort', 'calendar.fri'][i])}</b>
                <span className={morning ? 'cp-shift am' : 'cp-shift am open'}>{morning || p('shifts.openSlot')}</span>
                <span className={evening ? 'cp-shift pm' : 'cp-shift pm open'}>{evening || p('shifts.openSlot')}</span>
              </span>
            ))}
          </span>
        </>
      ) : null}

      {kind === 'board' ? (
        <>
          <span className="cp-board-top">
            <b>{title}</b>
            <span className="cp-clock">02:08:34</span>
            <span className="cp-date">{p('board.date')}</span>
          </span>
          <span className="cp-sched">
            {[['9:00', 'board.setup', false], ['10:00', 'board.doors', true], ['1:00', 'board.lunch', false]].map(([time, key, on]) => (
              <span key={key as string} className={on ? 'on' : undefined}><span>{time as string}</span><b>{p(key as string)}</b></span>
            ))}
          </span>
        </>
      ) : null}

      {kind === 'trip' ? (
        <>
          <span className="cp-head cp-serif">{title}<em className="cp-ink">{p('trip.going')}</em></span>
          <span className="cp-trip">
            {[['trip.fri', [['trip.flightIn', 'g'], ['trip.tapas', 's']]], ['trip.sat', [['trip.sintra', 'b'], ['trip.fado', 'r']]], ['trip.sun', [['trip.beach', 'b'], ['trip.flight', 'g']]]].map(([day, items]) => (
              <span key={day as string} className="cp-trip-day">
                <b>{p(day as string)}</b>
                {(items as string[][]).map(([key, tone]) => <span key={key} className={`cp-tone-${tone}`}>{p(key)}</span>)}
              </span>
            ))}
          </span>
          <span className="cp-foot"><span className="cp-faces"><Face who="kai" className="xs" /><Face who="zoe" className="xs" /><Face who="m3" className="xs" /></span>{p('trip.booked')}</span>
        </>
      ) : null}
    </div>
  );
}
