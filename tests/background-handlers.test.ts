import { describe, expect, it, vi } from 'vitest';
import { createBackgroundHandler, type MessageSenderInfo } from '../src/background/handlers';
import type { SmartClassesFailure, SmartClassesSuccess } from '../src/models/messages';
import type { SmartClass } from '../src/models/smart-class.model';
import { StorageService } from '../src/services/storage.service';
import { GoogleAuthService } from '../src/services/google-auth.service';
import { createFakeArea } from './fixtures/fake-storage';

const EXT_ID = 'ext-id';
const BASE = 'chrome-extension://ext-id/';
const SMART_URL = 'https://schoolpack.smart.edu.co/idiomas/home.aspx';

const CLASS: SmartClass = {
  id: '1',
  name: 'INGA1',
  level: 'INGA1',
  classNumber: '1',
  group: null,
  campus: 'GUACARI',
  classroom: null,
  virtualLink: null,
  startTime: '2026-12-07T18:00:00-05:00',
  endTime: '2026-12-07T19:30:00-05:00',
  durationMinutes: 90,
  notes: '',
};
const ok: SmartClassesSuccess = {
  success: true,
  classes: [CLASS],
  fetchedAt: '2026-12-05T15:00:00.000Z',
  skippedCount: 0,
};
const bad: SmartClassesFailure = {
  success: false,
  errorCode: 'SCHEDULE_INITIALIZATION_TIMEOUT',
  errorMessage: 'timeout',
  fetchedAt: '2026-12-05T16:00:00.000Z',
};

const popup: MessageSenderInfo = { id: EXT_ID, url: `${BASE}index.html` };
const tab = (id: number, url = SMART_URL, frameId = 0): MessageSenderInfo => ({
  id: EXT_ID,
  frameId,
  tab: { id, url },
});

function setup(sendMessage: (tabId: number) => Promise<unknown> = async () => ok) {
  const area = createFakeArea();
  const query = vi.fn(async () => [{ id: 1, url: SMART_URL, active: true }]);
  const build = () =>
    createBackgroundHandler({
      storage: new StorageService(area),
      googleAuth: new GoogleAuthService(chromeIdentity, area),
      tabs: { query, sendMessage: async (tabId) => sendMessage(tabId) },
      extensionId: EXT_ID,
      extensionBaseUrl: BASE,
    });
  return { area, query, handle: build(), build };
}

const chromeIdentity = {
  getAuthToken: vi.fn(),
  removeCachedAuthToken: vi.fn(),
  clearAllCachedAuthTokens: vi.fn(),
};

describe('automatic fetch lifecycle', () => {
  it('stores the classes reported by the SchoolPack tab that holds the lease', async () => {
    const { handle, area } = setup();
    expect(await handle({ type: 'SMART_FETCH_STARTED' }, tab(1))).toEqual({ granted: true });
    await handle({ type: 'SMART_FETCH_COMPLETED', result: ok }, tab(1));

    const cached = (await handle({ type: 'GET_CACHED_SMART_CLASSES' }, popup)) as {
      data: { classes: unknown[] };
      fetchState: { status: string };
    };
    expect(cached.data.classes).toHaveLength(1);
    expect(cached.fetchState.status).toBe('idle');
    expect(Object.keys(area.data).sort()).toEqual(['smartClasses', 'smartFetchState']);
  });

  it('denies a second tab while the first one is fetching', async () => {
    const { handle } = setup();
    expect(await handle({ type: 'SMART_FETCH_STARTED' }, tab(1))).toEqual({ granted: true });
    expect(await handle({ type: 'SMART_FETCH_STARTED' }, tab(2))).toEqual({ granted: false });
  });

  it('keeps stored classes when the automatic fetch fails', async () => {
    const { handle } = setup();
    await handle({ type: 'SMART_FETCH_STARTED' }, tab(1));
    await handle({ type: 'SMART_FETCH_COMPLETED', result: ok }, tab(1));
    await handle({ type: 'SMART_FETCH_STARTED' }, tab(1));
    await handle({ type: 'SMART_FETCH_FAILED', result: bad }, tab(1));

    const cached = (await handle({ type: 'GET_CACHED_SMART_CLASSES' }, popup)) as {
      data: { classes: unknown[] } | null;
      fetchState: { lastError: { errorCode: string } };
    };
    expect(cached.data?.classes).toHaveLength(1);
    expect(cached.fetchState.lastError.errorCode).toBe('SCHEDULE_INITIALIZATION_TIMEOUT');
  });

  it('ignores results from a tab without the lease', async () => {
    const { handle } = setup();
    await handle({ type: 'SMART_FETCH_STARTED' }, tab(1));
    await handle({ type: 'SMART_FETCH_COMPLETED', result: ok }, tab(2));
    const cached = (await handle({ type: 'GET_CACHED_SMART_CLASSES' }, popup)) as { data: unknown };
    expect(cached.data).toBeNull();
  });

  it('survives a service worker restart: a new handler reads the same storage', async () => {
    const { handle, build } = setup();
    await handle({ type: 'SMART_FETCH_STARTED' }, tab(1));
    await handle({ type: 'SMART_FETCH_COMPLETED', result: ok }, tab(1));

    const cached = (await build()({ type: 'GET_CACHED_SMART_CLASSES' }, popup)) as {
      data: { classes: unknown[] };
    };
    expect(cached.data.classes).toHaveLength(1);
  });
});

describe('sender and message validation', () => {
  it('rejects lifecycle messages from non-SchoolPack tabs, subframes and other extensions', () => {
    const { handle } = setup();
    const message = { type: 'SMART_FETCH_STARTED' };
    expect(handle(message, tab(1, 'https://evil.example.com/idiomas/'))).toBeUndefined();
    expect(handle(message, tab(1, 'https://schoolpack.smart.edu.co.evil.com/'))).toBeUndefined();
    expect(handle(message, tab(1, SMART_URL, 3))).toBeUndefined();
    expect(handle(message, { ...tab(1), id: 'other' })).toBeUndefined();
    expect(handle(message, popup)).toBeUndefined();
  });

  it('rejects popup-only messages from content scripts and malformed results', () => {
    const { handle } = setup();
    expect(handle({ type: 'GET_CACHED_SMART_CLASSES' }, tab(1))).toBeUndefined();
    expect(handle({ type: 'CLEAR_SMART_DATA' }, tab(1))).toBeUndefined();
    expect(handle({ type: 'GET_SMART_CLASSES' }, tab(1))).toBeUndefined();
    expect(handle({ type: 'SMART_FETCH_COMPLETED', result: { success: true } }, tab(1))).toBeUndefined();
    expect(handle({ type: 'SMART_FETCH_COMPLETED', result: bad }, tab(1))).toBeUndefined();
  });
});

describe('manual refresh and cache', () => {
  it('persists a successful manual refresh', async () => {
    const { handle } = setup();
    await handle({ type: 'GET_SMART_CLASSES' }, popup);
    const cached = (await handle({ type: 'GET_CACHED_SMART_CLASSES' }, popup)) as {
      data: { classes: unknown[] };
      smartTabOpen: boolean;
    };
    expect(cached.data.classes).toHaveLength(1);
    expect(cached.smartTabOpen).toBe(true);
  });

  it('shares one query between simultaneous manual requests', async () => {
    const sendMessage = vi.fn(async () => ok);
    const { handle } = setup(sendMessage);
    await Promise.all([
      handle({ type: 'GET_SMART_CLASSES' }, popup),
      handle({ type: 'GET_SMART_CLASSES' }, popup),
    ]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not store "no tab" as a failure and never wipes the classes', async () => {
    const { handle, query } = setup();
    await handle({ type: 'GET_SMART_CLASSES' }, popup);
    query.mockResolvedValue([]);
    await handle({ type: 'GET_SMART_CLASSES' }, popup);

    const cached = (await handle({ type: 'GET_CACHED_SMART_CLASSES' }, popup)) as {
      data: { classes: unknown[] };
      fetchState: { lastError: unknown };
      smartTabOpen: boolean;
    };
    expect(cached.data.classes).toHaveLength(1);
    expect(cached.fetchState.lastError).toBeNull();
    expect(cached.smartTabOpen).toBe(false);
  });

  it('deletes local data on request', async () => {
    const { handle, area } = setup();
    await handle({ type: 'GET_SMART_CLASSES' }, popup);
    await handle({ type: 'CLEAR_SMART_DATA' }, popup);
    expect(area.data).toEqual({});
  });
});
