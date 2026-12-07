import {
  MESSAGE_SMART_STATUS,
  isFetchSmartClassesMessage,
  type SmartStatusMessage,
} from '../models/messages';
import type { ScheduleProgressStatus } from '../models/schoolpack-status';
import { SchoolPackInitializer } from '../services/schoolpack-initializer.service';
import { fetchSmartClassesResponse } from '../services/smart.service';
import { logger } from '../utils/logger';
import { createFetchHandler } from './fetch-handler';

function notifyProgress(status: ScheduleProgressStatus): void {
  const message: SmartStatusMessage = { type: MESSAGE_SMART_STATUS, status };
  // Fire-and-forget: it is fine if the popup is closed and nobody listens.
  chrome.runtime.sendMessage(message).catch(() => undefined);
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
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    // Accept only requests relayed by this extension's background (no tab, same id).
    if (sender.id !== chrome.runtime.id || sender.tab !== undefined) return false;
    if (!isFetchSmartClassesMessage(message)) return false;

    void handleFetch().then(sendResponse);
    // Asynchronous response: keep the message channel open.
    return true;
  });

  // Diagnostic only: confirms injection on SchoolPack. No page data is read or logged.
  logger.info('Content script loaded on SchoolPack.');
}
