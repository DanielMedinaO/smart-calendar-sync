import { handleMessage } from '../services/messageHandler';
import type { StorageArea } from '../services/storage.service';
import { StorageService } from '../services/storage.service';
import { logger } from '../utils/logger';
import { createBackgroundHandler } from './handlers';

chrome.runtime.onInstalled.addListener(() => {
  logger.info('Service worker installed.');
});

const handle = createBackgroundHandler({
  storage: new StorageService(chrome.storage.local as StorageArea),
  tabs: {
    query: (queryInfo) => chrome.tabs.query(queryInfo),
    sendMessage: (tabId, message, options) => chrome.tabs.sendMessage(tabId, message, options),
  },
  extensionId: chrome.runtime.id,
  extensionBaseUrl: chrome.runtime.getURL(''),
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }

  const pending = handle(message, sender);
  if (pending !== undefined) {
    pending.then(sendResponse, () => sendResponse(undefined));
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
