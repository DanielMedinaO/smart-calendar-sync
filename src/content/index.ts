import {
  MESSAGE_SMART_FETCH_COMPLETED,
  MESSAGE_SMART_FETCH_FAILED,
  MESSAGE_SMART_FETCH_STARTED,
  MESSAGE_SMART_STATUS,
  isFetchSmartClassesMessage,
  isGetStudentIdentityMessage,
  isSmartFetchStartedResponse,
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

  async function fetchWithIdentity(): Promise<{ response: SmartClassesResponse; studentDocument: string | null }> {
    const before = readStudentDocument(document);
    const response = await handleFetch();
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
    if (isGetStudentIdentityMessage(message)) {
      sendResponse({ studentDocument: readStudentDocument(document) });
      return false;
    }
    if (!isFetchSmartClassesMessage(message)) return false;

    void fetchWithIdentity().then(sendResponse);
    // Asynchronous response: keep the message channel open.
    return true;
  });

  // Diagnostic only: confirms injection on SchoolPack. No page data is read or logged.
  logger.info('Content script loaded on SchoolPack.');
}
