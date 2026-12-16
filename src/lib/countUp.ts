import { Big } from 'big.js';

import type { CurrencyCode, DecimalString } from '@/api/types';

import { currencyDecimals, formatMoney, isDecimalString } from './money';

/** Fast at first, settling at the end. `t` is 0..1. */
export const easeOutCubic = (t: number): number => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;

/**
 * The amount shown part of the way through a roll from `from` to `to`, as a decimal string in the currency's own
 * decimals. The arithmetic is decimal (big.js): the only float is the position along the roll, and it never
 * touches the two real values. AT THE END (`t` of 1 or more) IT IS `to` ITSELF, not something computed.
 */
export function countUpValue(from: DecimalString, to: DecimalString, currency: CurrencyCode, t: number): DecimalString {
  if (t >= 1 || !isDecimalString(from) || !isDecimalString(to)) return to;
  if (t <= 0) return from;
  const eased = new Big(easeOutCubic(t).toFixed(6));
  return new Big(from).plus(new Big(to).minus(from).times(eased)).round(currencyDecimals(currency), Big.roundDown).toFixed(currencyDecimals(currency));
}

/** The same, formatted with the app's one money formatter. At the end it is exactly `formatMoney(to, currency)`. */
export function countUpText(from: DecimalString, to: DecimalString, currency: CurrencyCode, t: number, options: { withSymbol?: boolean } = {}): string {
  return formatMoney(countUpValue(from, to, currency, t), currency, options);
}

/** "+€5,742.10" / "−£5,000.00": how much a balance changed by, or null when it did not (or either value is not a number). */
export function changeLabel(from: DecimalString, to: DecimalString, currency: CurrencyCode): { text: string; grew: boolean } | null {
  if (!isDecimalString(from) || !isDecimalString(to)) return null;
  const difference = new Big(to).minus(from);
  if (difference.eq(0)) return null;
  return { text: formatMoney(difference.toString(), currency, { showPlus: true }), grew: difference.gt(0) };
}
