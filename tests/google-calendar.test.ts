import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuthService } from '../src/services/google-auth.service';
import { AccountLinkingService } from '../src/services/account-linking.service';
import { GoogleCalendarService } from '../src/services/google-calendar.service';
import { GoogleCalendarSyncService, type SyncFetchResult } from '../src/services/google-calendar-sync.service';
import type { SyncResponse } from '../src/models/google-calendar.model';
import { GOOGLE_CALENDAR_SCOPE, GOOGLE_OPENID_SCOPE } from '../src/models/google-auth.model';
import type { SmartClass } from '../src/models/smart-class.model';
import { StorageService } from '../src/services/storage.service';
import { mapCalendarEvent } from '../src/utils/calendar-event.mapper';
import { createBackgroundHandler } from '../src/background/handlers';
import { createFakeArea } from './fixtures/fake-storage';
import { toSmartClass } from '../src/models/storage.model';
import type { StoredSmartData } from '../src/models/storage.model';

const now = '2026-12-07T12:00:00.000Z';
const item: SmartClass = {
  id: 'temporary-schoolpack-id', name: 'TEST', level: 'A1', classNumber: '5',
  group: 'G1', campus: 'Sede Uno', classroom: '2', virtualLink: null,
  startTime: '2026-12-07T18:00:00-05:00', endTime: '2026-12-07T19:30:00-05:00',
  durationMinutes: 90, notes: 'información privada ignorada',
};
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});
async function bindClasses(storage: StorageService): Promise<void> {
  const data = await storage.getData();
  if (!data) throw new Error('Missing fixture classes');
  await storage.saveClassOwner('student-a', data.fetchedAt, data.classes.map(toSmartClass));
}

function setup() {
  const area = createFakeArea();
  const storage = new StorageService(area);
  const identity = {
    getAuthToken: vi.fn(async (_details: chrome.identity.TokenDetails) => ({ token: 'test-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] })),
    removeCachedAuthToken: vi.fn(async () => {}),
    clearAllCachedAuthTokens: vi.fn(async () => {}),
  };
  let sub = 'student-a';
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = String(url);
    if (target.includes('/userinfo')) return json({ sub });
    if (target.endsWith('/calendars') && init?.method === 'POST') return json({ id: 'calendar@group.calendar.google.com', summary: 'SMART – English Classes' });
    if (target.includes('/events') && init?.method === 'POST') return json({ id: JSON.parse(String(init.body)).id });
    if (target.includes('/users/me/calendarList/')) return json({ id: 'calendar@group.calendar.google.com', accessRole: 'owner' });
    if (target.includes('/calendars/')) return json({ id: 'calendar@group.calendar.google.com', summary: 'SMART – English Classes' });
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('fetch', fetchMock);
  const auth = new GoogleAuthService(identity, area);
  const linking = new AccountLinkingService(area);
  class TestSync extends GoogleCalendarSyncService {
    override sync(confirmCreation: boolean, confirmDestination: boolean, refresh?: () => Promise<SyncFetchResult>,
      progress?: (phase: string) => void): Promise<SyncResponse> {
      if (refresh) return super.sync(confirmCreation, confirmDestination, refresh, progress);
      return (async () => {
        const fingerprint = 'a'.repeat(64);
        await linking.authorize({ googleSub: 'student-a', studentFingerprint: fingerprint });
        return super.sync(confirmCreation, confirmDestination, async () => {
          const data = await storage.getData();
          return {
            response: data
              ? { success: true, classes: data.classes.map(toSmartClass), fetchedAt: data.fetchedAt, skippedCount: 0 }
              : { success: false, errorCode: 'UNKNOWN', errorMessage: 'Missing classes', fetchedAt: now },
            studentFingerprint: fingerprint, verifyStudent: async () => true,
          };
        }, progress);
      })();
    }
  }
  const build = () => new TestSync(auth, new GoogleCalendarService(auth, storage), storage, linking);
  return { area, storage, identity, auth, build, linking, fetchMock, setSub: (value: string) => { sub = value; } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CalendarEventMapper', () => {
  it('normalizes dates and fingerprint without exposing notes or identifiers', async () => {
    const first = await mapCalendarEvent(item);
    const second = await mapCalendarEvent({ ...item, id: 'different', campus: '  SEDE   UNO ', startTime: '2026-12-07T23:00:00Z', endTime: '2026-12-08T00:30:00Z' });
    expect(first.id).toMatch(/^[a-f0-9]{64}$/);
    expect(first.id).toBe(second.id);
    expect(first.start).toEqual({ dateTime: '2026-12-07T18:00:00-05:00', timeZone: 'America/Bogota' });
    expect(first.end.dateTime).toBe('2026-12-07T19:30:00-05:00');
    expect(first.reminders).toEqual({ useDefault: false, overrides: [{ method: 'popup', minutes: 1440 }, { method: 'popup', minutes: 30 }] });
    expect(JSON.stringify(first)).not.toContain('temporary-schoolpack-id');
    expect(JSON.stringify(first)).not.toContain('información privada');
    expect(first.extendedProperties.private.fingerprint).toBe(first.id);
  });

  it('handles missing class number and rejects invalid dates or duration', async () => {
    expect((await mapCalendarEvent({ ...item, classNumber: null })).summary).toBe('SMART | Clase – A1');
    await expect(mapCalendarEvent({ ...item, startTime: '2026-02-30T12:00:00Z' })).rejects.toThrow();
    await expect(mapCalendarEvent({ ...item, durationMinutes: 10 })).rejects.toThrow();
    await expect(mapCalendarEvent({ ...item, campus: null })).rejects.toThrow();
  });

  it('retains fractional seconds when normalizing and fingerprinting instants', async () => {
    const precise = await mapCalendarEvent({ ...item, startTime: '2026-12-07T18:00:00.250-05:00', endTime: '2026-12-07T19:30:00.250-05:00' });
    expect(precise.start.dateTime).toBe('2026-12-07T18:00:00.250-05:00');
    expect(precise.id).not.toBe((await mapCalendarEvent(item)).id);
  });
});

describe('Google Calendar sync', () => {
  it('does not permanently block silent recovery after two Calendar 401s or a worker restart', async () => {
    vi.setSystemTime(new Date(now));
    const env = setup();
    await env.auth.connect();
    const destination = { googleSub: 'student-a', studentFingerprint: await env.linking.fingerprint('STUDENT123') };
    await env.linking.authorize(destination);
    await env.storage.saveCalendarAccount('student-a', {
      calendar: { id: 'calendar@group.calendar.google.com', summary: 'SMART – English Classes' },
      creationPending: false, lastResult: null, lastSuccessfulResult: null,
    });
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) =>
      String(url).includes('/calendar/v3/') ? json({}, 401) : original(url, init));
    const response = { success: true as const, classes: [item], fetchedAt: now, skippedCount: 0 };
    const refresh = async () => {
      await env.storage.saveSuccess(response, undefined, 'student-a');
      return { response, studentFingerprint: destination.studentFingerprint, verifyStudent: async () => true };
    };
    const sync = new GoogleCalendarSyncService(env.auth, new GoogleCalendarService(env.auth, env.storage), env.storage, env.linking);
    expect(await sync.sync(false, false, refresh)).toMatchObject({ ok: false, code: 'ERROR' });
    const restarted = new GoogleAuthService(env.identity, env.area);
    expect(await restarted.getConnectionStatus()).toMatchObject({ status: 'CONNECTED' });
    expect(await env.linking.get()).toEqual(destination);
    expect((await env.storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('calendar@group.calendar.google.com');
    expect(env.identity.getAuthToken.mock.calls.filter(([details]) => details.interactive)).toHaveLength(1);
    env.fetchMock.mockImplementation(original);
    expect(await restarted.getConnectionStatus()).toMatchObject({ status: 'CONNECTED', message: null });
    expect(await env.linking.get()).toEqual(destination);
  });

  it.each(['AUTHORIZATION_REQUIRED', 'HTTP_401'])('clears an obsolete %s warning when Google is connected', async (code) => {
    const env = setup();
    await env.auth.connect();
    await env.storage.saveAutoSyncResult('student-a', {
      ok: false, code, message: 'La autorización de Google expiró.',
    });
    expect(await env.build().status()).toMatchObject({ error: null });
  });

  it('preserves the authorized destination when Google requires authorization again', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, identity, storage, linking, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, undefined, 'student-a');
    const destination = { googleSub: 'student-a', studentFingerprint: 'a'.repeat(64) };
    await linking.authorize(destination);
    identity.getAuthToken.mockRejectedValue(new Error('interaction required'));

    const sync = new GoogleCalendarSyncService(auth, new GoogleCalendarService(auth, storage), storage, linking);
    const refresh = vi.fn<() => Promise<SyncFetchResult>>();
    expect(await sync.status()).toMatchObject({ error: expect.any(String) });
    expect(await linking.get()).toEqual(destination);
    expect(await sync.sync(false, false, refresh)).toMatchObject({ ok: false, code: 'AUTHORIZATION_REQUIRED' });
    expect(refresh).not.toHaveBeenCalled();
    expect(await linking.get()).toEqual(destination);
    expect(await storage.classesBelongTo('student-a', now)).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  describe('automatic synchronization after persistence', () => {
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const tab = { id: 'ext', frameId: 0, tab: { id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' } };
    const response = { success: true as const, classes: [item], fetchedAt: now, skippedCount: 0 };

    async function prepare() {
      vi.setSystemTime(new Date(now));
      const env = setup();
      await env.auth.connect();
      const destination = { googleSub: 'student-a', studentFingerprint: await env.linking.fingerprint('STUDENT123') };
      await env.linking.authorize(destination);
      await env.storage.saveCalendarAccount('student-a', {
        calendar: { id: 'calendar@group.calendar.google.com', summary: 'SMART – English Classes' },
        creationPending: false, lastResult: null, lastSuccessfulResult: null,
      });
      const sendMessage = vi.fn(async (_id: number, message: { type: string }) =>
        message.type === 'GET_STUDENT_IDENTITY' ? { studentDocument: 'STUDENT123' } :
          { response, studentDocument: 'STUDENT123' });
      const sync = new GoogleCalendarSyncService(env.auth, new GoogleCalendarService(env.auth, env.storage), env.storage, env.linking);
      const handler = createBackgroundHandler({
        storage: env.storage, googleAuth: env.auth, calendarSync: sync, linking: env.linking,
        tabs: { query: async () => [{ id: 1, url: tab.tab.url }], sendMessage },
        extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
      });
      const report = async (result = response, studentDocument = 'STUDENT123') => {
        expect(await handler({ type: 'SMART_FETCH_STARTED' }, tab)).toEqual({ granted: true });
        return handler({ type: 'SMART_FETCH_COMPLETED', result, studentDocument }, tab);
      };
      const writes = () => env.fetchMock.mock.calls.filter(([url, init]) =>
        String(url).includes('/events') && init?.method === 'POST');
      return { ...env, destination, handler, sync, sendMessage, report, writes };
    }

    it('syncs by default, ignoring an older disabled preference, but requires a linked destination', async () => {
      const env = await prepare();
      env.area.data.autoSyncPreference = { ...env.destination, enabled: false };
      env.area.data.autoSyncEnabled = false;
      await env.report();
      expect(env.writes()).toHaveLength(1);
      await env.storage.migrateAutoSyncPreference();
      expect(env.area.data.autoSyncPreference).toBeUndefined();
      expect(env.area.data.autoSyncEnabled).toBeUndefined();
      await env.linking.unlink();
      await env.report();
      expect(env.writes()).toHaveLength(1);
    });

    it('syncs persisted classes without opening the popup or fetching SchoolPack again', async () => {
      const env = await prepare();
      env.identity.getAuthToken.mockClear();
      expect(await env.report()).toEqual({ ok: true });
      expect(env.writes()).toHaveLength(1);
      expect(env.sendMessage.mock.calls.every(([, message]) => message.type === 'GET_STUDENT_IDENTITY')).toBe(true);
      expect(env.identity.getAuthToken.mock.calls.every(([details]) => details.interactive === false)).toBe(true);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { created: 1 } } });
      expect((await env.storage.getData())?.classes).toHaveLength(1);
    });

    it('silently refreshes a rejected token and completes automatic synchronization', async () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const env = await prepare();
      let token = 'expired-token';
      env.identity.getAuthToken.mockImplementation(async () => ({
        token, grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE],
      }));
      env.identity.removeCachedAuthToken.mockImplementation(async () => { token = 'fresh-token'; });
      const original = env.fetchMock.getMockImplementation()!;
      let rejected = false;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (!rejected && String(url).includes('/calendar/v3/calendars/')) {
          rejected = true;
          return json({}, 401);
        }
        return original(url, init);
      });
      expect(await env.report()).toEqual({ ok: true });
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true } });
      expect(env.identity.removeCachedAuthToken).toHaveBeenCalledTimes(1);
      expect(env.identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'expired-token' });
      expect(env.identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
      expect(env.identity.getAuthToken.mock.calls.filter(([details]) => details.interactive)).toHaveLength(1);
      const userInfoHeaders = env.fetchMock.mock.calls
        .filter(([url]) => String(url).includes('/userinfo'))
        .map(([, init]) => new Headers(init?.headers).get('Authorization'));
      expect(userInfoHeaders).toContain('Bearer fresh-token');
      expect(await env.linking.get()).toEqual(env.destination);
      expect(JSON.stringify(info.mock.calls)).toContain('TOKEN_RECOVERY_SUCCEEDED');
      expect(JSON.stringify(info.mock.calls)).not.toContain('expired-token');
      expect(JSON.stringify(info.mock.calls)).not.toContain('fresh-token');
    });

    it('preserves the link, calendar and classes when consent is revoked, then resumes silently', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const env = await prepare();
      let revoked = false;
      env.identity.getAuthToken.mockImplementation(async () => {
        if (revoked) throw new Error('interaction required');
        return { token: 'test-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] };
      });
      env.identity.removeCachedAuthToken.mockImplementation(async () => { revoked = true; });
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/calendar/v3/') ? json({}, 401) : original(url, init));
      expect(await env.report()).toEqual({ ok: true });
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: false, code: 'AUTHORIZATION_REQUIRED' } });
      expect(await env.linking.get()).toEqual(env.destination);
      expect((await env.storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('calendar@group.calendar.google.com');
      expect((await env.storage.getData())?.classes).toHaveLength(1);
      expect(env.identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).toContain('TOKEN_RECOVERY_FAILED');
      expect(JSON.stringify(warn.mock.calls)).toContain('AUTHORIZATION_REQUIRED');
      revoked = false;
      env.fetchMock.mockImplementation(original);
      await env.report();
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true } });
      expect(env.identity.getAuthToken.mock.calls.filter(([details]) => details.interactive)).toHaveLength(1);
    });

    it('synchronizes when storage returns the same class fields in a different order', async () => {
      const env = await prepare();
      const set = env.area.set;
      env.area.set = async (values) => {
        await set(values);
        if ('smartClasses' in values) {
          const stored = env.area.data.smartClasses as StoredSmartData;
          env.area.data.smartClasses = {
            ...stored,
            classes: stored.classes.map((entry) => Object.fromEntries(Object.entries(entry).reverse())),
          };
        }
      };
      expect(await env.report()).toEqual({ ok: true });
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true } });
    });

    it('also syncs a manual class refresh without triggering another refresh', async () => {
      const env = await prepare();
      expect(await env.handler({ type: 'GET_SMART_CLASSES' }, popup)).toMatchObject({ success: true });
      expect(env.writes()).toHaveLength(1);
      expect(env.sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(1);
    });

    it('runs one complete manual sync without starting a second automatic sync', async () => {
      const env = await prepare();
      expect(await env.handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false }, popup))
        .toMatchObject({ ok: true, result: { created: 1 } });
      expect(env.sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(1);
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data['autoSyncResult:student-a']).toBeUndefined();
    });

    it('does not unlink when Google identity is temporarily unavailable during manual retrieval', async () => {
      const env = await prepare();
      let calls = 0;
      env.identity.getAuthToken.mockImplementation(async () => {
        if (++calls === 2) throw new Error('interaction required');
        return { token: 'test-token', grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE] };
      });
      expect(await env.handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false }, popup))
        .toMatchObject({ ok: false, code: 'GOOGLE_IDENTITY_UNAVAILABLE' });
      expect(await env.linking.get()).toEqual(env.destination);
      expect((await env.storage.getData())?.classes).toHaveLength(1);
      expect((await env.storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('calendar@group.calendar.google.com');
    });

    it('does not sync after a persistence error', async () => {
      const env = await prepare();
      const original = env.area.set;
      env.area.set = async (values) => {
        if ('smartClasses' in values) throw new Error('disk error');
        await original(values);
      };
      expect(await env.report()).toEqual({ ok: false });
      expect(env.writes()).toHaveLength(0);
      expect(env.area.data['autoSyncResult:student-a']).toBeUndefined();
    });

    it.each(['disconnected', 'authorization required'])('does not sync when Google is %s', async (condition) => {
      const env = await prepare();
      if (condition === 'disconnected') await env.auth.disconnect();
      else env.identity.getAuthToken.mockRejectedValue(new Error('interaction required'));
      expect(await env.report()).toEqual({ ok: true });
      expect(env.writes()).toHaveLength(0);
      expect(await env.linking.get()).toEqual(env.destination);
      expect((await env.storage.getData())?.classes).toHaveLength(1);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({
        result: { ok: false, code: condition === 'disconnected' ? 'DISCONNECTED' : 'AUTHORIZATION_REQUIRED' },
      });
    });

    it('does not transfer classes after the student or Google account changes', async () => {
      const env = await prepare();
      await env.report(response, 'OTHER123');
      expect(env.writes()).toHaveLength(0);
      expect(await env.linking.get()).toBeNull();
      await env.linking.authorize(env.destination);
      env.setSub('student-b');
      await env.report();
      expect(env.writes()).toHaveLength(0);
      expect(await env.linking.get()).toBeNull();
    });

    it('rejects stale and empty classes without modifying Calendar', async () => {
      const env = await prepare();
      await env.report({ ...response, fetchedAt: '2026-12-07T11:00:00Z' });
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { code: 'STALE_CLASSES' } });
      await env.report({ ...response, classes: [] });
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { code: 'NO_CLASSES' } });
      expect(env.writes()).toHaveLength(0);
    });

    it('does not create a calendar without an explicit confirmation', async () => {
      const env = await prepare();
      await env.storage.saveCalendarAccount('student-a', {
        calendar: null, creationPending: true, lastResult: null, lastSuccessfulResult: null,
      });
      await env.report();
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { code: 'CONFIRM_CREATION' } });
      expect(env.fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toBe(false);
    });

    it('keeps recovered classes and records a Calendar failure', async () => {
      const env = await prepare();
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/events') && init?.method === 'POST' ? json({}, 400) : original(url, init));
      expect(await env.report()).toEqual({ ok: true });
      expect((await env.storage.getData())?.classes).toHaveLength(1);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { failed: 1 } } });
      expect((await env.storage.getCalendarAccount('student-a'))?.lastSuccessfulResult).toBeNull();
    });

    it('blocks classes when the active student changes before writing', async () => {
      const env = await prepare();
      env.sendMessage.mockImplementation(async () => ({ studentDocument: 'OTHER123' }));
      await env.report();
      expect(env.writes()).toHaveLength(0);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { code: 'CONTEXT_CHANGED' } });
    });

    it('uses deterministic ids and verifies an existing event rather than duplicating it', async () => {
      const env = await prepare();
      const original = env.fetchMock.getMockImplementation()!;
      let createdId = '';
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes('/events') && init?.method === 'POST') {
          const id = JSON.parse(String(init.body)).id as string;
          if (createdId) return json({}, 409);
          createdId = id;
          return json({ id });
        }
        if (String(url).includes('/events/') && init?.method === 'GET') {
          return json({ id: createdId, extendedProperties: { private: {
            managedBy: 'smart-calendar-sync', source: 'schoolpack', fingerprint: createdId,
          } } });
        }
        return original(url, init);
      });
      await env.report();
      await env.report();
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { alreadyExists: 1, created: 0 } } });
      expect(env.writes()).toHaveLength(2);
    });

    it('shares the manual sync lock and rejects another automatic fetch while syncing', async () => {
      const env = await prepare();
      const original = env.fetchMock.getMockImplementation()!;
      let release: () => void = () => {};
      let entered: () => void = () => {};
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes('/events') && init?.method === 'POST') {
          entered();
          await gate;
        }
        return original(url, init);
      });
      const automatic = env.report();
      await started;
      const manual = env.handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false }, popup);
      expect(await env.handler({ type: 'SMART_FETCH_STARTED' }, { ...tab, tab: { ...tab.tab, id: 2 } })).toEqual({ granted: false });
      release();
      expect(await automatic).toEqual({ ok: true });
      expect(await manual).toMatchObject({ ok: true });
      expect(env.writes()).toHaveLength(2);
      expect(env.sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(1);
    });
  });

  it('requires calendar creation confirmation even for an authorized destination', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    expect(await build().sync(false, false)).toMatchObject({ ok: false, code: 'CONFIRM_CREATION' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('creates only after confirmation, reuses the calendar and survives a worker restart', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    expect(await build().sync(false, true)).toMatchObject({ ok: false, code: 'CONFIRM_CREATION' });
    expect(await build().sync(true, true)).toMatchObject({ ok: true, result: { created: 1, nextClass: 'created' } });
    expect((await build().status()).lastSuccessfulResult).toMatchObject({ created: 1 });
    await build().sync(false, true);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toHaveLength(1);
  });

  it('does not retry an ambiguous calendar creation and requires confirmation again', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/calendars') && init?.method === 'POST') throw new Error('network');
      return original!(url, init);
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: false });
    expect(await build().sync(false, true)).toMatchObject({ ok: false, code: 'CONFIRM_CREATION' });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toHaveLength(1);
  });

  it('blocks stale data and account changes before touching Calendar', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, setSub, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    setSub('student-b');
    expect(await build().sync(true, true)).toMatchObject({ ok: false, code: 'REFRESH_FOR_ACCOUNT' });
    setSub('student-a');
    vi.setSystemTime(new Date(Date.parse(now) + 15 * 60_000 + 1));
    expect(await build().sync(true, true)).toMatchObject({ ok: false, code: 'STALE_CLASSES' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('handles 409 only when the private fingerprint matches and persists partial success', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    const second = { ...item, classNumber: '6', startTime: '2026-12-08T18:00:00-05:00', endTime: '2026-12-08T19:30:00-05:00' };
    const past = { ...item, startTime: '2026-12-06T18:00:00-05:00', endTime: '2026-12-06T19:30:00-05:00' };
    await storage.saveSuccess({ success: true, classes: [item, second, past], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    const firstId = (await mapCalendarEvent(item)).id;
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/events') && init?.method === 'POST') return json({ error: {} }, 409);
      if (String(url).includes('/events/') && init?.method === 'GET') {
        const id = String(url).split('/').pop();
        return json({ id, extendedProperties: { private: { managedBy: 'smart-calendar-sync', source: 'schoolpack', fingerprint: firstId } } });
      }
      return original!(url, init);
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: true, result: { alreadyExists: 1, failed: 1, skipped: 1, nextClass: 'alreadyExists' } });
    expect((await build().status()).lastResult).toMatchObject({ alreadyExists: 1, failed: 1 });
    expect((await build().status()).lastSuccessfulResult).toBeNull();
  });

  it('renews a rejected token once and verifies the subject with each token', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock, identity } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    const original = fetchMock.getMockImplementation();
    let rejected = false;
    fetchMock.mockImplementation(async (url, init) => {
      if (!rejected && String(url).endsWith('/calendars')) {
        rejected = true;
        return json({ error: {} }, 401);
      }
      return original!(url, init);
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: true });
    expect(identity.removeCachedAuthToken).toHaveBeenCalledTimes(1);
  });

  it('does not retry a rejected Calendar request for a different recovered account', async () => {
    const env = setup();
    await env.auth.connect();
    env.identity.removeCachedAuthToken.mockImplementation(async () => { env.setSub('student-b'); });
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) =>
      String(url).endsWith('/calendars') ? json({}, 401) : original(url, init));
    const calendar = new GoogleCalendarService(env.auth, env.storage);
    await expect(calendar.createCalendar('student-a')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(env.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/calendars'))).toHaveLength(1);
    expect(env.identity.removeCachedAuthToken).toHaveBeenCalledTimes(1);
  });

  it('attempts a Calendar request only once after recovering from 401', async () => {
    const env = setup();
    await env.auth.connect();
    const original = env.fetchMock.getMockImplementation()!;
    let requests = 0;
    env.fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/calendar/v3/calendars/')) {
        requests++;
        return json({}, requests === 1 ? 401 : 503);
      }
      return original(url, init);
    });
    await expect(new GoogleCalendarService(env.auth, env.storage).getCalendar('student-a', 'calendar'))
      .rejects.toMatchObject({ code: 'HTTP_503' });
    expect(requests).toBe(2);
    expect(env.identity.removeCachedAuthToken).toHaveBeenCalledTimes(1);
  });

  it.each([403, 429])('does not invalidate a token for Calendar HTTP %i', async (status) => {
    const env = setup();
    await env.auth.connect();
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) =>
      String(url).endsWith('/calendars') ? json({}, status) : original(url, init));
    await expect(new GoogleCalendarService(env.auth, env.storage).createCalendar('student-a'))
      .rejects.toMatchObject({ code: status === 429 ? 'RATE_LIMIT' : 'HTTP_403' });
    expect(env.identity.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(env.identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('does not invalidate a token for a Calendar network error', async () => {
    const env = setup();
    await env.auth.connect();
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/calendars')) throw new Error('network');
      return original(url, init);
    });
    await expect(new GoogleCalendarService(env.auth, env.storage).createCalendar('student-a'))
      .rejects.toMatchObject({ code: 'NETWORK' });
    expect(env.identity.removeCachedAuthToken).not.toHaveBeenCalled();
    expect(env.identity.clearAllCachedAuthTokens).not.toHaveBeenCalled();
  });

  it('shares concurrent synchronization and calendar creation', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    const sync = build();
    const [one, two] = await Promise.all([sync.sync(true, true), sync.sync(true, true)]);
    expect(one).toEqual(two);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toHaveLength(1);
  });

  it('does not replace an inaccessible stored calendar', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    await storage.saveCalendarAccount('student-a', {
      calendar: { id: 'existing/id', summary: 'Test' }, creationPending: false,
      lastResult: null, lastSuccessfulResult: null,
    });

    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/calendars/existing%2Fid')) return json({ error: {} }, 404);
      return original!(url, init);
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: false, code: 'HTTP_404' });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toHaveLength(0);
  });

  it('rejects a calendar whose account no longer has owner access', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    await build().sync(true, true);
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/users/me/calendarList/')) return json({ id: 'calendar@group.calendar.google.com', accessRole: 'writer' });
      return original!(url, init);
    });
    expect(await build().sync(false, true)).toMatchObject({ ok: false, code: 'CALENDAR_NOT_OWNED' });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toHaveLength(1);
  });

  it('requires confirmation if a previously stored calendar loses its identifier', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, area, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    area.data['googleCalendarAccount:student-a'] = {
      calendar: { summary: 'SMART – English Classes' }, creationPending: false,
      lastResult: null, lastSuccessfulResult: null,
    };
    expect(await build().sync(false, true)).toMatchObject({ ok: false, code: 'CONFIRM_CREATION' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('refuses to address the primary calendar', async () => {
    const { auth, storage, fetchMock } = setup();
    await auth.connect();
    const calendar = new GoogleCalendarService(auth, storage);
    await expect(calendar.getCalendar('student-a', 'primary')).rejects.toMatchObject({ code: 'INVALID_CALENDAR' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('retries a transient quota error for an idempotent event', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    const original = fetchMock.getMockImplementation();
    let first = true;
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/events') && init?.method === 'POST' && first) {
        first = false;
        return json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, 403);
      }
      return original!(url, init);
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: true, result: { created: 1 } });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toHaveLength(2);
  });

  it('does not report a later valid class as the next class when the first is invalid', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build } = setup();
    await auth.connect();
    const invalid = { ...item, campus: null };
    const later = { ...item, startTime: '2026-12-08T18:00:00-05:00', endTime: '2026-12-08T19:30:00-05:00' };
    await storage.saveSuccess({ success: true, classes: [invalid, later], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    expect(await build().sync(true, true)).toMatchObject({ ok: true, result: { created: 1, skipped: 1, nextClass: 'failed' } });
  });

  it('blocks synchronization if UserInfo or the reported scopes cannot establish identity', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, identity, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    fetchMock.mockImplementation(async () => json({}));
    expect(await build().sync(true, true)).toMatchObject({ ok: false, message: expect.stringContaining('identidad') });
    identity.getAuthToken.mockResolvedValue({ token: 'test-token', grantedScopes: [GOOGLE_CALENDAR_SCOPE] });
    expect(await build().sync(true, true)).toMatchObject({ ok: false, message: expect.stringContaining('permiso') });
  });

  it('does not disclose the previous account result if the account changes during synchronization', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock, setSub } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      const response = await original!(url, init);
      if (String(url).includes('/events') && init?.method === 'POST') setSub('student-b');
      return response;
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: false, code: 'ACCOUNT_CHANGED' });
    expect((await build().status()).lastResult).toBeNull();
    expect((await storage.getCalendarAccount('student-a'))?.lastResult).toMatchObject({ created: 1 });
  });

  it('renews a token rejected by UserInfo and never stores it', async () => {
    const { auth, area, fetchMock, identity } = setup();
    await auth.connect();
    const original = fetchMock.getMockImplementation();
    let first = true;
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/userinfo') && first) {
        first = false;
        return json({}, 401);
      }
      return original!(url, init);
    });
    expect((await auth.getIdentityContext()).sub).toBe('student-a');
    expect(identity.removeCachedAuthToken).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(area.data)).not.toContain('test-token');
  });

  it('accepts synchronization messages only from the popup', async () => {
    const { auth, storage, build } = setup();
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(),
      tabs: { query: async () => [], sendMessage: async () => undefined },
      extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const message = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false };
    expect(handler(message, { id: 'other', url: 'chrome-extension://ext/index.html' })).toBeUndefined();
    expect(handler(message, { id: 'ext', tab: { id: 1 }, url: 'chrome-extension://ext/index.html' })).toBeUndefined();
    expect(handler(message, { id: 'ext', url: 'chrome-extension://ext/other.html' })).toBeUndefined();
    expect(handler({ ...message, confirmDestination: 'yes' }, { id: 'ext', url: 'chrome-extension://ext/index.html' })).toBeUndefined();
  });

  it('associates a manual SchoolPack refresh only if the verified account is unchanged', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, setSub } = setup();
    await auth.connect();
    let changeAccount = false;
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(),
      tabs: {
        query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async () => {
          if (changeAccount) setSub('student-b');
          return { success: true, classes: [item], fetchedAt: now, skippedCount: 0 };
        },
      },
      extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    await handler({ type: 'GET_SMART_CLASSES' }, popup);
    expect(await storage.classesBelongTo('student-a', now)).toBe(true);
    changeAccount = true;
    await handler({ type: 'GET_SMART_CLASSES' }, popup);
    expect(await storage.classesBelongTo('student-b', now)).toBe(false);
  });

  it('refreshes automatically after manual and automatic retrieval, including unbound and stale data', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, linking, fetchMock } = setup();
    let activeClass = item;
    const sendMessage = vi.fn(async (_id: number, message: { type: string }) => message.type === 'GET_STUDENT_IDENTITY'
      ? { studentDocument: 'STUDENT123' }
      : { response: { success: true, classes: [activeClass], fetchedAt: now, skippedCount: 0 }, studentDocument: 'STUDENT123' });
    const phases: string[] = [];
    const makeHandler = () => createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: { query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }], sendMessage },
      extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/', syncProgress: (phase) => phases.push(phase),
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const tab = { id: 'ext', frameId: 0, tab: { id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' } };
    const sync = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false };
    let handler = makeHandler();
    const runSync = async () => {
      const result = await handler(sync, popup) as SyncResponse;
      return !result.ok && result.code === 'CONFIRM_DESTINATION'
        ? handler({ ...sync, confirmDestination: true }, popup) : result;
    };
    await handler({ type: 'GET_SMART_CLASSES' }, popup);
    expect(await storage.classesBelongTo('student-a', now)).toBe(false);
    await auth.connect();
    expect(await runSync()).toMatchObject({ ok: true, result: { created: 1 } });
    expect(await storage.classesBelongTo('student-a', now)).toBe(true);

    await handler({ type: 'GET_SMART_CLASSES' }, popup);
    expect(await storage.classesBelongTo('student-a', now)).toBe(true);
    expect(await runSync()).toMatchObject({ ok: true });

    await handler({ type: 'SMART_FETCH_STARTED' }, tab);
    await handler({ type: 'SMART_FETCH_COMPLETED', result: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: 'STUDENT123' }, tab);
    expect(await storage.classesBelongTo('student-a', now)).toBe(true);
    handler = makeHandler();
    expect(await runSync()).toMatchObject({ ok: true });

    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: '2026-12-07T11:00:00Z', skippedCount: 0 });
    activeClass = { ...item, classNumber: '22' };
    expect(await runSync()).toMatchObject({ ok: true });
    expect((await storage.getData())?.classes[0]?.classNumber).toBe('22');
    expect(phases).toEqual(expect.arrayContaining([
      'Verificando cuenta de Google...', 'Actualizando clases de SchoolPack...', 'Validando clases...',
      'Preparando calendario...', 'Sincronizando eventos...', 'Sincronización completada.',
    ]));
    expect(sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(7);
    expect(JSON.stringify(sendMessage.mock.calls)).not.toContain('test-token');
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toHaveLength(6);
  });

  it('re-fetches for a changed Google account and current student, and never writes when identity changes during retrieval', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, linking, setSub, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    let changeDuringFetch = false;
    const currentStudentClass = { ...item, classNumber: '33' };
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: {
        query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async (_id, message) => {
          if (message.type === 'GET_STUDENT_IDENTITY') return { studentDocument: 'STUDENT123' };
          if (changeDuringFetch) setSub('student-c');
          return { response: { success: true, classes: [currentStudentClass], fetchedAt: now, skippedCount: 0 }, studentDocument: 'STUDENT123' };
        },
      }, extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const sync = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false };
    setSub('student-b');
    expect(await handler(sync, popup)).toMatchObject({ code: 'CONFIRM_DESTINATION' });
    expect(await handler({ ...sync, confirmDestination: true }, popup)).toMatchObject({ ok: true });
    expect(await storage.classesBelongTo('student-b', now)).toBe(true);
    expect((await storage.getData())?.classes[0]?.classNumber).toBe('33');
    const writes = fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/calendar/v3/') && init?.method === 'POST').length;
    changeDuringFetch = true;
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'ACCOUNT_CHANGED' });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/calendar/v3/') && init?.method === 'POST')).toHaveLength(writes);
    expect(await storage.classesBelongTo('student-c', now)).toBe(false);
  });

  it('does not use old classes after retrieval or persistence fails', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, area, storage, build, linking, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    let noTab = true;
    let expired = true;
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: {
        query: async () => noTab ? [] : [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async () => expired
          ? { success: false, errorCode: 'SESSION_EXPIRED', errorMessage: 'Inicia sesión nuevamente en SchoolPack.', fetchedAt: now }
          : { success: true, classes: [item], fetchedAt: now, skippedCount: 0 },
      }, extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const sync = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false };
    const runSync = async () => handler(sync, popup);
    expect(await runSync()).toMatchObject({ ok: false, code: 'NO_SMART_TAB', message: expect.stringContaining('inicia sesión') });
    noTab = false;
    expect(await runSync()).toMatchObject({ ok: false, code: 'SESSION_EXPIRED', message: expect.stringContaining('Inicia sesión') });
    expired = false;
    const set = area.set;
    area.set = async (values) => {
      if ('smartClasses' in values) {
        await set({ ...values, smartClasses: { corrupt: true } });
      } else await set(values);
    };
    expect(await runSync()).toMatchObject({ ok: false, code: 'PERSISTENCE_ERROR' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('surfaces a failed UserInfo association even when classes were saved', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, fetchMock } = setup();
    await auth.connect();
    fetchMock.mockImplementation(async () => json({}));
    const handler = createBackgroundHandler({
      storage, googleAuth: auth,
      tabs: { query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async () => ({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 }) },
      extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    expect(await handler({ type: 'GET_SMART_CLASSES' }, { id: 'ext', url: 'chrome-extension://ext/index.html' }))
      .toMatchObject({ success: false, errorCode: 'GOOGLE_IDENTITY_UNAVAILABLE' });
    expect((await storage.getData())?.classes).toHaveLength(1);
    expect(await storage.hasClassOwner()).toBe(false);
  });

  it('requires a new confirmation when Google changes between the prompt and the retry', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, linking, setSub, fetchMock } = setup();
    await auth.connect();
    const sendMessage = vi.fn(async (_id: number, message: { type: string }) => message.type === 'GET_STUDENT_IDENTITY'
      ? { studentDocument: 'STUDENT123' }
      : { response: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: 'STUDENT123' });
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: { query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }], sendMessage },
      extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const sync = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false };
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
    setSub('student-b');
    expect(await handler({ ...sync, confirmDestination: true }, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
    expect(sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('shares an in-flight manual query with synchronization and prevents an automatic one', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, linking } = setup();
    await auth.connect();
    await linking.authorize({ googleSub: 'student-a', studentFingerprint: await linking.fingerprint('STUDENT123') });
    let finish: (value: unknown) => void = () => {};
    let started: () => void = () => {};
    const queryStarted = new Promise<void>((resolve) => { started = resolve; });
    const sendMessage = vi.fn((_id: number, message: { type: string }) => {
      if (message.type === 'GET_STUDENT_IDENTITY') return Promise.resolve({ studentDocument: 'STUDENT123' });
      started();
      return new Promise<unknown>((resolve) => { finish = resolve; });
    });
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: { query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }], sendMessage },
      extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const tab = { id: 'ext', frameId: 0, tab: { id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' } };
    const manual = handler({ type: 'GET_SMART_CLASSES' }, popup);
    await queryStarted;
    const sync = handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false }, popup);
    expect(await handler({ type: 'SMART_FETCH_STARTED' }, tab)).toEqual({ granted: false });
    finish({ response: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: 'STUDENT123' });
    expect(await manual).toMatchObject({ success: true });
    expect(await sync).toMatchObject({ ok: true });
    expect(sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(1);
  });

  it('persists destination consent, detects account changes and supports unlinking without deleting events', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, area, linking, setSub, fetchMock } = setup();
    await auth.connect();
    let student = 'FAKE12345';
    const makeHandler = () => {
      const restartedStorage = new StorageService(area);
      const restartedLinking = new AccountLinkingService(area);
      return createBackgroundHandler({
        storage: restartedStorage, googleAuth: auth, linking: restartedLinking,
        calendarSync: new GoogleCalendarSyncService(auth, new GoogleCalendarService(auth, restartedStorage), restartedStorage, restartedLinking),
        tabs: {
          query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
          sendMessage: async (_id, message) => message.type === 'GET_STUDENT_IDENTITY'
            ? { studentDocument: student }
            : { response: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: student },
        },
        extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
      });
    };
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const sync = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false };
    let handler = makeHandler();
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
    expect(await handler({ ...sync, confirmDestination: true }, popup)).toMatchObject({ ok: true });
    expect(JSON.stringify(area.data)).not.toContain('FAKE12345');
    expect(JSON.stringify(area.data)).not.toContain('test-token');
    handler = makeHandler();
    expect(await handler(sync, popup)).toMatchObject({ ok: true });

    const tab = { id: 'ext', frameId: 0, tab: { id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' } };
    const automatic = async () => {
      expect(await handler({ type: 'SMART_FETCH_STARTED' }, tab)).toEqual({ granted: true });
      expect(await handler({ type: 'SMART_FETCH_COMPLETED',
        result: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: student }, tab)).toEqual({ ok: true });
    };
    await automatic();
    expect(await linking.get()).not.toBeNull();
    student = 'FAKE67890';
    await automatic();
    expect(await linking.get()).toBeNull();
    const writes = fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST').length;
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toHaveLength(writes);
    expect(await handler({ ...sync, confirmDestination: true }, popup)).toMatchObject({ ok: true });
    expect(JSON.stringify(area.data)).not.toContain('FAKE67890');

    setSub('student-b');
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
    expect(await handler({ ...sync, confirmDestination: true }, popup)).toMatchObject({ ok: true });
    expect(await handler({ type: 'UNLINK_ACCOUNTS' }, popup)).toEqual({ ok: true });
    expect(await linking.get()).toBeNull();
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('invalidates authorization when the SchoolPack identity disappears or changes before writing', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, linking, fetchMock } = setup();
    await auth.connect();
    const fingerprint = await linking.fingerprint('FAKE12345');
    await linking.authorize({ googleSub: 'student-a', studentFingerprint: fingerprint });
    let student: string | null = null;
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: {
        query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async (_id, message) => message.type === 'GET_STUDENT_IDENTITY'
          ? { studentDocument: 'FAKE67890' }
          : { response: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: student },
      }, extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    const popup = { id: 'ext', url: 'chrome-extension://ext/index.html' };
    const sync = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false };
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'STUDENT_IDENTITY_UNAVAILABLE' });
    expect(await linking.get()).toBeNull();
    student = 'FAKE12345';
    await linking.authorize({ googleSub: 'student-a', studentFingerprint: fingerprint });
    expect(await handler(sync, popup)).toMatchObject({ ok: false, code: 'CONTEXT_CHANGED' });
    expect(await linking.get()).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('invalidates the previous destination even when the new student has no classes', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, linking } = setup();
    await auth.connect();
    await linking.authorize({ googleSub: 'student-a', studentFingerprint: await linking.fingerprint('FAKE12345') });
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, calendarSync: build(), linking,
      tabs: {
        query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async () => ({ response: { success: true, classes: [], fetchedAt: now, skippedCount: 0 }, studentDocument: 'FAKE67890' }),
      }, extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    expect(await handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false },
      { id: 'ext', url: 'chrome-extension://ext/index.html' })).toMatchObject({ ok: false, code: 'NO_CLASSES' });
    expect(await linking.get()).toBeNull();
    expect(await storage.hasClassOwner()).toBe(false);
  });

  it('invalidates the destination when a manual refresh observes another student', async () => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, linking } = setup();
    await auth.connect();
    await linking.authorize({ googleSub: 'student-a', studentFingerprint: await linking.fingerprint('FAKE12345') });
    const handler = createBackgroundHandler({
      storage, googleAuth: auth, linking,
      tabs: {
        query: async () => [{ id: 1, url: 'https://schoolpack.smart.edu.co/idiomas/home' }],
        sendMessage: async () => ({ response: { success: true, classes: [item], fetchedAt: now, skippedCount: 0 }, studentDocument: 'FAKE67890' }),
      }, extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    expect(await handler({ type: 'GET_SMART_CLASSES' }, { id: 'ext', url: 'chrome-extension://ext/index.html' }))
      .toMatchObject({ success: true });
    expect(await linking.get()).toBeNull();
  });
});
