import { describe, expect, it } from 'vitest';
import { cancellationMatchCounts, cancellationTarget, inspectCancellationTarget, matchCancellationTarget } from '../src/background/schoolpack-cancellation';
import type { StoredSmartClass } from '../src/models/storage.model';
import { mapCalendarEvent } from '../src/utils/calendar-event.mapper';

const state = {
  vTPECODASI: '78', AV13TPecodAsi: '78', GRID1_ROW: '0003',
  TPECODASI_0003: '78', TPECODMOD_0003: 'INGA1',
  TPEORDASI_0003: '78,00', TPEFECCLA_0003: '20/12/26 07:00',
};
const item: StoredSmartClass = {
  id: 'unrelated-xml-id', name: 'INGA1', level: 'INGA1', classNumber: '78',
  group: null, campus: 'Test', classroom: null, virtualLink: null,
  startTime: '2026-12-20T07:00:00-05:00', endTime: '2026-12-20T08:30:00-05:00',
  durationMinutes: 90,
};

describe('cancellation target identification', () => {
  it('uses the selected row and maps a unique stored class to its deterministic event ID', async () => {
    const target = cancellationTarget(state);
    expect(target).toEqual({ level: 'inga1', startMs: Date.parse('2026-12-20T12:00:00Z') });
    expect(await matchCancellationTarget(target!, [item])).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([
    { ...state, GRID1_ROW: '0001' },
    { ...state, AV13TPecodAsi: '79' },
    { ...state, TPEFECCLA_0003: '30/02/26 07:00' },
  ])('rejects inconsistent or invalid selection data', (value) => {
    expect(cancellationTarget(value)).toBeNull();
  });

  it('refuses ambiguous, mismatched and subsecond candidates', async () => {
    const target = cancellationTarget(state)!;
    expect(await matchCancellationTarget(target, [item, { ...item, id: 'another' }])).toBeNull();
    expect(await matchCancellationTarget(target, [{ ...item, level: 'INGA2' }])).toBeNull();
    expect(await matchCancellationTarget(target, [item, { ...item, level: 'INGA2' }])).toBeNull();
    expect(await matchCancellationTarget(target, [{ ...item, startTime: '2026-12-20T07:00:00.250-05:00' }])).toBeNull();
  });

  it('identifies the unique class at the selected level and time even when its class number differs', async () => {
    const target = cancellationTarget({ ...state, TPEORDASI_0003: '78,50' })!;
    const stored = { ...item, classNumber: '12' };
    expect(await matchCancellationTarget(target, [stored])).toBe((await mapCalendarEvent(stored)).id);
  });

  it('reports structural failure codes and aggregate match counts without exposing field values', () => {
    expect(inspectCancellationTarget({ ...state, GRID1_ROW: '0000' }).code).toBe('ROW_INVALID');
    expect(inspectCancellationTarget({ ...state, AV13TPecodAsi: '79' }).code).toBe('IDENTIFIERS_MISMATCH');
    expect(inspectCancellationTarget({ ...state, TPEFECCLA_0003: '30/02/26 07:00' }).code).toBe('DATE_INVALID');
    expect(cancellationMatchCounts(cancellationTarget(state)!, [item, { ...item, classNumber: '79' }]))
      .toEqual({ level: 2, start: 2, combined: 2 });
  });
});
