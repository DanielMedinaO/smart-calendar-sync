import {
  MESSAGE_GET_SMART_CLASSES,
  MESSAGE_PING,
  isPongMessage,
  isSmartClassesResponse,
  type PongMessage,
  type PopupToBackgroundMessage,
  type SmartClassesResponse,
} from '../models/messages';

/** Subset of `chrome.runtime` needed here, so it can be faked in tests. */
export interface MessageSender {
  sendMessage(message: PopupToBackgroundMessage): Promise<unknown>;
}

const DEFAULT_TIMEOUT_MS = 3000;
/** Above the content script's 15 s fetch timeout plus the background's tab margin. */
const SMART_CLASSES_TIMEOUT_MS = 25_000;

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
