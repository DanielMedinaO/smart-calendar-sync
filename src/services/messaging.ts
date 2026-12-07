import {
  MESSAGE_CLEAR_SMART_DATA,
  MESSAGE_CONNECT_GOOGLE,
  MESSAGE_DISCONNECT_GOOGLE,
  MESSAGE_GET_GOOGLE_AUTH_STATUS,
  MESSAGE_SYNC_GOOGLE_CALENDAR,
  MESSAGE_UNLINK_ACCOUNTS,
  MESSAGE_GET_GOOGLE_CALENDAR_STATUS,
  MESSAGE_GET_CACHED_SMART_CLASSES,
  MESSAGE_GET_SMART_CLASSES,
  MESSAGE_GET_AUTO_SYNC,
  MESSAGE_SET_AUTO_SYNC,
  MESSAGE_PING,
  isPongMessage,
  isSmartClassesResponse,
  type PongMessage,
  type PopupToBackgroundMessage,
  type SmartClassesResponse,
} from '../models/messages';
import { isCachedSmartClassesResponse, type CachedSmartClassesResponse } from '../models/storage.model';
import { isGoogleAuthState, type GoogleAuthState } from '../models/google-auth.model';
import { isCalendarStatus, isSyncResponse, type CalendarStatus, type SyncResponse } from '../models/google-calendar.model';

/** Subset of `chrome.runtime` needed here, so it can be faked in tests. */
export interface MessageSender {
  sendMessage(message: PopupToBackgroundMessage): Promise<unknown>;
}

const DEFAULT_TIMEOUT_MS = 3000;
/** Includes waiting for an existing fetch lease, the tab query and identity verification. */
const SMART_CLASSES_TIMEOUT_MS = 150_000;

/** Sends PING to the background service worker and resolves with its PONG. */
export async function sendPing(
  runtime: MessageSender,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<PongMessage> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('PING timed out')), timeoutMs);
  });

  try {
    const response = await Promise.race([runtime.sendMessage({ type: MESSAGE_PING }), timeout]);
    if (!isPongMessage(response)) {
      throw new Error('Unexpected response to PING');
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

/** Asks the background for the student's classes. Resolves with a typed success/failure. */
export async function requestSmartClasses(
  runtime: MessageSender,
  timeoutMs: number = SMART_CLASSES_TIMEOUT_MS,
): Promise<SmartClassesResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('GET_SMART_CLASSES timed out')), timeoutMs);
  });

  try {
    const response = await Promise.race([
      runtime.sendMessage({ type: MESSAGE_GET_SMART_CLASSES }),
      timeout,
    ]);
    if (!isSmartClassesResponse(response)) {
      throw new Error('Unexpected response to GET_SMART_CLASSES');
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

/** Reads what the background has stored. Never starts a query. */
export async function requestCachedSmartClasses(
  runtime: MessageSender,
): Promise<CachedSmartClassesResponse> {
  const response = await runtime.sendMessage({ type: MESSAGE_GET_CACHED_SMART_CLASSES });
  if (!isCachedSmartClassesResponse(response)) {
    throw new Error('Unexpected response to GET_CACHED_SMART_CLASSES');
  }
  return response;
}

/** Asks the background to delete every locally stored class. */
export async function clearSmartData(runtime: MessageSender): Promise<void> {
  const response = await runtime.sendMessage({ type: MESSAGE_CLEAR_SMART_DATA });
  if (typeof response !== 'object' || response === null || !('ok' in response) || response.ok !== true) {
    throw new Error('No se pudieron borrar los datos locales.');
  }
}

export async function requestGoogleAuth(
  runtime: MessageSender,
  type: typeof MESSAGE_CONNECT_GOOGLE | typeof MESSAGE_DISCONNECT_GOOGLE | typeof MESSAGE_GET_GOOGLE_AUTH_STATUS,
): Promise<GoogleAuthState> {
  const response = await runtime.sendMessage({ type });
  if (!isGoogleAuthState(response)) throw new Error('Unexpected Google authorization response');
  return response;
}

export async function requestCalendarStatus(runtime: MessageSender): Promise<CalendarStatus> {
  const response = await runtime.sendMessage({ type: MESSAGE_GET_GOOGLE_CALENDAR_STATUS });
  if (!isCalendarStatus(response)) throw new Error('Respuesta inválida del estado de sincronización.');
  return response;
}

export async function requestCalendarSync(runtime: MessageSender, confirmCreation: boolean, confirmDestination: boolean): Promise<SyncResponse> {
  const response = await runtime.sendMessage({ type: MESSAGE_SYNC_GOOGLE_CALENDAR, confirmCreation, confirmDestination });
  if (!isSyncResponse(response)) throw new Error('Respuesta inválida de sincronización.');
  return response;
}

export async function unlinkAccounts(runtime: MessageSender): Promise<void> {
  const response = await runtime.sendMessage({ type: MESSAGE_UNLINK_ACCOUNTS });
  if (typeof response !== 'object' || response === null || !('ok' in response) || response.ok !== true) {
    throw new Error('No se pudo desvincular el destino.');
  }
}

  export async function requestAutoSyncPreference(runtime: MessageSender, enabled?: boolean): Promise<boolean> {
    const response = await runtime.sendMessage(enabled === undefined
      ? { type: MESSAGE_GET_AUTO_SYNC }
      : { type: MESSAGE_SET_AUTO_SYNC, enabled });
    if (typeof response !== 'object' || response === null || !('enabled' in response) ||
        typeof response.enabled !== 'boolean') throw new Error('No se pudo actualizar la sincronización automática.');
    return response.enabled;
}
