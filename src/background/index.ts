import { isGetSmartClassesMessage, type SmartClassesResponse } from '../models/messages';
import { handleMessage } from '../services/messageHandler';
import { requestSmartClassesFromTabs, type TabsApi } from '../services/smart-tabs.service';
import { logger } from '../utils/logger';

chrome.runtime.onInstalled.addListener(() => {
  logger.info('Service worker installed.');
});

const tabsApi: TabsApi = {
  query: (queryInfo) => chrome.tabs.query(queryInfo),
  sendMessage: (tabId, message, options) => chrome.tabs.sendMessage(tabId, message, options),
};

/** Shared so concurrent requests (e.g. two popups) trigger a single query. */
let inFlight: Promise<SmartClassesResponse> | undefined;

function requestClasses(): Promise<SmartClassesResponse> {
  inFlight ??= requestSmartClassesFromTabs(tabsApi).finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

/** Messages must come from this extension's own pages, not from a content script. */
function isFromExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return (
    sender.id === chrome.runtime.id &&
    sender.tab === undefined &&
    (sender.url ?? '').startsWith(chrome.runtime.getURL(''))
  );
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }

  if (isGetSmartClassesMessage(message)) {
    if (!isFromExtensionPage(sender)) return false;
    void requestClasses().then(sendResponse);
    // Asynchronous response: keep the message channel open.
    return true;
  }

  const response = handleMessage(message);
  if (response === undefined) {
    return false;
  }

  sendResponse(response);
  return false;
});
