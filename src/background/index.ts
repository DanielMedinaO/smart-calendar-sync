import { handleMessage } from '../services/messageHandler';
import { GoogleAuthService } from '../services/google-auth.service';
import { AccountLinkingService } from '../services/account-linking.service';
import { GoogleCalendarService } from '../services/google-calendar.service';
import { GoogleCalendarSyncService } from '../services/google-calendar-sync.service';
import type { StorageArea } from '../services/storage.service';
import { StorageService } from '../services/storage.service';
import { logger } from '../utils/logger';
import { createBackgroundHandler } from './handlers';

chrome.runtime.onInstalled.addListener(() => {
  logger.info('Service worker installed.');
});

const googleAuth = new GoogleAuthService(chrome.identity, chrome.storage.local as StorageArea);
const storage = new StorageService(chrome.storage.local as StorageArea);
const linking = new AccountLinkingService(chrome.storage.local as StorageArea);
const calendarSync = new GoogleCalendarSyncService(googleAuth, new GoogleCalendarService(googleAuth, storage), storage, linking);
const handle = createBackgroundHandler({
  storage,
  googleAuth,
  calendarSync,
  linking,
  syncProgress: (phase) => {
    void chrome.runtime.sendMessage({ type: 'CALENDAR_SYNC_PROGRESS', phase }).catch(() => undefined);
  },
  tabs: {
    query: (queryInfo) => chrome.tabs.query(queryInfo),
    sendMessage: (tabId, message, options) => chrome.tabs.sendMessage(tabId, message, options),
  },
  extensionId: chrome.runtime.id,
  extensionBaseUrl: chrome.runtime.getURL(''),
});

void googleAuth.getConnectionStatus().catch(() => {
  logger.error('Failed to restore Google authorization status.');
});
void storage.migrateAutoSyncPreference().catch(() => {
  logger.error('Failed to remove legacy automatic synchronization preference.');
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }

  const pending = handle(message, sender);
  if (pending !== undefined) {
    pending.then(sendResponse, () => {
      logger.error('Background operation failed.');
      sendResponse(undefined);
    });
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
