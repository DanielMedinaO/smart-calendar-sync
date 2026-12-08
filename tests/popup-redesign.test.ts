// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';

describe('popup views and diagnostics', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('navigates, reacts to queue changes, confirms sensitive actions and exports only safe data', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    let changed: (changes: Record<string, unknown>, area: string) => void = () => {};
    let processing = 1;
    const copy = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      switch (message.type) {
        case 'PING': return { type: 'PONG', timestamp: 1 };
        case 'GET_CACHED_SMART_CLASSES': return { data: null, smartTabOpen: false,
          fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null } };
        case 'GET_GOOGLE_AUTH_STATUS': return { status: 'CONNECTED', connectionRequested: true, message: null };
        case 'GET_GOOGLE_CALENDAR_STATUS': return { linked: true, calendar: { id: 'secret-calendar-id', summary: 'Personal name' },
          lastResult: null, lastSuccessfulResult: null, syncing: false, error: null };
        case 'GET_QUEUE_DIAGNOSTICS': {
          const summary = { counts: { pending: 0, processing, retry: 0, blocked: 0, failed: 0 }, nextRetry: null, errorCode: null };
          return { ...summary, current: summary, alarms: true };
        }
        case 'CLEAR_SMART_DATA': return { ok: true };
        case 'UNLINK_ACCOUNTS': return { ok: true };
        case 'DISCONNECT_GOOGLE': return { status: 'DISCONNECTED', connectionRequested: false, message: null };
        default: throw new Error('Unexpected message');
      }
    });
    vi.stubGlobal('chrome', { runtime: { id: 'ext', sendMessage: send, getManifest: () => ({ version: '0.3.2' }),
      onMessage: { addListener: vi.fn() } }, storage: { onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } },
      tabs: { create: vi.fn() } });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('sync-title')?.textContent).toBe('Sincronizando'));
    expect((document.getElementById('sync-calendar') as HTMLButtonElement).disabled).toBe(true);
    expect(send.mock.calls.some(([m]) => m.type === 'SYNC_GOOGLE_CALENDAR')).toBe(false);
    expect(document.querySelector('input[type=checkbox]')).toBeNull();
    processing = 0;
    changed({ syncQueue: {} }, 'local');
    await vi.waitFor(() => expect(document.getElementById('sync-title')?.textContent).toBe('Sincronización pendiente'));
    expect(document.getElementById('next-class')?.textContent).toContain('Aún no hay información');
    (document.getElementById('open-settings') as HTMLButtonElement).click();
    expect(document.getElementById('settings-view')?.hidden).toBe(false);
    for (const [id, message] of [['clear-data', 'CLEAR_SMART_DATA'], ['unlink-accounts', 'UNLINK_ACCOUNTS'], ['disconnect-google', 'DISCONNECT_GOOGLE']] as const) {
      (document.getElementById(id) as HTMLButtonElement).click();
      expect(document.getElementById('sensitive-text')?.textContent).toContain('no se eliminan automáticamente');
      expect(send.mock.calls.some(([m]) => m.type === message)).toBe(false);
      (document.getElementById('cancel-sensitive') as HTMLButtonElement).click();
      expect(document.getElementById('sensitive-confirmation')?.hidden).toBe(true);
    }
    (document.getElementById('clear-data') as HTMLButtonElement).click();
    (document.getElementById('confirm-sensitive') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(send.mock.calls.some(([m]) => m.type === 'CLEAR_SMART_DATA')).toBe(true));
    (document.getElementById('open-diagnostics') as HTMLButtonElement).click();
    expect(document.getElementById('diagnostics-view')?.hidden).toBe(false);
    (document.getElementById('copy-diagnostics') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(copy).toHaveBeenCalled());
    const text = copy.mock.calls[0]![0];
    expect(text).toContain('Trabajos completados: No disponible');
    expect(text).not.toContain('secret-calendar-id');
    expect(text).not.toContain('Personal name');
    (document.getElementById('diagnostics-back') as HTMLButtonElement).click();
    (document.getElementById('settings-back') as HTMLButtonElement).click();
    expect(document.getElementById('home-view')?.hidden).toBe(false);
  });

  it('restores a running job on reopening and never calls it complete while waiting for retry', async () => {
    let changed: (changes: Record<string, unknown>, area: string) => void = () => {};
    let state: 'processing' | 'retry' = 'processing';
    const result = { created: 1, alreadyExists: 0, restored: 0, failed: 0, skipped: 0,
      syncedAt: '2026-12-07T12:00:00Z', calendarId: 'private', nextClass: null, errors: [] };
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      switch (message.type) {
        case 'PING': return { type: 'PONG', timestamp: 1 };
        case 'GET_CACHED_SMART_CLASSES': return { data: { schemaVersion: 1, classes: [], fetchedAt: '2026-12-07T11:00:00Z',
          lastSuccessfulFetch: '2026-12-07T11:00:00Z', queryRange: { from: '2026-12-01', to: '2026-12-31' } },
          smartTabOpen: true, fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null } };
        case 'GET_GOOGLE_AUTH_STATUS': return { status: 'CONNECTED', connectionRequested: true, message: null };
        case 'GET_GOOGLE_CALENDAR_STATUS': return { linked: true, calendar: { id: 'private', summary: 'Calendar' },
          lastResult: result, lastSuccessfulResult: result, syncing: false, error: null };
        case 'GET_QUEUE_DIAGNOSTICS': {
          const summary = { counts: { pending: 0, processing: Number(state === 'processing'), retry: Number(state === 'retry'), blocked: 0, failed: 0 },
            nextRetry: state === 'retry' ? 1800000000000 : null, errorCode: state === 'retry' ? 'NETWORK' : null };
          return { ...summary, current: summary, alarms: true };
        }
        default: throw new Error('Unexpected message');
      }
    });
    vi.stubGlobal('chrome', { runtime: { id: 'ext', sendMessage: send, getManifest: () => ({ version: '0.3.2' }),
      onMessage: { addListener: vi.fn() } }, storage: { onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } },
      tabs: { create: vi.fn() } });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    for (let opened = 0; opened < 2; opened++) {
      document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
      vi.resetModules();
      await import('../src/popup/main');
      await vi.waitFor(() => expect(document.getElementById('sync-title')?.textContent).toBe('Sincronizando'));
      expect(document.getElementById('next-class')?.textContent).toContain('No hay clases próximas');
      expect((document.getElementById('sync-calendar') as HTMLButtonElement).disabled).toBe(true);
    }
    state = 'retry';
    changed({ syncQueue: {} }, 'local');
    await vi.waitFor(() => expect(document.getElementById('sync-title')?.textContent).toBe('Reintento programado'));
    expect(document.getElementById('calendar-sync-status')?.textContent).not.toContain('Calendario actualizado');
    expect(send.mock.calls.some(([m]) => m.type === 'SYNC_GOOGLE_CALENDAR')).toBe(false);
  });

  it('shows the current SchoolPack blockage instead of a failure from an old destination', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    const counts = { pending: 0, processing: 0, retry: 0, blocked: 1, failed: 1 };
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      switch (message.type) {
        case 'PING': return { type: 'PONG', timestamp: 1 };
        case 'GET_CACHED_SMART_CLASSES': return { data: { schemaVersion: 1, classes: [], fetchedAt: '2026-12-07T11:00:00Z',
          lastSuccessfulFetch: '2026-12-07T11:00:00Z', queryRange: { from: '2026-12-01', to: '2026-12-31' } },
          smartTabOpen: true, fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null } };
        case 'GET_GOOGLE_AUTH_STATUS': return { status: 'CONNECTED', connectionRequested: true, message: null };
        case 'GET_GOOGLE_CALENDAR_STATUS': return { linked: false, calendar: null, lastResult: null,
          lastSuccessfulResult: null, syncing: false, error: 'La sincronización necesita tu atención.' };
        case 'GET_QUEUE_DIAGNOSTICS': return { counts, nextRetry: null, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE', alarms: true,
          current: { counts: { ...counts, failed: 0 }, nextRetry: null, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE' } };
        default: throw new Error('Unexpected message');
      }
    });
    vi.stubGlobal('chrome', { runtime: { id: 'ext', sendMessage: send, getManifest: () => ({ version: '0.4.0' }),
      onMessage: { addListener: vi.fn() } }, storage: { onChanged: { addListener: vi.fn() } }, tabs: { create: vi.fn() } });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('sync-title')?.textContent).toBe('Esperando SchoolPack'));
    expect(document.getElementById('calendar-sync-status')?.textContent).toBe('Esperando SchoolPack.');
    expect(document.getElementById('next-class')?.textContent).toContain('No hay clases próximas');
  });
});
