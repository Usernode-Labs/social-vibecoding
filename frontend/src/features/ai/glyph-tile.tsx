/**
 * A ROW'S GLYPH, IN A PICTURE'S PLACE (30 Nov 2026; the new Workshop's list,
 * an experiment, Settings › Experimental). A picture row (./lines.ts `pic`)
 * leads with its change's after still, and most rows have none: a request,
 * a question, somebody naming you, a change whose shots are not taken yet.
 * There the frame held the project's tile, which on a list of one project's
 * was the same tile down the whole list. It holds what the row is instead,
 * by the glyph the row already carries (./lines.ts `Glyph`, picked by the
 * one rule both lists share, ../dev-board/list/task-model.ts glyphOf): a
 * bubble for a request, code for a change, a ballot for a vote, a tick for
 * what went live.
 *
 * Nothing here is new information: the row's words say the same. It is
 * there so a column of frames reads as a column of different things.
 */

import type { ComponentType, ReactNode } from 'react';

import {
  ArrowPathIcon, ArrowUpTrayIcon, BallotIcon, CameraIcon, ChatBubbleTailIcon, ChatIcon, CheckIcon, ClockIcon,
  CodeIcon, CogIcon, EyeIcon, HandRaisedIcon, LockIcon, PlayIcon, ReplyArrowIcon, WarningTriangleIcon, XIcon,
  type IconProps,
} from '@/components/ui/icons';

import type { Glyph } from './lines';

export const GLYPH_ICON: Readonly<Record<Glyph, ComponentType<IconProps>>> = {
  chat: ChatIcon,
  play: PlayIcon,
  hand: HandRaisedIcon,
  check: CheckIcon,
  again: ArrowPathIcon,
  warning: WarningTriangleIcon,
  lock: LockIcon,
  ballot: BallotIcon,
  upload: ArrowUpTrayIcon,
  eye: EyeIcon,
  cog: CogIcon,
  reply: ReplyArrowIcon,
  code: CodeIcon,
  clock: ClockIcon,
  camera: CameraIcon,
  x: XIcon,
  bubble: ChatBubbleTailIcon,
};

/** The glyph drawn where a picture row's picture would be (app.css sizes it to the frame). */
export function GlyphTile({ glyph }: { glyph: Glyph }): ReactNode {
  const Icon = GLYPH_ICON[glyph] || CodeIcon;
  return <Icon className="ai-row-pic-glyph" aria-hidden="true" data-glyph={glyph} />;
}
