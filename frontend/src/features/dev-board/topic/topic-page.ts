/**
 * What an item's page (a request, a change) does the same way, whichever of
 * the two it is.
 */
import { t as translate } from '../../../lib/i18n/runtime';

/** Short facts on one line, joined as the language on screen joins them. */
export function dotLine(parts: readonly (string | null | undefined | false)[]): string {
  const said = parts.filter((part): part is string => typeof part === 'string' && part !== '');
  return said.length ? said.reduce((first, second) => translate('project:workRow.facts.pair', { first, second })) : '';
}
