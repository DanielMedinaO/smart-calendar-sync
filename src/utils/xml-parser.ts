import type { SmartClass } from '../models/smart-class.model';
import { SmartError } from '../models/smart-errors';
import { parseSmartDateTime } from './date';

/** Longest class accepted; anything above is treated as corrupt data. */
export const MAX_DURATION_MINUTES = 12 * 60;

/** Root element names the scheduler is known/expected to use for an empty result. */
const EMPTY_ROOT_NAMES = new Set(['data', 'events', 'event_list', 'scheduler', 'response']);

export interface ParsedSmartClasses {
  classes: SmartClass[];
  /** Events present in the XML that were discarded because they were invalid. */
  skippedCount: number;
}

export function isCancellationEvidence(xml: string): boolean {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  const root = document.documentElement;
  return document.getElementsByTagName('parsererror').length === 0 &&
    root.localName.toLowerCase() === 'data' &&
    Array.from(root.children).every((child) => child.localName.toLowerCase() === 'event') &&
    Array.from(root.childNodes).every((node) => node.nodeType !== 3 || !(node.textContent ?? '').trim());
}

/** Text of the first direct child whose tag name matches `name`, ignoring case. */
function childText(parent: Element, name: string): string {
  const wanted = name.toLowerCase();
  for (const child of Array.from(parent.children)) {
    if (child.localName.toLowerCase() === wanted) return (child.textContent ?? '').trim();
  }
  return '';
}

const NOTE_LABELS = ['nivel', 'grupo', 'clase', 'sede', 'sala', 'link virtual'] as const;
type NoteLabel = (typeof NOTE_LABELS)[number];

const LABEL_PATTERN = /(?<![\p{L}\p{N}])(nivel|grupo|clase|sede|sala|link\s+virtual)\s*:/giu;
const EDGE_SEPARATORS = /^[\s\-–—|;,]+|[\s\-–—|;,]+$/g;

/**
 * Extracts `Label: value` pairs from the free-text notes. Tolerates empty values,
 * missing labels, repeated spaces, different casing and separators (` - `, `|`, `;`).
 */
export function parseNotes(notes: string): Partial<Record<NoteLabel, string>> {
  const found: { label: NoteLabel; start: number; valueStart: number }[] = [];
  for (const match of notes.matchAll(LABEL_PATTERN)) {
    const raw = match[1];
    if (raw === undefined) continue;
    found.push({
      label: raw.toLowerCase().replace(/\s+/g, ' ') as NoteLabel,
      start: match.index,
      valueStart: match.index + match[0].length,
    });
  }

  const result: Partial<Record<NoteLabel, string>> = {};
  found.forEach((entry, index) => {
    if (entry.label in result) return;
    const end = found[index + 1]?.start ?? notes.length;
    const value = notes
      .slice(entry.valueStart, end)
      .replace(/\s+/g, ' ')
      .replace(EDGE_SEPARATORS, '');
    result[entry.label] = value;
  });
  return result;
}

const orNull = (value: string | undefined): string | null =>
  value !== undefined && value.trim() !== '' ? value.trim() : null;

function sanitizeHttpUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Builds a `SmartClass` from an `<event>` element, or `null` if it is not valid. */
function parseEvent(element: Element): SmartClass | null {
  const start = parseSmartDateTime(childText(element, 'StartTime'));
  const end = parseSmartDateTime(childText(element, 'EndTime'));
  if (!start || !end) return null;

  const durationMinutes = Math.round((end.epochMs - start.epochMs) / 60_000);
  if (durationMinutes <= 0 || durationMinutes > MAX_DURATION_MINUTES) return null;

  const name = childText(element, 'Name');
  const notes = childText(element, 'Notes');
  const fields = parseNotes(notes);

  return {
    id: childText(element, 'Id'),
    name,
    level: orNull(fields.nivel) ?? orNull(name),
    classNumber: orNull(fields.clase),
    group: orNull(fields.grupo),
    campus: orNull(fields.sede),
    classroom: orNull(fields.sala),
    virtualLink:
      sanitizeHttpUrl(orNull(fields['link virtual'])) ??
      sanitizeHttpUrl(orNull(childText(element, 'Link'))),
    startTime: start.iso,
    endTime: end.iso,
    durationMinutes,
    notes,
  };
}

/**
 * Parses the scheduler XML. Must run where `DOMParser` exists (content script or popup,
 * never the service worker). Throws `SmartError` for anything that is not a valid
 * document; an invalid document is never reported as an empty list.
 */
export function parseSmartClasses(xml: string): ParsedSmartClasses {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xml, 'application/xml');
  } catch {
    throw new SmartError('INVALID_XML', 'La respuesta de SMART no es un XML válido.');
  }

  const root = doc.documentElement;
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new SmartError('INVALID_XML', 'La respuesta de SMART no es un XML válido.');
  }
  // A document whose root is <html> is a web page, not scheduler data.
  if (root.localName.toLowerCase() === 'html') {
    throw new SmartError('UNEXPECTED_STRUCTURE', 'La respuesta de SMART no tiene la estructura esperada.');
  }

  const eventElements = root.localName.toLowerCase() === 'event'
    ? [root]
    : Array.from(root.getElementsByTagName('*')).filter(
        (element) => element.localName.toLowerCase() === 'event',
      );

  if (eventElements.length === 0) {
    const isEmptyList =
      root.children.length === 0 || EMPTY_ROOT_NAMES.has(root.localName.toLowerCase());
    if (!isEmptyList) {
      throw new SmartError('UNEXPECTED_STRUCTURE', 'La respuesta de SMART no tiene la estructura esperada.');
    }
    return { classes: [], skippedCount: 0 };
  }

  const classes: SmartClass[] = [];
  let skippedCount = 0;
  for (const element of eventElements) {
    const parsed = parseEvent(element);
    if (parsed) classes.push(parsed);
    else skippedCount += 1;
  }

  if (classes.length === 0) {
    throw new SmartError('INVALID_DATA', 'SMART devolvió clases con fechas o duraciones inválidas.');
  }
  return { classes, skippedCount };
}
