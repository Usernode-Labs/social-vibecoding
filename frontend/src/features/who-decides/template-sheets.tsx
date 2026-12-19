/**
 * MAKING YOUR OWN FROM A TEMPLATE: the three sheets behind Change.
 *
 * The make screen opened from a template (features/first-session/
 * make-template.tsx) says three things in three lines (./template-lines.tsx),
 * and each line's Change opens one of these, in the frame "Who can change
 * it?" has (`MakeSheet`, ./make-rule.tsx: the portal's scrim, the slide, ✕,
 * Escape), so all four leave the way they came:
 *
 *   StartsWithSheet   the template's own option groups (dapp.json
 *                     `template.options`). A "many" group is one row that
 *                     says how much of it is switched on, and Choose opens
 *                     it into a row and a switch for each; a "one" group is
 *                     a tile for each choice: its swatch when it has one
 *                     (one or two colours), its label, its note. Done keeps
 *                     the picks.
 *   GetInSheet        who can get in through the one link: anyone with it,
 *                     ask first, or ask first and listed on Homeroom.
 *   ApprovesSheet     who approves a change: the maker and the organizers,
 *                     or a vote of the whole group.
 *
 * The last two are one pick each, as the presets are: the ring marks it,
 * "How it plays out" says what it means, and the button says whether it
 * would change ("Use ...") or not ("Done"). ✕, the scrim and Escape leave
 * things as they were. Nothing is sent from here: a pick is the make
 * screen's until Make it sends it.
 *
 * A group's label and a choice's label and note are the template's own
 * words, never a catalog's.
 */

import { type ReactNode, useState } from 'react';

import { Button } from '@/components/ui/button';
import { PersonAvatar } from '@/components/ui/feed';
import { GroupedList, ListRow, SectionHeader } from '@/components/ui/grouped-list';
import { BallotIcon, BoltIcon, HandRaisedIcon, SparklesIcon, SquaresFourIcon } from '@/components/ui/icons';
import { IconTile } from '@/components/ui/icon-tile';
import { Switch } from '@/components/ui/switch';

import { useMessages } from '../../lib/i18n/react';
import { listText } from '../../lib/i18n/runtime';
import { radioGroupKeys } from '../../lib/radio-group';
import {
  APPROVAL_KEYS, GET_IN_KEYS, swatchBackground, validPicks,
  type Approval, type GetIn, type Picks, type Swatch, type TemplateBlock, type TemplateGroup,
} from '../first-session/template-picks';
import { MakeSheet } from './make-rule';
import { GROUP_TILE, PLAYS_LEAD, TILE, TILE_OFF, TILE_ON } from './parts';

/** Each answer's name and the line under it on its tile, as message ids. */
export const GET_IN_NAME: Readonly<Record<GetIn, string>> = Object.freeze({
  link: 'onboarding:firstSession.template.getIn.link.name',
  ask: 'onboarding:firstSession.template.getIn.ask.name',
  listed: 'onboarding:firstSession.template.getIn.listed.name',
});
export const GET_IN_LINE: Readonly<Record<GetIn, string>> = Object.freeze({
  link: 'onboarding:firstSession.template.getIn.link.line',
  ask: 'onboarding:firstSession.template.getIn.ask.line',
  listed: 'onboarding:firstSession.template.getIn.listed.line',
});
export const APPROVAL_NAME: Readonly<Record<Approval, string>> = Object.freeze({
  organizers: 'onboarding:firstSession.template.approval.organizers.name',
  group: 'onboarding:firstSession.template.approval.group.name',
});
export const APPROVAL_LINE: Readonly<Record<Approval, string>> = Object.freeze({
  organizers: 'onboarding:firstSession.template.approval.organizers.line',
  group: 'onboarding:firstSession.template.approval.group.line',
});

/**
 * How each way in plays out for somebody new, two rows each: a title and the
 * line under it, message ids. `{{person}}` in a title is the example
 * person's first name (`getIn.plays.person`).
 */
export const GET_IN_PLAYS: Readonly<Record<GetIn, ReadonlyArray<{ title: string; line: string }>>> = Object.freeze({
  link: [
    { title: 'onboarding:firstSession.template.getIn.plays.opens.title', line: 'onboarding:firstSession.template.getIn.plays.opens.line' },
    { title: 'onboarding:firstSession.template.getIn.plays.joins.title', line: 'onboarding:firstSession.template.getIn.plays.joins.line' },
  ],
  ask: [
    { title: 'onboarding:firstSession.template.getIn.plays.opens.title', line: 'onboarding:firstSession.template.getIn.plays.opens.line' },
    { title: 'onboarding:firstSession.template.getIn.plays.asks.title', line: 'onboarding:firstSession.template.getIn.plays.asks.line' },
  ],
  listed: [
    { title: 'onboarding:firstSession.template.getIn.plays.finds.title', line: 'onboarding:firstSession.template.getIn.plays.finds.line' },
    { title: 'onboarding:firstSession.template.getIn.plays.asks.title', line: 'onboarding:firstSession.template.getIn.plays.asks.line' },
  ],
});

const GET_IN_ICONS: Record<GetIn, ReactNode> = {
  link: <BoltIcon aria-hidden="true" />,
  ask: <HandRaisedIcon aria-hidden="true" />,
  listed: <SparklesIcon aria-hidden="true" />,
};
const APPROVAL_ICONS: Record<Approval, ReactNode> = {
  organizers: <BoltIcon aria-hidden="true" />,
  group: <BallotIcon aria-hidden="true" />,
};

/** Every sheet's title. One is up at a time. */
const TITLE_ID = 'make-template-sheet-title';

type TileChoice<T extends string> = { key: T; name: string; line?: string | null; icon?: ReactNode; swatch?: Swatch | null };

/**
 * A choice's colours as a small square, the size of a tile's icon (IconTile
 * `xs`, 32px). The colours are the template's own, so they go in a style.
 */
function SwatchTile({ swatch }: { swatch: Swatch }) {
  return <span data-make-template-swatch="" aria-hidden="true" className="block h-8 w-8 shrink-0 rounded-lg" style={{ background: swatchBackground(swatch) }} />;
}

/**
 * One pick among a few, as tiles: one tab stop, and the arrow keys move the
 * pick (the presets' own, ./parts.tsx PresetTiles). Two to a row, an odd one
 * out taking the last row whole; three to a row when `columns` says so.
 */
function ChoiceTiles<T extends string>({ which, choices, picked, onPick, labelId, columns = 2 }: {
  which: string;
  choices: ReadonlyArray<TileChoice<T>>;
  picked: T;
  onPick: (key: T) => void;
  labelId: string;
  columns?: 2 | 3;
}) {
  const keys = radioGroupKeys(choices.map((c) => c.key), picked, onPick);
  const oddOneOut = columns === 2 && choices.length % 2 === 1 && choices.length > 1;
  return (
    <div
      className={columns === 3 ? 'grid grid-cols-3 gap-2' : 'grid grid-cols-2 gap-2'}
      role="radiogroup"
      aria-labelledby={labelId}
      data-make-template-choices={which}
      onKeyDown={keys.onKeyDown}
    >
      {choices.map((c, i) => (
        <Button
          key={c.key}
          type="button"
          variant="unstyled"
          size="none"
          ink="none"
          role="radio"
          aria-checked={picked === c.key}
          tabIndex={keys.tabIndex(c.key)}
          data-make-template-choice={c.key}
          onClick={() => onPick(c.key)}
          className={`${TILE} min-w-0 ${picked === c.key ? TILE_ON : TILE_OFF}${oddOneOut && i === choices.length - 1 ? ' col-span-2' : ''}`}
        >
          {c.swatch ? <SwatchTile swatch={c.swatch} /> : c.icon ? <IconTile size="xs">{c.icon}</IconTile> : null}
          <span className={columns === 3 ? 'max-w-full break-words text-[14px] font-[650] leading-tight' : 'max-w-full break-words text-[15px] font-[650] leading-tight'}>{c.name}</span>
          {c.line ? <span className="max-w-full break-words text-[12.5px] leading-[1.35] text-zinc-500 dark:text-zinc-400">{c.line}</span> : null}
        </Button>
      ))}
    </div>
  );
}

/** The sheet's one main button, under everything: the make screen's own face (app.css `[data-make-rule-done]`). */
function SheetButton({ which, onClick, children }: { which: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button type="button" layout="full" variant="pillAccent" size="pillLg" ink="solidLate" className="mt-4 flex items-center justify-center"
      data-make-rule-done=""
      data-make-template-done={which}
      onClick={onClick}>
      {children}
    </Button>
  );
}

/**
 * A "many" group. Closed, it is one row: how much is switched on
 * ("Everything", "All 8 tools, switched on") and Choose, a link as the make
 * screen's Change is (a button in violet ink, which the shell underlines).
 * Open, a row and a switch for each choice, its note under its name. It stays
 * open once opened.
 */
export function ManyGroup({ group, value, open, onOpen, onSwitch }: {
  group: TemplateGroup;
  value: readonly string[];
  open: boolean;
  onOpen: () => void;
  onSwitch: (id: string, on: boolean) => void;
}) {
  const t = useMessages('onboarding');
  if (open) {
    return (
      <GroupedList tone="plane" className="mx-0" data-make-template-group={group.id}>
        {group.choices.map((c) => (
          <ListRow
            key={c.id}
            as="label"
            title={c.label}
            subtitle={c.note}
            chevron={false}
            subtitleClassName="whitespace-normal"
            trailing={(
              <Switch
                data-make-template-switch={c.id}
                checked={value.includes(c.id)}
                onChange={(e) => onSwitch(c.id, e.target.checked)}
              />
            )}
          />
        ))}
      </GroupedList>
    );
  }
  const on = group.choices.filter((c) => value.includes(c.id));
  const total = group.choices.length;
  // The group's label stands inside a line here, so it is lowercased.
  const label = group.label.toLowerCase();
  const title = on.length === total ? t('onboarding:firstSession.template.picks.all.title')
    : on.length ? t('onboarding:firstSession.template.picks.some.title', { count: on.length, total, label })
      : t('onboarding:firstSession.template.picks.none.title');
  const line = on.length === total ? t('onboarding:firstSession.template.picks.all.line', { count: total, label })
    : on.length ? listText(on.map((c) => c.label))
      : t('onboarding:firstSession.template.picks.none.line', { label });
  return (
    <GroupedList tone="plane" className="mx-0" data-make-template-group={group.id}>
      <ListRow
        leading={<IconTile size="xs"><SquaresFourIcon aria-hidden="true" /></IconTile>}
        title={title}
        subtitle={line}
        chevron={false}
        subtitleClassName="whitespace-normal"
        trailing={(
          <Button
            type="button"
            variant="unstyled"
            size="none"
            ink="none"
            data-make-template-choose={group.id}
            aria-expanded={false}
            aria-label={t('onboarding:firstSession.template.picks.chooseFrom', { label })}
            onClick={onOpen}
            className="min-h-[44px] shrink-0 text-[13px] font-semibold text-violet-700 dark:text-violet-400"
          >
            {t('onboarding:firstSession.template.picks.choose')}
          </Button>
        )}
      />
    </GroupedList>
  );
}

/**
 * "What it starts with": the template's option groups, each under its own
 * label. `now` is the make screen's picks; `fromDemo` whether they came from
 * the template's demo, which the first line says. Done hands back the picks
 * as they stand here.
 */
export function StartsWithSheet({ block, now, fromDemo, onPick, onGone }: {
  block: TemplateBlock;
  now: Picks;
  fromDemo: boolean;
  onPick: (picks: Picks) => void;
  onGone: () => void;
}) {
  const t = useMessages('onboarding');
  const [draft, setDraft] = useState<Picks>(() => validPicks(block, now));
  // The "many" groups opened with Choose.
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  return (
    <MakeSheet
      attrs={{ 'data-make-template-sheet': 'picks' }}
      titleId={TITLE_ID}
      title={t('onboarding:firstSession.template.picks.title')}
      intro={fromDemo ? t('onboarding:firstSession.template.picks.introDemo') : t('onboarding:firstSession.template.picks.intro')}
      onGone={onGone}
    >
      {(close) => (
        <>
          {block.options.map((group) => {
            const labelId = `make-template-group-${group.id}`;
            const value = draft[group.id];
            return (
              <section key={group.id}>
                <SectionHeader id={labelId} className="px-1 pb-1.5 pt-4">{group.label}</SectionHeader>
                {group.pick === 'many' ? (
                  <ManyGroup
                    group={group}
                    value={Array.isArray(value) ? value : []}
                    open={!!opened[group.id]}
                    onOpen={() => setOpened((was) => ({ ...was, [group.id]: true }))}
                    onSwitch={(id, on) => setDraft((was) => {
                      const had = Array.isArray(was[group.id]) ? was[group.id] as string[] : [];
                      const next = on ? [...had, id] : had.filter((x) => x !== id);
                      // Held to the block again, so the ids keep its order.
                      return validPicks(block, { ...was, [group.id]: next });
                    })}
                  />
                ) : (
                  <ChoiceTiles
                    which={group.id}
                    choices={group.choices.map((c) => ({ key: c.id, name: c.label, line: c.note, swatch: c.swatch }))}
                    picked={typeof value === 'string' ? value : group.choices[0].id}
                    onPick={(id) => setDraft((was) => ({ ...was, [group.id]: id }))}
                    labelId={labelId}
                    columns={group.choices.length === 3 || group.choices.length > 4 ? 3 : 2}
                  />
                )}
              </section>
            );
          })}
          <SheetButton which="picks" onClick={() => { onPick(draft); close(); }}>
            {t('onboarding:firstSession.template.sheet.done')}
          </SheetButton>
        </>
      )}
    </MakeSheet>
  );
}

/**
 * "Who can get in?": three ways through the one link, and how the picked one
 * plays out for somebody new (an example person, named in the catalog).
 */
export function GetInSheet({ now, onPick, onGone }: {
  now: GetIn;
  onPick: (key: GetIn) => void;
  onGone: () => void;
}) {
  const t = useMessages('onboarding');
  const [picked, setPicked] = useState<GetIn>(now);
  const changed = picked !== now;
  const person = t('onboarding:firstSession.template.getIn.plays.person');
  const [first, second] = GET_IN_PLAYS[picked];
  return (
    <MakeSheet
      attrs={{ 'data-make-template-sheet': 'getIn' }}
      titleId={TITLE_ID}
      title={t('onboarding:firstSession.template.getIn.title')}
      intro={t('onboarding:firstSession.template.getIn.intro')}
      onGone={onGone}
    >
      {(close) => (
        <>
          <div className="mt-4">
            <ChoiceTiles
              which="getIn"
              choices={GET_IN_KEYS.map((key) => ({ key, name: t(GET_IN_NAME[key]), line: t(GET_IN_LINE[key]), icon: GET_IN_ICONS[key] }))}
              picked={picked}
              onPick={setPicked}
              labelId={TITLE_ID}
            />
          </div>
          <SectionHeader className="px-1 pb-1.5 pt-4">{t('onboarding:firstSession.make.rule.plays')}</SectionHeader>
          <GroupedList tone="plane" className="mx-0" data-make-template-plays={picked}>
            <ListRow
              leading={<PersonAvatar name={person} size={PLAYS_LEAD} aria-hidden="true" />}
              title={t(first.title, { person })}
              subtitle={t(first.line)}
              chevron={false}
              subtitleClassName="whitespace-normal"
            />
            <ListRow
              leading={GROUP_TILE}
              title={t(second.title, { person })}
              subtitle={t(second.line)}
              chevron={false}
              subtitleClassName="whitespace-normal"
            />
          </GroupedList>
          <SheetButton which="getIn" onClick={() => { if (changed) onPick(picked); close(); }}>
            {changed ? t('onboarding:firstSession.template.sheet.use', { choice: t(GET_IN_NAME[picked]) }) : t('onboarding:firstSession.template.sheet.done')}
          </SheetButton>
        </>
      )}
    </MakeSheet>
  );
}

/**
 * "Who approves changes?": the maker and the organizers they add, or a vote
 * of the whole group, and how the picked one plays out. `who` is the maker,
 * for the face beside their own change; `name` the template's, for the line
 * saying its updates arrive as changes too (the version gets them: Make it
 * sends `follow: true`).
 */
export function ApprovesSheet({ now, who, name, onPick, onGone }: {
  now: Approval;
  who: string;
  name: string | null;
  onPick: (key: Approval) => void;
  onGone: () => void;
}) {
  const t = useMessages('onboarding');
  const [picked, setPicked] = useState<Approval>(now);
  const changed = picked !== now;
  return (
    <MakeSheet
      attrs={{ 'data-make-template-sheet': 'approval' }}
      titleId={TITLE_ID}
      title={t('onboarding:firstSession.template.approval.title')}
      intro={t('onboarding:firstSession.template.approval.intro')}
      onGone={onGone}
    >
      {(close) => (
        <>
          <div className="mt-4">
            <ChoiceTiles
              which="approval"
              choices={APPROVAL_KEYS.map((key) => ({ key, name: t(APPROVAL_NAME[key]), line: t(APPROVAL_LINE[key]), icon: APPROVAL_ICONS[key] }))}
              picked={picked}
              onPick={setPicked}
              labelId={TITLE_ID}
            />
          </div>
          <SectionHeader className="px-1 pb-1.5 pt-4">{t('onboarding:firstSession.make.rule.plays')}</SectionHeader>
          {picked === 'organizers' ? (
            <GroupedList tone="plane" className="mx-0" data-make-template-plays={picked}>
              <ListRow
                leading={<PersonAvatar name={who || 'you'} size={PLAYS_LEAD} aria-hidden="true" />}
                title={t('onboarding:firstSession.template.approval.plays.you.title')}
                subtitle={t('onboarding:firstSession.template.approval.plays.you.line')}
                chevron={false}
                subtitleClassName="whitespace-normal"
              />
              <ListRow
                leading={GROUP_TILE}
                title={t('onboarding:firstSession.template.approval.plays.others.title')}
                subtitle={t('onboarding:firstSession.template.approval.plays.others.line')}
                chevron={false}
                subtitleClassName="whitespace-normal"
              />
            </GroupedList>
          ) : (
            <GroupedList tone="plane" className="mx-0" data-make-template-plays={picked}>
              <ListRow
                leading={GROUP_TILE}
                title={t('onboarding:firstSession.template.approval.plays.anyone.title')}
                subtitle={t('onboarding:firstSession.template.approval.plays.anyone.line')}
                chevron={false}
                subtitleClassName="whitespace-normal"
              />
            </GroupedList>
          )}
          {name ? (
            <p data-make-template-updates="" className="mt-3 text-pretty px-1 text-center text-[13px] leading-[1.4] text-zinc-500 dark:text-zinc-400">
              {t('onboarding:firstSession.template.approval.updates', { name })}
            </p>
          ) : null}
          <SheetButton which="approval" onClick={() => { if (changed) onPick(picked); close(); }}>
            {changed ? t('onboarding:firstSession.template.sheet.use', { choice: t(APPROVAL_NAME[picked]) }) : t('onboarding:firstSession.template.sheet.done')}
          </SheetButton>
        </>
      )}
    </MakeSheet>
  );
}
