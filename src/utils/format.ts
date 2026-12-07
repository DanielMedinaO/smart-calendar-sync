import { COLOMBIA_TIME_ZONE } from './date';

const LOCALE = 'es-CO';

const dateFormat = new Intl.DateTimeFormat(LOCALE, {
  timeZone: COLOMBIA_TIME_ZONE,
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});
const weekdayFormat = new Intl.DateTimeFormat(LOCALE, { timeZone: COLOMBIA_TIME_ZONE, weekday: 'long' });
const timeFormat = new Intl.DateTimeFormat(LOCALE, {
  timeZone: COLOMBIA_TIME_ZONE,
  hour: 'numeric',
  minute: '2-digit',
});
const dateTimeFormat = new Intl.DateTimeFormat(LOCALE, {
  timeZone: COLOMBIA_TIME_ZONE,
  dateStyle: 'medium',
  timeStyle: 'short',
});

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export const formatDate = (isoOrDate: string | Date): string => dateFormat.format(new Date(isoOrDate));
export const formatWeekday = (isoOrDate: string | Date): string =>
  capitalize(weekdayFormat.format(new Date(isoOrDate)));
export const formatTime = (isoOrDate: string | Date): string => timeFormat.format(new Date(isoOrDate));
export const formatDateTime = (isoOrDate: string | Date): string =>
  dateTimeFormat.format(new Date(isoOrDate));

/** `90` -> `1 h 30 min`, `45` -> `45 min`, `120` -> `2 h`. */
export function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
