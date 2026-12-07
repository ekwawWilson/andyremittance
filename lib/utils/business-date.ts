/**
 * Branch business-date rules used when a branch closes its day (receiving EOD).
 *
 *  • Closing a Friday   → the person closing chooses Saturday or Monday.
 *  • Closing a Saturday → Monday (nobody works on Sunday).
 *  • Any other day      → the next calendar day.
 *
 * Dates are plain YYYY-MM-DD strings treated as UTC calendar days
 * (Ghana is on UTC all year, so this matches the local date).
 */

export type FridayNext = 'SATURDAY' | 'MONDAY';

const FRIDAY = 5;
const SATURDAY = 6;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function toUtc(date: string): Date {
  return new Date(date + 'T00:00:00.000Z');
}

function addDays(date: string, days: number): string {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekdayName(date: string): string {
  return WEEKDAYS[toUtc(date).getUTCDay()];
}

export function isFriday(date: string): boolean {
  return toUtc(date).getUTCDay() === FRIDAY;
}

export function isSaturday(date: string): boolean {
  return toUtc(date).getUTCDay() === SATURDAY;
}

/**
 * The business date a branch moves to after closing `date`.
 * For a Friday, `fridayNext` decides; it is required there and ignored otherwise.
 */
export function nextBusinessDate(date: string, fridayNext?: FridayNext): string {
  const dow = toUtc(date).getUTCDay();
  if (dow === FRIDAY) {
    if (!fridayNext) throw new Error('Choose whether the branch opens on Saturday or Monday after Friday.');
    return addDays(date, fridayNext === 'MONDAY' ? 3 : 1);
  }
  if (dow === SATURDAY) return addDays(date, 2);
  return addDays(date, 1);
}
