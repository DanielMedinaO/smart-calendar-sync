/** SMART publishes naive local times; Colombia has no DST, so the offset is constant. */
export const COLOMBIA_TIME_ZONE = 'America/Bogota';
export const COLOMBIA_OFFSET_MINUTES = -300;
export const COLOMBIA_OFFSET_SUFFIX = '-05:00';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export interface DateRange {
  /** First day of the range, `YYYY-MM-DD`. */
  from: string;
  /** Last day of the range, `YYYY-MM-DD`. */
  to: string;
}

const pad = (value: number, length = 2): string => String(value).padStart(length, '0');

const bogotaYmdFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: COLOMBIA_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar year and month (1-12) of `now` in America/Bogota. */
export function getBogotaYearMonth(now: Date): { year: number; month: number } {
  const parts = bogotaYmdFormat.formatToParts(now);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  if (!Number.isInteger(year) || !Number.isInteger(month)) {
    throw new Error('Unable to resolve the current date in America/Bogota');
  }
  return { year, month };
}

/** First day of the current month up to the first day of the next one, in Bogotá time. */
export function getCurrentMonthRange(now: Date): DateRange {
  const { year, month } = getBogotaYearMonth(now);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    from: `${pad(year, 4)}-${pad(month)}-01`,
    to: `${pad(nextYear, 4)}-${pad(nextMonth)}-01`,
  };
}

/** Epoch milliseconds of 00:00 (Bogotá) on the given `YYYY-MM-DD` day. */
export function bogotaDayStartMs(day: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error('Invalid day');
  const [, year, month, day2] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day2)) - COLOMBIA_OFFSET_MINUTES * MINUTE_MS;
}

/** Whether `epochMs` falls inside the range, treating `to` as a fully included day. */
export function isWithinRange(epochMs: number, range: DateRange): boolean {
  return epochMs >= bogotaDayStartMs(range.from) && epochMs < bogotaDayStartMs(range.to) + DAY_MS;
}

export interface ParsedDateTime {
  epochMs: number;
  /** ISO 8601 with the Colombian offset. */
  iso: string;
}

const DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Parses `YYYY-MM-DDTHH:mm[:ss]` strictly. A value without offset is read as Colombian
 * local time. Returns `null` for malformed values or impossible calendar dates.
 */
export function parseSmartDateTime(value: string): ParsedDateTime | null {
  const match = DATE_TIME_PATTERN.exec(value.trim());
  if (!match) return null;

  const [, y, mo, d, h, mi, s, zone] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s ?? '0');

  const localUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(localUtc);
  if (
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  let offsetMinutes = COLOMBIA_OFFSET_MINUTES;
  if (zone === 'Z') {
    offsetMinutes = 0;
  } else if (zone) {
    const digits = zone.slice(1).replace(':', '');
    const offsetH = Number(digits.slice(0, 2));
    const offsetM = Number(digits.slice(2));
    if (offsetH > 14 || offsetM > 59) return null;
    offsetMinutes = (zone.startsWith('-') ? -1 : 1) * (offsetH * 60 + offsetM);
  }

  const epochMs = localUtc - offsetMinutes * MINUTE_MS;
  return { epochMs, iso: toColombiaIso(epochMs) };
}

/** Formats an instant as ISO 8601 with the Colombian offset (`...-05:00`). */
export function toColombiaIso(epochMs: number): string {
  const shifted = new Date(epochMs + COLOMBIA_OFFSET_MINUTES * MINUTE_MS);
  return `${shifted.toISOString().slice(0, 19)}${COLOMBIA_OFFSET_SUFFIX}`;
}
