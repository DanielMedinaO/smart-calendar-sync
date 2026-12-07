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

function toStoredClass(smartClass: SmartClassesSuccess['classes'][number]): StoredSmartClass {
  const { notes: _notes, ...rest } = smartClass;
  return rest;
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
    return isStoredSmartData(value) ? value : null;
  }

  async getFetchState(): Promise<StoredFetchState> {
    const stored = await this.#area.get(STORAGE_KEY_FETCH_STATE);
    const value = stored[STORAGE_KEY_FETCH_STATE];
    return isStoredFetchState(value) ? value : IDLE_FETCH_STATE;
  }

  /**
   * Claims the right to run a fetch. `force` is for user-requested refreshes, which are
   * allowed to proceed (they share the page's single-flight run anyway).
   */
  beginFetch(options: { tabId?: number; force?: boolean } = {}): Promise<boolean> {
    return this.#serial(async () => {
      const state = await this.getFetchState();
      const nowDate = this.#now();
      const busy = isFetchInProgress(state, nowDate.getTime());
      const sameTab = options.tabId !== undefined && state.tabId === options.tabId;
      if (busy && !options.force && !sameTab) return false;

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
  saveSuccess(result: SmartClassesSuccess, range?: StoredQueryRange): Promise<void> {
    return this.#serial(async () => {
      const queryRange = range ?? getCurrentMonthRange(new Date(result.fetchedAt));
      const data: StoredSmartData = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        classes: result.classes.map(toStoredClass),
        fetchedAt: result.fetchedAt,
        queryRange,
        lastSuccessfulFetch: result.fetchedAt,
      };
      await this.#area.set({ [STORAGE_KEY_CLASSES]: data });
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
    return this.#serial(() => this.#area.remove([STORAGE_KEY_CLASSES, STORAGE_KEY_FETCH_STATE]));
  }

  #writeState(state: StoredFetchState): Promise<void> {
    return this.#area.set({ [STORAGE_KEY_FETCH_STATE]: state });
  }
}
