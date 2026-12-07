// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import { GOOGLE_AUTH_STORAGE_KEY, type GoogleAuthState } from '../src/models/google-auth.model';

describe('Google authorization in the popup', () => {
  let onChanged: (changes: Record<string, { newValue?: unknown }>, area: string) => void;
  let respond: (value: GoogleAuthState) => void;
  let send: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    send = vi.fn(async (message: { type: string }): Promise<unknown> => {
      if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
      if (message.type === 'GET_CACHED_SMART_CLASSES') return {
        data: null, smartTabOpen: false,
        fetchState: { schemaVersion: 1, status: 'idle', startedAt: null, tabId: null, lastError: null },
      };
      if (message.type === 'GET_GOOGLE_AUTH_STATUS') return {
        connectionRequested: false, status: 'DISCONNECTED', message: null,
      };
      if (message.type === 'CONNECT_GOOGLE') return new Promise<GoogleAuthState>((done) => { respond = done; });
      if (message.type === 'DISCONNECT_GOOGLE') return {
        connectionRequested: false, status: 'DISCONNECTED', message: null,
      };
      throw new Error('Unexpected message');
    });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext', getManifest: () => ({ version: '0.2.3' }), sendMessage: send,
        onMessage: { addListener: vi.fn() },
      },
      storage: { onChanged: { addListener: (listener: typeof onChanged) => { onChanged = listener; } } },
      tabs: { create: vi.fn() },
    });
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('google-status-text')?.textContent).toBe('Desconectado'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('only starts interactive authorization after a click and follows stored completion', async () => {
    expect(send.mock.calls.map(([message]) => message.type)).not.toContain('CONNECT_GOOGLE');
    const button = document.getElementById('connect-google') as HTMLButtonElement;
    button.click();
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(document.getElementById('google-status-text')?.textContent).toBe('Conectando…');
    const state: GoogleAuthState = { connectionRequested: true, status: 'CONNECTED', message: null };
    onChanged({ [GOOGLE_AUTH_STORAGE_KEY]: { newValue: state } }, 'local');
    expect(document.getElementById('google-status-text')?.textContent).toBe('Conectado');
    expect(document.getElementById('disconnect-google')?.hidden).toBe(false);
    respond(state);
    await vi.waitFor(() => expect((document.getElementById('disconnect-google') as HTMLButtonElement).disabled).toBe(false));
    (document.getElementById('disconnect-google') as HTMLButtonElement).click();
    expect(document.getElementById('sensitive-confirmation')?.hidden).toBe(false);
    (document.getElementById('confirm-sensitive') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('google-status-text')?.textContent).toBe('Desconectado'));
  });

  it('shows Google authorization errors independently from SchoolPack', async () => {
    (document.getElementById('connect-google') as HTMLButtonElement).click();
    respond({ connectionRequested: true, status: 'AUTHORIZATION_DENIED', message: 'Autorización cancelada.' });
    await vi.waitFor(() => expect(document.getElementById('google-notice')?.textContent).toBe('Autorización cancelada.'));
    expect(document.getElementById('google-status-text')?.textContent).toBe('Autorización denegada');
    expect(document.getElementById('smart-notice')?.textContent).not.toContain('Autorización cancelada.');
  });

  it('offers reconnection and unlinking without opening OAuth when authorization expires', async () => {
    const state: GoogleAuthState = { connectionRequested: true, status: 'AUTHORIZATION_REQUIRED', message: 'Vuelve a conectar.' };
    onChanged({ [GOOGLE_AUTH_STORAGE_KEY]: { newValue: state } }, 'local');
    expect(document.getElementById('google-status-text')?.textContent).toBe('Autorización requerida');
    expect(document.getElementById('connect-google-label')?.textContent).toBe('Reconectar Google');
    expect(document.getElementById('unlink-accounts')?.hidden).toBe(false);
    expect(send.mock.calls.map(([message]) => message.type)).not.toContain('CONNECT_GOOGLE');
    onChanged({ [GOOGLE_AUTH_STORAGE_KEY]: { newValue: { connectionRequested: true, status: 'CONNECTED', message: null } } }, 'local');
    expect(document.getElementById('google-notice')?.hidden).toBe(true);
    expect(document.getElementById('google-status-text')?.textContent).toBe('Conectado');
  });
});
