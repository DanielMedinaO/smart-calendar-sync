import { SCHEDULE_PROGRESS_STATUSES, type ScheduleProgressStatus } from './schoolpack-status';
import type { SmartClass } from './smart-class.model';
import { isSmartErrorCode, type SmartErrorCode } from './smart-errors';
import { GOOGLE_AUTH_STATUSES } from './google-auth.model';

const DIAGNOSTIC_SYNC_CODES: ReadonlySet<string> = new Set([
  'NETWORK', 'RATE_LIMIT', 'CONFIRM_DESTINATION', 'CONFIRM_CREATION', 'CONFIRM_LEGACY',
  'LEGACY_CONFIRMATION_REQUIRED', 'ACCOUNT_LINK_REQUIRED', 'ACCOUNT_CHANGED', 'CONTEXT_CHANGED',
  'STUDENT_IDENTITY_UNAVAILABLE', 'STALE_CLASSES', 'SYNC_ERROR', 'EVENT_SYNC_FAILED', 'UNEXPECTED_ERROR',
  'INTERRUPTED', 'SYNC_IN_PROGRESS', 'NO_CLASSES', 'NO_FUTURE_CLASSES', 'REFRESH_FOR_ACCOUNT',
  'INVALID_RESPONSE', 'CALENDAR_NOT_OWNED', 'INVALID_CALENDAR', 'RESTORE_UNVERIFIED',
  'EVENT_CONFLICT', 'INCOMPLETE_CLASSES', 'CANCELLATION_UNVERIFIED',
]);

export function isDiagnosticErrorCode(value: string): boolean {
  return isSmartErrorCode(value) || (GOOGLE_AUTH_STATUSES as readonly string[]).includes(value) ||
    DIAGNOSTIC_SYNC_CODES.has(value) || /^HTTP_[1-5][0-9]{2}$/.test(value);
}

export const MESSAGE_SCHOOLPACK_FINGERPRINT = 'SCHOOLPACK_FINGERPRINT';
export const MESSAGE_PING = 'PING';
export const MESSAGE_PONG = 'PONG';
export const MESSAGE_GET_SMART_CLASSES = 'GET_SMART_CLASSES';
export const MESSAGE_FETCH_SMART_CLASSES = 'FETCH_SMART_CLASSES';
export const MESSAGE_SMART_STATUS = 'SMART_STATUS';
export const MESSAGE_SMART_FETCH_STARTED = 'SMART_FETCH_STARTED';
export const MESSAGE_SMART_FETCH_COMPLETED = 'SMART_FETCH_COMPLETED';
export const MESSAGE_SMART_FETCH_FAILED = 'SMART_FETCH_FAILED';
export const MESSAGE_GET_CACHED_SMART_CLASSES = 'GET_CACHED_SMART_CLASSES';
export const MESSAGE_CLEAR_SMART_DATA = 'CLEAR_SMART_DATA';
export const MESSAGE_CONNECT_GOOGLE = 'CONNECT_GOOGLE';
export const MESSAGE_DISCONNECT_GOOGLE = 'DISCONNECT_GOOGLE';
export const MESSAGE_GET_GOOGLE_AUTH_STATUS = 'GET_GOOGLE_AUTH_STATUS';
export const MESSAGE_SYNC_GOOGLE_CALENDAR = 'SYNC_GOOGLE_CALENDAR';
export const MESSAGE_GET_GOOGLE_CALENDAR_STATUS = 'GET_GOOGLE_CALENDAR_STATUS';
export const MESSAGE_GET_LAST_SYNC_RESULT = 'GET_LAST_SYNC_RESULT';
export const MESSAGE_GET_QUEUE_DIAGNOSTICS = 'GET_QUEUE_DIAGNOSTICS';
export const MESSAGE_GET_STUDENT_IDENTITY = 'GET_STUDENT_IDENTITY';
export const MESSAGE_SCHOOLPACK_ACTION_INTENT = 'SCHOOLPACK_ACTION_INTENT';
export const MESSAGE_SCHOOLPACK_ACTION_CONTEXT = 'SCHOOLPACK_ACTION_CONTEXT';
export const MESSAGE_SCHOOLPACK_FRAME_CONTEXT = 'SCHOOLPACK_FRAME_CONTEXT';
export const MESSAGE_SCHOOLPACK_ACTION_REFRESH = 'SCHOOLPACK_ACTION_REFRESH';
export const MESSAGE_SCHOOLPACK_CONTEXT_READY = 'SCHOOLPACK_CONTEXT_READY';
export const MESSAGE_UNLINK_ACCOUNTS = 'UNLINK_ACCOUNTS';
export type SchoolPackAction = 'BOOKING' | 'CANCELLATION';
export interface SchoolPackActionIntentMessage {
  type: typeof MESSAGE_SCHOOLPACK_ACTION_INTENT;
  action: SchoolPackAction;
  timeStamp: number;
}
export interface SchoolPackActionContext {
  documentToken: string;
  fingerprint: string;
}

export function isSchoolPackActionContext(value: unknown): value is SchoolPackActionContext {
  return typeof value === 'object' && value !== null &&
    'documentToken' in value && typeof value.documentToken === 'string' &&
    /^[a-f0-9-]{36}$/.test(value.documentToken) &&
    'fingerprint' in value && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint);
}

export function isSchoolPackActionIntentMessage(value: unknown): value is SchoolPackActionIntentMessage {
  return hasType(value) && value.type === MESSAGE_SCHOOLPACK_ACTION_INTENT &&
    'action' in value && (value.action === 'BOOKING' || value.action === 'CANCELLATION') &&
    'timeStamp' in value && typeof value.timeStamp === 'number' && Number.isFinite(value.timeStamp);
}
export interface SyncGoogleCalendarMessage {
  type: typeof MESSAGE_SYNC_GOOGLE_CALENDAR;
  confirmCreation: boolean;
  confirmDestination: boolean;
  confirmLegacy?: boolean;
}
export interface GetStudentIdentityMessage { type: typeof MESSAGE_GET_STUDENT_IDENTITY }
export interface UnlinkAccountsMessage { type: typeof MESSAGE_UNLINK_ACCOUNTS }
export interface GetGoogleCalendarStatusMessage { type: typeof MESSAGE_GET_GOOGLE_CALENDAR_STATUS }
export interface GetLastSyncResultMessage { type: typeof MESSAGE_GET_LAST_SYNC_RESULT }

export interface ConnectGoogleMessage {
  type: typeof MESSAGE_CONNECT_GOOGLE;
}

export interface DisconnectGoogleMessage {
  type: typeof MESSAGE_DISCONNECT_GOOGLE;
}

export interface GetGoogleAuthStatusMessage {
  type: typeof MESSAGE_GET_GOOGLE_AUTH_STATUS;
}

export interface PingMessage {
  type: typeof MESSAGE_PING;
}

export interface PongMessage {
  type: typeof MESSAGE_PONG;
  /** Epoch milliseconds at which the service worker answered. */
  timestamp: number;
}

/** Popup -> background: ask for the student's classes. Carries no parameters on purpose. */
export interface GetSmartClassesMessage {
  type: typeof MESSAGE_GET_SMART_CLASSES;
}

/** Background -> content script: run the query in the SchoolPack page context. */
export interface FetchSmartClassesMessage {
  type: typeof MESSAGE_FETCH_SMART_CLASSES;
  queryRange?: { from: string; to: string };
}

/**
 * Content script -> extension pages (popup): progress of the schedule initialization.
 * Fire-and-forget; nobody answers it.
 */
export interface SmartStatusMessage {
  type: typeof MESSAGE_SMART_STATUS;
  status: ScheduleProgressStatus;
}

/**
 * Content script -> background: an automatic fetch wants to start. The background answers
 * `{ granted }` and denies it when another tab is already fetching (lease kept in storage).
 */
export interface SmartFetchStartedMessage {
  type: typeof MESSAGE_SMART_FETCH_STARTED;
}

export interface SmartFetchStartedResponse {
  granted: boolean;
}

/** Content script -> background: validated result of an automatic fetch (may hold no classes). */
export interface SmartFetchCompletedMessage {
  type: typeof MESSAGE_SMART_FETCH_COMPLETED;
  result: SmartClassesSuccess;
  studentDocument?: string | null;
}

/** Content script -> background: the automatic fetch failed; stored classes are kept. */
export interface SmartFetchFailedMessage {
  type: typeof MESSAGE_SMART_FETCH_FAILED;
  result: SmartClassesFailure;
  studentDocument?: string | null;
}

/** Popup -> background: read what is stored, without starting any query. */
export interface GetCachedSmartClassesMessage {
  type: typeof MESSAGE_GET_CACHED_SMART_CLASSES;
}

/** Popup -> background: delete every locally stored class and fetch state. */
export interface ClearSmartDataMessage {
  type: typeof MESSAGE_CLEAR_SMART_DATA;
}

export type ContentToExtensionMessage = SmartStatusMessage;
export type ContentToBackgroundMessage =
  | SmartFetchStartedMessage
  | SmartFetchCompletedMessage
  | SmartFetchFailedMessage;

export type PopupToBackgroundMessage =
  | PingMessage
  | GetSmartClassesMessage
  | GetCachedSmartClassesMessage
  | ClearSmartDataMessage
  | ConnectGoogleMessage
  | DisconnectGoogleMessage
  | GetGoogleAuthStatusMessage
  | SyncGoogleCalendarMessage
  | UnlinkAccountsMessage
  | GetGoogleCalendarStatusMessage
  | GetLastSyncResultMessage
  | { type: typeof MESSAGE_GET_QUEUE_DIAGNOSTICS };
export type BackgroundToContentMessage = FetchSmartClassesMessage | GetStudentIdentityMessage;
export type ExtensionMessage =
  | PopupToBackgroundMessage
  | BackgroundToContentMessage
  | ContentToExtensionMessage
  | ContentToBackgroundMessage;

export interface SmartClassesSuccess {
  success: true;
  classes: SmartClass[];
  /** ISO 8601 instant at which the query finished. */
  fetchedAt: string;
  /** Events discarded because their dates or duration were invalid. */
  skippedCount: number;
  queryRange?: { from: string; to: string };
  cancellationEvidence?: boolean;
}

export interface SmartClassesFailure {
  success: false;
  errorCode: SmartErrorCode;
  errorMessage: string;
  fetchedAt: string;
}

export type SmartClassesResponse = SmartClassesSuccess | SmartClassesFailure;

function hasType(value: unknown): value is { type: unknown } {
  return typeof value === 'object' && value !== null && 'type' in value;
}

export function isSyncGoogleCalendarMessage(value: unknown): value is SyncGoogleCalendarMessage {
  return hasType(value) && value.type === MESSAGE_SYNC_GOOGLE_CALENDAR &&
    'confirmCreation' in value && typeof value.confirmCreation === 'boolean' &&
    'confirmDestination' in value && typeof value.confirmDestination === 'boolean' &&
    (!('confirmLegacy' in value) || typeof value.confirmLegacy === 'boolean');
}
export function isGetStudentIdentityMessage(value: unknown): value is GetStudentIdentityMessage {
  return hasType(value) && value.type === MESSAGE_GET_STUDENT_IDENTITY;
}
export function isUnlinkAccountsMessage(value: unknown): value is UnlinkAccountsMessage {
  return hasType(value) && value.type === MESSAGE_UNLINK_ACCOUNTS;
}
export function isGetGoogleCalendarStatusMessage(value: unknown): value is GetGoogleCalendarStatusMessage {
  return hasType(value) && value.type === MESSAGE_GET_GOOGLE_CALENDAR_STATUS;
}
export function isGetLastSyncResultMessage(value: unknown): value is GetLastSyncResultMessage {
  return hasType(value) && value.type === MESSAGE_GET_LAST_SYNC_RESULT;
}
export function isConnectGoogleMessage(value: unknown): value is ConnectGoogleMessage {
  return hasType(value) && value.type === MESSAGE_CONNECT_GOOGLE;
}

export function isDisconnectGoogleMessage(value: unknown): value is DisconnectGoogleMessage {
  return hasType(value) && value.type === MESSAGE_DISCONNECT_GOOGLE;
}

export function isGetGoogleAuthStatusMessage(value: unknown): value is GetGoogleAuthStatusMessage {
  return hasType(value) && value.type === MESSAGE_GET_GOOGLE_AUTH_STATUS;
}

export function isPingMessage(value: unknown): value is PingMessage {
  return hasType(value) && value.type === MESSAGE_PING;
}

export function isPongMessage(value: unknown): value is PongMessage {
  return (
    hasType(value) &&
    value.type === MESSAGE_PONG &&
    'timestamp' in value &&
    typeof value.timestamp === 'number'
  );
}

export function isGetSmartClassesMessage(value: unknown): value is GetSmartClassesMessage {
  return hasType(value) && value.type === MESSAGE_GET_SMART_CLASSES;
}

export function isFetchSmartClassesMessage(value: unknown): value is FetchSmartClassesMessage {
  return hasType(value) && value.type === MESSAGE_FETCH_SMART_CLASSES &&
    (!('queryRange' in value) || isQueryRange(value.queryRange));
}

export function isQueryRange(value: unknown): value is { from: string; to: string } {
  return isRecord(value) && typeof value.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.from) &&
    typeof value.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.to) && value.from < value.to;
}

export function isSmartStatusMessage(value: unknown): value is SmartStatusMessage {
  return (
    hasType(value) &&
    value.type === MESSAGE_SMART_STATUS &&
    'status' in value &&
    (SCHEDULE_PROGRESS_STATUSES as readonly unknown[]).includes(value.status)
  );
}

export function isGetCachedSmartClassesMessage(
  value: unknown,
): value is GetCachedSmartClassesMessage {
  return hasType(value) && value.type === MESSAGE_GET_CACHED_SMART_CLASSES;
}

export function isClearSmartDataMessage(value: unknown): value is ClearSmartDataMessage {
  return hasType(value) && value.type === MESSAGE_CLEAR_SMART_DATA;
}

export function isSmartFetchStartedMessage(value: unknown): value is SmartFetchStartedMessage {
  return hasType(value) && value.type === MESSAGE_SMART_FETCH_STARTED;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

export function isSmartClass(value: unknown): value is SmartClass {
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
    typeof value.durationMinutes === 'number' &&
    typeof value.notes === 'string'
  );
}

/** Validates data crossing a message boundary before it is trusted. */
export function isSmartClassesResponse(value: unknown): value is SmartClassesResponse {
  if (!isRecord(value) || typeof value.fetchedAt !== 'string') return false;
  if (value.success === true) {
    return (
      Array.isArray(value.classes) &&
      value.classes.every(isSmartClass) &&
      typeof value.skippedCount === 'number' &&
      (value.cancellationEvidence === undefined || typeof value.cancellationEvidence === 'boolean') &&
      (value.queryRange === undefined || isQueryRange(value.queryRange))
    );
  }
  return (
    value.success === false &&
    isSmartErrorCode(value.errorCode) &&
    typeof value.errorMessage === 'string'
  );
}

export function isSmartFetchCompletedMessage(value: unknown): value is SmartFetchCompletedMessage {
  return (
    hasType(value) &&
    value.type === MESSAGE_SMART_FETCH_COMPLETED &&
    'result' in value &&
    isSmartClassesResponse(value.result) &&
    value.result.success &&
    isOptionalStudentDocument(value)
  );
}

export function isSmartFetchFailedMessage(value: unknown): value is SmartFetchFailedMessage {
  return (
    hasType(value) &&
    value.type === MESSAGE_SMART_FETCH_FAILED &&
    'result' in value &&
    isSmartClassesResponse(value.result) &&
    !value.result.success &&
    isOptionalStudentDocument(value)
  );
}

function isOptionalStudentDocument(value: { type: unknown }): boolean {
  return !('studentDocument' in value) || value.studentDocument === null ||
    (typeof value.studentDocument === 'string' && /^[A-Z0-9]{3,40}$/.test(value.studentDocument));
}

export function isSmartFetchStartedResponse(value: unknown): value is SmartFetchStartedResponse {
  return isRecord(value) && typeof value.granted === 'boolean';
}
