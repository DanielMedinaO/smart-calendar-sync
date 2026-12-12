import { handleMessage } from '../services/messageHandler';
import { GoogleAuthService } from '../services/google-auth.service';
import { AccountLinkingService } from '../services/account-linking.service';
import { GoogleCalendarService } from '../services/google-calendar.service';
import { GoogleCalendarSyncService } from '../services/google-calendar-sync.service';
import type { StorageArea } from '../services/storage.service';
import { FETCH_LEASE_MS, StorageService } from '../services/storage.service';
import { logger } from '../utils/logger';
import { createBackgroundHandler } from './handlers';
import { rangeForCancellations, SYNC_QUEUE_ALARM, SYNC_QUEUE_WATCHDOG_ALARM, type CancellationJob } from '../services/sync-queue.service';
import { SchoolPackActionDetector } from './schoolpack-action-detector';
import { SchoolPackActionCorrelation } from './schoolpack-action-correlation';
import { isSchoolPackActionContext, isSchoolPackActionIntentMessage, isSmartClassesResponse, MESSAGE_SCHOOLPACK_ACTION_CONTEXT,
  MESSAGE_SCHOOLPACK_ACTION_REFRESH, MESSAGE_SCHOOLPACK_CONTEXT_READY, MESSAGE_SCHOOLPACK_FINGERPRINT, MESSAGE_SCHOOLPACK_FRAME_CONTEXT } from '../models/messages';
import { isSmartTabUrl } from '../services/smart-tabs.service';
import { ScheduleRefreshCoordinator, SCHEDULE_REFRESH_ALARM } from './schedule-refresh-coordinator';
import { STORAGE_KEY_SYNC_QUEUE } from '../models/storage.model';
import { cancellationMatchCounts, matchCancellationTarget } from './schoolpack-cancellation';
import type { CancellationTarget } from './schoolpack-cancellation';
import type { SchoolPackActionContext } from '../models/messages';

const storageAccessReady = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
void storageAccessReady.catch(() => logger.error('STORAGE_ACCESS_RESTRICTION_FAILED'));

const googleAuth = new GoogleAuthService(chrome.identity, chrome.storage.local as StorageArea);
const storage = new StorageService(chrome.storage.local as StorageArea);
void storage.removeLegacyClassLinks().catch(() => logger.error('STORAGE_CLASS_LINK_CLEANUP_FAILED'));
const linking = new AccountLinkingService(chrome.storage.local as StorageArea);
const tabs = {
  query: (queryInfo: { url: string[] }) => chrome.tabs.query(queryInfo),
  sendMessage: (tabId: number, message: Parameters<typeof chrome.tabs.sendMessage>[1], options: { frameId: number }) =>
    chrome.tabs.sendMessage(tabId, message, options),
};
async function actionContext(tabId: number) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isSmartTabUrl(tab.url) || new URL(tab.url!).pathname !== '/idiomas/wv0527.aspx') return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const context: unknown = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: MESSAGE_SCHOOLPACK_ACTION_CONTEXT }, { frameId: 0 }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 5000); }),
    ]).finally(() => clearTimeout(timer));
    return isSchoolPackActionContext(context) && 'ready' in context && typeof context.ready === 'boolean'
      ? { documentToken: context.documentToken, fingerprint: context.fingerprint, ready: context.ready } : null;
  } catch {
    logger.warn('SCHOOLPACK_ACTION_CORRELATION codigo=STUDENT_IDENTITY_UNAVAILABLE');
    return null;
  }
}
const calendarSync = new GoogleCalendarSyncService(googleAuth, new GoogleCalendarService(googleAuth, storage), storage, linking);
const handle = createBackgroundHandler({
  storage,
  googleAuth,
  calendarSync,
  linking,
  syncProgress: (phase) => {
    void chrome.runtime.sendMessage({ type: 'CALENDAR_SYNC_PROGRESS', phase }).catch(() => undefined);
  },
  tabs,
  extensionId: chrome.runtime.id,
  extensionBaseUrl: chrome.runtime.getURL(''),
  alarms: chrome.alarms,
  getQueueAlarms: async () => (await chrome.alarms.get(SYNC_QUEUE_WATCHDOG_ALARM)) !== undefined,
  queueStorage: chrome.storage.local as StorageArea,
  getStudentFingerprint: async (tabId) => (await actionContext(tabId))?.fingerprint ?? null,
  isActionRefreshBusy: () => coordinator.busy,
  clearActionInvalidations: () => coordinator.clear(),
  safeForDeletion: (fingerprint, revision) => coordinator.safeForDeletion(fingerprint, revision),
});

const queueReady = handle.queue!.recover().catch((error: unknown) => {
  logger.error('No se pudo recuperar la cola de sincronización.');
  return Promise.reject(error);
});
let actionFetchActive = false;
const coordinator = new ScheduleRefreshCoordinator(chrome.storage.local as StorageArea, chrome.alarms, async (entry, isCurrent) => {
  let lease = false;
  let fetchTabId = entry.tabId;
  try {
    if (entry.requiresOriginalDocument) {
      const original = await actionContext(entry.tabId);
      if (!original || original.fingerprint !== entry.fingerprint || original.documentToken !== entry.documentToken) {
        logger.warn('SCHEDULE_REFRESH codigo=ORIGINAL_CONTEXT_UNAVAILABLE');
        return 'blocked';
      }
    }
    const openTabs = await tabs.query({ url: ['https://schoolpack.smart.edu.co/idiomas/*'] });
    const candidates = [entry.tabId, ...openTabs.flatMap((tab) =>
      typeof tab.id === 'number' && tab.id !== entry.tabId ? [tab.id] : [])];
    let context: Awaited<ReturnType<typeof actionContext>> = null;
    let sameStudentNotReady = false;
    for (const candidate of candidates) {
      const current = await actionContext(candidate);
      if (current && !current.ready && current.fingerprint === entry.fingerprint) sameStudentNotReady = true;
      if (current?.ready && current.fingerprint === entry.fingerprint) {
        fetchTabId = candidate;
        context = current;
        break;
      }
    }
    if (!context) {
      logger.warn(`SCHEDULE_REFRESH codigo=${sameStudentNotReady ? 'PAGE_NOT_READY' : 'CONTEXT_UNAVAILABLE'}`);
      return 'blocked';
    }
    if (!(await handle.startAutomatic(fetchTabId)).granted) {
      logger.warn('SCHEDULE_REFRESH codigo=FETCH_BUSY');
      const state = await storage.getFetchState();
      const expiresAt = state.status === 'in_progress' && state.startedAt ? Date.parse(state.startedAt) + FETCH_LEASE_MS : NaN;
      if (Number.isFinite(expiresAt) && expiresAt > Date.now()) return { retryAt: expiresAt + 1 };
      return 'busy';
    }
    lease = true;
    actionFetchActive = true;
    logger.info('[SchoolPackActionDetector] SCHEDULE_REFRESH_STARTED');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response: unknown = await Promise.race([
      chrome.tabs.sendMessage(fetchTabId, { type: MESSAGE_SCHOOLPACK_ACTION_REFRESH, ...context,
        ...(entry.cancellations?.length ? { queryRange: rangeForCancellations(entry.cancellations) } : {}) }, { frameId: 0 }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 45_000); }),
    ]).finally(() => clearTimeout(timer));
    if (typeof response !== 'object' || response === null || !('response' in response) ||
        !isSmartClassesResponse(response.response) || !isSchoolPackActionContext(response) ||
        response.documentToken !== context.documentToken || response.fingerprint !== context.fingerprint) {
      logger.warn('SCHEDULE_REFRESH codigo=CONTEXT_OR_MODAL_UNAVAILABLE');
      return 'blocked';
    }
    if (!response.response.success) {
      logger.warn(`SCHEDULE_REFRESH codigo=${response.response.errorCode}`);
      return 'failed';
    }
    logger.info('[SchoolPackActionDetector] SCHEDULE_REFRESH_COMPLETED');
    const current = await actionContext(fetchTabId);
    if (!current || current.documentToken !== context.documentToken || current.fingerprint !== context.fingerprint ||
        !await isCurrent()) {
      logger.warn('SCHEDULE_REFRESH codigo=CONTEXT_CHANGED');
      return 'blocked';
    }
    await queueReady;
    const saved = await handle.finishAutomatic(fetchTabId, response.response, null, context.fingerprint, async () => {
      const live = await actionContext(fetchTabId);
      return live?.fingerprint === context.fingerprint && live.documentToken === context.documentToken;
    }, entry.cancellations, entry.revision);
    lease = false;
    if (!saved) {
      logger.error('SCHEDULE_REFRESH codigo=REPORT_OR_QUEUE_FAILED');
      return 'failed';
    }
    return 'success';
  } catch {
    logger.error('SCHEDULE_REFRESH codigo=UNEXPECTED_ERROR');
    return 'failed';
  } finally {
    if (lease) {
      try { await storage.endFetch(); }
      catch { logger.error('SCHEDULE_REFRESH codigo=FETCH_LEASE_RELEASE_FAILED'); }
    }
    actionFetchActive = false;
  }
});
async function cancellationCandidate(context: SchoolPackActionContext, target: CancellationTarget): Promise<CancellationJob | undefined> {
  try {
    const [destination, data] = await Promise.all([linking.get(), storage.getData()]);
    if (!destination) {
      logger.warn('CANCELLATION_CANDIDATE codigo=LINK_MISSING');
      return undefined;
    }
    if (destination.studentFingerprint !== context.fingerprint) {
      logger.warn('CANCELLATION_CANDIDATE codigo=STUDENT_MISMATCH');
      return undefined;
    }
    if (!data) {
      logger.warn('CANCELLATION_CANDIDATE codigo=SNAPSHOT_MISSING');
      return undefined;
    }
    if (!await storage.classesBelongTo(destination.googleSub, data.fetchedAt)) {
      logger.warn('CANCELLATION_CANDIDATE codigo=OWNER_MISMATCH');
      return undefined;
    }
    const eventId = await matchCancellationTarget(target, data.classes);
    if (!eventId) {
      const counts = cancellationMatchCounts(target, data.classes);
      logger.warn(`CANCELLATION_CANDIDATE codigo=CLASS_NOT_UNIQUE nivel=${counts.level} hora=${counts.start} coincidencias=${counts.combined}`);
      return undefined;
    }
    const linkContext = await linking.context(destination, false);
    if (!linkContext) {
      logger.warn('CANCELLATION_CANDIDATE codigo=LINK_CONTEXT_MISSING');
      return undefined;
    }
    logger.info('CANCELLATION_CANDIDATE codigo=UNIQUE_MATCH');
    return { eventId, startMs: target.startMs, context: linkContext };
  } catch {
    logger.warn('CANCELLATION_CANDIDATE codigo=VALIDATION_FAILED');
    return undefined;
  }
}
const correlation = new SchoolPackActionCorrelation(actionContext, Date.now, async (tabId, context, target) => {
  await coordinator.invalidate(tabId, context, false, target ? await cancellationCandidate(context, target) : undefined);
}, (tabId, context) => coordinator.ambiguous(tabId, context),
  async (tabId, action, anchor, id, target) => {
    if (action === 'CANCELLATION') logger.warn(`CANCELLATION_CORRELATION codigo=${anchor ? 'CONTEXT_TEMPORARILY_UNAVAILABLE' : 'WAITING_FOR_INTENT'}`);
    if (anchor) {
      await coordinator.invalidate(tabId, anchor, true, target ? await cancellationCandidate(anchor, target) : undefined);
      if (id) await coordinator.resolveUnverified(id);
    } else if (id) {
      await coordinator.holdUnverified(tabId, action, id);
    }
  });
new SchoolPackActionDetector(chrome.webRequest, chrome.tabs, (event) => {
  void correlation.completed(event).catch(() => logger.error('SCHOOLPACK_ACTION_CORRELATION codigo=UNEXPECTED_ERROR'));
}).register();
void coordinator.recover().catch(() => logger.error('SCHEDULE_REFRESH codigo=RECOVERY_FAILED'));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || actionFetchActive) return;
  const queue: unknown = changes[STORAGE_KEY_SYNC_QUEUE]?.newValue;
  const queueIdle = Array.isArray(queue) && queue.every((job: unknown) =>
    typeof job === 'object' && job !== null && 'state' in job && job.state !== 'processing' && job.state !== 'pending');
  if (!queueIdle) return;
  void coordinator.pendingTabs().then(async (tabIds) => {
    for (const tabId of tabIds) {
      const context = await actionContext(tabId);
      if (context?.ready) await coordinator.ready(tabId, context, 'queue');
    }
  }).catch(() => logger.error('SCHEDULE_REFRESH codigo=CONTEXT_READY_FAILED'));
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
  if (alarm.name === SCHEDULE_REFRESH_ALARM) {
    void coordinator.process().catch(() => logger.error('SCHEDULE_REFRESH codigo=COORDINATOR_FAILED'));
    return;
  }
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

  if (typeof message === 'object' && message !== null && 'type' in message &&
      message.type === MESSAGE_SCHOOLPACK_FINGERPRINT) {
    if (sender.frameId !== 0 || sender.tab?.id === undefined ||
        !isSmartTabUrl(sender.tab.url) || !isSmartTabUrl(sender.url) ||
        new URL(sender.url!).pathname !== '/idiomas/wv0527.aspx' ||
        !('studentDocument' in message) || typeof message.studentDocument !== 'string' ||
        !/^[A-Z0-9]{3,40}$/.test(message.studentDocument)) return false;
    const studentDocument = message.studentDocument;
    void storageAccessReady.then(() => linking.fingerprint(studentDocument))
      .then(sendResponse, () => sendResponse(null));
    return true;
  }

  if ((isSchoolPackActionIntentMessage(message) ||
      (typeof message === 'object' && message !== null && 'type' in message && message.type === MESSAGE_SCHOOLPACK_FRAME_CONTEXT))) {
    if (sender.tab?.id === undefined || !isSmartTabUrl(sender.tab.url) || typeof sender.frameId !== 'number' || sender.frameId <= 0 ||
        !sender.documentId || !isSmartTabUrl(sender.url)) return false;
    const path = new URL(sender.url!).pathname;
    if (path !== '/idiomas/wv0614a.aspx' && path !== '/idiomas/wv0613.aspx') return false;
    if (!isSchoolPackActionIntentMessage(message)) {
      void actionContext(sender.tab.id).then(sendResponse, () => {
        logger.error('SCHOOLPACK_ACTION_CORRELATION codigo=CONTEXT_UNAVAILABLE');
        sendResponse(null);
      });
      return true;
    }
    if (!isSchoolPackActionContext(message) ||
        (message.action === 'BOOKING' && path !== '/idiomas/wv0614a.aspx') ||
        (message.action === 'CANCELLATION' && path !== '/idiomas/wv0613.aspx')) return false;
    if (message.action === 'CANCELLATION') logger.info('CANCELLATION_INTENT codigo=RECEIVED');
    const tabId = sender.tab.id;
    const frameId = sender.frameId;
    const documentId = sender.documentId;
    void coordinator.ambiguous(tabId, message)
      .then(() => correlation.intent(tabId, message, frameId, documentId, message))
      .then(() => sendResponse({ ok: true }), () => {
      logger.error('SCHOOLPACK_ACTION_CORRELATION codigo=UNEXPECTED_ERROR');
      sendResponse({ ok: false });
    });
    return true;
  }

  if (typeof message === 'object' && message !== null && 'type' in message &&
      message.type === MESSAGE_SCHOOLPACK_CONTEXT_READY && sender.frameId === 0 &&
      sender.tab?.id !== undefined && isSmartTabUrl(sender.tab.url) && isSmartTabUrl(sender.url)) {
    const tabId = sender.tab.id;
    void actionContext(tabId).then((context) => context ? coordinator.ready(tabId, context) : undefined)
      .then(() => sendResponse({ ok: true }), () => {
        logger.error('SCHEDULE_REFRESH codigo=CONTEXT_READY_FAILED');
        sendResponse({ ok: false });
      });
    return true;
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
