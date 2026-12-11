// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { SmartError } from '../src/models/smart-errors';
import { isCancellationEvidence, parseNotes, parseSmartClasses } from '../src/utils/xml-parser';
import {
  EMPTY_XML,
  LOGIN_HTML,
  MALFORMED_XML,
  MULTIPLE_CLASSES_XML,
  SINGLE_CLASS_XML,
  UNKNOWN_ROOT_XML,
  eventXml,
  wrap,
} from './fixtures/smart-xml';

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof SmartError ? error.code : 'NOT_SMART_ERROR';
  }
  return undefined;
}

describe('parseSmartClasses', () => {
  it('only treats a structurally recognized schedule as evidence of absence', () => {
    expect(isCancellationEvidence(EMPTY_XML)).toBe(true);
    expect(isCancellationEvidence(SINGLE_CLASS_XML)).toBe(true);
    expect(isCancellationEvidence('<data><error>expired</error></data>')).toBe(false);
    expect(isCancellationEvidence('<unknown/>')).toBe(false);
    expect(isCancellationEvidence(MALFORMED_XML)).toBe(false);
  });
  it('parses a single class with every field', () => {
    const { classes, skippedCount } = parseSmartClasses(SINGLE_CLASS_XML);
    expect(skippedCount).toBe(0);
    expect(classes).toEqual([
      {
        id: '1',
        name: 'TESTA1',
        level: 'TESTA1',
        classNumber: '5',
        group: 'G-01',
        campus: 'SEDE UNO',
        classroom: 'Aula 2',
        virtualLink: 'https://meet.example.com/abc',
        startTime: '2026-12-07T18:00:00-05:00',
        endTime: '2026-12-07T19:30:00-05:00',
        durationMinutes: 90,
        notes: expect.stringContaining('Nivel: TESTA1'),
      },
    ]);
  });

  it('parses multiple classes preserving document order', () => {
    const { classes } = parseSmartClasses(MULTIPLE_CLASSES_XML);
    expect(classes.map((c) => c.id)).toEqual(['3', '1', '2']);
  });

  it('returns an empty list for a valid document without classes', () => {
    expect(parseSmartClasses(EMPTY_XML)).toEqual({ classes: [], skippedCount: 0 });
  });

  it('rejects malformed XML instead of returning an empty list', () => {
    expect(codeOf(() => parseSmartClasses(MALFORMED_XML))).toBe('INVALID_XML');
    expect(codeOf(() => parseSmartClasses('plain text'))).toBe('INVALID_XML');
  });

  it('rejects an HTML login page', () => {
    // Well-formed HTML parses as XML (UNEXPECTED_STRUCTURE); sloppy HTML does not (INVALID_XML).
    expect(['INVALID_XML', 'UNEXPECTED_STRUCTURE']).toContain(codeOf(() => parseSmartClasses(LOGIN_HTML)));
    expect(codeOf(() => parseSmartClasses('<html><body><br></body></html>'))).toBe('INVALID_XML');
  });

  it('rejects a well-formed document with an unexpected structure', () => {
    expect(codeOf(() => parseSmartClasses(UNKNOWN_ROOT_XML))).toBe('UNEXPECTED_STRUCTURE');
    expect(codeOf(() => parseSmartClasses('<html><body><p>x</p></body></html>'))).toBe(
      'UNEXPECTED_STRUCTURE',
    );
  });

  it('keeps optional fields as null when empty or absent', () => {
    const xml = wrap(
      eventXml({ notes: 'Nivel: TESTA1 - Grupo:  - Clase: 9 - Sede: SEDE UNO - Sala:  - Link Virtual: ' }),
    );
    const [smartClass] = parseSmartClasses(xml).classes;
    expect(smartClass).toMatchObject({
      group: null,
      classroom: null,
      virtualLink: null,
      classNumber: '9',
      campus: 'SEDE UNO',
    });
  });

  it('falls back to Name for the level and tolerates empty Notes', () => {
    const [smartClass] = parseSmartClasses(wrap(eventXml({ name: 'FALLBACK1', notes: '' }))).classes;
    expect(smartClass).toMatchObject({ level: 'FALLBACK1', classNumber: null, campus: null });
  });

  it('tolerates a missing Id and uses the Link element when Notes has no link', () => {
    const xml = `<data><event><Name>X1</Name><Notes></Notes><Link>https://example.com/room</Link>
      <StartTime>2026-12-07T18:00:00</StartTime><EndTime>2026-12-07T19:00:00</EndTime></event></data>`;
    const [smartClass] = parseSmartClasses(xml).classes;
    expect(smartClass?.id).toBe('');
    expect(smartClass?.virtualLink).toBe('https://example.com/room');
  });

  it('drops non-http(s) links', () => {
    const xml = wrap(eventXml({ notes: 'Clase: 1 - Link Virtual: javascript:alert(1)' }));
    expect(parseSmartClasses(xml).classes[0]?.virtualLink).toBeNull();
  });

  it('skips events with an invalid date and reports them', () => {
    const xml = wrap(
      eventXml({ id: 'ok' }),
      eventXml({ id: 'bad', start: '2026-13-45T10:00:00', end: '2026-12-07T19:30:00' }),
    );
    const { classes, skippedCount } = parseSmartClasses(xml);
    expect(classes.map((c) => c.id)).toEqual(['ok']);
    expect(skippedCount).toBe(1);
  });

  it('fails when every event is invalid', () => {
    const xml = wrap(eventXml({ start: 'nope' }));
    expect(codeOf(() => parseSmartClasses(xml))).toBe('INVALID_DATA');
  });

  it('rejects incorrect durations (zero, negative, excessive)', () => {
    const zero = eventXml({ start: '2026-12-07T18:00:00', end: '2026-12-07T18:00:00' });
    const negative = eventXml({ start: '2026-12-07T19:00:00', end: '2026-12-07T18:00:00' });
    const huge = eventXml({ start: '2026-12-07T08:00:00', end: '2026-12-09T08:00:00' });
    for (const bad of [zero, negative, huge]) {
      expect(codeOf(() => parseSmartClasses(wrap(bad)))).toBe('INVALID_DATA');
    }
  });

  it('computes the duration across midnight and with explicit offsets', () => {
    const xml = wrap(eventXml({ start: '2026-12-31T23:00:00', end: '2027-01-01T00:30:00' }));
    expect(parseSmartClasses(xml).classes[0]?.durationMinutes).toBe(90);
  });

  it('treats markup in text fields as plain text', () => {
    const xml = wrap(eventXml({ notes: 'Sede: &lt;img src=x onerror=alert(1)&gt; - Sala: A' }));
    expect(parseSmartClasses(xml).classes[0]?.campus).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('parseNotes', () => {
  it('handles extra spaces, casing and missing labels', () => {
    expect(parseNotes('  nivel :   INGA1   -  CLASE:  17 -SEDE: GUACARI')).toEqual({
      nivel: 'INGA1',
      clase: '17',
      sede: 'GUACARI',
    });
  });

  it('keeps hyphens that belong to a value', () => {
    expect(parseNotes('Sede: SAN-LUIS NORTE - Sala: 3')).toEqual({ sede: 'SAN-LUIS NORTE', sala: '3' });
  });

  it('returns nothing for text without labels', () => {
    expect(parseNotes('texto libre')).toEqual({});
  });
});
