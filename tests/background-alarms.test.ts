import { afterEach, expect, it, vi } from 'vitest';
import { createFakeArea } from './fixtures/fake-storage';
import { SYNC_QUEUE_KEY, SYNC_QUEUE_WATCHDOG_ALARM } from '../src/services/sync-queue.service';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('registers Chrome Alarms and recovers interrupted work when the worker starts', async () => {
  const area = createFakeArea();
  area.data[SYNC_QUEUE_KEY] = [{
    id: crypto.randomUUID(), context: null, state: 'processing', attempts: 1,
    nextAttemptAt: null, errorCode: null,
  }];
  const create = vi.fn(async () => {});
  let alarmListener: ((alarm: { name: string }) => void) | undefined;
  const onAlarm = vi.fn((listener: (alarm: { name: string }) => void) => { alarmListener = listener; });
  const onStartup = vi.fn();
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'ext', getURL: () => 'chrome-extension://ext/',
      onInstalled: { addListener: vi.fn() }, onStartup: { addListener: onStartup },
      onMessage: { addListener: vi.fn() }, sendMessage: vi.fn(async () => {}),
    },
    storage: { local: Object.assign(area, { setAccessLevel: vi.fn().mockResolvedValue(undefined) }), onChanged: { addListener: vi.fn() } },
    alarms: { get: vi.fn(async () => undefined), create, clear: vi.fn(async () => true), onAlarm: { addListener: onAlarm } },
    identity: { getAuthToken: vi.fn(), removeCachedAuthToken: vi.fn(), clearAllCachedAuthTokens: vi.fn() },
    tabs: { query: vi.fn(async () => []), sendMessage: vi.fn() },
    webRequest: {
      onBeforeRequest: { addListener: vi.fn() },
      onCompleted: { addListener: vi.fn() },
      onErrorOccurred: { addListener: vi.fn() },
    },
  });
  vi.resetModules();
  await import('../src/background/index');
  await vi.waitFor(() => expect(area.data[SYNC_QUEUE_KEY])
    .toMatchObject([{ state: 'blocked', errorCode: 'ACCOUNT_LINK_REQUIRED' }]));
  expect(create).toHaveBeenCalledWith(SYNC_QUEUE_WATCHDOG_ALARM, { periodInMinutes: 1 });
  expect(onAlarm).toHaveBeenCalledOnce();
  expect(onStartup).toHaveBeenCalledOnce();
  area.data[SYNC_QUEUE_KEY] = [{
    id: crypto.randomUUID(), context: null, state: 'pending', attempts: 0,
    nextAttemptAt: null, errorCode: null,
  }];
  alarmListener!({ name: SYNC_QUEUE_WATCHDOG_ALARM });
  await vi.waitFor(() => expect(area.data[SYNC_QUEUE_KEY])
    .toMatchObject([{ state: 'blocked', errorCode: 'ACCOUNT_LINK_REQUIRED' }]));
});
