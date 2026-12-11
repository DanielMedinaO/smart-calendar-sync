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

export function inspectCancellationTarget(state: Record<string, unknown>): { target: CancellationTarget | null; code: string } {
  const row = state.GRID1_ROW;
  if (typeof row !== 'string' || !/^\d{4}$/.test(row) || row === '0000') return { target: null, code: 'ROW_INVALID' };
  const id = state[`TPECODASI_${row}`];
  const level = state[`TPECODMOD_${row}`];
  const order = state[`TPEORDASI_${row}`];
  const date = state[`TPEFECCLA_${row}`];
  if (typeof id !== 'string' || !id || typeof level !== 'string' || !level.trim() ||
      typeof order !== 'string' || typeof date !== 'string') return { target: null, code: 'FIELDS_MISSING' };
  if (id !== state.vTPECODASI || id !== state.AV13TPecodAsi) return { target: null, code: 'IDENTIFIERS_MISMATCH' };
  const number = classNumber(order);
  if (!number) return { target: null, code: 'CLASS_NUMBER_INVALID' };
  const parts = /^(\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(date);
  if (!parts) return { target: null, code: 'DATE_FORMAT_INVALID' };
  const start = parseSmartDateTime(`20${parts[3]}-${parts[2]}-${parts[1]}T${parts[4]}:${parts[5]}:00`);
  return start ? { target: { level: normalize(level), classNumber: number, startMs: start.epochMs }, code: 'OK' }
    : { target: null, code: 'DATE_INVALID' };
}

export function cancellationTarget(state: Record<string, unknown>): CancellationTarget | null {
  return inspectCancellationTarget(state).target;
}

function matchingFields(target: CancellationTarget, item: StoredSmartClass) {
  const fraction = /\.(\d{1,3})(?:Z|[+-]\d{2}:?\d{2})?$/.exec(item.startTime)?.[1];
  return {
    level: !!item.level && normalize(item.level) === target.level,
    number: !!item.classNumber && classNumber(item.classNumber) === target.classNumber,
    start: (!fraction || /^0+$/.test(fraction)) && parseSmartDateTime(item.startTime)?.epochMs === target.startMs,
  };
}

export function cancellationMatchCounts(target: CancellationTarget, classes: StoredSmartClass[]) {
  const counts = { level: 0, number: 0, start: 0, combined: 0 };
  for (const item of classes) {
    const fields = matchingFields(target, item);
    if (fields.level) counts.level++;
    if (fields.number) counts.number++;
    if (fields.start) counts.start++;
    if (fields.level && fields.number && fields.start) counts.combined++;
  }
  return counts;
}

export async function matchCancellationTarget(target: CancellationTarget, classes: StoredSmartClass[]): Promise<string | null> {
  const matches = classes.filter((item) => {
    const fields = matchingFields(target, item);
    return fields.level && fields.number && fields.start;
  });
  if (matches.length !== 1) return null;
  return (await mapCalendarEvent(matches[0]!)).id;
}
