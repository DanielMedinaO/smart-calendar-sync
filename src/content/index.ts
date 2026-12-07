import { isFetchSmartClassesMessage } from '../models/messages';
import { fetchSmartClassesResponse } from '../services/smart.service';
import { logger } from '../utils/logger';

// Only the main frame answers; the query runs here so the page's own session is used.
if (window.top === window) {
  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    // Accept only requests relayed by this extension's background (no tab, same id).
    if (sender.id !== chrome.runtime.id || sender.tab !== undefined) return false;
    if (!isFetchSmartClassesMessage(message)) return false;

    void fetchSmartClassesResponse().then(sendResponse);
    // Asynchronous response: keep the message channel open.
    return true;
  });

  // Diagnostic only: confirms injection on SchoolPack. No page data is read or logged.
  logger.info('Content script loaded on SchoolPack.');
}
