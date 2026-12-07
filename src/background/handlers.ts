import {
  isClearSmartDataMessage,
  isConnectGoogleMessage,
  isDisconnectGoogleMessage,
  isGetGoogleAuthStatusMessage,
  isSyncGoogleCalendarMessage,
  isUnlinkAccountsMessage,
  isGetGoogleCalendarStatusMessage,
  isGetLastSyncResultMessage,
  isGetAutoSyncMessage,
  isSetAutoSyncMessage,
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
import { StoragePersistenceError, type StorageService } from '../services/storage.service';
import type { GoogleAuthService } from '../services/google-auth.service';
import type { GoogleCalendarSyncService, SyncFetchResult } from '../services/google-calendar-sync.service';
import type { AccountLinkingService } from '../services/account-linking.service';
import { GoogleCalendarError } from '../services/google-calendar.service';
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
    } catch (error) {
      const stage = error instanceof StoragePersistenceError ? error.stage : 'UNEXPECTED';
      logger.error(`persistencia=false codigo=PERSISTENCE_ERROR causa=${stage}`);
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
      if (saved.success && owner && await invalidateChangedDestination(fingerprint, owner) && !fingerprint) {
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

  async function currentDestination() {
    const linked = await deps.linking?.get();
    if (!linked) return null;
    const { sub } = await deps.googleAuth.getIdentityContext();
    return linked.googleSub === sub ? linked : null;
  }

  async function triggerAutoSync(fetched: SyncFetchResult): Promise<void> {
    if (!deps.calendarSync || !deps.linking || !fetched.response.success || !fetched.studentFingerprint) return;
    const linking = deps.linking;
    try {
      const destination = await linking.get();
      if (!destination || !await storage.isAutoSyncEnabled(destination)) return;
      if (destination.studentFingerprint !== fetched.studentFingerprint) return;
      const result = await deps.calendarSync.syncAutomatic(async () => {
        if (!await storage.isAutoSyncEnabled(destination) || !await linking.matches(destination)) {
          throw new GoogleCalendarError('ACCOUNT_LINK_REQUIRED', 'El destino ya no está autorizado.');
        }
        const { sub } = await deps.googleAuth.getIdentityContext();
        if (sub !== destination.googleSub) {
          throw new GoogleCalendarError('ACCOUNT_CHANGED', 'La cuenta de Google cambió.');
        }
        if (!await fetched.verifyStudent()) {
          throw new GoogleCalendarError('CONTEXT_CHANGED', 'La sesión de SchoolPack cambió o no está disponible.');
        }
        if (!fetched.response.success) throw new GoogleCalendarError('SYNC_ERROR', 'No hay clases válidas.');
        await storage.saveClassOwner(sub, fetched.response.fetchedAt, fetched.response.classes);
        return fetched;
      });
      await storage.saveAutoSyncResult(destination.googleSub, result);
      if (result.ok) logger.info(`auto_sync exito=${result.result.failed === 0} creadas=${result.result.created} existentes=${result.result.alreadyExists} fallidas=${result.result.failed}`);
      else logger.warn(`auto_sync exito=false codigo=${result.code}`);
    } catch (error) {
      logger.error(`auto_sync exito=false codigo=${error instanceof GoogleCalendarError ? error.code : 'AUTO_SYNC_FAILED'}`);
    }
  }

  async function startAutomatic(tabId: number): Promise<SmartFetchStartedResponse> {
    if (deps.calendarSync?.syncing) return { granted: false };
    return { granted: await storage.beginFetch({ tabId }) };
  }

  /** Results are accepted only from the tab that holds the fetch lease. */
  async function finishAutomatic(tabId: number, response: SmartClassesResponse, studentDocument: string | null): Promise<boolean> {
    logger.info(`auto_report etapa=recibido exito=${response.success} documento=${studentDocument !== null}`);
    const state = await storage.getFetchState();
    if (state.status !== 'in_progress' || state.tabId !== tabId) {
      logger.warn('auto_report etapa=lease codigo=FETCH_LEASE_MISMATCH');
      return false;
    }
    logger.info('auto_report etapa=mensaje_valido');

    // Automatic results remain unbound until the authorized context is verified.
    let sub: string | undefined;
    let identityKnown = false;
    try {
      if ((await deps.googleAuth.getConnectionStatus()).status === 'CONNECTED') {
        sub = (await deps.googleAuth.getIdentityContext()).sub;
        identityKnown = true;
      }
    } catch {
      logger.warn('auto_report etapa=identidad_google codigo=GOOGLE_IDENTITY_UNAVAILABLE');
    }
    logger.info(`auto_report etapa=identidad_google disponible=${identityKnown}`);

    // Classes are saved before any linking check: a stale link must never discard a valid result.
    const saved = await persist(response);
    logger.info(`auto_report etapa=persistencia exito=${saved.success === response.success}`);

    if (saved.success && deps.linking) {
      try {
        const linked = await deps.linking.get();
        logger.info(`auto_report etapa=vinculacion existente=${linked !== null}`);
        if (linked && identityKnown) {
          let fingerprint: string | null = null;
          if (studentDocument) {
            try {
              fingerprint = await deps.linking.fingerprint(studentDocument);
              logger.info('auto_report etapa=fingerprint generado=true');
            } catch {
              logger.error('auto_report etapa=fingerprint codigo=FINGERPRINT_FAILED');
            }
          } else {
            logger.warn('auto_report etapa=fingerprint codigo=STUDENT_IDENTIFIER_MISSING');
          }
          const changed = await invalidateChangedDestination(fingerprint, sub);
          logger.info(`auto_report etapa=contexto_vinculacion coincide=${!changed}`);
          if (changed) await storage.clearClassOwner();
        }
      } catch {
        logger.error('auto_report etapa=vinculacion codigo=LINK_DATA_UNREADABLE');
      }
    }

    if (saved.success && studentDocument && deps.linking && deps.calendarSync) {
      try {
        const fingerprint = await deps.linking.fingerprint(studentDocument);
        const linking = deps.linking;
        await triggerAutoSync({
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
        });
      } catch {
        logger.error('auto_sync exito=false codigo=FINGERPRINT_FAILED');
      }
    }

    const ok = saved.success === response.success && (saved.success || saved.errorCode !== 'PERSISTENCE_ERROR');
    logger.info(`auto_report etapa=respuesta ok=${ok}`);
    return ok;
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
    if (isGetAutoSyncMessage(message)) {
      if (!fromPopup(sender)) return undefined;
      return (deps.linking?.get() ?? Promise.resolve(null)).then(async (destination) => ({
        enabled: destination !== null && await storage.isAutoSyncEnabled(destination),
      }));
    }
    if (isSetAutoSyncMessage(message)) {
      if (!fromPopup(sender) || !deps.linking) return undefined;
      return (async () => {
        if (!message.enabled) {
          await storage.setAutoSyncEnabled(null);
          return { enabled: false };
        }
        const destination = await currentDestination();
        if (!destination) throw new Error('Conecta Google y confirma primero el destino mediante una sincronización manual.');
        await storage.setAutoSyncEnabled(destination);
        return { enabled: true };
      })();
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
      return runManualFetch().then(async (result) => {
        await triggerAutoSync(result);
        return result.response;
      });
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
