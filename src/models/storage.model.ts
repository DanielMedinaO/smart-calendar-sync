import type { SmartClass } from './smart-class.model';
import { isSmartErrorCode, type SmartErrorCode } from './smart-errors';

export const STORAGE_SCHEMA_VERSION = 1;
export const STORAGE_KEY_CLASSES = 'smartClasses';
export const STORAGE_KEY_FETCH_STATE = 'smartFetchState';
export const STORAGE_KEY_SYNC_QUEUE = 'syncQueue';

/** Only what the UI and the future calendar sync need; the raw `notes` text is not kept. */
export type StoredSmartClass = Omit<SmartClass, 'notes'>;

export interface StoredQueryRange {
  /** First day of the query, `YYYY-MM-DD`. */
  from: string;
  /** Last day of the query, `YYYY-MM-DD`. */
  to: string;
}

export interface StoredSmartData {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION;
  classes: StoredSmartClass[];
  /** ISO 8601 instant of the query that produced `classes`. */
  fetchedAt: string;
  queryRange: StoredQueryRange;
  /** ISO 8601 instant of the last fully successful fetch. */
  lastSuccessfulFetch: string;
}

export interface StoredFetchError {
  errorCode: SmartErrorCode;
  errorMessage: string;
  /** ISO 8601 instant of the failure. */
  at: string;
}

/** Lives in storage (not in service-worker memory) so it survives worker restarts. */
export interface StoredFetchState {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION;
  status: 'idle' | 'in_progress';
  /** ISO 8601 start of the fetch in progress; also the lease used to ignore stale locks. */
  startedAt: string | null;
  /** Tab that owns the fetch in progress, if it is an automatic one. */
  tabId: number | null;
  lastError: StoredFetchError | null;
}

/** Background -> popup answer to GET_CACHED_SMART_CLASSES. */
export interface CachedSmartClassesResponse {
  data: StoredSmartData | null;
  fetchState: StoredFetchState;
  /** A SchoolPack tab exists right now. Says nothing about the session being valid. */
  smartTabOpen: boolean;
}

export const IDLE_FETCH_STATE: StoredFetchState = {
  schemaVersion: STORAGE_SCHEMA_VERSION,
  status: 'idle',
  startedAt: null,
  tabId: null,
  lastError: null,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

function isStoredClass(value: unknown): value is StoredSmartClass {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    isNullableString(value.level) &&
    isNullableString(value.classNumber) &&
    isNullableString(value.group) &&
    isNullableString(value.campus) &&
    isNullableString(value.classroom) &&
    isNullableString(value.virtualLink) &&
    typeof value.startTime === 'string' &&
    typeof value.endTime === 'string' &&
    typeof value.durationMinutes === 'number'
  );
}

export function isStoredSmartData(value: unknown): value is StoredSmartData {
  return (
    isRecord(value) &&
    value.schemaVersion === STORAGE_SCHEMA_VERSION &&
    Array.isArray(value.classes) &&
    value.classes.every(isStoredClass) &&
    typeof value.fetchedAt === 'string' &&
    typeof value.lastSuccessfulFetch === 'string' &&
    isRecord(value.queryRange) &&
    typeof value.queryRange.from === 'string' &&
    typeof value.queryRange.to === 'string'
  );
}

export function isStoredFetchState(value: unknown): value is StoredFetchState {
  if (!isRecord(value) || value.schemaVersion !== STORAGE_SCHEMA_VERSION) return false;
  if (value.status !== 'idle' && value.status !== 'in_progress') return false;
  if (!isNullableString(value.startedAt)) return false;
  if (value.tabId !== null && typeof value.tabId !== 'number') return false;
  const error = value.lastError;
  return (
    error === null ||
    (isRecord(error) &&
      isSmartErrorCode(error.errorCode) &&
      typeof error.errorMessage === 'string' &&
      typeof error.at === 'string')
  );
}

/** Stored classes back to the in-memory model (notes are intentionally not persisted). */
export function toSmartClass(stored: StoredSmartClass): SmartClass {
  return { ...stored, notes: '' };
}

export function isCachedSmartClassesResponse(value: unknown): value is CachedSmartClassesResponse {
  return (
    isRecord(value) &&
    (value.data === null || isStoredSmartData(value.data)) &&
    isStoredFetchState(value.fetchState) &&
    typeof value.smartTabOpen === 'boolean'
  );
}
