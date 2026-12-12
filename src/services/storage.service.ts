import type { SmartClassesFailure, SmartClassesSuccess } from '../models/messages';
import {
  IDLE_FETCH_STATE,
  STORAGE_KEY_CLASSES,
  STORAGE_KEY_FETCH_STATE,
  STORAGE_SCHEMA_VERSION,
  isStoredFetchState,
  isStoredSmartData,
  type StoredFetchState,
  type StoredQueryRange,
  type StoredSmartClass,
  type StoredSmartData,
} from '../models/storage.model';
import { getCurrentMonthRange } from '../utils/date';
import { isCalendarAccountState, isSyncResponse, type CalendarAccountState, type SyncResponse } from '../models/google-calendar.model';

const ACCOUNT_PREFIX = 'googleCalendarAccount:';
const CLASS_OWNER_KEY = 'smartClassesOwner';
const LEGACY_AUTO_SYNC_KEYS = ['autoSyncPreference', 'autoSyncEnabled'];
const AUTO_SYNC_RESULT_PREFIX = 'autoSyncResult:';

/** The subset of `chrome.storage.StorageArea` used here, so tests can provide a fake. */
export interface StorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/** An automatic fetch that has not finished within this time is considered abandoned. */
export const FETCH_LEASE_MS = 60_000;

export function isFetchInProgress(state: StoredFetchState, nowMs: number): boolean {
  if (state.status !== 'in_progress' || state.startedAt === null) return false;
  const startedMs = Date.parse(state.startedAt);
  return Number.isFinite(startedMs) && nowMs - startedMs < FETCH_LEASE_MS;
}

/** Failure of the persistence stage; `stage` is a fixed code, never data. */
export class StoragePersistenceError extends Error {
  readonly stage: 'WRITE_FAILED' | 'READ_BACK_INVALID' | 'READ_BACK_MISMATCH' | 'OWNER_MISMATCH';
  constructor(stage: 'WRITE_FAILED' | 'READ_BACK_INVALID' | 'READ_BACK_MISMATCH' | 'OWNER_MISMATCH') {
    super(stage);
    this.stage = stage;
  }
}

/** JSON with sorted keys: storage may return the same data with another key order. */
export function canonicalStorageValue(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item);
}

function upgradeSyncResult(value: unknown): unknown {
  return typeof value === 'object' && value !== null && !('restored' in value)
    ? { ...value, restored: 0 } : value;
}

function upgradeSyncResponse(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'ok' in value && value.ok === true && 'result' in value
    ? { ...value, result: upgradeSyncResult(value.result) } : value;
}

function toStoredClass(smartClass: SmartClassesSuccess['classes'][number]): StoredSmartClass {
  const { notes: _notes, ...rest } = smartClass;
  return { ...rest, virtualLink: null };
}

/**
 * Persistence in `chrome.storage.local`. Holds no state of its own: every call reads the
 * storage again, so a restarted service worker behaves exactly like the previous one.
 * Writes are serialized so two messages cannot interleave read-modify-write sequences.
 */
export class StorageService {
  readonly #area: StorageArea;
  readonly #now: () => Date;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(area: StorageArea, now: () => Date = () => new Date()) {
    this.#area = area;
    this.#now = now;
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async getData(): Promise<StoredSmartData | null> {
    const stored = await this.#area.get(STORAGE_KEY_CLASSES);
    const value = stored[STORAGE_KEY_CLASSES];
    if (!isStoredSmartData(value)) return null;
    return { ...value, classes: value.classes.map((item) => ({ ...item, virtualLink: null })) };
  }

  removeLegacyClassLinks(): Promise<void> {
    return this.#serial(async () => {
      const stored = (await this.#area.get(STORAGE_KEY_CLASSES))[STORAGE_KEY_CLASSES];
      if (!isStoredSmartData(stored) || !stored.classes.some((item) => item.virtualLink !== null)) return;
      await this.#area.set({
        [STORAGE_KEY_CLASSES]: { ...stored, classes: stored.classes.map((item) => ({ ...item, virtualLink: null })) },
      });
    });
  }

  async getCalendarAccount(sub: string): Promise<CalendarAccountState | null> {
    const key = ACCOUNT_PREFIX + sub;
    const stored = (await this.#area.get(key))[key];
    const value = typeof stored === 'object' && stored !== null
      ? { ...stored,
          ...('lastResult' in stored ? { lastResult: stored.lastResult === null ? null : upgradeSyncResult(stored.lastResult) } : {}),
          ...('lastSuccessfulResult' in stored ? { lastSuccessfulResult: stored.lastSuccessfulResult === null ? null : upgradeSyncResult(stored.lastSuccessfulResult) } : {}) }
      : stored;
    if (value === undefined) return null;
    if (!isCalendarAccountState(value)) {
      if (typeof value === 'object' && value !== null &&
          (!('calendar' in value) ||
            (typeof value.calendar === 'object' && value.calendar !== null &&
              (!('id' in value.calendar) || typeof value.calendar.id !== 'string' || value.calendar.id === '')))) {
        const recoverable = { ...value, calendar: null, creationPending: true };
        if (isCalendarAccountState(recoverable)) return recoverable;
      }
      throw new Error('Los datos del calendario almacenado son inválidos.');
    }
    return value;
  }

  saveCalendarAccount(sub: string, value: CalendarAccountState): Promise<void> {
    return this.#serial(() => this.#area.set({ [ACCOUNT_PREFIX + sub]: value }));
  }

  saveClassOwner(sub: string, fetchedAt: string, classes: SmartClassesSuccess['classes']): Promise<void> {
    return this.#serial(async () => {
      const current = await this.getData();
      if (current?.fetchedAt !== fetchedAt ||
          canonicalStorageValue(current.classes) !== canonicalStorageValue(classes.map(toStoredClass))) {
        throw new Error('Las clases cambiaron durante la comprobación de la cuenta.');
      }
      await this.#area.set({ [CLASS_OWNER_KEY]: { sub, fetchedAt } });
    });
  }

  async classesBelongTo(sub: string, fetchedAt: string): Promise<boolean> {
    const value = (await this.#area.get(CLASS_OWNER_KEY))[CLASS_OWNER_KEY];
    return typeof value === 'object' && value !== null &&
      'sub' in value && value.sub === sub && 'fetchedAt' in value && value.fetchedAt === fetchedAt;
  }

  async hasClassOwner(): Promise<boolean> {
    const value = (await this.#area.get(CLASS_OWNER_KEY))[CLASS_OWNER_KEY];
    return typeof value === 'object' && value !== null &&
      'sub' in value && typeof value.sub === 'string' &&
      'fetchedAt' in value && typeof value.fetchedAt === 'string';
  }

  clearClassOwner(): Promise<void> {
    return this.#serial(() => this.#area.remove(CLASS_OWNER_KEY));
  }

  migrateAutoSyncPreference(): Promise<void> {
    return this.#serial(() => this.#area.remove(LEGACY_AUTO_SYNC_KEYS));
  }

  saveAutoSyncResult(sub: string, result: SyncResponse): Promise<void> {
    return this.#serial(() => this.#area.set({
      [AUTO_SYNC_RESULT_PREFIX + sub]: { at: this.#now().toISOString(), result },
    }));
  }

  async getAutoSyncResult(sub: string): Promise<{ at: string; result: SyncResponse } | null> {
    const key = AUTO_SYNC_RESULT_PREFIX + sub;
    const stored = (await this.#area.get(key))[key];
    const value = typeof stored === 'object' && stored !== null && 'result' in stored
      ? { ...stored, result: upgradeSyncResponse(stored.result) } : stored;
    if (value === undefined) return null;
    if (typeof value !== 'object' || value === null || !('at' in value) ||
        typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at)) ||
        !('result' in value) || !isSyncResponse(value.result)) {
      throw new Error('El resultado automático almacenado es inválido.');
    }
    return { at: value.at, result: value.result };
  }

  async getFetchState(): Promise<StoredFetchState> {
    const stored = await this.#area.get(STORAGE_KEY_FETCH_STATE);
    const value = stored[STORAGE_KEY_FETCH_STATE];
    return isStoredFetchState(value) ? value : IDLE_FETCH_STATE;
  }

  /**
   * Claims the right to run a fetch, including manual requests.
   */
  beginFetch(options: { tabId?: number } = {}): Promise<boolean> {
    return this.#serial(async () => {
      const state = await this.getFetchState();
      const nowDate = this.#now();
      const busy = isFetchInProgress(state, nowDate.getTime());
      if (busy) return false;

      await this.#writeState({
        ...state,
        status: 'in_progress',
        startedAt: nowDate.toISOString(),
        tabId: options.tabId ?? null,
      });
      return true;
    });
  }

  /** Replaces the stored classes. Called only after a validated, successful query. */
  saveSuccess(result: SmartClassesSuccess, range?: StoredQueryRange, owner?: string): Promise<void> {
    return this.#serial(async () => {
      const queryRange = range ?? result.queryRange ?? getCurrentMonthRange(new Date(result.fetchedAt));
      const data: StoredSmartData = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        classes: result.classes.map(toStoredClass),
        fetchedAt: result.fetchedAt,
        queryRange,
        lastSuccessfulFetch: result.fetchedAt,
      };
      try {
        await this.#area.remove(CLASS_OWNER_KEY);
        await this.#area.set({
          [STORAGE_KEY_CLASSES]: data,
          ...(owner ? { [CLASS_OWNER_KEY]: { sub: owner, fetchedAt: result.fetchedAt } } : {}),
        });
      } catch {
        throw new StoragePersistenceError('WRITE_FAILED');
      }
      const saved = await this.getData();
      if (saved === null) throw new StoragePersistenceError('READ_BACK_INVALID');
      if (canonicalStorageValue(saved) !== canonicalStorageValue(data)) throw new StoragePersistenceError('READ_BACK_MISMATCH');
      if (owner !== undefined && !await this.classesBelongTo(owner, result.fetchedAt)) {
        throw new StoragePersistenceError('OWNER_MISMATCH');
      }
      await this.#writeState({ ...IDLE_FETCH_STATE });
    });
  }

  /** Records the failure but never touches the stored classes. */
  saveFailure(failure: SmartClassesFailure): Promise<void> {
    return this.#serial(async () => {
      await this.#writeState({
        ...IDLE_FETCH_STATE,
        lastError: {
          errorCode: failure.errorCode,
          errorMessage: failure.errorMessage,
          at: failure.fetchedAt,
        },
      });
    });
  }

  /** Releases an in-progress mark without recording a result (e.g. there was no tab). */
  endFetch(): Promise<void> {
    return this.#serial(async () => {
      const state = await this.getFetchState();
      await this.#writeState({ ...state, status: 'idle', startedAt: null, tabId: null });
    });
  }

  /** Deletes every locally stored class and the fetch state. */
  clear(): Promise<void> {
    return this.#serial(() => this.#area.remove([STORAGE_KEY_CLASSES, STORAGE_KEY_FETCH_STATE, CLASS_OWNER_KEY]));
  }

  #writeState(state: StoredFetchState): Promise<void> {
    return this.#area.set({ [STORAGE_KEY_FETCH_STATE]: state });
  }
}
