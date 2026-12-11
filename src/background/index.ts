import { handleMessage } from '../services/messageHandler';
import { GoogleAuthService } from '../services/google-auth.service';
import { AccountLinkingService } from '../services/account-linking.service';
import { GoogleCalendarService } from '../services/google-calendar.service';
import { GoogleCalendarSyncService } from '../services/google-calendar-sync.service';
import type { StorageArea } from '../services/storage.service';
import { StorageService } from '../services/storage.service';
import { logger } from '../utils/logger';
import { createBackgroundHandler } from './handlers';
import { SYNC_QUEUE_ALARM, SYNC_QUEUE_WATCHDOG_ALARM } from '../services/sync-queue.service';
import { SchoolPackActionDetector } from './schoolpack-action-detector';

new SchoolPackActionDetector(chrome.webRequest, chrome.tabs).register();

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
  alarms: chrome.alarms,
  getQueueAlarms: async () => (await chrome.alarms.get(SYNC_QUEUE_WATCHDOG_ALARM)) !== undefined,
  queueStorage: chrome.storage.local as StorageArea,
});

const queueReady = handle.queue!.recover().catch((error: unknown) => {
  logger.error('No se pudo recuperar la cola de sincronización.');
  return Promise.reject(error);
});
void queueReady.then(() => handle.queue!.process()).catch(() => logger.error('No se pudo procesar la cola de sincronización.'));
void chrome.alarms.get(SYNC_QUEUE_WATCHDOG_ALARM).then((alarm) => {
  if (!alarm) return chrome.alarms.create(SYNC_QUEUE_WATCHDOG_ALARM, { periodInMinutes: 1 });
  return undefined;
}).catch(() => logger.error('No se pudo programar la recuperación de la cola.'));
chrome.runtime.onStartup.addListener(() => {
  void queueReady.then(() => handle.queue!.wake()).catch(() => logger.error('No se pudo recuperar la cola al iniciar Chrome.'));
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== SYNC_QUEUE_ALARM && alarm.name !== SYNC_QUEUE_WATCHDOG_ALARM) return;
  void queueReady.then(() => handle.queue!.wake()).catch(() => logger.error('No se pudo procesar la cola de sincronización.'));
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

  void queueReady.catch(() => undefined).then(() => {
    const pending = handle(message, sender);
    if (pending !== undefined) return pending;
    return handleMessage(message);
  }).then(sendResponse, () => {
    logger.error('Background operation failed.');
    sendResponse(undefined);
  });
  return true;
});
