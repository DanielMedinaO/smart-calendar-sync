import {
  isClearSmartDataMessage,
  isConnectGoogleMessage,
  isDisconnectGoogleMessage,
  isGetGoogleAuthStatusMessage,
  isSyncGoogleCalendarMessage,
  isUnlinkAccountsMessage,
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
import { isSmartTabUrl, requestSmartClassesWithContext, requestStudentDocument, type TabsApi } from '../services/smart-tabs.service';
import type { StorageService } from '../services/storage.service';
import type { GoogleAuthService } from '../services/google-auth.service';
import type { GoogleCalendarSyncService, SyncFetchResult } from '../services/google-calendar-sync.service';
import type { AccountLinkingService } from '../services/account-linking.service';
import { logger } from '../utils/logger';

export interface BackgroundDeps {
  storage: StorageService;
  googleAuth: GoogleAuthService;
  calendarSync?: GoogleCalendarSyncService;
  linking?: AccountLinkingService;
  tabs: TabsApi;
  syncProgress?: (phase: string) => void;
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
  let manualFetch: Promise<SyncFetchResult> | undefined;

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

  async function persist(response: SmartClassesResponse, owner?: string): Promise<SmartClassesResponse> {
    try {
      if (response.success) await storage.saveSuccess(response, undefined, owner);
      else if (UNSTORED_FAILURES.has(response.errorCode)) await storage.endFetch();
      else await storage.saveFailure(response);
      logger.info(`persistencia=true clases=${response.success ? response.classes.length : 0}`);
      return response;
    } catch {
      logger.error('persistencia=false codigo=PERSISTENCE_ERROR');
      try { await storage.endFetch(); } catch { logger.error('codigo=FETCH_LEASE_RELEASE_FAILED'); }
      return { success: false, errorCode: 'PERSISTENCE_ERROR',
        errorMessage: 'No se pudieron guardar y verificar las clases. Vuelve a intentarlo.', fetchedAt: new Date().toISOString() };
    }
  }

  async function invalidateChangedDestination(fingerprint: string | null, sub: string | undefined): Promise<boolean> {
    if (!deps.linking) return false;
    const linked = await deps.linking.get();
    if (!linked || (linked.googleSub === sub && linked.studentFingerprint === fingerprint)) return false;
    await deps.linking.unlink();
    return true;
  }

  function runManualFetch(): Promise<SyncFetchResult> {
    manualFetch ??= (async (): Promise<SyncFetchResult> => {
      const noContext = (response: SmartClassesResponse): SyncFetchResult =>
        ({ response, studentFingerprint: null, verifyStudent: async () => false });
      try {
        while (!await storage.beginFetch()) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      } catch {
        logger.error('codigo=FETCH_LEASE_FAILED');
        return noContext({ success: false, errorCode: 'PERSISTENCE_ERROR',
          errorMessage: 'No se pudo iniciar la consulta de SchoolPack.', fetchedAt: new Date().toISOString() });
      }
      let owner: string | undefined;
      let identityError = false;
      try {
        const state = await deps.googleAuth.getConnectionStatus();
        if (state.status === 'CONNECTED') owner = (await deps.googleAuth.getIdentityContext()).sub;
        else if (state.connectionRequested) identityError = true;
      } catch {
        identityError = true;
        logger.warn('No se pudo asociar la consulta de SchoolPack con una cuenta de Google.');
      }
      const fetched = await requestSmartClassesWithContext(tabs);
      const response = fetched.response;
      if (response.success && owner) {
        try {
          const current = await deps.googleAuth.getIdentityContext();
          if (current.sub !== owner) {
            owner = undefined;
            identityError = true;
          }
        } catch {
          owner = undefined;
          identityError = true;
          logger.warn('No se pudo verificar la cuenta de Google tras la consulta de SchoolPack.');
        }
      }
      const saved = await persist(response, owner);
      const linking = deps.linking;
      const fingerprint = saved.success && fetched.studentDocument && linking
        ? await linking.fingerprint(fetched.studentDocument) : null;
      if (await invalidateChangedDestination(fingerprint, owner) && (!fingerprint || !owner)) {
        await storage.clearClassOwner();
      }
      if (saved.success && identityError) {
        logger.error('codigo=GOOGLE_IDENTITY_UNAVAILABLE');
        return noContext({ success: false, errorCode: 'GOOGLE_IDENTITY_UNAVAILABLE',
          errorMessage: 'Las clases se guardaron, pero no se pudo verificar la cuenta de Google. Comprueba la conexión y vuelve a intentarlo.',
          fetchedAt: saved.fetchedAt });
      }
      if (!saved.success || !fingerprint || fetched.tabId === null || !linking) return noContext(saved);
      const tabId = fetched.tabId;
      return {
        response: saved, studentFingerprint: fingerprint,
        verifyStudent: async () => {
          try {
            const document = await requestStudentDocument(tabs, tabId);
            return document !== null && await linking.fingerprint(document) === fingerprint;
          } catch {
            logger.warn('codigo=STUDENT_IDENTITY_UNAVAILABLE');
            return false;
          }
        },
      };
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
    if (deps.calendarSync?.syncing) return { granted: false };
    return { granted: await storage.beginFetch({ tabId }) };
  }

  /** Results are accepted only from the tab that holds the fetch lease. */
  async function finishAutomatic(tabId: number, response: SmartClassesResponse, studentDocument: string | null): Promise<boolean> {
    const state = await storage.getFetchState();
    if (state.status !== 'in_progress' || state.tabId !== tabId) return false;
    if (deps.linking && await deps.linking.get()) {
      let sub: string | undefined;
      try {
        sub = (await deps.googleAuth.getIdentityContext()).sub;
      } catch {
        logger.warn('codigo=GOOGLE_IDENTITY_UNAVAILABLE');
      }
      const fingerprint = studentDocument ? await deps.linking.fingerprint(studentDocument) : null;
      if (await invalidateChangedDestination(fingerprint, sub)) await storage.clearClassOwner();
    }
    const saved = await persist(response);
    return saved.success === response.success && (saved.success || saved.errorCode !== 'PERSISTENCE_ERROR');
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
      return fromPopup(sender) && deps.calendarSync
        ? deps.calendarSync.sync(message.confirmCreation, message.confirmDestination, runManualFetch, deps.syncProgress)
        : undefined;
    }
    if (isUnlinkAccountsMessage(message)) {
      if (!fromPopup(sender) || !deps.linking) return undefined;
      if (deps.calendarSync?.syncing || manualFetch) return Promise.resolve({ ok: false });
      deps.calendarSync?.clearPendingDestination();
      return deps.linking.unlink().then(() => storage.clearClassOwner()).then(() => ({ ok: true }));
    }
    if (isGetGoogleCalendarStatusMessage(message) || isGetLastSyncResultMessage(message)) {
      return fromPopup(sender) && deps.calendarSync
        ? deps.calendarSync.status().then((status) => isGetLastSyncResultMessage(message)
          ? { result: status.lastResult, error: status.error } : status)
        : undefined;
    }

    if (isGetSmartClassesMessage(message)) {
      if (!fromExtensionPage(sender)) return undefined;
      if (deps.calendarSync?.syncing) return Promise.resolve({
        success: false, errorCode: 'UNKNOWN', errorMessage: 'Espera a que termine la sincronización.', fetchedAt: new Date().toISOString(),
      });
      return runManualFetch().then((result) => result.response);
    }
    if (isGetCachedSmartClassesMessage(message)) {
      return fromExtensionPage(sender) ? readCache() : undefined;
    }
    if (isClearSmartDataMessage(message)) {
      if (!fromExtensionPage(sender)) return undefined;
      if (deps.calendarSync?.syncing || manualFetch) return Promise.resolve({ ok: false });
      return storage.clear().then(() => ({ ok: true }));
    }

    const tabId = smartTabId(sender);
    if (tabId === null) return undefined;
    if (isSmartFetchStartedMessage(message)) return startAutomatic(tabId);
    if (isSmartFetchCompletedMessage(message) || isSmartFetchFailedMessage(message)) {
      return finishAutomatic(tabId, message.result, message.studentDocument ?? null).then((ok) => ({ ok }));
    }
    return undefined;
  };
}
