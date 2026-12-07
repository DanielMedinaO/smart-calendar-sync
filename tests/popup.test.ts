// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { SmartErrorCode } from '../src/models/smart-errors';
import type { SmartClass } from '../src/models/smart-class.model';
import { renderClass } from '../src/popup/render';
import { describeSmartStatus } from '../src/popup/status';

const base: SmartClass = {
  id: '1',
  name: 'TESTA1',
  level: 'TESTA1',
  classNumber: '17',
  group: 'Por asignar',
  campus: 'SEDE UNO',
  classroom: null,
  virtualLink: null,
  startTime: '2026-12-07T18:00:00-05:00',
  endTime: '2026-12-07T19:30:00-05:00',
  durationMinutes: 90,
  notes: '',
};

describe('renderClass', () => {
  it('shows number, level, weekday, Bogotá time, duration and available details only', () => {
    const text = renderClass(base).textContent ?? '';
    expect(text).toContain('Clase 17 · TESTA1');
    expect(text).toContain('Lunes');
    expect(text).toContain('7 de diciembre de 2026');
    expect(text).toMatch(/6:00\s*p\.\s*m\./);
    expect(text).toMatch(/7:30\s*p\.\s*m\./);
    expect(text).toContain('1 h 30 min');
    expect(text).toContain('SEDE UNO');
    expect(text).not.toContain('Por asignar');
    expect(text).not.toContain('Salón');
  });

  it('never interprets server text as HTML', () => {
    const node = renderClass({ ...base, campus: '<img src=x onerror=alert(1)>' });
    expect(node.querySelector('img')).toBeNull();
    expect(node.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('describeSmartStatus', () => {
  const failure = (errorCode: SmartErrorCode) =>
    describeSmartStatus({ success: false, errorCode, errorMessage: 'msg', fetchedAt: 'x' });

  it('offers the portal when there is no tab or the session expired', () => {
    expect(failure('NO_SMART_TAB').offerPortal).toBe(true);
    expect(failure('SESSION_EXPIRED')).toMatchObject({ state: 'error', offerPortal: true });
    expect(failure('NETWORK_ERROR')).toMatchObject({ state: 'error', offerPortal: false, notice: 'msg' });
  });

  it('maps initialization failures to actionable states, never to "no classes"', () => {
    expect(failure('AUTHENTICATION_REQUIRED')).toMatchObject({ state: 'error', offerPortal: true });
    expect(failure('SMART_PAGE_REQUIRED')).toMatchObject({ label: 'Página incorrecta', offerPortal: true });
    expect(failure('SCHEDULE_BUTTON_NOT_FOUND')).toMatchObject({ state: 'error', notice: 'msg' });
    expect(failure('SCHEDULE_INITIALIZATION_TIMEOUT')).toMatchObject({ state: 'error', notice: 'msg' });
  });

  it('reports a connected state on success', () => {
    const view = describeSmartStatus({ success: true, classes: [], fetchedAt: 'x', skippedCount: 0 });
    expect(view).toMatchObject({ state: 'ok', label: 'Conectado', notice: null });
  });
});
