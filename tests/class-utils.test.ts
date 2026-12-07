import { describe, expect, it } from 'vitest';
import type { SmartClass } from '../src/models/smart-class.model';
import { filterUpcoming, selectUpcoming, sortChronologically } from '../src/utils/class-utils';
import { formatDuration } from '../src/utils/format';

function smartClass(id: string, start: string, end = start): SmartClass {
  return {
    id,
    name: 'T',
    level: null,
    classNumber: null,
    group: null,
    campus: null,
    classroom: null,
    virtualLink: null,
    startTime: start,
    endTime: end,
    durationMinutes: 90,
    notes: '',
  };
}

const classes = [
  smartClass('c', '2026-12-21T18:00:00-05:00'),
  smartClass('past', '2026-12-01T18:00:00-05:00'),
  smartClass('a', '2026-12-07T18:00:00-05:00'),
  smartClass('b', '2026-12-14T18:00:00-05:00'),
];

describe('class selection', () => {
  const now = new Date('2026-12-05T09:00:00-05:00');

  it('removes classes that already started', () => {
    expect(filterUpcoming(classes, now).map((c) => c.id)).not.toContain('past');
  });

  it('keeps a class that starts exactly now', () => {
    const exact = [smartClass('now', '2026-12-05T09:00:00-05:00')];
    expect(filterUpcoming(exact, now)).toHaveLength(1);
  });

  it('orders chronologically without mutating the input', () => {
    const snapshot = classes.map((c) => c.id);
    expect(sortChronologically(classes).map((c) => c.id)).toEqual(['past', 'a', 'b', 'c']);
    expect(classes.map((c) => c.id)).toEqual(snapshot);
  });

  it('compares instants, not strings, across offsets', () => {
    const mixed = [smartClass('z', '2026-12-07T23:30:00+00:00'), smartClass('y', '2026-12-07T18:00:00-05:00')];
    expect(sortChronologically(mixed).map((c) => c.id)).toEqual(['y', 'z']);
  });

  it('selects upcoming classes in order', () => {
    expect(selectUpcoming(classes, now).map((c) => c.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('formatDuration', () => {
  it('formats minutes and hours', () => {
    expect(formatDuration(45)).toBe('45 min');
    expect(formatDuration(90)).toBe('1 h 30 min');
    expect(formatDuration(120)).toBe('2 h');
  });
});
