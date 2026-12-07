import { SCHEDULE_PROGRESS_STATUSES, type ScheduleProgressStatus } from './schoolpack-status';
import type { SmartClass } from './smart-class.model';
import { isSmartErrorCode, type SmartErrorCode } from './smart-errors';

export const MESSAGE_PING = 'PING';
export const MESSAGE_PONG = 'PONG';
export const MESSAGE_GET_SMART_CLASSES = 'GET_SMART_CLASSES';
export const MESSAGE_FETCH_SMART_CLASSES = 'FETCH_SMART_CLASSES';
export const MESSAGE_SMART_STATUS = 'SMART_STATUS';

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
}

/**
 * Content script -> extension pages (popup): progress of the schedule initialization.
 * Fire-and-forget; nobody answers it.
 */
export interface SmartStatusMessage {
  type: typeof MESSAGE_SMART_STATUS;
  status: ScheduleProgressStatus;
}

export type ContentToExtensionMessage = SmartStatusMessage;

export type PopupToBackgroundMessage = PingMessage | GetSmartClassesMessage;
export type BackgroundToContentMessage = FetchSmartClassesMessage;
export type ExtensionMessage =
  | PopupToBackgroundMessage
  | BackgroundToContentMessage
  | ContentToExtensionMessage;

export interface SmartClassesSuccess {
  success: true;
  classes: SmartClass[];
  /** ISO 8601 instant at which the query finished. */
  fetchedAt: string;
  /** Events discarded because their dates or duration were invalid. */
  skippedCount: number;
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
  return hasType(value) && value.type === MESSAGE_FETCH_SMART_CLASSES;
}

export function isSmartStatusMessage(value: unknown): value is SmartStatusMessage {
  return (
    hasType(value) &&
    value.type === MESSAGE_SMART_STATUS &&
    'status' in value &&
    (SCHEDULE_PROGRESS_STATUSES as readonly unknown[]).includes(value.status)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

function isSmartClass(value: unknown): value is SmartClass {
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
      typeof value.skippedCount === 'number'
    );
  }
  return (
    value.success === false &&
    isSmartErrorCode(value.errorCode) &&
    typeof value.errorMessage === 'string'
  );
}
