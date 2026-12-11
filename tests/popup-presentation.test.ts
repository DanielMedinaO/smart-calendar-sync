import { describe, expect, it } from 'vitest';
import type { CalendarStatus, SyncResult } from '../src/models/google-calendar.model';
import type { CachedSmartClassesResponse } from '../src/models/storage.model';
import type { GoogleAuthState } from '../src/models/google-auth.model';
import type { QueueDiagnostics } from '../src/services/messaging';
import { describeSynchronization } from '../src/popup/presentation';
import { isDiagnosticErrorCode } from '../src/models/messages';

const auth: GoogleAuthState = { status: 'CONNECTED', connectionRequested: true, message: null };
const result: SyncResult = { created: 1, alreadyExists: 0, restored: 0, failed: 0, skipped: 0,
  syncedAt: '2026-12-07T12:00:00Z', calendarId: 'private', nextClass: 'created', errors: [] };
const calendar: CalendarStatus = { linked: true, calendar: { id: 'private', summary: 'Calendar' },
  syncing: false, lastResult: result, lastSuccessfulResult: result, error: null };
const cache: CachedSmartClassesResponse = { data: { schemaVersion: 1, classes: [], fetchedAt: '2026-12-07T11:00:00Z',
  lastSuccessfulFetch: '2026-12-07T11:00:00Z', queryRange: { from: '2026-12-01', to: '2026-12-31' } },
  fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null }, smartTabOpen: true };
const emptySummary = { counts: { pending: 0, processing: 0, retry: 0, blocked: 0, failed: 0 },
  nextRetry: null, errorCode: null };
const queue: QueueDiagnostics = { ...emptySummary, current: emptySummary, alarms: true };

describe('sync presentation', () => {
  const describe = (q = queue, c = calendar, a = auth, data = cache) => describeSynchronization(a, c, q, data).title;
  it('does not claim full synchronization when cancellations cannot be verified', () => {
    expect(describeSynchronization(auth, calendar, queue, cache)).toEqual({
      title: 'Cancelaciones no verificadas', state: 'warning',
    });
    expect(describe(undefined, { ...calendar, error: 'error' })).toBe('Error de sincronización');
    expect(describe(undefined, calendar, auth, { ...cache, data: { ...cache.data!, fetchedAt: '2026-12-07T13:00:00Z' } })).toBe('Sincronización pendiente');
    expect(describeSynchronization(auth, calendar, undefined, cache).title).toBe('Estado de sincronización no disponible');
  });
  it('presents a current empty schedule without hiding real failures or stale results', () => {
    const empty = { ...result, created: 0, calendarId: null, nextClass: null, noFutureClasses: true } as const;
    const status = { ...calendar, lastResult: empty, lastSuccessfulResult: empty };
    expect(describe(queue, status)).toBe('Cancelaciones no verificadas');
    expect(describe(queue, { ...status, calendar: null })).toBe('Sin clases futuras');
    expect(describe({ ...queue, current: { ...queue.current, counts: { ...queue.current.counts, failed: 1 } } }, status)).toBe('Error permanente');
    expect(describe(queue, status, auth, { ...cache, data: { ...cache.data!, fetchedAt: '2026-12-07T13:00:00Z' } })).toBe('Sincronización pendiente');
  });
  it.each([
    ['pending', 'Sincronización pendiente'], ['processing', 'Sincronizando'],
    ['retry', 'Reintento programado'], ['failed', 'Error permanente'],
  ] as const)('prioritizes %s over a previous success', (state, title) => {
    expect(describe({ ...queue, counts: { ...queue.counts, [state]: 1 },
      current: { ...queue.current, counts: { ...queue.current.counts, [state]: 1 } } })).toBe(title);
  });
  it('distinguishes authorization, linking, SchoolPack and partial errors', () => {
    expect(describe(queue, calendar, { ...auth, status: 'AUTHORIZATION_REQUIRED' })).toBe('Autorización requerida');
    expect(describe(queue, { ...calendar, linked: false })).toBe('Vinculación requerida');
    expect(describe({ ...queue, current: { ...queue.current, counts: { ...queue.current.counts, blocked: 1 }, errorCode: 'NO_SMART_TAB' } })).toBe('Esperando SchoolPack');
    expect(describe(queue, { ...calendar, lastResult: { ...result, failed: 1 } })).toBe('Éxito parcial');
    expect(describe({ ...queue, current: { ...queue.current, counts: { ...queue.current.counts, failed: 1 } } }, { ...calendar, lastResult: { ...result, failed: 1 } })).toBe('Éxito parcial');
  });
  it('does not present a different destination’s failure as the current status', () => {
    const mixed = { ...queue, counts: { ...queue.counts, blocked: 1, failed: 1 },
      errorCode: 'CONTENT_SCRIPT_UNAVAILABLE',
      current: { ...queue.current, counts: { ...queue.current.counts, blocked: 1 }, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE' } };
    expect(describe(mixed, { ...calendar, linked: false })).toBe('Esperando SchoolPack');
    expect(describe({ ...mixed, current: { ...mixed.current, counts: { ...mixed.current.counts, failed: 1 } } },
      { ...calendar, linked: false })).toBe('Error permanente');
  });
  it('only exports recognized machine codes, not arbitrary stored strings', () => {
    expect(isDiagnosticErrorCode('NETWORK')).toBe(true);
    expect(isDiagnosticErrorCode('HTTP_503')).toBe(true);
    expect(isDiagnosticErrorCode('PRIVATE_DOCUMENT_123456')).toBe(false);
  });
});
