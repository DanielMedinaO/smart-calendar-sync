// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import type { CachedSmartClassesResponse, StoredSmartData } from '../src/models/storage.model';
import { describeCachedState } from '../src/popup/status';

const NOW = new Date('2026-12-05T15:00:00.000Z');
const FUTURE = '2026-12-07T18:00:00-05:00';
const PAST = '2026-12-01T18:00:00-05:00';

const stored = (startTime: string, classNumber: string) => ({
  id: classNumber,
  name: 'INGA1',
  level: 'INGA1',
  classNumber,
  group: null,
  campus: 'GUACARI',
  classroom: null,
  virtualLink: null,
  startTime,
  endTime: startTime.replace('18:00', '19:30'),
  durationMinutes: 90,
});

function data(classes: StoredSmartData['classes']): StoredSmartData {
  return {
    schemaVersion: 1,
    classes,
    fetchedAt: NOW.toISOString(),
    queryRange: { from: '2026-12-01', to: '2027-01-01' },
    lastSuccessfulFetch: NOW.toISOString(),
  };
}

const idle = {
  schemaVersion: 1 as const,
  status: 'idle' as const,
  startedAt: null,
  tabId: null,
  lastError: null,
};

function cacheOf(overrides: Partial<CachedSmartClassesResponse>): CachedSmartClassesResponse {
  return { data: data([stored(FUTURE, '17')]), fetchState: idle, smartTabOpen: true, ...overrides };
}

describe('describeCachedState', () => {
  const at = NOW.getTime();

  it('does not show SchoolPack as connected just because data is stored', () => {
    const view = describeCachedState(cacheOf({ smartTabOpen: false }), at);
    expect(view.status.state).toBe('pending');
    expect(view.status.label).toBe('SchoolPack cerrado');
    expect(view.status.offerPortal).toBe(true);
    expect(view.stale).toBe(true);
    expect(view.status.notice).toContain('desactualizadas');
  });

  it('shows connected only with an open tab and no failure', () => {
    expect(describeCachedState(cacheOf({}), at)).toMatchObject({
      status: { state: 'ok', label: 'Conectado' },
      stale: false,
    });
  });

  it('flags stored data as outdated when the session expired', () => {
    const fetchState = {
      ...idle,
      lastError: { errorCode: 'SESSION_EXPIRED' as const, errorMessage: 'x', at: NOW.toISOString() },
    };
    const view = describeCachedState(cacheOf({ fetchState }), at);
    expect(view.status.label).toBe('Sesión expirada');
    expect(view.stale).toBe(true);
  });

  it('shows the retrieval in progress', () => {
    const fetchState = {
      ...idle,
      status: 'in_progress' as const,
      startedAt: NOW.toISOString(),
      tabId: 1,
    };
    const view = describeCachedState(cacheOf({ fetchState }), at);
    expect(view.inProgress).toBe(true);
    expect(view.status.notice).toBe('Inicializando calendario de SMART...');
  });
});

describe('popup reacting to storage', () => {
  let onChanged: ((changes: Record<string, unknown>, area: string) => void) | undefined;
  let cache: CachedSmartClassesResponse;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval'] });
    vi.setSystemTime(NOW);
    document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(indexHtml)?.[1] ?? '';
    cache = cacheOf({ data: data([stored(PAST, '16'), stored(FUTURE, '17')]) });
    onChanged = undefined;

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext',
        getManifest: () => ({ version: '0.2.2' }),
        sendMessage: vi.fn(async (message: { type: string }) => {
          if (message.type === 'GET_CACHED_SMART_CLASSES') return cache;
          if (message.type === 'PING') return { type: 'PONG', timestamp: 1 };
          if (message.type === 'GET_GOOGLE_AUTH_STATUS') {
            return { connectionRequested: false, status: 'DISCONNECTED', message: null };
          }
          throw new Error(`unexpected ${message.type}`);
        }),
        onMessage: { addListener: vi.fn() },
      },
      storage: {
        onChanged: { addListener: (listener: typeof onChanged) => (onChanged = listener) },
      },
      tabs: { create: vi.fn() },
    });
    vi.resetModules();
    await import('../src/popup/main');
    await vi.waitFor(() => expect(document.getElementById('next-class')?.textContent).toContain('17'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the next stored class on open without starting a query, hiding finished ones', () => {
    const sent = (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map(
      ([message]) => (message as { type: string }).type,
    );
    expect(sent).not.toContain('GET_SMART_CLASSES');
    expect(document.getElementById('next-class')?.textContent).not.toContain('Clase 16');
    expect(document.getElementById('last-updated')?.hidden).toBe(false);
  });

  it('updates when chrome.storage.onChanged reports new data', async () => {
    cache = cacheOf({ data: data([stored('2026-12-09T18:00:00-05:00', '19')]) });
    onChanged?.({ smartClasses: {} }, 'local');
    await vi.waitFor(() =>
      expect(document.getElementById('next-class')?.textContent).toContain('19'),
    );
  });

  it('ignores changes in other storage areas', async () => {
    const calls = (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length;
    onChanged?.({ smartClasses: {} }, 'sync');
    expect((chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
  });
});
