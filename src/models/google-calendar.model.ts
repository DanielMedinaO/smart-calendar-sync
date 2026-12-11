export interface CalendarResource {
  id: string;
  summary: string;
  description?: string;
  timeZone?: string;
}

export interface CalendarEventInput {
  id: string;
  summary: string;
  location: string;
  description: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  reminders: { useDefault: false; overrides: { method: 'popup'; minutes: number }[] };
  extendedProperties: { private: { managedBy: string; source: string; fingerprint: string; schemaVersion: string; syncContext?: string } };
}

export interface CalendarEventResource {
  id: string;
  status?: string;
  etag?: string;
  startTime?: string;
  recurringException: boolean;
  extendedProperties?: { private?: Record<string, string> };
}

export interface SyncResult {
  created: number;
  alreadyExists: number;
  restored: number;
  deleted?: number;
  failed: number;
  skipped: number;
  syncedAt: string;
  calendarId: string | null;
  nextClass: 'created' | 'alreadyExists' | 'restored' | 'failed' | null;
  errors: string[];
  noFutureClasses?: true;
  retryableError?: { code: string; retryAfterMs?: number };
}

export interface CalendarAccountState {
  calendar: CalendarResource | null;
  creationPending: boolean;
  lastResult: SyncResult | null;
  lastSuccessfulResult: SyncResult | null;
}

export interface CalendarStatus {
  linked: boolean;
  calendar: CalendarResource | null;
  lastResult: SyncResult | null;
  lastSuccessfulResult: SyncResult | null;
  syncing: boolean;
  error: string | null;
}
export interface LastSyncResultResponse {
  result: SyncResult | null;
  error: string | null;
}

export type SyncResponse =
  | { ok: true; result: SyncResult }
  | { ok: false; code: string; message: string; retryAfterMs?: number; retryableCode?: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export function isSyncResult(value: unknown): value is SyncResult {
  return isRecord(value) && ['created', 'alreadyExists', 'restored', 'failed', 'skipped'].every(
    (key) => typeof value[key] === 'number' && Number.isInteger(value[key]) && Number(value[key]) >= 0,
  ) && (value.deleted === undefined || (typeof value.deleted === 'number' && Number.isInteger(value.deleted) && value.deleted >= 0)) &&
    typeof value.syncedAt === 'string' && (typeof value.calendarId === 'string' || value.calendarId === null) &&
    (value.nextClass === null || value.nextClass === 'created' || value.nextClass === 'alreadyExists' || value.nextClass === 'restored' || value.nextClass === 'failed') &&
    Array.isArray(value.errors) && value.errors.every((error: unknown) => typeof error === 'string') &&
    (value.noFutureClasses === undefined || value.noFutureClasses === true) &&
    (value.retryableError === undefined || (isRecord(value.retryableError) &&
      typeof value.retryableError.code === 'string' &&
      (value.retryableError.retryAfterMs === undefined ||
        (typeof value.retryableError.retryAfterMs === 'number' && Number.isFinite(value.retryableError.retryAfterMs) && value.retryableError.retryAfterMs >= 0))));
}

export function isCalendarResource(value: unknown): value is CalendarResource {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.summary === 'string' &&
    (value.description === undefined || typeof value.description === 'string') &&
    (value.timeZone === undefined || typeof value.timeZone === 'string');
}

export function isCalendarAccountState(value: unknown): value is CalendarAccountState {
  return isRecord(value) && (value.calendar === null || isCalendarResource(value.calendar)) &&
    typeof value.creationPending === 'boolean' &&
    (value.lastResult === null || isSyncResult(value.lastResult)) &&
    (value.lastSuccessfulResult === null || isSyncResult(value.lastSuccessfulResult));
}

export function isCalendarStatus(value: unknown): value is CalendarStatus {
  return isRecord(value) && typeof value.linked === 'boolean' && (value.calendar === null || isCalendarResource(value.calendar)) &&
    (value.lastResult === null || isSyncResult(value.lastResult)) &&
    (value.lastSuccessfulResult === null || isSyncResult(value.lastSuccessfulResult)) &&
    typeof value.syncing === 'boolean' && (value.error === null || typeof value.error === 'string');
}

export function isSyncResponse(value: unknown): value is SyncResponse {
  return isRecord(value) && (value.ok === true ? isSyncResult(value.result) :
    value.ok === false && typeof value.code === 'string' && typeof value.message === 'string' &&
    (value.retryableCode === undefined || typeof value.retryableCode === 'string') &&
    (value.retryAfterMs === undefined || (typeof value.retryAfterMs === 'number' &&
      Number.isFinite(value.retryAfterMs) && value.retryAfterMs >= 0)));
}
