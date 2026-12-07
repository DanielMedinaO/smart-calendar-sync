import { describe, expect, it } from 'vitest';
import {
  getCurrentMonthRange,
  isWithinRange,
  parseSmartDateTime,
  toColombiaIso,
} from '../src/utils/date';

describe('getCurrentMonthRange', () => {
  it('spans from the first day of the month to the first of the next', () => {
    expect(getCurrentMonthRange(new Date('2026-12-15T12:00:00-05:00'))).toEqual({
      from: '2026-12-01',
      to: '2027-01-01',
    });
  });

  it('rolls over to the next year in December and to the next month otherwise', () => {
    expect(getCurrentMonthRange(new Date('2026-11-30T12:00:00-05:00')).to).toBe('2026-12-01');
    expect(getCurrentMonthRange(new Date('2026-12-31T12:00:00-05:00')).to).toBe('2027-01-01');
  });

  it('uses the Bogotá calendar, not UTC', () => {
    // 2027-01-01T03:00Z is still 2026-12-31 22:00 in Bogotá.
    expect(getCurrentMonthRange(new Date('2027-01-01T03:00:00Z'))).toEqual({
      from: '2026-12-01',
      to: '2027-01-01',
    });
    // 2026-12-01T04:00Z is still 2026-11-30 23:00 in Bogotá.
    expect(getCurrentMonthRange(new Date('2026-12-01T04:00:00Z')).from).toBe('2026-11-01');
    // From 05:00Z it is already December in Bogotá.
    expect(getCurrentMonthRange(new Date('2026-12-01T05:00:00Z')).from).toBe('2026-12-01');
  });

  it('handles January', () => {
    expect(getCurrentMonthRange(new Date('2027-01-10T12:00:00-05:00'))).toEqual({
      from: '2027-01-01',
      to: '2027-02-01',
    });
  });
});

describe('isWithinRange', () => {
  const range = { from: '2026-12-01', to: '2027-01-01' };
  it('includes the first and last day, excludes the neighbours', () => {
    expect(isWithinRange(Date.parse('2026-12-01T00:00:00-05:00'), range)).toBe(true);
    expect(isWithinRange(Date.parse('2027-01-01T23:59:00-05:00'), range)).toBe(true);
    expect(isWithinRange(Date.parse('2026-11-30T23:59:00-05:00'), range)).toBe(false);
    expect(isWithinRange(Date.parse('2027-01-02T00:00:00-05:00'), range)).toBe(false);
  });
});

describe('parseSmartDateTime', () => {
  it('reads values without offset as Colombian time and normalizes to ISO 8601', () => {
    const parsed = parseSmartDateTime('2026-12-07T18:00:00');
    expect(parsed?.iso).toBe('2026-12-07T18:00:00-05:00');
    expect(parsed?.epochMs).toBe(Date.UTC(2026, 11, 7, 23, 0, 0));
  });

  it('honours an explicit offset and re-expresses it in Colombian time', () => {
    expect(parseSmartDateTime('2026-12-07T23:00:00Z')?.iso).toBe('2026-12-07T18:00:00-05:00');
    expect(parseSmartDateTime('2026-12-07T19:00:00-04:00')?.iso).toBe('2026-12-07T18:00:00-05:00');
  });

  it('crosses day boundaries when converting', () => {
    expect(parseSmartDateTime('2027-01-01T02:00:00Z')?.iso).toBe('2026-12-31T21:00:00-05:00');
  });

  it.each(['', 'not a date', '2026-13-01T10:00:00', '2026-02-30T10:00:00', '2026-12-07T25:00:00', '2026-12-07'])(
    'rejects %j',
    (value) => {
      expect(parseSmartDateTime(value)).toBeNull();
    },
  );

  it('round-trips through toColombiaIso', () => {
    expect(toColombiaIso(Date.UTC(2026, 11, 7, 23))).toBe('2026-12-07T18:00:00-05:00');
  });
});
