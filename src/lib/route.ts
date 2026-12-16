import type { AccountDetails } from '@/api/types';

import { PAYEE_COUNTRIES } from './validation';

/** The country's name, for the countries the app knows. Null for any other code: a country is never guessed. */
export function countryName(code: string | null | undefined): string | null {
  const wanted = (code ?? '').trim().toUpperCase();
  return PAYEE_COUNTRIES.find((country) => country.code === wanted)?.name ?? null;
}

/**
 * The country of the currency account a payment is paid from, read from that account's own details: the country
 * code an IBAN begins with, or the United Kingdom for an account with a sort code and account number. Null when
 * the details do not say.
 */
export function accountCountryCode(details: Pick<AccountDetails, 'iban' | 'sortCode' | 'accountNumber'> | null | undefined): string | null {
  if (!details) return null;
  const iban = (details.iban ?? '').replace(/\s+/g, '').toUpperCase();
  if (/^[A-Z]{2}\d{2}/.test(iban)) return iban.slice(0, 2);
  if (details.sortCode && details.accountNumber) return 'GB';
  return null;
}

export interface PaymentRouteCountries {
  from: string;
  to: string;
}

/**
 * The two ends of a payment's route, as country NAMES, or null when there is no route to draw: either country is
 * not known, or both are the same country. The panel is then not shown at all; nothing is filled in by guessing.
 */
export function routeCountries(fromCode: string | null | undefined, toCode: string | null | undefined): PaymentRouteCountries | null {
  const [from, to] = [countryName(fromCode), countryName(toCode)];
  if (!from || !to || from === to) return null;
  return { from, to };
}
