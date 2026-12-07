import {
  isClearSmartDataMessage,
  isConnectGoogleMessage,
  isDisconnectGoogleMessage,
  isGetGoogleAuthStatusMessage,
  isSyncGoogleCalendarMessage,
  isGetGoogleCalendarStatusMessage,
  isGetLastSyncResultMessage,
  isGetCachedSmartClassesMessage,
  isGetSmartClassesMessage,
  isSmartFetchCompletedMessage,
  isSmartFetchFailedMessage,
  isSmartFetchStartedMessage,
  type SmartClassesResponse,
  type SmartFetchStartedResponse,
} from '../models/messages';
import type { CachedSmartClassesResponse } from '../models/storage.model';
import { SMART_ORIGIN } from '../services/smart-constants';
import { isSmartTabUrl, requestSmartClassesFromTabs, type TabsApi } from '../services/smart-tabs.service';
import type { StorageService } from '../services/storage.service';
import type { GoogleAuthService } from '../services/google-auth.service';
import type { GoogleCalendarSyncService } from '../services/google-calendar-sync.service';
import { logger } from '../utils/logger';

export interface BackgroundDeps {
  storage: StorageService;
  googleAuth: GoogleAuthService;
  calendarSync?: GoogleCalendarSyncService;
  tabs: TabsApi;
  extensionId: string;
  /** `chrome.runtime.getURL('')`: prefix of every page of this extension. */
  extensionBaseUrl: string;
}

export interface MessageSenderInfo {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: { id?: number; url?: string };
}

/** Outcomes that say nothing about SMART itself and therefore are not stored as failures. */
const UNSTORED_FAILURES: ReadonlySet<string> = new Set(['NO_SMART_TAB', 'CONTENT_SCRIPT_UNAVAILABLE']);

/**
 * Message handling that depends on no module-level state: everything durable goes through
 * `StorageService`, so a restarted service worker loses nothing. Returns `undefined` for
 * messages it does not own, otherwise a promise with the response.
 */
export function createBackgroundHandler(deps: BackgroundDeps) {
  const { storage, tabs } = deps;
  /** Only to share one tab query between simultaneous popups; not a source of truth. */
  let manualFetch: Promise<SmartClassesResponse> | undefined;

  const fromExtensionPage = (sender: MessageSenderInfo): boolean =>
    sender.id === deps.extensionId &&
    sender.tab === undefined &&
    (sender.url ?? '').startsWith(deps.extensionBaseUrl);

  const fromPopup = (sender: MessageSenderInfo): boolean =>
    sender.id === deps.extensionId &&
    sender.tab === undefined &&
    sender.url === `${deps.extensionBaseUrl}index.html`;

  /** The main frame of a SchoolPack tab of this extension; returns its tab id. */
  const smartTabId = (sender: MessageSenderInfo): number | null =>
    sender.id === deps.extensionId &&
    sender.frameId === 0 &&
    sender.tab?.id !== undefined &&
    isSmartTabUrl(sender.tab.url)
      ? sender.tab.id
      : null;

  async function persist(response: SmartClassesResponse): Promise<void> {
    try {
      if (response.success) await storage.saveSuccess(response);
      else if (UNSTORED_FAILURES.has(response.errorCode)) await storage.endFetch();
      else await storage.saveFailure(response);
    } catch {
      // Storage problems must not hide a result that was retrieved correctly.
    }
  }

  function runManualFetch(): Promise<SmartClassesResponse> {
    manualFetch ??= (async () => {
      try {
        await storage.beginFetch({ force: true });
      } catch {
        // Continue: the query itself does not depend on the marker.
      }
      let owner: string | undefined;
      try {
        const state = await deps.googleAuth.getConnectionStatus();
        if (state.status === 'CONNECTED') owner = (await deps.googleAuth.getIdentityContext()).sub;
      } catch {
        logger.warn('No se pudo asociar la consulta de SchoolPack con una cuenta de Google.');
      }
      const response = await requestSmartClassesFromTabs(tabs);
      await persist(response);
      if (response.success && owner) {
        try {
          const current = await deps.googleAuth.getIdentityContext();
          if (current.sub === owner && (await storage.getData())?.fetchedAt === response.fetchedAt) {
            await storage.saveClassOwner(owner, response.fetchedAt, response.classes);
          }
        } catch {
          logger.warn('No se pudo verificar la cuenta de Google tras la consulta de SchoolPack.');
        }
      }
      return response;
    })().finally(() => {
      manualFetch = undefined;
    });
    return manualFetch;
  }

  async function readCache(): Promise<CachedSmartClassesResponse> {
    const [data, fetchState] = await Promise.all([storage.getData(), storage.getFetchState()]);
    let smartTabOpen = false;
    try {
      smartTabOpen = (await tabs.query({ url: [`${SMART_ORIGIN}/*`] })).length > 0;
    } catch {
      // Unknown: treated as "no tab".
    }
    return { data, fetchState, smartTabOpen };
  }

  async function startAutomatic(tabId: number): Promise<SmartFetchStartedResponse> {
    return { granted: await storage.beginFetch({ tabId }) };
  }

  /** Results are accepted only from the tab that holds the fetch lease. */
  async function finishAutomatic(tabId: number, response: SmartClassesResponse): Promise<void> {
    const state = await storage.getFetchState();
    if (state.status !== 'in_progress' || state.tabId !== tabId) return;
    await persist(response);
  }

  return (message: unknown, sender: MessageSenderInfo): Promise<unknown> | undefined => {
    if (sender.id !== deps.extensionId) return undefined;

    if (isConnectGoogleMessage(message)) {
      return fromPopup(sender) ? deps.googleAuth.connect() : undefined;
    }
    if (isDisconnectGoogleMessage(message)) {
      return fromPopup(sender) ? deps.googleAuth.disconnect() : undefined;
    }
    if (isGetGoogleAuthStatusMessage(message)) {
      return fromPopup(sender) ? deps.googleAuth.getConnectionStatus() : undefined;
    }
    if (isSyncGoogleCalendarMessage(message)) {
      return fromPopup(sender) && deps.calendarSync ? deps.calendarSync.sync(message.confirmCreation, message.confirmStudent) : undefined;
    }
    if (isGetGoogleCalendarStatusMessage(message) || isGetLastSyncResultMessage(message)) {
      return fromPopup(sender) && deps.calendarSync
        ? deps.calendarSync.status().then((status) => isGetLastSyncResultMessage(message)
          ? { result: status.lastResult, error: status.error } : status)
        : undefined;
    }

    if (isGetSmartClassesMessage(message)) {
      return fromExtensionPage(sender) ? runManualFetch() : undefined;
    }
    if (isGetCachedSmartClassesMessage(message)) {
      return fromExtensionPage(sender) ? readCache() : undefined;
    }
    if (isClearSmartDataMessage(message)) {
      return fromExtensionPage(sender) ? storage.clear().then(() => ({ ok: true })) : undefined;
    }

    const tabId = smartTabId(sender);
    if (tabId === null) return undefined;
    if (isSmartFetchStartedMessage(message)) return startAutomatic(tabId);
    if (isSmartFetchCompletedMessage(message) || isSmartFetchFailedMessage(message)) {
      return finishAutomatic(tabId, message.result).then(() => ({ ok: true }));
    }
    return undefined;
  };
}
