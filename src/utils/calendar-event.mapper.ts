import type { CalendarEventInput } from '../models/google-calendar.model';
import type { StoredSmartClass } from '../models/storage.model';
import { COLOMBIA_TIME_ZONE, parseSmartDateTime, toColombiaIso } from './date';

const normalize = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es');
const exactDate = (value: string): { epochMs: number; iso: string } | null => {
  const parsed = parseSmartDateTime(value);
  if (!parsed) return null;
  const fraction = /\.(\d{1,3})(?:Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim())?.[1];
  const epochMs = parsed.epochMs + Number((fraction ?? '').padEnd(3, '0'));
  const iso = toColombiaIso(epochMs);
  const milliseconds = ((epochMs % 1000) + 1000) % 1000;
  return { epochMs, iso: milliseconds ? `${iso.slice(0, 19)}.${String(milliseconds).padStart(3, '0')}${iso.slice(19)}` : iso };
};

export async function mapCalendarEvent(item: StoredSmartClass): Promise<CalendarEventInput> {
  const level = item.level?.trim();
  const campus = item.campus?.trim();
  const start = exactDate(item.startTime);
  const end = exactDate(item.endTime);
  if (!level || !campus || !start || !end || end.epochMs <= start.epochMs ||
      !Number.isFinite(item.durationMinutes) || item.durationMinutes <= 0 || item.durationMinutes > 720 ||
      Math.abs((end.epochMs - start.epochMs) / 60_000 - item.durationMinutes) > 0.001) {
    throw new Error('La clase tiene datos obligatorios o fechas inválidas.');
  }
  const number = item.classNumber?.trim() || null;
  const canonical = JSON.stringify([
    normalize(level),
    number ? normalize(number) : null,
    new Date(start.epochMs).toISOString(),
    new Date(end.epochMs).toISOString(),
    normalize(campus),
  ]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const description = [
    `Nivel: ${level}`,
    ...(number ? [`Número de clase: ${number}`] : []),
    ...(item.group?.trim() ? [`Grupo: ${item.group.trim()}`] : []),
    `Sede: ${campus}`,
    ...(item.classroom?.trim() ? [`Salón: ${item.classroom.trim()}`] : []),
    'Sincronizado mediante Smart Calendar Sync.',
  ].join('\n');
  return {
    id: fingerprint,
    summary: `SMART | Clase${number ? ` ${number}` : ''} – ${level}`,
    location: `SMART – ${campus}`,
    description,
    start: { dateTime: start.iso, timeZone: COLOMBIA_TIME_ZONE },
    end: { dateTime: end.iso, timeZone: COLOMBIA_TIME_ZONE },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 1440 }, { method: 'popup', minutes: 30 }] },
    extendedProperties: { private: { managedBy: 'smart-calendar-sync', source: 'schoolpack', fingerprint, schemaVersion: '1' } },
  };
}
