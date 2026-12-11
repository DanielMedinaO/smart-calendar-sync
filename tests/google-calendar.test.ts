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
import { ScheduleRefreshCoordinator } from '../src/background/schedule-refresh-coordinator';
import { SchoolPackActionCorrelation } from '../src/background/schoolpack-action-correlation';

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
    if (target.includes('/users/me/calendarList/')) return json({ error: { errors: [{ reason: 'authError' }] } }, 401);
    if (target.includes('/events?maxResults=1&fields=accessRole') && init?.method === 'GET') return json({ accessRole: 'owner' });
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
        const destination = { googleSub: 'student-a', studentFingerprint: fingerprint };
        if (!await linking.matches(destination)) await linking.authorize(destination);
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

describe('managed event deletion transport', () => {
  it('sends an ETag-conditional DELETE and accepts only HTTP 204', async () => {
    const env = setup();
    await env.auth.connect();
    const event = await mapCalendarEvent(item);
    const context = 'a'.repeat(64);
    const existing = { id: event.id, status: 'confirmed', etag: '"v1"', recurringException: false,
      extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } };
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) => init?.method === 'DELETE'
      ? new Response(null, { status: 204 }) : original(url, init));
    const calendar = new GoogleCalendarService(env.auth, env.storage);
    await calendar.deleteManagedEvent('student-a', 'calendar@group.calendar.google.com', existing, context);
    const call = env.fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(call?.[0]).toContain(`/events/${event.id}`);
    expect(call?.[1]?.headers).toMatchObject({ 'If-Match': '"v1"' });
  });

  it('rejects unverifiable provenance and propagates an ETag conflict', async () => {
    const env = setup();
    await env.auth.connect();
    const event = await mapCalendarEvent(item);
    const context = 'a'.repeat(64);
    const existing = { id: event.id, status: 'confirmed', etag: '"v1"', recurringException: false,
      extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } };
    const calendar = new GoogleCalendarService(env.auth, env.storage);
    await expect(calendar.deleteManagedEvent('student-a', 'calendar', { ...existing, etag: undefined }, context))
      .rejects.toMatchObject({ code: 'EVENT_CONFLICT' });
    await expect(calendar.deleteManagedEvent('student-a', 'calendar', { ...existing, recurringException: true }, context))
      .rejects.toMatchObject({ code: 'EVENT_CONFLICT' });
    expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) => init?.method === 'DELETE'
      ? json({}, 412) : original(url, init));
    await expect(calendar.deleteManagedEvent('student-a', 'calendar', existing, context))
      .rejects.toMatchObject({ status: 412 });
  });
});

describe('Google Calendar sync', () => {
  it.each(['NO_CLASSES', 'NO_FUTURE_CLASSES'])('does not present a legacy %s automatic result as an error', async (code) => {
    const env = setup();
    await env.auth.connect();
    await env.storage.saveAutoSyncResult('student-a', { ok: false, code, message: 'Error anterior' });
    expect(await env.build().status()).toMatchObject({ error: null });
    await env.storage.saveAutoSyncResult('student-a', { ok: false, code: 'INCOMPLETE_CLASSES', message: 'Consulta incompleta' });
    expect(await env.build().status()).toMatchObject({ error: 'Consulta incompleta' });
  });

  it('handles a manual empty schedule without linking or creating a calendar', async () => {
    vi.setSystemTime(new Date(now));
    const env = setup();
    await env.auth.connect();
    const response = { success: true as const, classes: [], fetchedAt: now, skippedCount: 0 };
    await env.storage.saveSuccess(response, undefined, 'student-a');
    const sync = new GoogleCalendarSyncService(env.auth, new GoogleCalendarService(env.auth, env.storage), env.storage, env.linking);
    expect(await sync.sync(false, false, async () => ({
      response, studentFingerprint: 'a'.repeat(64), verifyStudent: async () => true,
    }))).toMatchObject({ ok: true, result: { noFutureClasses: true, calendarId: null } });
    expect(await env.linking.get()).toBeNull();
    expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/calendar/v3/'))).toBe(false);
  });

  it('does not record an empty schedule as successful when the session changes', async () => {
    vi.setSystemTime(new Date(now));
    const env = setup();
    await env.auth.connect();
    const destination = { googleSub: 'student-a', studentFingerprint: 'a'.repeat(64) };
    await env.linking.authorize(destination);
    const response = { success: true as const, classes: [], fetchedAt: now, skippedCount: 0 };
    await env.storage.saveSuccess(response, undefined, 'student-a');
    const sync = new GoogleCalendarSyncService(env.auth, new GoogleCalendarService(env.auth, env.storage), env.storage, env.linking);
    expect(await sync.sync(false, false, async () => ({
      response, studentFingerprint: destination.studentFingerprint, verifyStudent: async () => false,
    }))).toMatchObject({ ok: false, code: 'CONTEXT_CHANGED' });
    expect(await env.linking.get()).toBeNull();
    expect(await env.storage.getCalendarAccount('student-a')).toBeNull();
  });

  describe('restoring cancelled events', () => {
    async function prepare() {
      vi.setSystemTime(new Date(now));
      const env = setup();
      await env.auth.connect();
      const response = { success: true as const, classes: [item], fetchedAt: now, skippedCount: 0 };
      await env.storage.saveSuccess(response, undefined, 'student-a');
      const destination = { googleSub: 'student-a', studentFingerprint: 'a'.repeat(64) };
      await env.linking.authorize(destination);
      await env.storage.saveCalendarAccount('student-a', {
        calendar: { id: 'calendar@group.calendar.google.com', summary: 'SMART – English Classes' },
        creationPending: false, lastResult: null, lastSuccessfulResult: null,
      });
      const event = await mapCalendarEvent(item);
      event.extendedProperties.private.syncContext = (await env.linking.context(destination, true))!;
      const original = env.fetchMock.getMockImplementation()!;
      let existing: Record<string, unknown> = { id: event.id, status: 'cancelled', etag: '"v1"', extendedProperties: event.extendedProperties };
      let patchResponse: (body: Record<string, unknown>) => Response = (body) => json({ ...body, id: event.id });
      let onGet: () => Promise<void> = async () => {};
      env.fetchMock.mockImplementation(async (url, init) => {
        const target = String(url);
        if (target.includes('/events') && init?.method === 'POST') return json({}, 409);
        if (target.includes('/events/') && init?.method === 'GET') {
          await onGet();
          return json(existing);
        }
        if (target.includes('/events/') && init?.method === 'PATCH') {
          return patchResponse(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return original(url, init);
      });
      const refresh = async (): Promise<SyncFetchResult> => ({
        response, studentFingerprint: destination.studentFingerprint, verifyStudent: async () => true,
      });
      const sync = new GoogleCalendarSyncService(env.auth, new GoogleCalendarService(env.auth, env.storage), env.storage, env.linking);
      const patches = () => env.fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events/') && init?.method === 'PATCH');
      return { ...env, event, response, destination, sync, refresh, patches,
        setExisting: (value: Record<string, unknown>) => { existing = value; },
        setPatchResponse: (value: typeof patchResponse) => { patchResponse = value; },
        setOnGet: (value: typeof onGet) => { onGet = value; } };
    }

    it.each(['manual', 'automatic'])('restores with managed fields and reuses the same ID on the next %s sync', async (mode) => {
      const env = await prepare();
      const run = () => mode === 'manual' ? env.sync.sync(false, false, env.refresh) : env.sync.syncAutomatic(env.refresh);
      expect(await run()).toMatchObject({ ok: true, result: { restored: 1, created: 0, alreadyExists: 0, failed: 0, nextClass: 'restored' } });
      const [, init] = env.patches()[0]!;
      expect(init?.headers).toMatchObject({ 'If-Match': '"v1"' });
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ status: 'confirmed', summary: env.event.summary, start: env.event.start, end: env.event.end,
        location: env.event.location, description: env.event.description, reminders: env.event.reminders, extendedProperties: env.event.extendedProperties });
      expect(body).not.toHaveProperty('id');
      expect((await env.storage.getCalendarAccount('student-a'))?.lastSuccessfulResult).toMatchObject({ restored: 1 });
      env.setExisting({ ...env.event, status: 'confirmed', etag: '"v2"' });
      expect(await run()).toMatchObject({ ok: true, result: { restored: 0, alreadyExists: 1, created: 0 } });
      expect(env.patches()).toHaveLength(1);
      const posts = env.fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/events') && options?.method === 'POST');
      expect(posts.map(([, options]) => JSON.parse(String(options?.body)).id)).toEqual([env.event.id, env.event.id]);
    });

    it('requires explicit one-event confirmation to migrate a legacy event', async () => {
      const env = await prepare();
      const legacy = await mapCalendarEvent(item);
      env.setExisting({ ...legacy, status: 'cancelled', etag: '"v1"' });
      expect(await env.sync.syncAutomatic(env.refresh)).toMatchObject({ ok: false, code: 'LEGACY_CONFIRMATION_REQUIRED' });
      expect(env.patches()).toHaveLength(0);
      expect(await env.sync.sync(false, false, env.refresh, undefined, true)).toMatchObject({ ok: false, code: 'CONFIRM_LEGACY' });
      expect(env.patches()).toHaveLength(0);
      expect(await env.sync.sync(false, false, env.refresh, undefined, true)).toMatchObject({ ok: true, result: { restored: 1 } });
      expect(JSON.parse(String(env.patches()[0]?.[1]?.body)).extendedProperties.private.syncContext).toBe(env.event.extendedProperties.private.syncContext);
      env.setExisting({ ...env.event, status: 'cancelled', etag: '"v2"' });
      expect(await env.sync.syncAutomatic(env.refresh)).toMatchObject({ ok: true, result: { restored: 1 } });
    });

    it('requires new confirmation if a legacy event changes after the prompt or on 412', async () => {
      const env = await prepare();
      const legacy = await mapCalendarEvent(item);
      env.setExisting({ ...legacy, status: 'cancelled', etag: '"v1"' });
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: false, code: 'CONFIRM_LEGACY' });
      env.setExisting({ ...legacy, status: 'cancelled', etag: '"v2"' });
      expect(await env.sync.sync(false, false, env.refresh, undefined, true)).toMatchObject({ ok: false, code: 'CONFIRM_LEGACY' });
      expect(env.patches()).toHaveLength(0);
      env.setPatchResponse(() => {
        env.setExisting({ ...legacy, status: 'cancelled', etag: '"v3"' });
        return json({}, 412);
      });
      expect(await env.sync.sync(false, false, env.refresh, undefined, true)).toMatchObject({ ok: false, code: 'CONFIRM_LEGACY' });
      expect(env.patches()).toHaveLength(1);
    });

    it('blocks an event bound to a previous link, even when the student and account are unchanged', async () => {
      const env = await prepare();
      await env.linking.unlink();
      await env.linking.authorize(env.destination);
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true,
        result: { failed: 1, errors: [expect.stringContaining('EVENT_CONFLICT')] } });
      expect(env.patches()).toHaveLength(0);
    });

    it.each(['metadata', 'fingerprint', 'source', 'schema', 'exception', 'unknown status', 'id'])(
      'does not modify an unverifiable conflict: %s', async (variant) => {
        const env = await prepare();
        const properties = { ...env.event.extendedProperties.private };
        if (variant === 'fingerprint') properties.fingerprint = 'b'.repeat(64);
        if (variant === 'source') properties.source = 'other';
        if (variant === 'schema') properties.schemaVersion = '2';
        env.setExisting({ id: variant === 'id' ? 'different' : env.event.id,
          status: variant === 'unknown status' ? 'tentative' : 'cancelled',
          ...(variant === 'exception' ? { recurringEventId: 'parent' } : {}),
          ...(variant === 'metadata' ? {} : { extendedProperties: { private: properties } }) });
        const result = await env.sync.sync(false, false, env.refresh);
        expect(result).toMatchObject({ ok: true, result: { failed: 1, restored: 0, errors: [expect.stringContaining('EVENT_CONFLICT')] } });
        expect(env.patches()).toHaveLength(0);
        expect((await env.storage.getCalendarAccount('student-a'))?.lastSuccessfulResult).toBeNull();
      });

    it('does not restore with an incomplete SchoolPack query', async () => {
      const env = await prepare();
      const response = { ...env.response, skippedCount: 1 };
      expect(await env.sync.sync(false, false, async () => ({ ...await env.refresh(), response })))
        .toMatchObject({ ok: true, result: { failed: 1, errors: [expect.stringContaining('INCOMPLETE_CLASSES')] } });
      expect(env.patches()).toHaveLength(0);
    });

    it('does not attempt a restoration for a class absent from the fresh query', async () => {
      const env = await prepare();
      const response = { ...env.response, classes: [] };
      await env.storage.saveSuccess(response, undefined, 'student-a');
      expect(await env.sync.sync(false, false, async () => ({ ...await env.refresh(), response })))
        .toMatchObject({ ok: true, result: { noFutureClasses: true } });
      expect(env.patches()).toHaveLength(0);
      expect(env.fetchMock.mock.calls.some(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toBe(false);
    });

    it('restores without an If-Match header when Google supplies no ETag', async () => {
      const env = await prepare();
      env.setExisting({ ...env.event, status: 'cancelled' });
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true, result: { restored: 1 } });
      expect(env.patches()[0]?.[1]?.headers).not.toHaveProperty('If-Match');
    });

    it.each(['link', 'classes', 'age', 'account', 'calendar'])('rechecks %s immediately before restoration', async (change) => {
      const env = await prepare();
      env.setOnGet(async () => {
        if (change === 'link') await env.linking.unlink();
        if (change === 'classes') await env.storage.saveSuccess({ ...env.response, classes: [] }, undefined, 'student-a');
        if (change === 'age') vi.setSystemTime(new Date(Date.parse(now) + 15 * 60_000 + 1));
        if (change === 'account') env.setSub('student-b');
        if (change === 'calendar') await env.storage.saveCalendarAccount('student-a', {
          calendar: { id: 'other', summary: 'SMART' }, creationPending: false, lastResult: null, lastSuccessfulResult: null,
        });
      });
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: false,
        code: change === 'account' ? 'ACCOUNT_CHANGED' : 'CONTEXT_CHANGED' });
      expect(env.patches()).toHaveLength(0);
    });

    it('preserves Google rejection status and reason without OAuth recovery', async () => {
      const env = await prepare();
      env.setPatchResponse(() => json({ error: { errors: [{ reason: 'forbiddenForNonOrganizer' }] } }, 403));
      const result = await env.sync.sync(false, false, env.refresh);
      expect(result).toMatchObject({ ok: true, result: { failed: 1, restored: 0,
        errors: [expect.stringMatching(/HTTP_403.*HTTP 403, motivo: forbiddenForNonOrganizer/)] } });
      expect(env.identity.removeCachedAuthToken).not.toHaveBeenCalled();
      expect((await env.storage.getCalendarAccount('student-a'))?.lastSuccessfulResult).toBeNull();
    });

    it('does not count a patch response that does not confirm the managed fields', async () => {
      const env = await prepare();
      env.setPatchResponse((body) => json({ ...body, id: env.event.id, status: 'cancelled' }));
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true,
        result: { restored: 0, failed: 1, errors: [expect.stringContaining('RESTORE_UNVERIFIED')] } });
    });

    it('re-reads and revalidates after a 412 before retrying once with the new ETag', async () => {
      const env = await prepare();
      let attempts = 0;
      env.setPatchResponse((body) => {
        if (++attempts === 1) {
          env.setExisting({ ...env.event, status: 'cancelled', etag: '"v2"' });
          return json({ error: { errors: [{ reason: 'conditionNotMet' }] } }, 412);
        }
        return json({ ...body, id: env.event.id });
      });
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true, result: { restored: 1 } });
      expect(env.patches().map(([, init]) => (init?.headers as Record<string, string>)['If-Match'])).toEqual(['"v1"', '"v2"']);
    });

    it('does not retry a 412 when the new event no longer belongs to the extension', async () => {
      const env = await prepare();
      env.setPatchResponse(() => {
        env.setExisting({ id: env.event.id, status: 'cancelled' });
        return json({ error: { errors: [{ reason: 'conditionNotMet' }] } }, 412);
      });
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true,
        result: { failed: 1, errors: [expect.stringContaining('EVENT_CONFLICT')] } });
      expect(env.patches()).toHaveLength(1);
    });

    it('limits repeated ETag conflicts and preserves the HTTP reason', async () => {
      const env = await prepare();
      env.setPatchResponse(() => json({ error: { errors: [{ reason: 'conditionNotMet' }] } }, 412));
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true,
        result: { failed: 1, errors: [expect.stringMatching(/HTTP_412.*conditionNotMet/)] } });
      expect(env.patches()).toHaveLength(2);
      expect(env.identity.removeCachedAuthToken).not.toHaveBeenCalled();
    });

    it.each([404, 409, 410])('reports HTTP %s from restoration without OAuth recovery', async (status) => {
      const env = await prepare();
      env.setPatchResponse(() => json({ error: { errors: [{ reason: 'googleReason' }] } }, status));
      expect(await env.sync.sync(false, false, env.refresh)).toMatchObject({ ok: true, result: {
        failed: 1, errors: [expect.stringContaining(`HTTP_${status}`)],
      } });
      expect(env.patches()).toHaveLength(1);
      expect(env.identity.removeCachedAuthToken).not.toHaveBeenCalled();
    });
  });

  it('compares access-check tokens and redirects without exposing credentials or identifiers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = setup();
    await env.auth.connect();
    await env.storage.saveCalendarAccount('student-a', {
      calendar: { id: 'private-calendar', summary: 'SMART – English Classes' },
      creationPending: false, lastResult: null, lastSuccessfulResult: null,
    });
    let token = 'secret-token';
    env.identity.getAuthToken.mockImplementation(async () => ({
      token, grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE],
    }));
    env.identity.removeCachedAuthToken.mockImplementation(async () => { token = 'other-secret-token'; });
    const original = env.fetchMock.getMockImplementation()!;
    let checks = 0;
    env.fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/events?maxResults=1&fields=accessRole')) {
        checks++;
        const response = json({}, 401);
        Object.defineProperty(response, 'redirected', { value: checks === 1 });
        return response;
      }
      if (String(url).includes('/calendar/v3/calendars/')) return json({ id: 'private-calendar', summary: 'SMART – English Classes' });
      return original(url, init);
    });

    await expect(new GoogleCalendarService(env.auth, env.storage).ensureCalendarExists('student-a', false))
      .rejects.toMatchObject({ reason: 'CALENDAR_HTTP_401' });
    const logs = JSON.stringify(warn.mock.calls);
    expect(logs).toContain('CALENDAR_ACCESS_DIAGNOSTIC mismo_token_lectura=true redireccionada=true');
    expect(logs).toContain('CALENDAR_ACCESS_DIAGNOSTIC mismo_token_lectura=false redireccionada=false');
    expect(logs).not.toContain('secret-token');
    expect(logs).not.toContain('private-calendar');
    expect(logs).not.toContain('student-a');
    expect(checks).toBe(2);
    expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/users/me/calendarList/'))).toBe(false);
    expect(env.fetchMock.mock.calls.some(([url, init]) =>
      (String(url).endsWith('/calendars') && init?.method === 'POST') || init?.method === 'DELETE')).toBe(false);
    expect((await env.storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('private-calendar');
  });

  it.each([true, false])('logs sanitized 401 diagnostics when the retry uses the same token: %s', async (sameToken) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = setup();
    await env.auth.connect();
    let token = 'secret-token';
    env.identity.getAuthToken.mockImplementation(async () => ({
      token, grantedScopes: [GOOGLE_OPENID_SCOPE, GOOGLE_CALENDAR_SCOPE],
    }));
    env.identity.removeCachedAuthToken.mockImplementation(async () => {
      if (!sameToken) token = 'other-secret-token';
    });
    const original = env.fetchMock.getMockImplementation()!;
    let requests = 0;
    env.fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/calendar/v3/calendars/')) {
        requests++;
        return json({ error: { errors: [{ reason: requests === 1 ? 'authError' : 'private-data' }] } }, 401);
      }
      return original(url, init);
    });
    await expect(new GoogleCalendarService(env.auth, env.storage).getCalendar('student-a', 'private-calendar'))
      .rejects.toMatchObject({ reason: 'CALENDAR_HTTP_401' });
    const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(logs).toContain(`operacion=GET_CALENDAR mismo_token=${sameToken}`);
    expect(logs).toContain('operacion=GET_CALENDAR detalle=AUTH_ERROR');
    expect(logs).toContain('operacion=GET_CALENDAR detalle=OTHER');
    expect(logs).not.toContain('secret-token');
    expect(logs).not.toContain('private-calendar');
    expect(logs).not.toContain('private-data');
    expect(logs).not.toContain('student-a');
    expect(requests).toBe(2);
  });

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

    async function prepare(queued = true) {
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
      const buildHandler = () => {
        const sync = new GoogleCalendarSyncService(env.auth, new GoogleCalendarService(env.auth, env.storage), env.storage, env.linking);
        const handler = createBackgroundHandler({
          storage: env.storage, googleAuth: env.auth, calendarSync: sync, linking: env.linking,
          tabs: { query: async () => [{ id: 1, url: tab.tab.url }], sendMessage },
          getStudentFingerprint: async () => destination.studentFingerprint,
          extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
          ...(queued ? { queueStorage: env.area, alarms: { create: async () => {}, clear: async () => true } } : {}),
        });
        return { handler, sync };
      };
      const { handler, sync } = buildHandler();
      const report = async (result = response, studentDocument = 'STUDENT123') => {
        expect(await handler({ type: 'SMART_FETCH_STARTED' }, tab)).toEqual({ granted: true });
        return handler({ type: 'SMART_FETCH_COMPLETED', result, studentDocument }, tab);
      };
      const writes = () => env.fetchMock.mock.calls.filter(([url, init]) =>
        String(url).includes('/events') && init?.method === 'POST');
      return { ...env, destination, handler, sync, sendMessage, report, writes, buildHandler };
    }

    it('uses the persistent processor for manual and automatic synchronization', async () => {
      const env = await prepare(true);
      expect(await env.report()).toEqual({ ok: true });
      expect(env.writes()).toHaveLength(1);
      expect(env.sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(0);
      expect(env.area.data.syncQueue).toEqual([]);
      expect(await env.handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false }, popup))
        .toMatchObject({ ok: true });
      expect(env.sendMessage.mock.calls.filter(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toHaveLength(1);
      expect(env.area.data.syncQueue).toEqual([]);
    });

    it('persists a verified booking snapshot and queues Calendar synchronization without sending a document', async () => {
      const env = await prepare(true);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      expect(await env.handler.finishAutomatic(1, response, null, env.destination.studentFingerprint)).toBe(true);
      expect((await env.storage.getData())?.classes).toHaveLength(1);
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data.syncQueue).toEqual([]);
      expect(env.sendMessage).not.toHaveBeenCalled();
    });

    it('does not duplicate a class when a verified booking does not change the schedule', async () => {
      const env = await prepare(true);
      const original = env.fetchMock.getMockImplementation()!;
      let created: Record<string, unknown> | undefined;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes('/events') && init?.method === 'POST') {
          if (created) return json({}, 409);
          created = JSON.parse(String(init.body)) as Record<string, unknown>;
          return json({ id: created.id });
        }
        if (String(url).includes('/events/') && init?.method === 'GET' && created) {
          return json({ ...created, status: 'confirmed' });
        }
        return original(url, init);
      });
      for (let index = 0; index < 2; index++) {
        expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
        expect(await env.handler.finishAutomatic(1, response, null, env.destination.studentFingerprint)).toBe(true);
      }
      expect(env.area.data['autoSyncResult:student-a'])
        .toMatchObject({ result: { ok: true, result: { created: 0, alreadyExists: 1 } } });
    });

    it('persists a verified cancellation snapshot without deleting Calendar events', async () => {
      const env = await prepare(true);
      await env.storage.saveSuccess(response);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      expect(await env.handler.finishAutomatic(1, { ...response, classes: [] }, null, env.destination.studentFingerprint)).toBe(true);
      const cached = await env.handler({ type: 'GET_CACHED_SMART_CLASSES' }, popup);
      expect(cached).toMatchObject({ data: { classes: [] } });
      expect(env.area.data.syncQueue).toEqual([]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    });

    it('deletes only the selected event after a verified empty schedule', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes(`/events/${event.id}`) && init?.method === 'GET') {
          return json({ ...event, status: 'confirmed', etag: '"v1"',
            extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } });
        }
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        return original(url, init);
      });
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      expect(await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }])).toBe(true);
      const deletes = env.fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.[0]).toContain(`/events/${event.id}`);
      expect(deletes[0]?.[1]?.headers).toMatchObject({ 'If-Match': '"v1"' });
      expect(env.area.data.syncQueue).toEqual([]);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { deleted: 1 } } });
    });

    it('reconciles orphaned managed events on a verified sync without touching other events', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const active = await mapCalendarEvent(item);
      const orphan = await mapCalendarEvent({ ...item, startTime: '2026-12-08T18:00:00-05:00', endTime: '2026-12-08T19:30:00-05:00' });
      const foreign = await mapCalendarEvent({ ...item, startTime: '2026-12-09T18:00:00-05:00', endTime: '2026-12-09T19:30:00-05:00' });
      const withContext = (event: typeof orphan, value: string, etag: string) => ({ ...event, status: 'confirmed', etag,
        extendedProperties: { private: { ...event.extendedProperties.private, syncContext: value } } });
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes('/events?') && String(url).includes('privateExtendedProperty') && init?.method === 'GET') {
          return json({ items: [withContext(active, context, '"a"'), withContext(orphan, context, '"o"'),
            withContext(foreign, 'f'.repeat(64), '"f"'), { id: 'personal', status: 'confirmed', start: { dateTime: '2026-12-10T18:00:00-05:00' } }] });
        }
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        return original(url, init);
      });
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const current = { ...response, cancellationEvidence: true, queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, current, null, env.destination.studentFingerprint, async () => true);
      const deletes = env.fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.[0]).toContain(`/events/${orphan.id}`);
      expect(deletes[0]?.[1]?.headers).toMatchObject({ 'If-Match': '"o"' });
    });

    it('keeps the event when the selected class remains active', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const current = { ...response, cancellationEvidence: true, queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, current, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(env.area.data.syncQueue).toEqual([]);
    });

    it('retains a cancellation when the empty response is ambiguous', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: false,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'blocked', errorCode: 'CANCELLATION_UNVERIFIED',
        cancellations: [{ eventId: event.id }] }]);
    });

    it('does not acknowledge a cancellation if the authorized destination disappeared', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      await env.linking.unlink();
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      expect(await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }])).toBe(false);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    });

    it('retains a cancellation when the requested range does not cover it', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-11-01', to: '2026-12-01' } };
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'blocked', errorCode: 'CANCELLATION_UNVERIFIED' }]);
    });

    it('re-reads the event and ETag after a concurrent modification', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      let reads = 0;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes(`/events/${event.id}`) && init?.method === 'GET') {
          reads++;
          return json({ ...event, status: 'confirmed', etag: `"v${reads}"`,
            extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } });
        }
        if (init?.method === 'DELETE') return reads === 1 ? json({}, 412) : new Response(null, { status: 204 });
        return original(url, init);
      });
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      const deletes = env.fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
      expect(deletes.map(([, init]) => (init?.headers as Record<string, string>)['If-Match'])).toEqual(['"v1"', '"v2"']);
    });

    it('never deletes an event from another link', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes(`/events/${event.id}`) && init?.method === 'GET') {
          return json({ ...event, status: 'confirmed', etag: '"v1"',
            extendedProperties: { private: { ...event.extendedProperties.private, syncContext: 'b'.repeat(64) } } });
        }
        return original(url, init);
      });
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'failed', errorCode: 'EVENT_CONFLICT' }]);
    });

    it('stops if a new schedule invalidation occurs after event lookup', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      let valid = true;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes(`/events/${event.id}`) && init?.method === 'GET') {
          valid = false;
          return json({ ...event, status: 'confirmed', etag: '"v1"',
            extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } });
        }
        return original(url, init);
      });
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => valid,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'blocked', errorCode: 'CONTEXT_CHANGED' }]);
    });

    it('stops before deletion if the Google account changes after event lookup', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes(`/events/${event.id}`) && init?.method === 'GET') {
          env.setSub('different-account');
          return json({ ...event, status: 'confirmed', etag: '"v1"',
            extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } });
        }
        return original(url, init);
      });
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'blocked', errorCode: 'CONTEXT_CHANGED' }]);
    });

    it('retries a transient DELETE after a worker restart with a fresh schedule', async () => {
      const env = await prepare();
      const context = (await env.linking.context(env.destination, true))!;
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      let attempts = 0;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes(`/events/${event.id}`) && init?.method === 'GET') {
          return json({ ...event, status: 'confirmed', etag: '"v1"',
            extendedProperties: { private: { ...event.extendedProperties.private, syncContext: context } } });
        }
        if (init?.method === 'DELETE') {
          attempts++;
          return attempts === 1 ? json({}, 503) : new Response(null, { status: 204 });
        }
        return original(url, init);
      });
      const empty = { ...response, classes: [], cancellationEvidence: true,
        queryRange: { from: '2026-12-01', to: '2027-01-01' } };
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      await env.handler.finishAutomatic(1, empty, null, env.destination.studentFingerprint, async () => true,
        [{ eventId: event.id, startMs: Date.parse(item.startTime), context }]);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'retry', cancellations: [{ eventId: event.id }] }]);
      vi.setSystemTime(Date.now() + 60_001);
      env.sendMessage.mockImplementation(async (_id, message) => message.type === 'GET_STUDENT_IDENTITY'
        ? { studentDocument: 'STUDENT123' }
        : { response: { ...empty, fetchedAt: new Date().toISOString() }, studentDocument: 'STUDENT123' });
      const restarted = env.buildHandler();
      await restarted.handler.queue!.wake();
      expect(attempts).toBe(2);
      expect(env.area.data.syncQueue).toEqual([]);
    });

    it('does not replace the snapshot when the action context changes before persistence', async () => {
      const env = await prepare(true);
      await env.storage.saveSuccess(response);
      expect(await env.handler.startAutomatic(1)).toEqual({ granted: true });
      const changed = { ...response, classes: [] };
      expect(await env.handler.finishAutomatic(1, changed, null, env.destination.studentFingerprint, async () => false)).toBe(false);
      expect((await env.storage.getData())?.classes).toHaveLength(1);
      expect(env.writes()).toHaveLength(0);
    });

    it.each([
      ['BOOKING', 'POSSIBLE_BOOKING'],
      ['CANCELLATION', 'CANCELLATION'],
    ] as const)('runs the shared recovery and existing queue for a correlated %s', async (action, observed) => {
      const env = await prepare(true);
      vi.stubGlobal('chrome', { alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => true) } });
      const context = { fingerprint: env.destination.studentFingerprint, documentToken: crypto.randomUUID() };
      if (action === 'CANCELLATION') await env.storage.saveSuccess(response);
      const updated = action === 'CANCELLATION' ? { ...response, classes: [] } : response;
      const coordinator = new ScheduleRefreshCoordinator(env.area, chrome.alarms, async (entry, current) => {
        expect(entry.tabId).toBe(1);
        if (!await current()) return 'blocked';
        if (!(await env.handler.startAutomatic(1)).granted) return 'blocked';
        return await env.handler.finishAutomatic(1, updated, null, context.fingerprint) ? 'success' : 'failed';
      });
      const correlation = new SchoolPackActionCorrelation(async () => context, Date.now,
        (tabId, matched) => coordinator.invalidate(tabId, matched));
      await correlation.intent(1, { type: 'SCHOOLPACK_ACTION_INTENT', action, timeStamp: Date.now() }, 2, 'iframe-document', context);
      await correlation.completed({ action: observed, tabId: 1, frameId: 3, timeStamp: Date.now() });
      vi.setSystemTime(Date.now() + 1001);
      await coordinator.process();
      expect(await env.handler({ type: 'GET_CACHED_SMART_CLASSES' }, popup))
        .toMatchObject({ data: { classes: action === 'BOOKING' ? [expect.objectContaining({ id: item.id })] : [] } });
      expect(env.area.data.syncQueue).toEqual([]);
      expect(env.writes()).toHaveLength(action === 'BOOKING' ? 1 : 0);
      expect(env.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    });

    it('recovers a legacy empty-schedule failure even after the destination is unlinked', async () => {
      const env = await prepare();
      const context = await env.linking.context(env.destination, true);
      await env.area.set({ syncQueue: [{ id: crypto.randomUUID(), context, state: 'failed',
        attempts: 1, nextAttemptAt: null, errorCode: 'NO_FUTURE_CLASSES' }] });
      await env.storage.saveAutoSyncResult('student-a', { ok: false, code: 'NO_FUTURE_CLASSES', message: 'No hay clases futuras.' });
      await env.linking.unlink();
      await env.handler.queue!.recover();
      expect(await env.handler({ type: 'GET_QUEUE_DIAGNOSTICS' }, popup)).toMatchObject({ counts: { failed: 0 } });
      expect(await env.handler({ type: 'GET_GOOGLE_CALENDAR_STATUS' }, popup)).toMatchObject({ linked: false, error: null });
      expect(env.area.data.syncQueue).toEqual([]);
    });

    it('reports the active unlinked context separately from a failed previous destination', async () => {
      const env = await prepare();
      const context = await env.linking.context(env.destination, true);
      await env.linking.unlink();
      await env.area.set({ syncQueue: [
        { id: crypto.randomUUID(), context, state: 'failed', attempts: 1, nextAttemptAt: null, errorCode: 'EVENT_SYNC_FAILED' },
        { id: crypto.randomUUID(), context: null, state: 'blocked', attempts: 1, nextAttemptAt: null, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE' },
      ] });
      expect(await env.handler({ type: 'GET_QUEUE_DIAGNOSTICS' }, popup)).toMatchObject({
        counts: { failed: 1, blocked: 1 },
        current: { counts: { failed: 0, blocked: 1 }, errorCode: 'CONTENT_SCRIPT_UNAVAILABLE' },
      });
      expect(await env.handler({ type: 'GET_GOOGLE_CALENDAR_STATUS' }, popup)).toMatchObject({
        linked: false, error: 'La sincronización necesita tu atención.',
      });
    });

    it.each([
      ['empty', []],
      ['past', [{ ...item, startTime: '2026-12-06T18:00:00-05:00', endTime: '2026-12-06T19:30:00-05:00' }]],
    ])('treats a %s schedule as a successful no-op and clears the previous queue failure', async (_label, classes) => {
      const env = await prepare();
      const errorLog = vi.spyOn(console, 'error');
      await env.report({ ...response, classes: [], skippedCount: 1 });
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'failed', errorCode: 'INCOMPLETE_CLASSES' }]);
      errorLog.mockClear();
      await env.report({ ...response, classes });
      expect(env.area.data.syncQueue).toEqual([]);
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { noFutureClasses: true } } });
      expect(await env.sync.status()).toMatchObject({ error: null, lastSuccessfulResult: { noFutureClasses: true } });
      expect(env.writes()).toHaveLength(0);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('does not treat invalid future classes as an empty schedule', async () => {
      const env = await prepare();
      await env.report({ ...response, classes: [{ ...item, campus: null }] });
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'failed', errorCode: 'INCOMPLETE_CLASSES' }]);
      expect(env.writes()).toHaveLength(0);
    });

    it('requires explicit destination confirmation through the queued manual flow', async () => {
      const env = await prepare(true);
      await env.linking.unlink();
      const message = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false };
      expect(await env.handler(message, popup)).toMatchObject({ ok: false, code: 'CONFIRM_DESTINATION' });
      expect(env.writes()).toHaveLength(0);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'blocked', errorCode: 'CONFIRM_DESTINATION' }]);
      expect(await env.handler({ ...message, confirmDestination: true }, popup)).toMatchObject({ ok: true });
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data.syncQueue).toEqual([]);
    });

    it('retries a transient event failure after a worker restart using the existing sync safeguards', async () => {
      const env = await prepare(true);
      const original = env.fetchMock.getMockImplementation()!;
      let limited = true;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (limited && String(url).includes('/events') && init?.method === 'POST') {
          limited = false;
          return new Response('{}', { status: 429, headers: { 'Retry-After': '60' } });
        }
        return original(url, init);
      });
      await env.report();
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'retry', errorCode: 'RATE_LIMIT', attempts: 1 }]);
      expect(await env.handler({ type: 'GET_GOOGLE_CALENDAR_STATUS' }, popup))
        .toMatchObject({ error: 'Hay una sincronización pendiente de reintento.' });
      vi.setSystemTime(new Date(Date.parse(now) + 60_000));
      const restarted = env.buildHandler().handler;
      await restarted.queue!.wake();
      expect(env.area.data.syncQueue).toEqual([]);
      expect(env.writes()).toHaveLength(2);
      expect(env.sendMessage.mock.calls.some(([, message]) => message.type === 'FETCH_SMART_CLASSES')).toBe(true);
    });

    it('does not send further events after a transient rate limit', async () => {
      const env = await prepare(true);
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/events') && init?.method === 'POST'
          ? new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }) : original(url, init));
      await env.report({ ...response, classes: [item, { ...item, classNumber: '6', startTime: '2026-12-08T18:00:00-05:00',
        endTime: '2026-12-08T19:30:00-05:00' }] });
      expect(env.writes()).toHaveLength(1);
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'retry', errorCode: 'RATE_LIMIT' }]);
    });

    it('blocks a recovered job if the destination was unlinked and reauthorized', async () => {
      const env = await prepare(true);
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/events') && init?.method === 'POST'
          ? new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }) : original(url, init));
      await env.report();
      await env.linking.unlink();
      await env.linking.authorize(env.destination);
      vi.setSystemTime(new Date(Date.parse(now) + 60_000));
      const restarted = env.buildHandler().handler;
      await restarted.queue!.wake();
      expect(env.area.data.syncQueue).toMatchObject([{ state: 'blocked', errorCode: 'CONTEXT_CHANGED' }]);
      expect(env.writes()).toHaveLength(1);
    });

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
      expect(env.fetchMock.mock.calls.filter(([url, init]) =>
        String(url).endsWith('/calendars/calendar%40group.calendar.google.com/events?maxResults=1&fields=accessRole') && init?.method === 'GET')).toHaveLength(1);
      expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/users/me/calendarList/'))).toBe(false);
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
      expect(env.fetchMock.mock.calls.filter(([url, init]) =>
        String(url).endsWith('/calendars/calendar%40group.calendar.google.com/events?maxResults=1&fields=accessRole') && init?.method === 'GET')).toHaveLength(1);
      expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/users/me/calendarList/'))).toBe(false);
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

    it('rejects stale classes and accepts empty classes without modifying Calendar', async () => {
      const env = await prepare();
      await env.report({ ...response, fetchedAt: '2026-12-07T11:00:00Z' });
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { code: 'STALE_CLASSES' } });
      await env.report({ ...response, classes: [] });
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { noFutureClasses: true } } });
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
          return json({ id: createdId, status: 'confirmed', extendedProperties: { private: {
            managedBy: 'smart-calendar-sync', source: 'schoolpack', fingerprint: createdId, schemaVersion: '1',
          } } });
        }
        return original(url, init);
      });
      await env.report();
      await env.report();
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { alreadyExists: 1, created: 0 } } });
      expect(env.writes()).toHaveLength(2);
      expect(env.fetchMock.mock.calls.filter(([url]) => String(url).includes('/events?maxResults=1&fields=accessRole'))).toHaveLength(2);
      expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/users/me/calendarList/'))).toBe(false);
    });

    it.each(['manual', 'automatic'])('restores a cancelled event through the %s background flow', async (mode) => {
      const env = await prepare();
      const event = await mapCalendarEvent(item);
      event.extendedProperties.private.syncContext = (await env.linking.context(env.destination, true))!;
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes('/events') && init?.method === 'POST') return json({}, 409);
        if (String(url).includes('/events/') && init?.method === 'GET') return json({ ...event, status: 'cancelled', etag: '"v1"' });
        if (String(url).includes('/events/') && init?.method === 'PATCH') return json({ ...JSON.parse(String(init.body)), id: event.id });
        return original(url, init);
      });
      if (mode === 'automatic') {
        expect(await env.report()).toEqual({ ok: true });
        expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: true, result: { restored: 1 } } });
      } else {
        expect(await env.handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false }, popup))
          .toMatchObject({ ok: true, result: { restored: 1 } });
      }
      expect((await env.storage.getCalendarAccount('student-a'))?.lastSuccessfulResult).toMatchObject({ restored: 1 });
    });

    it('requires manual confirmation after an automatic legacy conflict and migrates via the background', async () => {
      const env = await prepare();
      const event = await mapCalendarEvent(item);
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => {
        if (String(url).includes('/events') && init?.method === 'POST') return json({}, 409);
        if (String(url).includes('/events/') && init?.method === 'GET') return json({ ...event, status: 'cancelled', etag: '"v1"' });
        if (String(url).includes('/events/') && init?.method === 'PATCH') return json({ ...JSON.parse(String(init.body)), id: event.id });
        return original(url, init);
      });
      await env.report();
      expect(env.area.data['autoSyncResult:student-a']).toMatchObject({ result: { ok: false, code: 'LEGACY_CONFIRMATION_REQUIRED' } });
      const request = { type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: false, confirmDestination: false };
      expect(await env.handler(request, popup)).toMatchObject({ ok: false, code: 'CONFIRM_LEGACY' });
      expect(await env.handler({ ...request, confirmLegacy: true }, popup)).toMatchObject({ ok: true, result: { restored: 1 } });
      const patches = env.fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events/') && init?.method === 'PATCH');
      expect(patches).toHaveLength(1);
      expect(JSON.parse(String(patches[0]?.[1]?.body)).extendedProperties.private.syncContext).toMatch(/^[a-f0-9]{64}$/);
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
    const creation = fetchMock.mock.calls.find(([url, init]) => String(url).includes('/events') && init?.method === 'POST');
    const properties = JSON.parse(String(creation?.[1]?.body)).extendedProperties.private;
    expect(properties.syncContext).toMatch(/^[a-f0-9]{64}$/);
    expect(properties.syncContext).not.toContain('student-a');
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
        return json({ id, status: 'confirmed', extendedProperties: { private: { managedBy: 'smart-calendar-sync', source: 'schoolpack', fingerprint: firstId, schemaVersion: '1' } } });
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

  it.each([
    ['90', 90_000],
    ['Mon, 07 Dec 2026 12:02:00 GMT', 120_000],
    ['Mon, 07 Dec 2026 11:59:00 GMT', 0],
  ])('propagates Retry-After %s without an early retry', async (header, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const env = setup();
    await env.auth.connect();
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/calendar/v3/calendars/')) {
        return new Response(JSON.stringify({ error: {} }), { status: 429, headers: { 'Retry-After': header } });
      }
      return original(url, init);
    });
    await expect(new GoogleCalendarService(env.auth, env.storage).getCalendar('student-a', 'calendar'))
      .rejects.toMatchObject({ code: 'RATE_LIMIT', retryAfterMs: expected });
    expect(env.fetchMock.mock.calls.filter(([url]) => String(url).includes('/calendar/v3/calendars/'))).toHaveLength(1);
  });

  it.each(['invalid', '-1', '1.5', '999999999999999999999'])(
    'does not interpret invalid Retry-After %s as a delay',
    async (header) => {
      const env = setup();
      await env.auth.connect();
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => String(url).endsWith('/calendars')
        ? new Response('{}', { status: 429, headers: { 'Retry-After': header } }) : original(url, init));
      await expect(new GoogleCalendarService(env.auth, env.storage).createCalendar('student-a'))
        .rejects.toMatchObject({ code: 'RATE_LIMIT', retryAfterMs: undefined });
    },
  );

  it.each(['dailyLimitExceeded', 'quotaExceeded', 'insufficientPermissions'])(
    'does not retry a permanent 403 reason %s',
    async (reason) => {
      const env = setup();
      await env.auth.connect();
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) => String(url).includes('/calendar/v3/calendars/')
        ? json({ error: { errors: [{ reason }] } }, 403) : original(url, init));
      await expect(new GoogleCalendarService(env.auth, env.storage).getCalendar('student-a', 'calendar'))
        .rejects.toMatchObject({ code: 'HTTP_403', reason });
      expect(env.fetchMock.mock.calls.filter(([url]) => String(url).includes('/calendar/v3/calendars/'))).toHaveLength(1);
    },
  );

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

  it.each([{ accessRole: 'owner' }, { accessRole: 'owner', items: [] }])(
    'accepts an owner Events.list response, including an empty calendar: %j', async (access) => {
      const env = setup();
      await env.auth.connect();
      await env.storage.saveCalendarAccount('student-a', {
        calendar: { id: 'calendar@group.calendar.google.com', summary: 'Test' }, creationPending: false,
        lastResult: null, lastSuccessfulResult: null,
      });
      const original = env.fetchMock.getMockImplementation()!;
      env.fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/events?maxResults=1&fields=accessRole') ? json(access) : original(url, init));
      await expect(new GoogleCalendarService(env.auth, env.storage).ensureCalendarExists('student-a', false))
        .resolves.toMatchObject({ id: 'calendar@group.calendar.google.com' });
      expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/users/me/calendarList/'))).toBe(false);
    },
  );

  it.each([{ accessRole: 'reader' }, { accessRole: 'writer' }, {}])('rejects access without the owner role: %j', async (access) => {
    vi.setSystemTime(new Date(now));
    const { auth, storage, build, fetchMock } = setup();
    await auth.connect();
    await storage.saveSuccess({ success: true, classes: [item], fetchedAt: now, skippedCount: 0 });
    await bindClasses(storage);
    await build().sync(true, true);
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/events?maxResults=1&fields=accessRole')) return json(access);
      return original!(url, init);
    });
    expect(await build().sync(true, true)).toMatchObject({ ok: false, code: 'CALENDAR_NOT_OWNED' });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes('/events') && init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toHaveLength(1);
    expect((await storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('calendar@group.calendar.google.com');
  });

  it('rejects an unexpected calendar ID before checking access or writing', async () => {
    const env = setup();
    await env.auth.connect();
    await env.storage.saveCalendarAccount('student-a', {
      calendar: { id: 'expected/id', summary: 'Test' }, creationPending: false,
      lastResult: null, lastSuccessfulResult: null,
    });
    await expect(new GoogleCalendarService(env.auth, env.storage).ensureCalendarExists('student-a', true))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/events'))).toBe(false);
    expect(env.fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toBe(false);
    expect((await env.storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('expected/id');
  });

  it('rejects an account change between calendar lookup and access verification', async () => {
    const env = setup();
    await env.auth.connect();
    await env.storage.saveCalendarAccount('student-a', {
      calendar: { id: 'calendar@group.calendar.google.com', summary: 'Test' }, creationPending: false,
      lastResult: null, lastSuccessfulResult: null,
    });
    const original = env.fetchMock.getMockImplementation()!;
    env.fetchMock.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (String(url).includes('/calendar/v3/calendars/')) env.setSub('student-b');
      return response;
    });
    await expect(new GoogleCalendarService(env.auth, env.storage).ensureCalendarExists('student-a', true))
      .rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(env.fetchMock.mock.calls.some(([url]) => String(url).includes('/events'))).toBe(false);
    expect(env.fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/calendars') && init?.method === 'POST')).toBe(false);
    expect((await env.storage.getCalendarAccount('student-a'))?.calendar?.id).toBe('calendar@group.calendar.google.com');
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
        sendMessage: async (_id, message) => message.type === 'GET_STUDENT_IDENTITY' ? { studentDocument: 'FAKE67890' } :
          { response: { success: true, classes: [], fetchedAt: now, skippedCount: 0 }, studentDocument: 'FAKE67890' },
      }, extensionId: 'ext', extensionBaseUrl: 'chrome-extension://ext/',
    });
    expect(await handler({ type: 'SYNC_GOOGLE_CALENDAR', confirmCreation: true, confirmDestination: false },
      { id: 'ext', url: 'chrome-extension://ext/index.html' })).toMatchObject({ ok: true, result: { noFutureClasses: true } });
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
