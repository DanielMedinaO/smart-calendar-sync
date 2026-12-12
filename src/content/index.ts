import {
  MESSAGE_SCHOOLPACK_FINGERPRINT,
  MESSAGE_SMART_FETCH_COMPLETED,
  MESSAGE_SMART_FETCH_FAILED,
  MESSAGE_SMART_FETCH_STARTED,
  MESSAGE_SMART_STATUS,
  MESSAGE_SCHOOLPACK_ACTION_CONTEXT,
  MESSAGE_SCHOOLPACK_ACTION_REFRESH,
  MESSAGE_SCHOOLPACK_CONTEXT_READY,
  isFetchSmartClassesMessage,
  isGetStudentIdentityMessage,
  isSmartFetchStartedResponse,
  isQueryRange,
  type SmartClassesResponse,
  type SmartFetchStartedMessage,
  type SmartStatusMessage,
} from '../models/messages';
import type { ScheduleProgressStatus } from '../models/schoolpack-status';
import { SchoolPackInitializer } from '../services/schoolpack-initializer.service';
import { fetchSmartClassesResponse } from '../services/smart.service';
import { logger } from '../utils/logger';
import { createAutoRun } from './auto-run';
import { createFetchHandler } from './fetch-handler';
import { readStudentDocument } from './student-identity';
import { isActionContextReady, refreshFromAction } from './action-refresh-context';

function notifyProgress(status: ScheduleProgressStatus): void {
  const message: SmartStatusMessage = { type: MESSAGE_SMART_STATUS, status };
  // Fire-and-forget: it is fine if the popup is closed and nobody listens.
  chrome.runtime.sendMessage(message).catch(() => undefined);
}

async function requestStart(): Promise<boolean> {
  const message: SmartFetchStartedMessage = { type: MESSAGE_SMART_FETCH_STARTED };
  try {
    const response: unknown = await chrome.runtime.sendMessage(message);
    return isSmartFetchStartedResponse(response) && response.granted;
  } catch {
    return false;
  }
}

async function reportResult(response: SmartClassesResponse, studentDocument: string | null): Promise<void> {
  const result: unknown = await chrome.runtime.sendMessage(
    response.success
      ? { type: MESSAGE_SMART_FETCH_COMPLETED, result: response, studentDocument }
      : { type: MESSAGE_SMART_FETCH_FAILED, result: response, studentDocument },
  );
  if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) {
    throw new Error('No se pudo guardar el resultado de SchoolPack.');
  }
}

// Only the main frame answers; the query runs here so the page's own session is used.
if (window.top === window) {
  let documentToken = crypto.randomUUID();
  let observedStudent = readStudentDocument(document);
  async function fingerprint(studentDocument: string): Promise<string> {
    const value: unknown = await chrome.runtime.sendMessage({ type: MESSAGE_SCHOOLPACK_FINGERPRINT, studentDocument });
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
      throw new Error('No se pudo verificar la identidad de SchoolPack.');
    }
    return value;
  }
  // Leaving the page cancels any initialization in progress (and its observers/timers).
  const abort = new AbortController();
  window.addEventListener('pagehide', () => abort.abort(), { once: true });

  const handleFetch = createFetchHandler({
    initializer: new SchoolPackInitializer(),
    fetchClasses: () => fetchSmartClassesResponse(),
    notify: notifyProgress,
    signal: abort.signal,
    onCloseFailed: () => logger.warn('The SchoolPack schedule could not be closed automatically.'),
  });
  const fetchRange = (range: { from: string; to: string }) => createFetchHandler({
    initializer: new SchoolPackInitializer(),
    fetchClasses: () => fetchSmartClassesResponse({ range }),
    notify: notifyProgress,
    signal: abort.signal,
    onCloseFailed: () => logger.warn('The SchoolPack schedule could not be closed automatically.'),
  })();

  let contextReady = isActionContextReady(document);
  const observer = new MutationObserver(() => {
    const student = readStudentDocument(document);
    const studentChanged = student !== observedStudent;
    if (studentChanged) {
      documentToken = crypto.randomUUID();
      observedStudent = student;
    }
    const ready = isActionContextReady(document);
    if (ready && (!contextReady || studentChanged)) {
      void chrome.runtime.sendMessage({ type: MESSAGE_SCHOOLPACK_CONTEXT_READY }).catch(() => {
        logger.warn('SCHOOLPACK_CONTEXT_READY codigo=BACKGROUND_UNAVAILABLE');
      });
    }
    contextReady = ready;
  });
  observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['src', 'style', 'class', 'hidden', 'aria-hidden', 'disabled', 'aria-disabled', 'id', 'value'] });
  abort.signal.addEventListener('abort', () => observer.disconnect(), { once: true });

  async function fetchWithIdentity(range?: { from: string; to: string }): Promise<{ response: SmartClassesResponse; studentDocument: string | null }> {
    const before = readStudentDocument(document);
    const response = await (range ? fetchRange(range) : handleFetch());
    const after = readStudentDocument(document);
    return { response, studentDocument: before !== null && before === after ? before : null };
  }

  let autoStudentDocument: string | null = null;
  // Automatic fetch once per page load; the popup does not need to be open.
  void createAutoRun({
    document,
    location: window.location,
    runFetch: async () => {
      const result = await fetchWithIdentity();
      autoStudentDocument = result.studentDocument;
      return result.response;
    },
    requestStart,
    report: async (response) => {
      try { await reportResult(response, autoStudentDocument); }
      finally { autoStudentDocument = null; }
    },
    signal: abort.signal,
  })().catch(() => logger.warn('Automatic SMART fetch failed unexpectedly.'));

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    // Accept only requests relayed by this extension's background (no tab, same id).
    if (sender.id !== chrome.runtime.id || sender.tab !== undefined) return false;
    if (typeof message === 'object' && message !== null && 'type' in message &&
        message.type === MESSAGE_SCHOOLPACK_ACTION_CONTEXT) {
      const studentDocument = readStudentDocument(document);
      const currentToken = documentToken;
      if (!studentDocument) {
        sendResponse(null);
        return false;
      }
      void fingerprint(studentDocument).then(
        (fingerprint) => {
          if (documentToken !== currentToken || readStudentDocument(document) !== studentDocument) {
            sendResponse(null);
            return;
          }
          sendResponse({ documentToken: currentToken, fingerprint, ready: isActionContextReady(document) });
        },
        () => {
          logger.error('SCHOOLPACK_ACTION_CONTEXT codigo=FINGERPRINT_FAILED');
          sendResponse(null);
        },
      );
      return true;
    }
    if (typeof message === 'object' && message !== null && 'type' in message &&
        message.type === MESSAGE_SCHOOLPACK_ACTION_REFRESH &&
        'documentToken' in message && message.documentToken === documentToken &&
        'fingerprint' in message && typeof message.fingerprint === 'string' &&
        /^[a-f0-9]{64}$/.test(message.fingerprint) &&
        (!('queryRange' in message) || isQueryRange(message.queryRange))) {
      const expected = message.fingerprint;
      const currentToken = documentToken;
      const range = 'queryRange' in message && isQueryRange(message.queryRange) ? message.queryRange : undefined;
      void refreshFromAction(document, expected, currentToken, () => documentToken,
        fingerprint,
        range ? () => fetchRange(range) : handleFetch).then(sendResponse, () => {
        logger.error('SCHEDULE_REFRESH codigo=UNEXPECTED_ERROR');
        sendResponse(null);
      });
      return true;
    }
    if (isGetStudentIdentityMessage(message)) {
      sendResponse({ studentDocument: readStudentDocument(document) });
      return false;
    }
    if (!isFetchSmartClassesMessage(message)) return false;

    void fetchWithIdentity(message.queryRange).then(sendResponse);
    // Asynchronous response: keep the message channel open.
    return true;
  });

  if (contextReady) {
    void chrome.runtime.sendMessage({ type: MESSAGE_SCHOOLPACK_CONTEXT_READY }).catch(() => {
      logger.warn('SCHOOLPACK_CONTEXT_READY codigo=BACKGROUND_UNAVAILABLE');
    });
  }

  // Diagnostic only: confirms injection on SchoolPack. No page data is read or logged.
  logger.info('Content script loaded on SchoolPack.');
}
