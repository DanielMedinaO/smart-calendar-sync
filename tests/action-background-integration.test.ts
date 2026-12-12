import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountLinkingService } from '../src/services/account-linking.service';
import { GoogleAuthService } from '../src/services/google-auth.service';
import { StorageService } from '../src/services/storage.service';
import { GOOGLE_CALENDAR_SCOPE, GOOGLE_OPENID_SCOPE } from '../src/models/google-auth.model';
import { mapCalendarEvent } from '../src/utils/calendar-event.mapper';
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('background action integration', () => {
  it.each(['normal', 'context unavailable', 'no click signal', 'page not ready'])('cancels through the interceptor and queue: %s', async (scenario) => {
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    const area = createFakeArea();
    const linking = new AccountLinkingService(area);
    const fingerprint = await linking.fingerprint('STUDENT123');
    const destination = { googleSub: 'student-a', studentFingerprint: fingerprint };
    await linking.authorize(destination);
    const linkContext = (await linking.context(destination, true))!;
    const oldClass = { ...classItem, level: 'INGA1', classNumber: '12',
      startTime: '2026-12-20T07:00:00-05:00', endTime: '2026-12-20T08:30:00-05:00' };
    const stored = { success: true as const, classes: [oldClass], fetchedAt: new Date().toISOString(), skippedCount: 0 };
    const storage = new StorageService(area);
    await storage.saveSuccess(stored, undefined, 'student-a');
    await storage.saveCalendarAccount('student-a', {
      calendar: { id: 'calendar@group.calendar.google.com', summary: 'SMART' },
      creationPending: false, lastResult: null, lastSuccessfulResult: null,
    });
    const event = await mapCalendarEvent(oldClass);
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const path = String(url);
      if (path.includes('/userinfo')) return new Response(JSON.stringify({ sub: 'student-a' }), { status: 200 });
      if (path.includes(`/events/${event.id}`) && init?.method === 'GET') {
        return new Response(JSON.stringify({ ...event, status: 'confirmed', etag: '"v1"',
          extendedProperties: { private: { ...event.extendedProperties.private, syncContext: linkContext } } }), { status: 200 });
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      throw new Error('Unexpected request');
    });
    vi.stubGlobal('fetch', fetchMock);
    const context = { fingerprint, documentToken, ready: true };
    let contextAvailable = true;
    const empty = { success: true as const, classes: [], fetchedAt: new Date().toISOString(), skippedCount: 0,
      cancellationEvidence: true, queryRange: { from: '2026-12-01', to: '2027-01-01' } };
    const listener = vi.fn((_: (message: unknown, sender: chrome.runtime.MessageSender, respond: (value: unknown) => void) => boolean) => {});
    const before = vi.fn((_: (details: chrome.webRequest.OnBeforeRequestDetails) => void) => {});
    const completed = vi.fn((_: (details: chrome.webRequest.OnCompletedDetails) => void) => {});
    const identity = {
      getAuthToken: vi.fn(async () => ({ token: 'test-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] })),
      removeCachedAuthToken: vi.fn(async () => {}), clearAllCachedAuthTokens: vi.fn(async () => {}),
    };
    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getURL: () => 'chrome-extension://ext/', onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() }, onMessage: { addListener: listener }, sendMessage: vi.fn(async () => {}) },
      storage: { local: Object.assign(area, { setAccessLevel: vi.fn().mockResolvedValue(undefined) }), onChanged: { addListener: vi.fn() } }, identity,
      alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), clear: vi.fn(async () => true),
        onAlarm: { addListener: vi.fn() } },
      tabs: { get: vi.fn(async () => ({ id: 1, url: mainUrl })), query: vi.fn(async () => [{ id: 1, url: mainUrl }]),
        sendMessage: vi.fn(async (_id: number, message: { type: string }) =>
          message.type === 'SCHOOLPACK_ACTION_CONTEXT' ? (contextAvailable ? context : null) :
            message.type === 'SCHOOLPACK_ACTION_REFRESH' ? { ...context, response: empty } : undefined) },
      webRequest: { onBeforeRequest: { addListener: before }, onCompleted: { addListener: completed },
        onErrorOccurred: { addListener: vi.fn() } },
    });
    await new GoogleAuthService(chrome.identity, area).connect();
    vi.resetModules();
    await import('../src/background/index');
    const sender: chrome.runtime.MessageSender = { id: 'ext', frameId: 2, documentId: 'iframe-document',
      url: endpoint, tab: { id: 1, url: mainUrl, index: 0, pinned: false, highlighted: false, active: true,
        incognito: false, selected: true, discarded: false, autoDiscardable: true, frozen: false,
        lastAccessed: Date.now(), groupId: -1, windowId: 1 } };
    if (scenario === 'normal') {
      const onMessage = listener.mock.calls[0]![0];
      const request = { type: 'SCHOOLPACK_FINGERPRINT', studentDocument: 'STUDENT123' };
      expect(onMessage(request, sender, vi.fn())).toBe(false);
      expect(onMessage(request, { ...sender, frameId: 0, url: 'https://example.test/' }, vi.fn())).toBe(false);
      expect(chrome.storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
      await expect(new Promise((resolve) =>
        onMessage(request, { ...sender, frameId: 0, url: mainUrl }, resolve))).resolves.toBe(fingerprint);
      expect(JSON.stringify(area.data)).not.toContain('STUDENT123');
    }
    if (scenario !== 'no click signal') {
      await new Promise<unknown>((resolve) => listener.mock.calls[0]![0]({
        type: 'SCHOOLPACK_ACTION_INTENT', action: 'CANCELLATION', timeStamp: Date.now(), fingerprint, documentToken,
      }, sender, resolve));
    }
    contextAvailable = scenario !== 'context unavailable';
    context.ready = scenario !== 'page not ready';
    const common = { requestId: 'cancel-1', tabId: 1, frameId: 3, parentFrameId: 0, method: 'POST',
      url: endpoint, timeStamp: Date.now(), type: 'xmlhttprequest' as const };
    const gxState = { _EventName: "E'ELIMINAR'.", vTPECODASI: '78', AV13TPecodAsi: '78',
      GRID1_ROW: '0003', TPECODASI_0003: '78', TPECODMOD_0003: 'INGA1',
      TPEORDASI_0003: '78,00', TPEFECCLA_0003: '20/12/26 07:00' };
    before.mock.calls[0]![0]({ ...common, requestBody: { formData: { GXState: [JSON.stringify(gxState)] } } });
    completed.mock.calls[0]![0]({ ...common, documentLifecycle: 'active', frameType: 'sub_frame',
      fromCache: false, statusCode: 200, statusLine: 'HTTP/1.1 200 OK' });
    await vi.waitFor(() => expect(area.data.schoolpackScheduleInvalidations).toMatchObject([
      { cancellations: [{ eventId: event.id }] },
    ]));
    contextAvailable = true;
    vi.setSystemTime(Date.now() + 1500);
    if (scenario === 'page not ready') {
      await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith('[SmartSync] SCHEDULE_REFRESH codigo=PAGE_NOT_READY'),
        { timeout: 5000, interval: 25 });
      context.ready = true;
      await new Promise<unknown>((resolve) => listener.mock.calls[0]![0]({ type: 'SCHOOLPACK_CONTEXT_READY' },
        { ...sender, frameId: 0, url: mainUrl }, resolve));
      vi.setSystemTime(Date.now() + 1500);
    }
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true),
      { timeout: 8000, interval: 25 });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
    expect(await storage.getData()).toMatchObject({ classes: [] });
  });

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
      storage: { local: Object.assign(area, { setAccessLevel: vi.fn().mockResolvedValue(undefined) }), onChanged: { addListener: vi.fn() } },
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
