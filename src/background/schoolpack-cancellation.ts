import type { StoredSmartClass } from '../models/storage.model';
import { mapCalendarEvent } from '../utils/calendar-event.mapper';
import { parseSmartDateTime } from '../utils/date';

export interface CancellationTarget {
  level: string;
  classNumber: string;
  startMs: number;
}

const normalize = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es');

function classNumber(value: string): string | null {
  const match = /^(\d{1,10})(?:[,.]0+)?$/.exec(value.trim());
  return match ? String(Number(match[1])) : null;
}

export function cancellationTarget(state: Record<string, unknown>): CancellationTarget | null {
  const row = state.GRID1_ROW;
  if (typeof row !== 'string' || !/^\d{4}$/.test(row) || row === '0000') return null;
  const id = state[`TPECODASI_${row}`];
  const level = state[`TPECODMOD_${row}`];
  const order = state[`TPEORDASI_${row}`];
  const date = state[`TPEFECCLA_${row}`];
  if (typeof id !== 'string' || !id || id !== state.vTPECODASI || id !== state.AV13TPecodAsi ||
      typeof level !== 'string' || !level.trim() || typeof order !== 'string' || typeof date !== 'string') return null;
  const number = classNumber(order);
  const parts = /^(\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(date);
  if (!number || !parts) return null;
  const start = parseSmartDateTime(`20${parts[3]}-${parts[2]}-${parts[1]}T${parts[4]}:${parts[5]}:00`);
  return start ? { level: normalize(level), classNumber: number, startMs: start.epochMs } : null;
}

export async function matchCancellationTarget(target: CancellationTarget, classes: StoredSmartClass[]): Promise<string | null> {
  const matches = classes.filter((item) => {
    const fraction = /\.(\d{1,3})(?:Z|[+-]\d{2}:?\d{2})?$/.exec(item.startTime)?.[1];
    return item.level && item.classNumber && normalize(item.level) === target.level &&
      classNumber(item.classNumber) === target.classNumber && (!fraction || /^0+$/.test(fraction)) &&
      parseSmartDateTime(item.startTime)?.epochMs === target.startMs;
  });
  if (matches.length !== 1) return null;
  return (await mapCalendarEvent(matches[0]!)).id;
}
