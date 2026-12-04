/**
 * WORDS THAT PRESSED A BUTTON (4 Dec 2026, one thread, every step). A person
 * can answer a card of Homeroom bot's in words ("yes, build it") and the bot
 * presses the card's button for them. The card then says so in one small
 * line, so nobody wonders who pressed it: "Your words pressed Build it".
 * The server marks the message (`pressed`: on a plan's card, or on the
 * bot's message that acknowledges an approval); this only says it.
 */

import type { ReactNode } from 'react';

import { useMessages } from '../../lib/i18n/react';
import type { BotPressed, ConversationMessage } from './types';

/** Pure: the line's message id for the button the words pressed. One whole sentence each. */
export function pressedLine(button: BotPressed['button']): string {
  switch (button) {
    case 'build': return 'messages:pressed.build';
    case 'post': return 'messages:pressed.post';
    case 'no': return 'messages:pressed.no';
    case 'start': return 'messages:pressed.start';
    case 'approve': return 'messages:pressed.approve';
    default: return 'messages:pressed.editor';
  }
}

/** Pure: what pressed a bot message's button, or null: only the bot's own message says it. */
export function pressedOf(message: ConversationMessage): BotPressed | null {
  if (!message.sender.bot || message.deleted) return null;
  const pressed = message.metadata?.homeroomBot?.pressed;
  return pressed && pressed.by === 'words' ? pressed : null;
}

/** The one small line under a card whose button a person's words pressed. */
export function BotPressedLine({ message }: { message: ConversationMessage }): ReactNode {
  const t = useMessages('messages');
  const pressed = pressedOf(message);
  if (!pressed) return null;
  return <p className="bot-pressed" data-bot-pressed={pressed.button}>{t(pressedLine(pressed.button))}</p>;
}
