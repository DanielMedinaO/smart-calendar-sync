import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountLinkingService } from '../src/services/account-linking.service';
import { createFakeArea } from './fixtures/fake-storage';

const mainUrl = 'https://schoolpack.smart.edu.co/idiomas/wv0527.aspx';
const endpoint = 'https://schoolpack.smart.edu.co/idiomas/wv0613.aspx';
const documentToken = '11111111-1111-4111-8111-111111111111';
const classItem = {
  id: 'class-1', name: 'TEST', level: null, classNumber: null, group: null, campus: 'Test',
  classroom: null, virtualLink: null, startTime: '2026-12-11T18:00:00-05:00',
  endTime: '2026-12-11T19:30:00-05:00', durationMinutes: 90, notes: '',
};

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('background action integration', () => {
  it.each([
    ['BOOKING', 'ERFR.0008', '/idiomas/wv0614a.aspx'],
    ['CANCELLATION', "E'ELIMINAR'.", '/idiomas/wv0613.aspx'],
  ] as const)('requests a main-frame snapshot for %s from the actual registered listeners', async (action, event, framePath) => {
    const area = createFakeArea();
    const fingerprint = await new AccountLinkingService(area).fingerprint('STUDENT123');
    const context = { fingerprint, documentToken, ready: true };
    const response = {
      success: true, classes: action === 'BOOKING' ? [classItem] : [],
      fetchedAt: new Date().toISOString(), skippedCount: 0,
    };
    const sendMessage = vi.fn(async (_id: number, message: { type: string }, _options: { frameId: number }) => {
      if (message.type === 'SCHOOLPACK_ACTION_CONTEXT') return context;
      if (message.type === 'SCHOOLPACK_ACTION_REFRESH') return { ...context, response };
      return undefined;
    });
    const runtimeListener = vi.fn((_: (message: unknown, sender: chrome.runtime.MessageSender, respond: (value: unknown) => void) => boolean) => {});
    const before = vi.fn((_: (details: chrome.webRequest.OnBeforeRequestDetails) => void) => {});
    const completed = vi.fn((_: (details: chrome.webRequest.OnCompletedDetails) => void) => {});
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext', getURL: () => 'chrome-extension://ext/',
        onInstalled: { addListener: vi.fn() }, onStartup: { addListener: vi.fn() },
        onMessage: { addListener: runtimeListener }, sendMessage: vi.fn(async () => {}),
      },
      storage: { local: area, onChanged: { addListener: vi.fn() } },
      identity: { getAuthToken: vi.fn(), removeCachedAuthToken: vi.fn(), clearAllCachedAuthTokens: vi.fn() },
      alarms: {
        get: vi.fn(async () => undefined), create: vi.fn(async () => {}), clear: vi.fn(async () => true),
        onAlarm: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async () => ({ id: 1, url: mainUrl })),
        query: vi.fn(async () => [{ id: 1, url: mainUrl }]),
        sendMessage,
      },
      webRequest: {
        onBeforeRequest: { addListener: before },
        onCompleted: { addListener: completed },
        onErrorOccurred: { addListener: vi.fn() },
      },
    });
    vi.resetModules();
    await import('../src/background/index');
    const sender: chrome.runtime.MessageSender = {
      id: 'ext', frameId: 2, documentId: 'iframe-document',
      url: `https://schoolpack.smart.edu.co${framePath}`,
      tab: { id: 1, url: mainUrl, index: 0, pinned: false, highlighted: false, active: true, incognito: false,
        selected: true, discarded: false, autoDiscardable: true, frozen: false, lastAccessed: Date.now(), groupId: -1, windowId: 1 },
    };
    const intent = new Promise<unknown>((resolve) => runtimeListener.mock.calls[0]![0]({
      type: 'SCHOOLPACK_ACTION_INTENT', action, timeStamp: Date.now(), fingerprint, documentToken,
    }, sender, resolve));
    await intent;
    const common = { requestId: 'request-1', tabId: 1, frameId: 3, parentFrameId: 0, method: 'POST',
      url: endpoint, timeStamp: Date.now(), type: 'xmlhttprequest' as const };
    before.mock.calls[0]![0]({ ...common, requestBody: { formData: { GXState: [JSON.stringify({ _EventName: event })] } } });
    completed.mock.calls[0]![0]({ ...common, documentLifecycle: 'active', frameType: 'sub_frame',
      fromCache: false, statusCode: 200, statusLine: 'HTTP/1.1 200 OK' });
    await vi.waitFor(() => {
      expect(area.data.smartClasses).toMatchObject({ classes: action === 'BOOKING' ? [expect.objectContaining({ id: 'class-1' })] : [] });
      expect(area.data.schoolpackScheduleInvalidations).toEqual([]);
    }, { timeout: 8000, interval: 25 });
    expect(sendMessage.mock.calls.some(([, message, options]) =>
      message.type === 'SCHOOLPACK_ACTION_REFRESH' && options.frameId === 0)).toBe(true);
    expect(JSON.stringify(area.data)).not.toContain('STUDENT123');
    const logs = JSON.stringify([...vi.mocked(console.info).mock.calls, ...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls]);
    expect(logs).toContain(`SCHOOLPACK_ACTION_DETECTED action=${action}`);
    expect(logs).toContain('SCHEDULE_SNAPSHOT_PERSISTED');
    expect(logs).not.toContain('STUDENT123');
    expect(logs).not.toContain(fingerprint);
    expect(logs).not.toContain(endpoint);
  });
});
