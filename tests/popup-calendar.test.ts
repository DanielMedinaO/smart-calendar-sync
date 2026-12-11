// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';

describe('manual Calendar synchronization in the popup', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows automatic synchronization only for an authorized destination', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    let linked = true;
    let onChanged: (changes: Record<string, unknown>, area: string) => void = () => {};
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return {
        data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null },
      };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return { connectionRequested: true, status: 'CONNECTED', message: null };
      if (message.type === 'GET_GOOGLE_CALENDAR_STATUS') return { linked, calendar: { id: 'calendar', summary: 'SMART' }, lastResult: null, lastSuccessfulResult: null, syncing: false, error: null };
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getManifest: () => ({ version: '0.3.2' }), sendMessage: send, onMessage: { addListener: vi.fn() } },
      storage: { onChanged: { addListener: (listener: typeof onChanged) => { onChanged = listener; } } }, tabs: { create: vi.fn() },
    });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    const indicator = document.getElementById('auto-sync-indicator')!;
    await vi.waitFor(() => expect(indicator.hidden).toBe(false));
    expect(document.getElementById('auto-sync-enabled')).toBeNull();
    linked = false;
    onChanged({ authorizedSyncDestination: {} }, 'local');
    await vi.waitFor(() => expect(indicator.hidden).toBe(true));
    expect(send.mock.calls.some(([message]) => message.type === 'SYNC_GOOGLE_CALENDAR')).toBe(false);
  });

  it('confirms the destination and calendar creation inside the popup', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    const result = {
      created: 1, alreadyExists: 0, restored: 0, failed: 0, skipped: 0, syncedAt: '2026-12-07T12:00:00Z',
      calendarId: 'calendar', nextClass: 'created', errors: [],
    };
    const status = { linked: true, calendar: { id: 'calendar', summary: 'SMART – English Classes' }, lastResult: result, lastSuccessfulResult: result, syncing: false, error: null };
    let linked = false;
    const send = vi.fn(async (message: { type: string; confirmDestination?: boolean; confirmCreation?: boolean }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return {
        data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null },
      };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return { connectionRequested: true, status: 'CONNECTED', message: null };
      if (message.type === 'GET_GOOGLE_CALENDAR_STATUS') return status;
      if (message.type === 'SYNC_GOOGLE_CALENDAR') {
        if (!linked && !message.confirmDestination) return { ok: false, code: 'CONFIRM_DESTINATION', message: 'Confirma destino' };
        linked = true;
        if (!message.confirmCreation) return { ok: false, code: 'CONFIRM_CREATION', message: 'Confirma creación' };
        return { ok: true, result };
      }
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getManifest: () => ({ version: '0.3.0' }), sendMessage: send, onMessage: { addListener: vi.fn() } },
      storage: { onChanged: { addListener: vi.fn() } },
      tabs: { create: vi.fn() },
    });
    const nativeConfirm = vi.spyOn(window, 'confirm');
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('calendar-name')?.textContent).toBe('SMART – English Classes'));
    expect(document.getElementById('last-sync')?.textContent).toContain('Última sincronización exitosa:');
    expect(document.getElementById('calendar-sync-status')?.dataset.state).toBe('warning');
    expect(document.getElementById('sync-calendar')?.textContent).toBe('Sincronizar ahora');
    (document.getElementById('sync-calendar') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('sync-confirmation')?.hidden).toBe(false));
    expect(document.getElementById('sync-confirmation-text')?.textContent).toContain('sincronizarán automáticamente');
    (document.getElementById('confirm-sync') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('sync-confirmation-text')?.textContent).toContain('calendario secundario'));
    (document.getElementById('confirm-sync') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('calendar-sync-status')?.textContent).toContain('La próxima clase fue creada.'));
    expect(document.getElementById('calendar-sync-status')?.textContent).toContain('Las clases canceladas no se eliminan automáticamente');
    expect(document.getElementById('calendar-sync-status')?.dataset.state).toBe('warning');
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(send.mock.calls.filter(([message]) => message.type === 'SYNC_GOOGLE_CALENDAR')).toHaveLength(3);
  });

  it('does not attach the previous successful result to a newer error', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    const previous = {
      created: 1, alreadyExists: 0, restored: 0, failed: 0, skipped: 0, syncedAt: '2026-12-07T12:00:00Z',
      calendarId: 'calendar', nextClass: 'created', errors: [],
    };
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return {
        data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null },
      };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return { connectionRequested: true, status: 'CONNECTED', message: null };
      if (message.type === 'GET_GOOGLE_CALENDAR_STATUS') return {
        linked: true, calendar: { id: 'calendar', summary: 'SMART' }, lastResult: previous,
        lastSuccessfulResult: previous, syncing: false, error: 'Las clases cambiaron durante la comprobación de la cuenta.',
      };
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getManifest: () => ({ version: '0.3.2' }), sendMessage: send, onMessage: { addListener: vi.fn() } },
      storage: { onChanged: { addListener: vi.fn() } }, tabs: { create: vi.fn() },
    });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('calendar-sync-status')?.textContent)
      .toBe('Las clases cambiaron durante la comprobación de la cuenta.'));
    expect(document.getElementById('last-sync')?.textContent).toContain('Última sincronización exitosa:');
  });

  it.each(['restored', 'failed'])('reports %s without claiming failure is successful', async (outcome) => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    const restored = outcome === 'restored';
    const result = { created: 0, alreadyExists: 0, restored: restored ? 1 : 0, failed: restored ? 0 : 1,
      skipped: 0, syncedAt: '2026-12-07T12:00:00Z', calendarId: 'calendar',
      nextClass: restored ? 'restored' : 'failed', errors: restored ? [] : ['HTTP_403'] };
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return { data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null } };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return { connectionRequested: true, status: 'CONNECTED', message: null };
      if (message.type === 'GET_GOOGLE_CALENDAR_STATUS') return { linked: true, calendar: { id: 'calendar', summary: 'SMART' },
        lastResult: null, lastSuccessfulResult: null, syncing: false, error: null };
      if (message.type === 'SYNC_GOOGLE_CALENDAR') return { ok: true, result };
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', { runtime: { id: 'ext', getManifest: () => ({ version: '0.3.2' }), sendMessage: send,
      onMessage: { addListener: vi.fn() } }, storage: { onChanged: { addListener: vi.fn() } }, tabs: { create: vi.fn() } });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('google-status-text')?.textContent).toBe('Conectado'));
    (document.getElementById('sync-calendar') as HTMLButtonElement).click();
    const status = document.getElementById('calendar-sync-status')!;
    await vi.waitFor(() => expect(status.textContent).toContain(restored ? 'La próxima clase fue restaurada.' : 'No se pudo sincronizar ninguna clase.'));
    if (!restored) {
      expect(status.dataset.state).toBe('error');
      expect(status.textContent).not.toContain('Sincronización completada');
    }
  });

  it('asks before recovering an old event and sends confirmation only after approval', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    const result = { created: 0, alreadyExists: 0, restored: 1, failed: 0, skipped: 0,
      syncedAt: '2026-12-07T12:00:00Z', calendarId: 'calendar', nextClass: 'restored', errors: [] };
    const send = vi.fn(async (message: { type: string; confirmLegacy?: boolean }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return { data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null } };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return { connectionRequested: true, status: 'CONNECTED', message: null };
      if (message.type === 'GET_GOOGLE_CALENDAR_STATUS') return { linked: true, calendar: { id: 'calendar', summary: 'SMART' },
        lastResult: null, lastSuccessfulResult: null, syncing: false, error: null };
      if (message.type === 'SYNC_GOOGLE_CALENDAR') return message.confirmLegacy
        ? { ok: true, result } : { ok: false, code: 'CONFIRM_LEGACY', message: 'Confirma la recuperación del evento antiguo.' };
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', { runtime: { id: 'ext', getManifest: () => ({ version: '0.3.2' }), sendMessage: send,
      onMessage: { addListener: vi.fn() } }, storage: { onChanged: { addListener: vi.fn() } }, tabs: { create: vi.fn() } });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('google-status-text')?.textContent).toBe('Conectado'));
    (document.getElementById('sync-calendar') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('sync-confirmation')?.hidden).toBe(false));
    expect(document.getElementById('sync-confirmation-text')?.textContent).toContain('evento antiguo');
    (document.getElementById('confirm-sync') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('calendar-sync-status')?.textContent).toContain('restaurada'));
    expect(send.mock.calls.filter(([message]) => message.type === 'SYNC_GOOGLE_CALENDAR').map(([message]) => message.confirmLegacy))
      .toEqual([false, true]);
  });

  it('clears a previous warning and shows progress while controls are disabled', async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    let listener: (message: unknown, sender: { id: string }) => void = () => {};
    let finish: (value: unknown) => void = () => {};
    let calls = 0;
    const send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return {
        data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null },
      };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return { connectionRequested: true, status: 'CONNECTED', message: null };
      if (message.type === 'GET_GOOGLE_CALENDAR_STATUS') return { linked: false, calendar: null, lastResult: null, lastSuccessfulResult: null, syncing: false, error: null };
      if (message.type === 'SYNC_GOOGLE_CALENDAR') {
        if (++calls === 1) return { ok: false, code: 'OLD_ERROR', message: 'Advertencia anterior' };
        return new Promise((resolve) => { finish = resolve; });
      }
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getManifest: () => ({ version: '0.3.2' }), sendMessage: send,
        onMessage: { addListener: (value: typeof listener) => { listener = value; } } },
      storage: { onChanged: { addListener: vi.fn() } }, tabs: { create: vi.fn() },
    });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('google-status-text')?.textContent).toBe('Conectado'));
    const button = document.getElementById('sync-calendar') as HTMLButtonElement;
    button.click();
    await vi.waitFor(() => expect(document.getElementById('calendar-sync-status')?.textContent).toBe('Advertencia anterior'));
    button.click();
    expect(document.getElementById('calendar-sync-status')?.textContent).toBe('Verificando cuenta de Google...');
    expect(button.disabled).toBe(true);
    expect(document.getElementById('refresh-button')).toBeNull();
    listener({ type: 'CALENDAR_SYNC_PROGRESS', phase: 'Validando clases...' }, { id: 'ext' });
    expect(document.getElementById('calendar-sync-status')?.textContent).toBe('Validando clases...');
    finish({ ok: false, code: 'NO_SMART_TAB', message: 'Abre SchoolPack' });
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(document.getElementById('calendar-sync-status')?.textContent).toBe('Abre SchoolPack');
  });
});
