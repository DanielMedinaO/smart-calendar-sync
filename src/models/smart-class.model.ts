/** A class of the authenticated student, as published by SchoolPack SMART. */
export interface SmartClass {
  /** Identifier sent by the server. NOT guaranteed to be stable between queries. */
  id: string;
  name: string;
  level: string | null;
  classNumber: string | null;
  group: string | null;
  campus: string | null;
  classroom: string | null;
  /** Only http(s) URLs are kept. */
  virtualLink: string | null;
  /** ISO 8601 with the Colombian offset, e.g. `2026-12-07T18:00:00-05:00`. */
  startTime: string;
  endTime: string;
  durationMinutes: number;
  /** Raw `Notes` text exactly as received. */
  notes: string;
}
