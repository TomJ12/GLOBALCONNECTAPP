/**
 * DATES OF A STATEMENT. A statement runs from one calendar day to another, BOTH INCLUDED, as days are counted in
 * London (Europe/London): a payment made at 23:59:59 London time on the last day is in it, one made at 00:00:00
 * the next day is not, in winter and in summer and on the two days a year the clocks change.
 *
 * London's clock is worked out here by its rule (UTC in winter; an hour ahead from 01:00 UTC on the last Sunday
 * of March to 01:00 UTC on the last Sunday of October), not asked of the device or the server: the same code
 * runs on both, and gives the same answer whatever time zone either is set to.
 */
const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

/** 01:00 UTC on the last Sunday of a month (month: 0 to 11). */
function lastSundayAt1(year: number, month: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, lastDay.getUTCDate() - lastDay.getUTCDay(), 1);
}

/** How far London's clock is ahead of UTC at this instant, in milliseconds: an hour in summer time, nothing otherwise. */
export function londonOffsetMs(utcMs: number): number {
  const year = new Date(utcMs).getUTCFullYear();
  return utcMs >= lastSundayAt1(year, 2) && utcMs < lastSundayAt1(year, 9) ? HOUR_MS : 0;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A real calendar date written YYYY-MM-DD (2026-02-30 is not one). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 2000 && year <= 2200 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The instant a London calendar day begins (00:00:00 London time), as UTC milliseconds. */
export function londonDayStart(date: string): number {
  if (!isIsoDate(date)) throw new RangeError(`Not a date: ${String(date)}`);
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const utcMidnight = Date.UTC(year, month - 1, day);
  // Midnight in London is midnight UTC, or 23:00 UTC the day before in summer: whichever London's own clock agrees with.
  for (const offset of [HOUR_MS, 0]) if (londonOffsetMs(utcMidnight - offset) === offset) return utcMidnight - offset;
  return utcMidnight;
}

/** The London calendar day an instant falls on, YYYY-MM-DD. */
export function londonDateOf(utcMs: number): string {
  return new Date(utcMs + londonOffsetMs(utcMs)).toISOString().slice(0, 10);
}

/** The day after (or `days` after; negative for before) a calendar date. */
export function addDays(date: string, days: number): string {
  if (!isIsoDate(date)) throw new RangeError(`Not a date: ${String(date)}`);
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** [start, end): from the first instant of `from` to the first instant of the day after `to`, London time. */
export function periodBounds(from: string, to: string): { startMs: number; endMs: number } {
  return { startMs: londonDayStart(from), endMs: londonDayStart(addDays(to, 1)) };
}

/** dd/mm/yyyy, as statements print dates. */
export function formatDate(date: string): string {
  const match = DATE.exec(date);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : date;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "17 November 2026". */
export function formatLongDate(date: string): string {
  const match = DATE.exec(date);
  return match ? `${Number(match[3])} ${MONTHS[Number(match[2]) - 1] ?? ''} ${match[1]}` : date;
}
/** "17 November to 17 December 2026" (the year once when it is the same). */
export function formatPeriod(from: string, to: string): string {
  if (from === to) return formatLongDate(from);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${sameYear ? formatLongDate(from).replace(/ \d{4}$/, '') : formatLongDate(from)} to ${formatLongDate(to)}`;
}

/** How many calendar months a period touches beyond whole ones: `to` must be before the same day `months` months after `from`. */
export function withinMonths(from: string, to: string, months: number): boolean {
  const [year, month, day] = from.split('-').map(Number) as [number, number, number];
  const limit = new Date(Date.UTC(year, month - 1 + months, 1));
  // (The same day of the month, or the month's last day where it has no such day.)
  const lastDay = new Date(Date.UTC(limit.getUTCFullYear(), limit.getUTCMonth() + 1, 0)).getUTCDate();
  limit.setUTCDate(Math.min(day, lastDay));
  return to < limit.toISOString().slice(0, 10);
}

export type PeriodProblem = 'from' | 'to' | 'order' | 'future' | 'span';
/** What is wrong with a period, or null. `today`: the London date now. */
export function periodProblem(from: unknown, to: unknown, today: string, maxMonths: number): PeriodProblem | null {
  if (!isIsoDate(from)) return 'from';
  if (!isIsoDate(to)) return 'to';
  if (from > to) return 'order';
  if (to > today) return 'future';
  if (!withinMonths(from, to, maxMonths)) return 'span';
  return null;
}

/** "This month": from the 1st to today. "Last month": the whole of it. In London's calendar. */
export function thisMonth(nowMs: number): { from: string; to: string } {
  const today = londonDateOf(nowMs);
  return { from: `${today.slice(0, 8)}01`, to: today };
}
export function lastMonth(nowMs: number): { from: string; to: string } {
  const to = addDays(`${londonDateOf(nowMs).slice(0, 8)}01`, -1);
  return { from: `${to.slice(0, 8)}01`, to };
}
