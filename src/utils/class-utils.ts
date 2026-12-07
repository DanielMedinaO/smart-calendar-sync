import type { SmartClass } from '../models/smart-class.model';

const startMs = (smartClass: SmartClass): number => Date.parse(smartClass.startTime);

/** Classes whose start is equal to or later than `now`. */
export function filterUpcoming(classes: readonly SmartClass[], now: Date): SmartClass[] {
  const nowMs = now.getTime();
  return classes.filter((smartClass) => startMs(smartClass) >= nowMs);
}

/** New array ordered by start time (ties broken by end time). */
export function sortChronologically(classes: readonly SmartClass[]): SmartClass[] {
  return [...classes].sort(
    (a, b) => startMs(a) - startMs(b) || Date.parse(a.endTime) - Date.parse(b.endTime),
  );
}

/** Upcoming classes in chronological order. */
export function selectUpcoming(classes: readonly SmartClass[], now: Date): SmartClass[] {
  return sortChronologically(filterUpcoming(classes, now));
}
