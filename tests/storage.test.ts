import { describe, expect, it } from 'vitest';
import type { SmartClassesFailure, SmartClassesSuccess } from '../src/models/messages';
import type { SmartClass } from '../src/models/smart-class.model';
import type { StoredSmartData } from '../src/models/storage.model';
import { createFakeArea } from './fixtures/fake-storage';
import {
  FETCH_LEASE_MS,
  StoragePersistenceError,
  StorageService,
  isFetchInProgress,
} from '../src/services/storage.service';

const CLASS: SmartClass = {
  id: '21',
  name: 'INGA1',
  level: 'INGA1',
  classNumber: '17',
  group: null,
  campus: 'GUACARI',
  classroom: null,
  virtualLink: "https://example.test/private-class-link",
  startTime: '2026-12-07T18:00:00-05:00',
  endTime: '2026-12-07T19:30:00-05:00',
  durationMinutes: 90,
  notes: 'Nivel: INGA1 - Grupo: Por asignar',
};

const success = (classes: SmartClass[], fetchedAt = '2026-12-05T15:00:00.000Z'): SmartClassesSuccess => ({
  success: true,
  classes,
  fetchedAt,
  skippedCount: 0,
});
const failure: SmartClassesFailure = {
  success: false,
  errorCode: 'SESSION_EXPIRED',
  errorMessage: 'expired',
  fetchedAt: '2026-12-06T15:00:00.000Z',
};

describe('StorageService', () => {
  it('reads legacy Calendar results with a zero restored count', async () => {
    const area = createFakeArea();
    const result = { created: 1, alreadyExists: 0, failed: 0, skipped: 0, syncedAt: '2026-12-05T15:00:00Z',
      calendarId: 'calendar', nextClass: 'created', errors: [] };
    area.data['googleCalendarAccount:user'] = { calendar: { id: 'calendar', summary: 'SMART' },
      creationPending: false, lastResult: result, lastSuccessfulResult: result };
    area.data['autoSyncResult:user'] = { at: result.syncedAt, result: { ok: true, result } };
    const storage = new StorageService(area);
    expect(await storage.getCalendarAccount('user')).toMatchObject({ lastResult: { restored: 0 }, lastSuccessfulResult: { restored: 0 } });
    expect(await storage.getAutoSyncResult('user')).toMatchObject({ result: { result: { restored: 0 } } });
  });

  it('persists the classes with schema version, range and timestamps, without notes', async () => {
    const area = createFakeArea();
    await new StorageService(area).saveSuccess(success([CLASS]));

    const data = await new StorageService(area).getData();
    expect(data).toMatchObject({
      schemaVersion: 1,
      fetchedAt: '2026-12-05T15:00:00.000Z',
      lastSuccessfulFetch: '2026-12-05T15:00:00.000Z',
      queryRange: { from: '2026-12-01', to: '2027-01-01' },
    });
    expect(data?.classes).toHaveLength(1);
    expect(JSON.stringify(area.data)).not.toContain('Por asignar');
    expect(JSON.stringify(area.data)).not.toContain('private-class-link');
  });

  it('removes legacy virtual links without invalidating the cached class owner', async () => {
    const area = createFakeArea();
    const storage = new StorageService(area);
    const initial = success([CLASS]);
    await storage.saveSuccess(initial, undefined, 'google-account');
    const data = (await storage.getData())!;
    area.data.smartClasses = { ...data, classes: [{ ...data.classes[0], virtualLink: CLASS.virtualLink }] };

    await storage.removeLegacyClassLinks();

    expect(area.data.smartClasses).toEqual(data);
    expect(await storage.classesBelongTo('google-account', initial.fetchedAt)).toBe(true);
  });

  it('recovers the data with a brand-new instance, as after a service worker restart', async () => {
    const area = createFakeArea();
    await new StorageService(area).saveSuccess(success([CLASS]));
    const restarted = new StorageService(area);
    expect((await restarted.getData())?.classes[0]?.id).toBe('21');
  });

  it('keeps the stored classes when a fetch fails, and records the error', async () => {
    const area = createFakeArea();
    const storage = new StorageService(area);
    await storage.saveSuccess(success([CLASS]));
    await storage.saveFailure(failure);

    expect((await storage.getData())?.classes).toHaveLength(1);
    expect((await storage.getFetchState()).lastError).toMatchObject({ errorCode: 'SESSION_EXPIRED' });
  });

  it('distinguishes a valid empty result from a failure', async () => {
    const storage = new StorageService(createFakeArea());
    await storage.saveFailure(failure);
    expect(await storage.getData()).toBeNull();

    await storage.saveSuccess(success([]));
    expect((await storage.getData())?.classes).toEqual([]);
    expect((await storage.getFetchState()).lastError).toBeNull();
  });

  it('ignores corrupt or other-version data', async () => {
    const area = createFakeArea();
    area.data.smartClasses = { schemaVersion: 99, classes: [] };
    area.data.smartFetchState = 'garbage';
    const storage = new StorageService(area);
    expect(await storage.getData()).toBeNull();
    expect((await storage.getFetchState()).status).toBe('idle');
  });

  it('clears the classes and the fetch state', async () => {
    const area = createFakeArea();
    const storage = new StorageService(area);
    await storage.saveSuccess(success([CLASS]));
    await storage.clear();
    expect(area.data).toEqual({});
  });
});

describe('save verification', () => {
  it('associates the owner when stored class keys are reordered but rejects changed classes', async () => {
    const area = createFakeArea();
    const storage = new StorageService(area);
    const result = success([CLASS]);
    await storage.saveSuccess(result);
    const stored = area.data.smartClasses as StoredSmartData;
    area.data.smartClasses = {
      ...stored,
      classes: stored.classes.map((item) => Object.fromEntries(Object.entries(item).reverse())),
    };
    await expect(storage.saveClassOwner('student-a', result.fetchedAt, result.classes)).resolves.toBeUndefined();
    expect(await storage.classesBelongTo('student-a', result.fetchedAt)).toBe(true);
    await expect(storage.saveClassOwner('student-a', result.fetchedAt, [{ ...CLASS, campus: 'OTRA' }]))
      .rejects.toThrow('Las clases cambiaron');
  });

  it('accepts the same data read back with another key order', async () => {
    const area = createFakeArea();
    const set = area.set;
    area.set = async (items) => {
      await set(items);
      const stored = area.data.smartClasses as Record<string, unknown>;
      area.data.smartClasses = Object.fromEntries(Object.entries(stored).reverse());
    };
    await expect(new StorageService(area).saveSuccess(success([CLASS]))).resolves.toBeUndefined();
  });

  it('reports a specific cause when the read-back differs or the write fails', async () => {
    const area = createFakeArea();
    const set = area.set;
    area.set = async (items) => {
      await set(items);
      area.data.smartClasses = { ...(area.data.smartClasses as object), fetchedAt: 'other' };
    };
    await expect(new StorageService(area).saveSuccess(success([CLASS]))).rejects.toMatchObject({ stage: 'READ_BACK_MISMATCH' });
    area.set = async () => { throw new Error('quota'); };
    await expect(new StorageService(area).saveSuccess(success([CLASS]))).rejects.toBeInstanceOf(StoragePersistenceError);
  });
});

describe('fetch lease (concurrent queries)', () => {
  it('grants only one fetch at a time, including on the same tab', async () => {
    const storage = new StorageService(createFakeArea());
    const results = await Promise.all([
      storage.beginFetch({ tabId: 1 }),
      storage.beginFetch({ tabId: 2 }),
      storage.beginFetch({ tabId: 3 }),
    ]);
    expect(results).toEqual([true, false, false]);
    expect(await storage.beginFetch({ tabId: 1 })).toBe(false);
  });

  it('frees the lease after a result and when it expires', async () => {
    let now = new Date('2026-12-05T15:00:00Z');
    const storage = new StorageService(createFakeArea(), () => now);
    expect(await storage.beginFetch({ tabId: 1 })).toBe(true);
    expect(await storage.beginFetch({ tabId: 2 })).toBe(false);

    now = new Date(now.getTime() + FETCH_LEASE_MS + 1);
    expect(await storage.beginFetch({ tabId: 2 })).toBe(true);

    await storage.saveSuccess(success([]));
    expect(await storage.beginFetch({ tabId: 3 })).toBe(true);
  });

  it('prevents a manual refresh from replacing an automatic lease', async () => {
    const storage = new StorageService(createFakeArea());
    await storage.beginFetch({ tabId: 1 });
    expect(await storage.beginFetch()).toBe(false);
  });

  it('treats a stale in-progress mark as not in progress', () => {
    const state = {
      schemaVersion: 1 as const,
      status: 'in_progress' as const,
      startedAt: '2026-12-05T15:00:00.000Z',
      tabId: 1,
      lastError: null,
    };
    const start = Date.parse(state.startedAt);
    expect(isFetchInProgress(state, start + 1000)).toBe(true);
    expect(isFetchInProgress(state, start + FETCH_LEASE_MS)).toBe(false);
  });
});
